// Which commands always ask before they run on an SSH server: those that delete system or personal
// folders, wipe a disk, stop the machine, open its firewall or change who may sign in, and those
// that cannot be read with certainty. A command is judged by its words, as a shell splits them.

import type { HighRiskMatch } from '@shared/ssh-vault'
import { ENV_ASSIGN } from '../acp/agy-shell-variables'
import { parseShellCommand, type ParsedClause } from '../acp/shell-command'
import { CommandVariables } from './command-variables'
import { windowsRisks } from './windows-risk'

const LABELS = {
  destructive_rm: 'Recursive deletion (rm -rf)',
  disk_wipe: 'Filesystem format or raw disk write (mkfs/dd/shred/wipefs)',
  host_power: 'Host reboot or shutdown',
  firewall_reset: 'Firewall flush or disable',
  ssh_lockout: 'SSH daemon or authorized_keys modification',
  remote_pipe_shell: 'Unreviewed remote script piped to shell',
  unclear_command: 'Command that cannot be read with certainty',
} as const
type RiskId = keyof typeof LABELS

/** What the text alone tells. The words below add to these and never take one away. */
const TEXT_RULES: readonly (readonly [RiskId, RegExp])[] = [
  [
    'destructive_rm',
    // An option is read up to its first r or f, so that there is one way to read many of them.
    /(?:^|[;&|]\s*|sudo\s+)rm\s+(?:-[^\srf]*[rf]\S*\s+)+(?:\/(?:$|\s|\*|etc|var|usr|bin|sbin|lib|boot|root|home|opt|srv)\b|~|\$HOME)/i,
  ],
  [
    'disk_wipe',
    /(?:^|[;&|]\s*|sudo\s+)(?:mkfs(?:\.[a-z0-9]+)?|wipefs|shred)\b|\bdd\b[^\n]*\bof=\/dev\//i,
  ],
  [
    'host_power',
    /(?:^|[;&|]\s*|sudo\s+)(?:reboot|shutdown|poweroff|halt|init\s+[06]|systemctl\s+(?:reboot|poweroff|halt))\b/i,
  ],
  [
    'firewall_reset',
    /(?:iptables|ip6tables)\s+[^\n]*(?:-F|--flush|-X)|ufw\s+disable|nft\s+flush\s+ruleset/i,
  ],
  ['ssh_lockout', /\/etc\/ssh\/|authorized_keys|\b(?:passwd|usermod|visudo|chpasswd)\b/i],
  [
    'remote_pipe_shell',
    /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|python3?)\b|base64\s+(?:-d|--decode)\s*\|\s*(?:sudo\s+)?(?:sh|bash)/i,
  ],
]
const SIGN_IN_FILES = TEXT_RULES.find(([id]) => id === 'ssh_lockout')![1]

/** Words of the shell's own grammar that a command may follow. */
const KEYWORDS = new Set('! if then elif else while until do time { }'.split(' '))
/** Words that open and close a block, whose steps share what is piped into and out of it. */
const OPENS = new Set('{ if while until for case select'.split(' '))
const CLOSES = new Set('} fi done esac'.split(' '))
/** Commands that run the one named after their own options. */
const WRAPPERS = new Set(
  (
    'sudo doas su runuser env nohup nice ionice chrt taskset time timeout command builtin exec ' +
    'stdbuf setsid xargs parallel busybox toybox chroot nsenter unshare systemd-run flock watch ' +
    'strace caffeinate noglob nocorrect eval trap ssh'
  ).split(' '),
)
/** Values a wrapper's options and arguments may take before the command it runs. */
const WRAPPER_VALUES = 3
const SHELLS = new Set('sh bash zsh dash ash ksh mksh fish csh tcsh'.split(' '))
const INTERPRETER = /^(?:python|perl|ruby|node|php)[\d.]*$/
/** Commands that run what they are given to read. */
const RUNS_INPUT = new Set([...SHELLS, '.', 'source'])
const RUNS_IN_GROUP =
  /(?:^|[\s;&|(/])(?:(?:ba|z|da|a|k|mk|fi|c|tc)?sh|source|\.|python[\d.]*|perl|ruby|node|php)(?=$|[\s;&|)<])/
const FETCHES = /\b(?:curl|wget)\b|\bbase64\s+(?:-[a-z]*d|--d)/i
const DELETES = new Set(['rm', 'grm', 'srm'])
/** Tools whose own `rm` deletes something of theirs. */
const OWN_RM = new Set(
  (
    'docker podman nerdctl compose container volume network image git hg svn npm pnpm yarn s3 ' +
    'kubectl'
  ).split(' '),
)

/** Folders of the system itself, at any depth. */
const SYSTEM = new Set(
  'etc usr bin sbin lib lib32 lib64 libx32 boot dev proc sys run nix system library'.split(' '),
)
/** Folders that hold the data of the system, its services and its users. */
const SHARED = new Set('var root home opt srv snap users applications volumes'.split(' '))

/** Folders of projects and services, where files of a given name are cleared as a matter of course. */
const CLEARED = /^\/+(?:srv|opt|var\/(?:www|log|cache|tmp))\/+[^./*?[{$`][^*?[{$`]*$/

/** An expansion or a pattern, whose result the text does not show. */
const EXPANDS = /[$`*?[{]/
/** Whether what a word stands for is not in the text; `[` is a command of its own. */
const expands = (word: string): boolean => EXPANDS.test(word) && !/^\[\[?$/.test(word)
/** A name that a pattern alone makes, such as `*` or `.*`: everything in its folder. */
const everything = (name: string): boolean => {
  const bare = name.replace(/\[[^\]]*\]/g, '*')
  return /[*?]/.test(bare) && /^[*?.{},]+$/.test(bare)
}

/** Tests and options of `find` that leave what it prints the plain paths it found. */
const FIND_PLAIN =
  /^-(?:i?name|i?path|i?regex|type|size|empty|[acm](?:time|min)|newer|user|group|perm|(?:min|max)depth|depth|xdev|mount|prune|not|a|o|and|or|print0)$/

/** `$((` before what is no sum, which some shells run as a command. */
const NOT_ARITHMETIC = /\$\(\([^)]{0,200}?(?:[;\n"'\\]|\(\s*\)|[A-Za-z_]\s+[\w/~{(-][\w/~]|<\()/
const NO_VARIABLES = new CommandVariables('', [])

const MAX_DEPTH = 8
const MAX_FOLDERS = 8
const MAX_NAMES = 64

/** A folder: from the root, from the user's home, or from one the text does not tell. */
interface Place {
  from: '/' | '~' | '?'
  names: readonly string[]
  /** `..` led out of the home, or out of the folder the text does not tell. */
  left?: boolean
}

function walk(start: Place, path: string): Place {
  const names = [...start.names]
  let left = start.left
  for (const name of path.split('/')) {
    if (name === '' || name === '.') continue
    if (name !== '..') names.push(name)
    else if (names.pop() === undefined && start.from !== '/') left = true
  }
  // macOS keeps /etc, /var and /tmp in /private.
  if (start.from === '/' && names.length > 1 && names[0]!.toLowerCase() === 'private') names.shift()
  return { from: start.from, names, ...(left ? { left } : {}) }
}

/** The folder a path starts from when it names one itself. */
function resolveNamed(path: string): Place | null {
  if (path.startsWith('/')) return walk({ from: '/', names: [] }, path)
  const home = /^(?:~[^/]*|\$HOME\b|\$\{HOME[^}]*\})/i.exec(path)
  return home ? walk({ from: '~', names: [] }, path.slice(home[0].length)) : null
}

const inside = (names: readonly string[], folders: ReadonlySet<string>): boolean =>
  names.length > 0 && folders.has(names[0]!.toLowerCase())

/** Whether deleting a place named in full deletes a system or personal folder, or part of one. */
const protectedPlace = ({ from, names }: Place): boolean =>
  from === '~' ||
  names.length === 0 ||
  names[0]!.toLowerCase() === 'private' ||
  EXPANDS.test(names[0]!) ||
  inside(names, SYSTEM) ||
  inside(names, SHARED)

/**
 * The same for a path relative to `folder`. One plainly named inside a folder of the user's or of
 * a service is ordinary work; the folder itself, or everything in it, is not.
 */
function protectedFrom(folder: Place, path: string): boolean {
  const { from, names, left } = walk(folder, path)
  const around = names.every((name, i) => name === folder.names[i])
  const all =
    around ||
    (names.length > folder.names.length &&
      names.slice(folder.names.length).every(everything) &&
      folder.names.every((name, i) => name === names[i]))
  if (from === '?') return !left && all
  if (from === '~') return left === true || (all && names.every(everything))
  if (names.length === 0 || EXPANDS.test(names[0]!) || inside(names, SYSTEM)) return true
  if (!inside(names, SHARED)) return false
  return all || names.length === 1 || (names.length === 2 && names[0]!.toLowerCase() !== 'root')
}

const baseName = (word: string): string => word.slice(word.lastIndexOf('/') + 1).toLowerCase()

/**
 * Where in its words a clause may name the command it runs: the first one past assignments and
 * keywords, and past a wrapper the next few, since its options may take values.
 */
function commandsIn(words: readonly string[]): number[] {
  const found: number[] = []
  let left = 1
  for (let i = 0; i < words.length && left > 0; i++) {
    const word = words[i]!
    if (ENV_ASSIGN.test(word) || (found.length === 0 && KEYWORDS.has(word))) continue
    if (found.length > 0 && word.startsWith('-')) continue
    found.push(i)
    left = WRAPPERS.has(baseName(word)) ? WRAPPER_VALUES : left - 1
  }
  return found
}

/**
 * How surely a text is run: it is the command, or handed to a shell; it is given to something that
 * may run it; or it is only a text, which is searched for deletions alone.
 */
type Certainty = 'sure' | 'likely' | 'text'

class Reading {
  readonly found = new Set<RiskId>()
  unclear = false
  /** The folders a clause may run in. */
  private folders: Place[]
  /** Where it still runs if the last `cd` failed. */
  private fallback: Place[] = []
  private variables = NO_VARIABLES

  constructor(cwd: string | undefined) {
    const home: Place = { from: '~', names: [] }
    this.folders = [cwd ? (resolveNamed(cwd) ?? this.from(home, cwd)) : home]
  }

  private from(folder: Place, path: string): Place {
    const to = walk(folder, path)
    return /^[$`]/.test(path) || to.names.length > MAX_NAMES ? { from: '?', names: [] } : to
  }

  read(
    text: string,
    certainty: Certainty,
    depth = 0,
    inherited?: ReadonlyMap<string, string[]>,
  ): void {
    if (depth > MAX_DEPTH) {
      this.unclear = true
      return
    }
    // Joined and spaced as the shell does before it splits words.
    const plain = text
      .replace(/\\\r?\n/g, '')
      .replace(/\$(?:IFS\b|\{IFS[^}]*\})/g, ' ')
      .replace(/(^|\s)\{(?=[^\s{}]*\})/g, '$1\\{')
    const grouped = parseShellCommand(plain, 'posix', { groups: true })
    const { unparseable } = grouped
    // What stops the reading of groups may still have steps that read on their own.
    const { clauses, substitutions, hasHiddenExpansion, functions } = unparseable
      ? parseShellCommand(plain)
      : grouped
    if (
      certainty === 'sure' &&
      (unparseable ||
        (hasHiddenExpansion && substitutions.length === 0) ||
        NOT_ARITHMETIC.test(plain))
    ) {
      this.unclear = true
    }
    const names = clauses.map(({ words }) => {
      const at = commandsIn(words)
      return { at, names: at.map((i) => baseName(words[i]!)) }
    })
    const runsText = (clause: ParsedClause, own: readonly string[]): boolean =>
      own.some((name) => RUNS_INPUT.has(name) || INTERPRETER.test(name)) ||
      RUNS_IN_GROUP.test(clause.group ?? '')
    const shells = names.some(
      ({ names: own }, i) =>
        own.some((name) => SHELLS.has(name)) || RUNS_IN_GROUP.test(clauses[i]!.group ?? ''),
    )
    this.pipes(clauses, names, runsText)
    if (functions !== undefined) this.defined(functions, plain)
    // Where a substitution runs is wherever the command has been.
    let been = this.folders
    let last = been
    // A subshell has what is set around it. Another shell, or a substitution, may not.
    const outer = this.variables
    this.variables =
      (depth === 0 || inherited !== undefined) && !unparseable
        ? new CommandVariables(plain, clauses, inherited)
        : NO_VARIABLES
    clauses.forEach((clause, i) => {
      this.variables.at(i)
      const { at, names: named } = names[i]!
      this.clause(clause, at, named, certainty, clauses[i - 1])
      this.nested(plain, clause, named, shells, depth)
      if (clause.group !== undefined) {
        // A subshell starts where the command is, and leaves it there.
        const { folders, fallback } = this
        this.read(clause.group, certainty, depth + 1, this.variables.now())
        this.folders = folders
        this.fallback = fallback
      }
      if (this.folders !== last && been.length <= MAX_FOLDERS) {
        been = [...new Set([...been, ...this.folders])]
      }
      last = this.folders
    })
    this.variables = NO_VARIABLES
    const after = this.folders
    for (const inner of substitutions) {
      this.folders = been.slice(0, MAX_FOLDERS)
      this.read(inner, certainty, depth + 1)
    }
    if (been.length > MAX_FOLDERS && substitutions.length > 0) this.unclear = true
    this.folders = after
    const run = clauses.some((clause, i) => runsText(clause, names[i]!.names))
    if (run && substitutions.some((inner) => FETCHES.test(inner))) {
      this.found.add('remote_pipe_shell')
    }
    this.variables = outer
  }

  /** Whether something fetched is piped to what runs it, through a block or a subshell as well. */
  private pipes(
    clauses: readonly ParsedClause[],
    names: readonly { names: string[] }[],
    runsText: (clause: ParsedClause, own: readonly string[]) => boolean,
  ): void {
    const blocks: { given: boolean; gives: boolean }[] = []
    let fetched = false
    clauses.forEach((clause, i) => {
      const own = names[i]!.names
      if (!clause.pipedFromPrev) fetched = blocks.some((block) => block.given)
      for (const word of clause.words) {
        if (OPENS.has(word)) blocks.push({ given: fetched, gives: false })
        else if (!KEYWORDS.has(word)) break
      }
      if (fetched && runsText(clause, own)) this.found.add('remote_pipe_shell')
      if (fetches(own, clause.words) || FETCHES.test(clause.group ?? '')) fetched = true
      if (fetched) for (const block of blocks) block.gives = true
      if (CLOSES.has(clause.words[0] ?? '')) fetched = blocks.pop()?.gives ?? fetched
    })
  }

  /** A function may stand for any command, and moves or feeds the ones after it. */
  private defined(functions: readonly string[], text: string): void {
    const moves = /\b(?:cd|pushd|popd|xargs)\b/.test(text)
    const pipesFetched = FETCHES.test(text) && RUNS_IN_GROUP.test(text)
    if (moves || pipesFetched || functions.some((name) => !/^[A-Za-z_]\w*$/.test(name))) {
      this.unclear = true
    }
  }

  private clause(
    clause: ParsedClause,
    at: number[],
    names: string[],
    certainty: Certainty,
    previous: ParsedClause | undefined,
  ): void {
    const { words } = clause
    this.settleFolders(clause, names[0])
    // What the first command is, or the one a wrapper runs, must be readable.
    const lead = names.findIndex((name) => !WRAPPERS.has(name))
    if (certainty === 'sure' && lead >= 0 && expands(names[lead]!)) this.unclear = true

    this.deletion(words, at, names, clause.pipedFromPrev ? previous?.words : undefined)
    if (certainty === 'text') return
    names.forEach((name, i) => {
      const risk = commandRisk(name, words.slice(at[i]! + 1))
      if (risk) this.found.add(risk)
    })
    if (SIGN_IN_FILES.test([...words, ...clause.writeRedirects].join(' '))) {
      this.found.add('ssh_lockout')
    }
    if (names[0] === 'cd' || names[0] === 'pushd' || names[0] === 'popd') {
      this.enter(names[0], words.slice(at[0]! + 1))
    }
  }

  /** What a clause of `text` hands to another shell, or that would be a command if something ran it. */
  private nested(
    text: string,
    clause: ParsedClause,
    names: string[],
    shells: boolean,
    depth: number,
  ): void {
    const likely = shells || names.some((name) => WRAPPERS.has(name)) ? 'likely' : 'text'
    const shell = names.some((name) => SHELLS.has(name) || name === 'su' || name === 'runuser')
    const code = shell ? clause.words.findIndex((word) => /^-[a-z]*c$/i.test(word)) + 1 : 0
    clause.words.forEach((word, i) => {
      if (code > 0 && i === code) this.read(word, 'sure', depth + 1)
      else if (names[0] === 'eval' && i > 0) this.read(word, 'sure', depth + 1)
      else if (/\s/.test(word) && word !== text) {
        this.read(word.replace(ENV_ASSIGN, ''), likely, depth + 1)
      }
    })
    for (const given of clause.readRedirects) {
      if (/\s/.test(given)) this.read(given, likely, depth + 1)
    }
    if (shells && clause.heredocBody !== null) this.read(clause.heredocBody, 'sure', depth + 1)
  }

  /** Whether the clause deletes, recursively or by force, something it must not without asking. */
  private deletion(
    words: readonly string[],
    at: number[],
    names: string[],
    feeding: readonly string[] | undefined,
  ): void {
    const searches = words.findIndex((word, i) => at.includes(i) && baseName(word) === 'find')
    if (searches >= 0) {
      const search = words.slice(searches + 1).flatMap((word) => this.variables.fill(word))
      if (search.includes('-delete') && this.protectsSearch(search)) {
        this.found.add('destructive_rm')
      }
    }
    const bases = words.map(baseName)
    let index = bases.findIndex((name) => DELETES.has(name))
    const known = index >= 0
    if (!known) index = bases.findIndex(expands)
    if (index < 0) return
    const found = words.findIndex((word, i) => i < index && baseName(word) === 'find')
    // Another command's own `rm`, such as Docker's, or a word that could stand for one.
    const own =
      known &&
      (at.includes(index) || found >= 0) &&
      !(OWN_RM.has(bases[index - 1] ?? '') && !words[index - 2]?.startsWith('-'))

    const args = words.slice(index + 1).flatMap((arg) => this.variables.fill(arg))
    const forced = args.some((arg) =>
      known
        ? /^(?:-[^-]*[rf]|--[rf])/i.test(arg)
        : /^(?:-[rfvidpxw]*[rf][rfvidpxw]*|--(?:rec|for)[a-z]*)$/i.test(arg),
    )
    // A variable may hold the options, which matters for a folder that the text does name.
    const maybe = own && args.some((arg) => /^(?:\$\w+|\$\{\w+\}|\$\(.*|`.*|\{.+)$/s.test(arg))
    if (!forced && !maybe) return
    const targets = args.filter((arg) => !/^-[^/]*$/.test(arg) && arg !== '+' && arg !== ';')
    if (found >= 0 && targets.includes('{}')) {
      const rest = words.slice(found + 1).flatMap((word) => this.variables.fill(word))
      const others = targets.filter((arg) => arg !== '{}')
      if (others.some((path) => this.protects(path, true)) || this.protectsSearch(rest)) {
        this.found.add('destructive_rm')
      }
      return
    }
    const fed = own && forced && names.some((name) => name === 'xargs' || name === 'parallel')
    if (fed && targets.length === 0 && feeding && this.feedsPlainly(feeding, words)) return
    if (fed || targets.some((path) => this.protects(path, own && forced)))
      this.found.add('destructive_rm')
  }

  /** Whether `xargs` is given, whole, the paths `find` found in folders that need no asking. */
  private feedsPlainly(from: readonly string[], to: readonly string[]): boolean {
    return (
      from[0] === 'find' &&
      from.includes('-print0') &&
      plainXargs(to) &&
      from.every((word) => !word.startsWith('-') || FIND_PLAIN.test(word)) &&
      !this.protectsSearch(from.slice(1).flatMap((word) => this.variables.fill(word)))
    )
  }

  /** Whether what `find` finds, given the words after its name, must not be deleted unasked. */
  private protectsSearch(args: readonly string[]): boolean {
    if (args.includes('-files0-from')) return true
    // Without a name to look for, it finds all there is, the folder itself included.
    const all = !findsByName(args)
    return searched(args).some((path) => {
      if (all) return this.protectsFound(path) || this.protects(path, true)
      return !(CLEARED.test(path) && !path.includes('..')) && this.protectsFound(path)
    })
  }

  /** Whether what lies in a folder that is searched must not be deleted without asking. */
  private protectsFound(path: string): boolean {
    const named = resolveNamed(path)
    if (named) return protectedPlace(named)
    if (/^[$`{]/.test(path)) return true
    return this.folders.some((folder) => {
      const { from, names, left } = walk(folder, path)
      if (from !== '/') return from === '?' || left === true
      if (names.length === 0 || EXPANDS.test(names[0]!) || inside(names, SYSTEM)) return true
      return inside(names, SHARED) && (names.length === 1 || names[0]!.toLowerCase() === 'root')
    })
  }

  private protects(path: string, own: boolean): boolean {
    const named = resolveNamed(path)
    if (named) return protectedPlace(named)
    if (!own) return false
    // What a variable or a substitution at its start stands for is not in the text.
    const inHere = /^(?:\$PWD\b|\$\{PWD\})\/?/.exec(path)
    if (!inHere && /^(?:[$`]|\{.*[/~$`])/.test(path)) return true
    const relative = inHere ? path.slice(inHere[0].length) : path
    return this.folders.some((folder) => protectedFrom(folder, relative))
  }

  private enter(name: string, args: readonly string[]): void {
    const path = args.find((arg) => !/^-./.test(arg))
    this.fallback = this.folders
    if (name === 'popd' || path === '-' || (name === 'pushd' && path === undefined)) {
      this.folders = [{ from: '?', names: [] }]
      return
    }
    this.folders = this.variables.fill(path ?? '~').flatMap((to) => {
      const named = resolveNamed(to)
      return named ? [named] : this.fallback.map((folder) => this.from(folder, to))
    })
    if (this.folders.length > MAX_FOLDERS) {
      this.folders.length = MAX_FOLDERS
      this.unclear = true
    }
  }

  /** After a `cd` that may have failed, what follows also runs where it was. */
  private settleFolders({ operator }: ParsedClause, name: string | undefined): void {
    if (this.fallback.length === 0 || operator === '&&' || operator === '|') return
    if (operator !== '||' || (name !== 'exit' && name !== 'return')) {
      const known = new Set(this.folders.map((folder) => JSON.stringify(folder)))
      const more = this.fallback.filter((folder) => !known.has(JSON.stringify(folder)))
      this.folders = [...this.folders, ...more]
      if (this.folders.length > MAX_FOLDERS) {
        this.folders.length = MAX_FOLDERS
        this.unclear = true
      }
    }
    this.fallback = []
  }
}

/** Whether a clause gives `rm` whole paths that end in a null, and nothing else. */
function plainXargs(words: readonly string[]): boolean {
  const end = words.indexOf('rm')
  const options = words.slice(1, end)
  return (
    words[0] === 'xargs' &&
    end > 0 &&
    options.some((word) => /^(?:-r?0r?|--null)$/.test(word)) &&
    options.every((word) => /^(?:-r?0r?|--null|-r|--no-run-if-empty|-[nP]\d+)$/.test(word))
  )
}

/** The folders `find` searches, given the words after its name. */
function searched(args: readonly string[]): readonly string[] {
  const start = args.findIndex((word) => !/^-[HLP]$/.test(word))
  const rest = start < 0 ? [] : args.slice(start)
  const end = rest.findIndex((word) => /^[-(!]/.test(word))
  const folders = end < 0 ? rest : rest.slice(0, end)
  return folders.length > 0 ? folders : ['.']
}

/** Whether `find` acts only on what has a name it is given. */
function findsByName(args: readonly string[]): boolean {
  const act = args.findIndex((word) => /^-(?:exec|ok|print0|delete)/.test(word))
  const tests = act < 0 ? args : args.slice(0, act)
  if (tests.includes('!') || tests.includes('-not')) return false
  let named = false
  for (const [i, word] of tests.entries()) {
    if (word === '-empty') named = true
    else if (word === '-o' || word === '-or' || word === ',') {
      if (!named) return false
      named = false
    } else if (/^-i?(?:name|path)$/.test(word)) {
      const name = tests[i + 1] ?? ''
      named ||= !/[$`]/.test(name) && /[\p{L}\d]/u.test(name.replace(/\[[^\]]*\]/g, ''))
    }
  }
  return named
}

const fetches = (names: readonly string[], words: readonly string[]): boolean =>
  names.some(
    (name) =>
      name === 'curl' ||
      name === 'wget' ||
      (name === 'base64' && words.some((word) => /^(?:-[a-z]*d|--d)/i.test(word))),
  )

/** The other risks a command's name and arguments tell. */
function commandRisk(name: string, args: readonly string[]): RiskId | null {
  if (/^(?:mkfs(?:\..+)?|wipefs|shred)$/.test(name)) return 'disk_wipe'
  if (name === 'dd') return args.some((arg) => /^of=\/+dev\//i.test(arg)) ? 'disk_wipe' : null
  if (/^(?:reboot|shutdown|poweroff|halt)$/.test(name)) return 'host_power'
  if (name === 'init' || name === 'telinit') {
    return args.some((arg) => arg === '0' || arg === '6') ? 'host_power' : null
  }
  if (name === 'systemctl') {
    if (args.some((arg) => /^(?:reboot|poweroff|halt|kexec)$/i.test(arg))) return 'host_power'
  }
  if (/^ip6?tables(?:-legacy|-nft)?$/.test(name)) {
    return args.some((arg) => /^(?:-[FX]|--flush|--delete-chain)/.test(arg))
      ? 'firewall_reset'
      : null
  }
  if (name === 'ufw') {
    return args.some((arg) => /^(?:disable|reset)$/i.test(arg)) ? 'firewall_reset' : null
  }
  if (name === 'nft') return /flush\s+ruleset/i.test(args.join(' ')) ? 'firewall_reset' : null
  if (stopsFirewall(name, args)) return 'firewall_reset'
  return null
}

const FIREWALLS =
  /^(?:firewalld|ufw|nftables|ip6?tables|netfilter-persistent|shorewall6?|ferm|csf|lfd|apf)(?:\.service)?$/i

/** Whether a command stops the service of a firewall, or keeps it from starting. */
function stopsFirewall(name: string, args: readonly string[]): boolean {
  const service = [name, ...args].some((arg) => FIREWALLS.test(baseName(arg)) || expands(arg))
  const does = (words: RegExp): boolean => args.some((arg) => words.test(arg))
  if (name === 'systemctl') return service && does(/^(?:stop|disable|mask|kill)$/i)
  if (name === 'service' || name === 'rc-service') return service && does(/^stop$/i)
  if (name === 'chkconfig') return service && does(/^(?:off|--del)$/i)
  if (name === 'rc-update') return service && does(/^del(?:ete)?$/i)
  if (name === 'update-rc.d') return service && does(/^(?:disable|remove)$/i)
  if (name === 'pfctl') return does(/^-[a-z]*[dF]/)
  if (name === 'socketfilterfw') return does(/^off$/i)
  return FIREWALLS.test(name) && does(/^stop$/i)
}

/**
 * The risks that make a command ask before it runs, even on a standard server. `cwd` is the folder
 * it was asked to run in; without one it runs in the user's home.
 */
export function detectHighRiskSshCommand(command: string, cwd?: string): HighRiskMatch[] {
  const reading = new Reading(cwd)
  try {
    reading.read(command, 'sure')
  } catch {
    // Nested deeper than can be followed.
    reading.unclear = true
  }
  const windows = windowsRisks(command, cwd)
  if (windows.onlyPowerShell) reading.unclear = false
  for (const id of windows.found) {
    if (id === 'unclear_command') reading.unclear = true
    else reading.found.add(id)
  }
  for (const [id, pattern] of TEXT_RULES) if (pattern.test(command)) reading.found.add(id)
  if (reading.unclear && reading.found.size === 0) reading.found.add('unclear_command')
  return (Object.keys(LABELS) as RiskId[])
    .filter((id) => reading.found.has(id))
    .map((id) => ({ id, label: LABELS[id] }))
}
