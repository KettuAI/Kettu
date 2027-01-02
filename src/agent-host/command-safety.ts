// Whether a shell command is one never to allow always: one that deletes, changes rights, stops
// processes or the machine, or could run a command its text does not show. Whatever this cannot
// read with confidence counts as unsafe, since a wrong "safe" persists a rule that runs such a
// command without asking, while a wrong "unsafe" only leaves the user to allow it once.

import type { ToolKind } from '@shared/thread'

/** How a command's text is quoted: as in a POSIX shell, or as in PowerShell, where `\` is literal. */
export type Shell = 'posix' | 'powershell'

/** Characters that expand, group, redirect or glob, and so could hide what runs. */
const SYNTAX = new Set([...'$`(){}<>!*?[]'])

/**
 * A command line's steps, split on `&&`, `||`, `;` and `|`, as words with their quotes removed.
 * Null for anything else: expansions, subshells, groups, redirections, globs, background jobs,
 * comments, line breaks, unterminated quotes and empty steps.
 */
export function commandSteps(command: string, shell: Shell = 'posix'): string[][] | null {
  const steps: string[][] = []
  let words: string[] = []
  let word: string | null = null
  const endWord = (): void => {
    if (word !== null) words.push(word)
    word = null
  }
  const endStep = (): boolean => {
    endWord()
    if (words.length === 0) return false
    steps.push(words)
    words = []
    return true
  }
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!
    const next = command[i + 1]
    if (c === ' ' || c === '\t') {
      endWord()
    } else if (c === "'") {
      const close = command.indexOf("'", i + 1)
      if (close === -1) return null
      word = (word ?? '') + command.slice(i + 1, close)
      i = close
    } else if (c === '"') {
      let text = ''
      let j = i + 1
      for (; j < command.length && command[j] !== '"'; j++) {
        const d = command[j]!
        const escaped = command[j + 1]
        if (d === '\\' && shell === 'posix' && escaped !== undefined && '$`"\\'.includes(escaped)) {
          text += escaped
          j++
        } else if (d === '$' || d === '`' || d === '!' || d < ' ') {
          return null
        } else {
          text += d
        }
      }
      if (j >= command.length) return null
      word = (word ?? '') + text
      i = j
    } else if (c === '\\' && shell === 'posix') {
      if (next === undefined || next < ' ') return null
      word = (word ?? '') + next
      i++
    } else if (c === '&' || c === '|' || c === ';') {
      if (c === '&') {
        if (next !== '&') return null
        i++
      } else if (c === '|') {
        if (next === '&') return null
        if (next === '|') i++
      } else if (next === ';') {
        return null
      }
      if (!endStep()) return null
    } else if (c < ' ' || c === '\x7f' || SYNTAX.has(c) || (c === '#' && word === null)) {
      return null
    } else {
      word = (word ?? '') + c
    }
  }
  return endStep() ? steps : null
}

/** Whether running `command` as written could delete, change rights, stop or run what it hides. */
export function unsafeCommand(command: string, shell: Shell = 'posix'): boolean {
  return unsafeLine(command, false, shell)
}

/**
 * Whether a permission request earns the Risky label: a deletion, or a command that is unsafe or
 * has no text to judge. Every other kind of call, edits included, does not.
 */
export function riskyRequest(
  toolKind: ToolKind,
  command: string | undefined,
  shell: Shell = 'posix',
): boolean {
  if (toolKind === 'delete') return true
  return toolKind === 'execute' && (command === undefined || unsafeCommand(command, shell))
}

/** The same for a rule that allows `command` and anything after it, such as `pnpm dev:*`. */
export function unsafeCommandPrefix(command: string, shell: Shell = 'posix'): boolean {
  return unsafeLine(command, true, shell)
}

/**
 * The same for a rule the agent keeps and applies itself, where nothing asks again when the words
 * after it write a file: `git diff` is left out too, since `--output` may follow it.
 */
export function unsafeKeptPrefix(command: string, shell: Shell = 'posix'): boolean {
  return (
    unsafeCommandPrefix(command, shell) || (commandSteps(command, shell) ?? []).some(stepMayWrite)
  )
}

/** A word as a program receives it, with nothing a shell would read differently. */
const PLAIN_WORD = /^[^\s\p{Cc}'"`$\\;&|<>(){}!*?[\]#]+$/u

/** The same for the first words of a command and anything after them, as an exec policy rule. */
export function unsafeArgvPrefix(words: readonly string[]): boolean {
  return (
    words.length === 0 ||
    !words.every((word) => PLAIN_WORD.test(word)) ||
    unsafeStep(words, true) ||
    stepMayWrite(words)
  )
}

function unsafeLine(command: string, open: boolean, shell: Shell): boolean {
  const steps = commandSteps(command, shell)
  return (
    steps === null || steps.some((words, i) => unsafeStep(words, open && i === steps.length - 1))
  )
}

const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/

// Variables that only pass a value on; others, such as PATH, HOME, LD_PRELOAD, GIT_* or
// NODE_OPTIONS, can make the command load or run something else.
const PLAIN_VARIABLE =
  /^(?:CI|NODE_ENV|DEBUG|PORT|HOST|TZ|LANG|LANGUAGE|LC_[A-Z]+|TERM|COLUMNS|LINES|FORCE_COLOR|NO_COLOR|CLICOLOR(?:_FORCE)?|VERBOSE|LOG_LEVEL|RUST_LOG|RUST_BACKTRACE|PYTHONUNBUFFERED|PYTHONDONTWRITEBYTECODE|NODE_NO_WARNINGS|GOOS|GOARCH|CGO_ENABLED|(?:VITE|NEXT_PUBLIC|REACT_APP|PUBLIC)_[A-Z0-9_]+)$/

/**
 * Whether one step is unsafe, past its variable assignments. `open` when words may follow, which
 * makes a step unsafe whenever what follows could still choose what runs.
 */
function unsafeStep(words: readonly string[], open: boolean): boolean {
  let i = 0
  for (; i < words.length; i++) {
    const name = ASSIGNMENT.exec(words[i]!)?.[1]
    if (name === undefined) break
    if (!PLAIN_VARIABLE.test(name)) return true
  }
  return i === words.length ? open : unsafeArgs(words.slice(i), open)
}

const DESTRUCTIVE = new Set([
  'rm',
  'rmdir',
  'unlink',
  'shred',
  'srm',
  'dd',
  'mkfs',
  'newfs',
  'format',
  'truncate',
  'wipefs',
  'fdisk',
  'sfdisk',
  'parted',
  'diskutil',
  'diskpart',
  'rimraf',
  'trash',
  'del',
  'erase',
  'rd',
  'remove-item',
  'ri',
  'remove-itemproperty',
  'rp',
  'clear-content',
  'clc',
  'clear-item',
  'cli',
  'format-volume',
  'clear-disk',
  'remove-partition',
  'sudo',
  'su',
  'doas',
  'gsudo',
  'run0',
  'pkexec',
  'runas',
  'chmod',
  'chown',
  'chgrp',
  'chattr',
  'chflags',
  'setfacl',
  'icacls',
  'takeown',
  'kill',
  'killall',
  'pkill',
  'taskkill',
  'stop-process',
  'spps',
  'shutdown',
  'reboot',
  'halt',
  'poweroff',
  'stop-computer',
  'restart-computer',
])

/** Commands that run another one this cannot judge, or change how later ones resolve. */
const OPAQUE = new Set([
  'eval',
  'exec',
  'source',
  '.',
  'busybox',
  'toybox',
  'watch',
  'ssh',
  'chroot',
  'nsenter',
  'unshare',
  'setsid',
  'stdbuf',
  'ionice',
  'chrt',
  'taskset',
  'caffeinate',
  'arch',
  'script',
  'flock',
  'cpio',
  'parallel',
  'strace',
  'ltrace',
  'dtruss',
  'gdb',
  'lldb',
  'valgrind',
  'firejail',
  'systemd-run',
  'trap',
  'alias',
  'unalias',
  'hash',
  'enable',
  'export',
  'declare',
  'typeset',
  'readonly',
  'local',
  'set',
  'shopt',
  'setopt',
  'unsetopt',
  'autoload',
  'zmodload',
  'emulate',
  'cmd',
  'call',
  'start',
  'start-process',
  'saps',
  'invoke-expression',
  'iex',
  'invoke-command',
  'icm',
  'invoke-item',
  'ii',
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'do',
  'done',
  'while',
  'until',
  'for',
  'foreach',
  'repeat',
  'case',
  'esac',
  'select',
  'function',
  'coproc',
  'in',
  'end',
])

const SHELLS = new Set([
  'sh',
  'bash',
  'zsh',
  'fish',
  'dash',
  'ksh',
  'mksh',
  'csh',
  'tcsh',
  'ash',
  'yash',
  'nu',
  'xonsh',
  'elvish',
  'pwsh',
  'powershell',
])
const SCRIPTS = new Set([
  'node',
  'nodejs',
  'py',
  'perl',
  'ruby',
  'php',
  'lua',
  'luajit',
  'osascript',
  'rscript',
  'tclsh',
  'julia',
])
const PYTHON = /^(?:python|pypy)[\d.]*$/

const WRAPPERS = new Set([
  'env',
  'command',
  'builtin',
  'nohup',
  'nice',
  'time',
  'timeout',
  'xargs',
  'noglob',
  'nocorrect',
])

/** Package managers, the subcommands that run any program, and whether they run a binary too. */
const PACKAGE_MANAGERS = new Map<string, { runners: string[][]; bins: boolean }>([
  ['npm', { runners: [['exec'], ['x'], ['explore']], bins: false }],
  ['pnpm', { runners: [['exec'], ['dlx']], bins: true }],
  ['yarn', { runners: [['exec'], ['dlx']], bins: true }],
  ['uv', { runners: [['run'], ['tool', 'run']], bins: false }],
  ['pipx', { runners: [['run']], bins: false }],
  ['poetry', { runners: [['run']], bins: false }],
])
/** Their own subcommands that share a name with a command judged here. */
const OWN_SUBCOMMANDS = new Set(['start', 'set', 'rm', 'unlink'])
const RUNNERS = new Set(['npx', 'pnpx', 'bunx', 'uvx', 'bun', 'deno'])
const RUNNER_FLAGS = new Set(['--', '-y', '--yes', '-q', '--quiet', '--silent'])
const VERSION_FLAGS = new Set(['--version', '-v', '-V', '--help', '-h'])

const FIND_ACTIONS = new Set([
  '-delete',
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-fprint',
  '-fprint0',
  '-fprintf',
  '-fls',
])

/**
 * Python modules allowed under `python -m <module>` because they do not run arbitrary
 * user-supplied inline code or mutate packages/servers on their own.
 */
export const SAFE_PYTHON_MODULES = new Set([
  'pytest',
  'unittest',
  'json.tool',
  'mypy',
  'ruff',
  'flake8',
  'py_compile',
])

export interface SedScriptInspection {
  readonly unsafe: boolean
  readonly readFiles: readonly string[]
}

/**
 * Scans a sed script for command execution (`e`, `s///e`), file writes (`w`, `W`, `s///w`),
 * file reads (`r`, `R`), and malformed/unknown constructs. Fails closed (`unsafe: true`) on
 * anything it cannot parse with confidence.
 */
export function inspectSedScript(script: string): SedScriptInspection {
  const readFiles: string[] = []
  let i = 0
  const n = script.length

  const skipSpaces = (): void => {
    while (i < n && (script[i] === ' ' || script[i] === '\t')) i++
  }

  const scanRegex = (delim: string): boolean => {
    let inBracket = false
    let bracketStart = -1
    while (i < n) {
      const ch = script[i]!
      if (ch === '\n') return false
      if (inBracket) {
        if (ch === '\\' && i + 1 < n) {
          i += 2
          continue
        }
        if (ch === '[' && i + 1 < n && ':='.includes(script[i + 1]!)) {
          const marker = script[i + 1]!
          const close = script.indexOf(`${marker}]`, i + 2)
          if (close === -1) return false
          i = close + 2
          continue
        }
        if (ch === '[' && i + 1 < n && script[i + 1] === '.') {
          const close = script.indexOf('.]', i + 2)
          if (close === -1) return false
          i = close + 2
          continue
        }
        if (ch === ']' && i > bracketStart) {
          inBracket = false
        }
        i++
        continue
      }
      if (ch === '\\') {
        if (i + 1 >= n) return false
        i += 2
        continue
      }
      if (ch === '[') {
        inBracket = true
        i++
        if (i < n && script[i] === '^') i++
        bracketStart = i
        if (i < n && script[i] === ']') i++
        continue
      }
      if (ch === delim) {
        i++
        return true
      }
      i++
    }
    return false
  }

  const scanAddress = (): boolean | 'error' => {
    skipSpaces()
    if (i >= n) return false
    const ch = script[i]!
    if (ch >= '0' && ch <= '9') {
      while (i < n && script[i]! >= '0' && script[i]! <= '9') i++
      if (i < n && script[i] === '~') {
        i++
        const start = i
        while (i < n && script[i]! >= '0' && script[i]! <= '9') i++
        if (i === start) return 'error'
      }
      return true
    }
    if (ch === '$') {
      i++
      return true
    }
    if (ch === '+' || ch === '~') {
      i++
      const start = i
      while (i < n && script[i]! >= '0' && script[i]! <= '9') i++
      return i === start ? 'error' : true
    }
    if (ch === '/') {
      i++
      if (!scanRegex('/')) return 'error'
      while (i < n && 'IiMm'.includes(script[i]!)) i++
      return true
    }
    if (ch === '\\') {
      const delim = script[i + 1]
      if (delim === undefined || delim === '\n') return 'error'
      i += 2
      if (!scanRegex(delim)) return 'error'
      while (i < n && 'IiMm'.includes(script[i]!)) i++
      return true
    }
    return false
  }

  const skipTextBlock = (): void => {
    if (i < n && script[i] === '\\' && script[i + 1] === '\n') {
      i += 2
    }
    while (i < n) {
      const nl = script.indexOf('\n', i)
      const lineEnd = nl === -1 ? n : nl
      let backslashes = 0
      for (let k = lineEnd - 1; k >= i && script[k] === '\\'; k--) backslashes++
      i = nl === -1 ? n : nl + 1
      if (backslashes % 2 === 0) break
    }
  }

  while (i < n) {
    while (
      i < n &&
      (script[i] === ' ' ||
        script[i] === '\t' ||
        script[i] === '\r' ||
        script[i] === '\n' ||
        script[i] === ';' ||
        script[i] === '}')
    ) {
      i++
    }
    if (i >= n) break
    if (script[i] === '#') {
      const nl = script.indexOf('\n', i)
      i = nl === -1 ? n : nl + 1
      continue
    }

    const firstAddr = scanAddress()
    if (firstAddr === 'error') return { unsafe: true, readFiles }
    if (firstAddr) {
      skipSpaces()
      if (i < n && script[i] === ',') {
        i++
        const secondAddr = scanAddress()
        if (secondAddr !== true) return { unsafe: true, readFiles }
      }
    }

    for (;;) {
      skipSpaces()
      if (i < n && script[i] === '!') {
        i++
        continue
      }
      break
    }

    if (i >= n) break
    const cmd = script[i]!
    if (cmd === ';' || cmd === '\n' || cmd === '\r' || cmd === '}') {
      i++
      continue
    }
    if (cmd === '{') {
      i++
      continue
    }
    if (cmd === '#') {
      const nl = script.indexOf('\n', i)
      i = nl === -1 ? n : nl + 1
      continue
    }

    if (cmd === 'e' || cmd === 'w' || cmd === 'W') {
      return { unsafe: true, readFiles }
    }

    if (cmd === 'r' || cmd === 'R') {
      i++
      skipSpaces()
      const nl = script.indexOf('\n', i)
      const end = nl === -1 ? n : nl
      const target = script.slice(i, end).trim()
      if (target === '') return { unsafe: true, readFiles }
      readFiles.push(target)
      i = nl === -1 ? n : nl + 1
      continue
    }

    if (cmd === 's') {
      const delim = script[i + 1]
      if (delim === undefined || delim === '\n' || delim === '\\') {
        return { unsafe: true, readFiles }
      }
      i += 2
      if (!scanRegex(delim)) return { unsafe: true, readFiles }
      let closed = false
      while (i < n) {
        const ch = script[i]!
        if (ch === '\\') {
          if (i + 1 >= n) return { unsafe: true, readFiles }
          i += 2
          continue
        }
        if (ch === '\n') return { unsafe: true, readFiles }
        if (ch === delim) {
          i++
          closed = true
          break
        }
        i++
      }
      if (!closed) return { unsafe: true, readFiles }
      while (i < n) {
        const flag = script[i]!
        if (flag === ';' || flag === '\n' || flag === '\r' || flag === '}' || flag === '#') break
        if (flag === ' ' || flag === '\t') {
          i++
          continue
        }
        if (flag === 'e' || flag === 'w' || flag === 'W') {
          return { unsafe: true, readFiles }
        }
        if ('gpiImM0123456789'.includes(flag)) {
          i++
          continue
        }
        return { unsafe: true, readFiles }
      }
      continue
    }

    if (cmd === 'y') {
      const delim = script[i + 1]
      if (delim === undefined || delim === '\n' || delim === '\\') {
        return { unsafe: true, readFiles }
      }
      i += 2
      for (let part = 0; part < 2; part++) {
        let closed = false
        while (i < n) {
          const ch = script[i]!
          if (ch === '\\') {
            if (i + 1 >= n) return { unsafe: true, readFiles }
            i += 2
            continue
          }
          if (ch === '\n') return { unsafe: true, readFiles }
          if (ch === delim) {
            i++
            closed = true
            break
          }
          i++
        }
        if (!closed) return { unsafe: true, readFiles }
      }
      continue
    }

    if (cmd === 'a' || cmd === 'i' || cmd === 'c') {
      i++
      skipTextBlock()
      continue
    }

    if (cmd === ':' || cmd === 'b' || cmd === 't' || cmd === 'T') {
      i++
      while (i < n && !';\n\r}#'.includes(script[i]!)) i++
      continue
    }

    if (cmd === 'q' || cmd === 'Q' || cmd === 'l') {
      i++
      skipSpaces()
      while (i < n && script[i]! >= '0' && script[i]! <= '9') i++
      continue
    }

    if ('pPdDnNhHgGxzF='.includes(cmd)) {
      i++
      continue
    }

    return { unsafe: true, readFiles }
  }

  return { unsafe: false, readFiles }
}

const SED_SAFE_LONG_FLAGS = new Set([
  '--quiet',
  '--silent',
  '--regexp-extended',
  '--posix',
  '--separate',
  '--unbuffered',
  '--null-data',
  '--zero-terminated',
  '--sandbox',
  '--binary',
  '--help',
  '--version',
])

export interface ParsedSedArgs {
  readonly inPlace: boolean
  readonly hasFileFlag: boolean
  readonly unknownFlag: boolean
  readonly scripts: readonly string[]
  readonly files: readonly string[]
  /** Dot-prefixed arg consumed as BSD `-i <suffix>` that GNU sed would treat as a file target. */
  readonly ambiguousInPlaceArgs: readonly string[]
}

/** Parses BSD and GNU `sed` flags, scripts, and file operands conservatively. */
export function parseSedArgs(args: readonly string[]): ParsedSedArgs {
  let inPlace = false
  let hasFileFlag = false
  let unknownFlag = false
  const explicitScripts: string[] = []
  const positionals: string[] = []
  const ambiguousInPlaceArgs: string[] = []
  let endOfOptions = false

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (endOfOptions || !arg.startsWith('-') || arg === '-') {
      positionals.push(arg)
      continue
    }
    if (arg === '--') {
      endOfOptions = true
      continue
    }
    if (arg.startsWith('--')) {
      if (arg === '--in-place' || arg.startsWith('--in-place=')) {
        inPlace = true
      } else if (arg === '--file' || arg.startsWith('--file=')) {
        hasFileFlag = true
        if (arg === '--file') i++
      } else if (arg === '--expression') {
        const next = args[i + 1]
        if (next === undefined) unknownFlag = true
        else {
          explicitScripts.push(next)
          i++
        }
      } else if (arg.startsWith('--expression=')) {
        explicitScripts.push(arg.slice('--expression='.length))
      } else if (SED_SAFE_LONG_FLAGS.has(arg) || /^--line-length=\d+$/.test(arg)) {
        // Known read-only option.
      } else if (arg === '--line-length') {
        const next = args[i + 1]
        if (next === undefined || !/^\d+$/.test(next)) unknownFlag = true
        else i++
      } else {
        unknownFlag = true
      }
      continue
    }

    for (let j = 1; j < arg.length; j++) {
      const flag = arg[j]!
      if ('nrEuzsa'.includes(flag)) continue
      if (flag === 'e') {
        if (j < arg.length - 1) {
          explicitScripts.push(arg.slice(j + 1))
        } else {
          const next = args[i + 1]
          if (next === undefined) unknownFlag = true
          else {
            explicitScripts.push(next)
            i++
          }
        }
        break
      }
      if (flag === 'f') {
        hasFileFlag = true
        if (j === arg.length - 1) i++
        break
      }
      if (flag === 'i') {
        inPlace = true
        if (j === arg.length - 1) {
          const next = args[i + 1]
          const remainingAfterNext = args.length - (i + 2)
          const minNeededAfterSuffix = explicitScripts.length > 0 ? 1 : 2
          if (next === '') {
            i++
          } else if (
            next !== undefined &&
            /^\.[A-Za-z0-9_-]+$/.test(next) &&
            remainingAfterNext >= minNeededAfterSuffix
          ) {
            ambiguousInPlaceArgs.push(next)
            i++
          }
        }
        break
      }
      if (flag === 'l') {
        if (j < arg.length - 1) {
          if (!/^\d+$/.test(arg.slice(j + 1))) unknownFlag = true
          break
        }
        continue
      }
      unknownFlag = true
      break
    }
  }

  const scripts = explicitScripts.length > 0 ? explicitScripts : positionals.slice(0, 1)
  const files = explicitScripts.length > 0 ? positionals : positionals.slice(1)
  return { inPlace, hasFileFlag, unknownFlag, scripts, files, ambiguousInPlaceArgs }
}

function unsafeSed(args: readonly string[]): boolean {
  if (args.length === 1 && (args[0] === '--version' || args[0] === '--help')) return false
  const parsed = parseSedArgs(args)
  if (parsed.inPlace || parsed.hasFileFlag || parsed.unknownFlag || parsed.scripts.length === 0) {
    return true
  }
  return parsed.scripts.some((script) => inspectSedScript(script).unsafe)
}

/** A command word as the program it runs: its file name, in lower case, without `.exe`. */
function commandName(word: string): string {
  const base = word.slice(Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\')) + 1)
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat|com|ps1)$/, '')
}

function unsafeArgs(words: readonly string[], open: boolean): boolean {
  const head = commandName(words[0]!)
  const args = words.slice(1)
  if (head === '' || /^[-=]/.test(head) || /^(?:mkfs|newfs)[._]/.test(head)) return true
  if (head === 'sc' && /\.exe$/i.test(words[0]!)) return !/^(query(ex)?|qc)$/i.test(args[0] ?? '')
  if (/^(set-content|sc|out-file)$/.test(head)) return true
  if (DESTRUCTIVE.has(head) || OPAQUE.has(head)) return true
  if (SHELLS.has(head) || SCRIPTS.has(head) || PYTHON.test(head)) {
    return unsafeInterpreter(args, open, PYTHON.test(head))
  }
  if (WRAPPERS.has(head)) {
    const inner = unwrap(head, args)
    if (inner === null || inner.length === 0 || inner[0]!.startsWith('-')) return true
    // xargs adds what it reads to the command's words, where no later check sees it.
    if (open && head === 'xargs' && stepMayWrite(inner)) return true
    return unsafeStep(inner, open || head === 'xargs')
  }
  const manager = PACKAGE_MANAGERS.get(head)
  if (manager) return unsafePackageManager(manager, args, open)
  if (/^(docker|docker-compose|kubectl|terraform)$/.test(head)) return unsafeInfra(head, args, open)
  switch (head) {
    case 'git':
      return unsafeGit(args, open)
    case 'find':
      return open || args.some((arg) => FIND_ACTIONS.has(arg))
    case 'rsync':
      return open || args.some((arg) => /^--(?:del|remove-|rsh|rsync-path)|^-[A-Za-z]*e/.test(arg))
    case 'tar':
      return open || unsafeTar(args)
    case 'awk':
    case 'gawk':
    case 'mawk':
    case 'nawk':
      return open || awkWrites(args) || maskAwkArgs(args).some((a) => /[|>]/.test(a))
    case 'sed':
      return open || unsafeSed(args)
    case 'npx':
    case 'pnpx':
    case 'bunx':
    case 'uvx':
      return unsafeRunner(args, open)
    case 'bun':
      return unsafeBun(args, open)
    case 'deno':
      return unsafeDeno(args, open)
    default:
      return false
  }
}

/**
 * An interpreter is safe only running a script file named first (or an allowlisted Python module
 * via `-m`), so no option before it can take code from its words or from standard input.
 */
function unsafeInterpreter(args: readonly string[], open: boolean, python: boolean): boolean {
  if (!open && args.length === 1 && args[0] === '--version') return false
  if (python && args[0] === '-m') {
    const mod = args[1]
    return mod === undefined || !SAFE_PYTHON_MODULES.has(mod)
  }
  const first = args[0]
  return (
    first === undefined ||
    first.startsWith('-') ||
    /^[A-Za-z][\w+.-]*:|^\/(?:dev|proc)\//.test(first)
  )
}

/** The command a wrapper runs, past the options it is known to take; null for a value it lacks. */
function unwrap(head: string, args: readonly string[]): readonly string[] | null {
  if (head === 'xargs') return xargsCommand(args)
  let i = 0
  switch (head) {
    case 'env':
      for (;;) {
        const arg = args[i]
        if (arg === undefined) break
        if (['-i', '-', '--ignore-environment', '-0', '--null'].includes(arg)) i++
        else if (arg === '-u' || arg === '--unset') i += 2
        else if (/^(?:-u|--unset=)./.test(arg)) i++
        else break
      }
      break
    case 'nice':
      for (;;) {
        const arg = args[i]
        if (arg === '-n' || arg === '--adjustment') i += 2
        else if (arg !== undefined && /^(?:-n-?\d+|--adjustment=-?\d+|-\d+)$/.test(arg)) i++
        else break
      }
      break
    case 'timeout':
      for (;;) {
        const arg = args[i]
        if (arg === undefined) break
        if (['--preserve-status', '--foreground', '-v', '--verbose'].includes(arg)) i++
        else if (['-s', '--signal', '-k', '--kill-after'].includes(arg)) i += 2
        else if (/^(?:-[sk].|--(?:signal|kill-after)=)/.test(arg)) i++
        else break
      }
      if (!/^\d+(?:\.\d+)?[smhd]?$/.test(args[i] ?? '')) return null
      i++
      break
    case 'command':
    case 'time':
      while (args[i] === '-p') i++
      break
  }
  if (args[i] === '--') i++
  return args.slice(i)
}

/** The command xargs runs, past its options; null for `-I`, which lets the input be the command. */
function xargsCommand(args: readonly string[]): readonly string[] | null {
  let i = 0
  while (i < args.length) {
    const arg = args[i]!
    if (arg === '--') return args.slice(i + 1)
    if (!arg.startsWith('-') || arg === '-') break
    if (arg.startsWith('--')) {
      const name = arg.replace(/=.*$/, '')
      if (
        [
          '--null',
          '--no-run-if-empty',
          '--verbose',
          '--interactive',
          '--exit',
          '--open-tty',
        ].includes(arg) ||
        ['--eof', '--max-lines'].includes(name)
      ) {
        i++
      } else if (
        ['--max-args', '--max-procs', '--max-chars', '--delimiter', '--arg-file'].includes(name)
      ) {
        i += name === arg ? 2 : 1
      } else {
        return null
      }
      continue
    }
    let skip = 1
    for (let j = 1; j < arg.length; j++) {
      const flag = arg[j]!
      if ('0rtpxo'.includes(flag)) continue
      // -n 1 or -n1; -e and -l take a value only when it is attached.
      if ('nPLsdEa'.includes(flag)) {
        if (j === arg.length - 1) skip = 2
        break
      }
      if ('el'.includes(flag)) break
      return null
    }
    i += skip
  }
  return args.slice(i)
}

/**
 * Tar runs a program given to -I, -F, --use-compress-program, --to-command or the like, and
 * --remove-files deletes what it archived. Its first word may be options without a dash.
 */
function unsafeTar(args: readonly string[]): boolean {
  return args.some(
    (arg, i) =>
      /^--(?:use-compress|to-command|info-script|new-volume-script|checkpoint-action|rsh-command|rmt-command|remove-files)/.test(
        arg,
      ) || (i === 0 || /^-[^-]/.test(arg) ? /^-?[A-Za-z]*[IF]/.test(arg) : false),
  )
}

/** A package runner such as npx: safe only when the package it runs is. */
function unsafeRunner(args: readonly string[], open: boolean): boolean {
  let i = 0
  while (args[i] !== undefined && RUNNER_FLAGS.has(args[i]!)) i++
  const name = args[i]
  if (name === undefined || name.startsWith('-')) return true
  return unsafeArgs([name.replace(/(.)@[^/]*$/, '$1'), ...args.slice(i + 1)], open)
}

function unsafePackageManager(
  manager: { runners: string[][]; bins: boolean },
  args: readonly string[],
  open: boolean,
): boolean {
  const sub = args[0]
  if (sub === undefined) return open
  // Options before the subcommand may take values, which hides which word is the subcommand.
  if (sub.startsWith('-')) return open || args.length > 1 || !VERSION_FLAGS.has(sub)
  for (const runner of manager.runners) {
    if (!runner.slice(0, args.length).every((word, i) => args[i] === word)) continue
    if (args.length < runner.length) return open
    if (runner[0] === 'explore') return true
    return unsafeRunner(args.slice(runner.length), open)
  }
  // pnpm and yarn run a binary, or a command from PATH, named as the subcommand.
  return manager.bins && !OWN_SUBCOMMANDS.has(sub) && unsafeArgs(args, open)
}

function unsafeBun(args: readonly string[], open: boolean): boolean {
  const sub = args[0]
  if (sub === undefined) return true
  if (sub.startsWith('-')) return open || args.length > 1 || !VERSION_FLAGS.has(sub)
  if (sub === 'x') return unsafeRunner(args.slice(1), open)
  if (sub === 'exec' || sub === 'repl') return true
  if (sub === 'run') {
    const target = args[1]
    return target === undefined || target.startsWith('-') || unsafeArgs(args.slice(1), open)
  }
  return !OWN_SUBCOMMANDS.has(sub) && unsafeArgs(args, open)
}

function unsafeDeno(args: readonly string[], open: boolean): boolean {
  const sub = args[0]
  if (sub === undefined) return true
  if (sub.startsWith('-')) return open || args.length > 1 || !VERSION_FLAGS.has(sub)
  if (sub === 'eval' || sub === 'repl') return true
  if (sub === 'x') return unsafeRunner(args.slice(1), open)
  if (sub === 'run') return unsafeInterpreter(args.slice(1), open, false)
  return false
}

const INFRA_OPT =
  /^(docker:(-[cl]|--context|--log-level)|(docker-)?compose:(-[fp]|--(file|project-name|project-directory|env-file|profile|ansi|progress))|buildx:--builder|kubectl:(-[nv]|--(namespace|context|cluster|user|v)))$/
const KUBE_BAD =
  /^--(as([-_](group|uid|user[-_]extra))?|cache[-_]dir|certificate[-_]authority|client[-_](certificate|key)|insecure[-_]skip[-_]tls[-_]verify|kubeconfig|kuberc|password|profile([-_]output)?|server|tls[-_]server[-_]name|token|username)(=|$)|^-[^-onlLcv=]*s/
const DOCKER_SUB = /^(compose|buildx|builder|system|container|image|volume|network|context|stack)$/
const INFRA_OK =
  /^(kubectl:(get|describe|logs|explain|top|version|api-resources|api-versions|diff)|docker:(ps|logs|inspect|top|port|history|info|version|images|stats)|(docker-)?compose:(ps|ls|logs|top|port|images|version)|buildx:(ls|du|version)|history:(ls|logs|inspect)|system:(df|info)|container:(ls|list|ps|logs|inspect|top|port|stats)|image:(ls|list|inspect|history)|(network|volume|context):(ls|list|inspect)|context:show|stack:(ls|ps))$/
function unsafeInfra(group: string, args: readonly string[], open: boolean): boolean {
  const option = (name: string): boolean => INFRA_OPT.test(`${group}:${name}`)
  const risky = (flag: RegExp): boolean => open || args.some((a) => flag.test(a))
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (option(arg)) i++
    else if (option(arg.slice(0, 2)) || option(arg.split('=', 1)[0]!)) continue
    else if (VERSION_FLAGS.has(arg) || (group === 'docker' && /^(-D|--debug)$/.test(arg))) continue
    else if (group === 'docker' && DOCKER_SUB.test(arg)) group = arg === 'builder' ? 'buildx' : arg
    else if (group === 'buildx' && arg === 'history') group = arg
    else if (group === 'buildx' && arg === 'inspect') return risky(/^--bootstrap(=|$)/)
    else if (group === 'kubectl' && risky(KUBE_BAD)) return true
    else if (group !== 'terraform') return !INFRA_OK.test(`${group}:${arg}`)
    else if (arg.startsWith('-chdir=')) continue
    else if (arg === 'plan') return risky(/^--?(out|generate-config-out|state-out|backup)(=|$)/)
    else if (/^(state|workspace)$/.test(arg)) return !/^(list|show)$/.test(args[i + 1] ?? '')
    else return !/^(version|validate|show|output|graph)$/.test(arg)
  }
  return open
}

const GIT_OPTIONS = new Set([
  '--no-pager',
  '-P',
  '-p',
  '--paginate',
  '--bare',
  '--no-replace-objects',
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
  '--no-optional-locks',
  '--no-advice',
])
const GIT_VALUE_OPTIONS = new Set(['-C', '--namespace'])
/** Unsafe before a subcommand, but still to be read past to find it. */
const GIT_OTHER_VALUE_OPTIONS = new Set(['-c', '--config-env', '--git-dir', '--work-tree'])

/** Subcommands that only read or add, whatever follows them. */
const GIT_OPEN = new Set([
  'status',
  'diff',
  'log',
  'show',
  'blame',
  'annotate',
  'ls-files',
  'ls-tree',
  'rev-parse',
  'rev-list',
  'describe',
  'shortlog',
  'cat-file',
  'show-ref',
  'merge-base',
  'name-rev',
  'for-each-ref',
  'check-ignore',
  'check-attr',
  'whatchanged',
  'range-diff',
  'cherry',
  'show-branch',
  'count-objects',
  'diff-tree',
  'diff-files',
  'diff-index',
  'version',
  'help',
  'add',
  'commit',
])
/** Those that take `--output`, which writes what they print to a file. */
const GIT_OUTPUT = new Set([
  'diff',
  'log',
  'show',
  'blame',
  'annotate',
  'rev-list',
  'shortlog',
  'whatchanged',
  'range-diff',
  'diff-tree',
  'diff-files',
  'diff-index',
])
// Git takes a long option by any beginning that names only one.
const GIT_FORCE = /^(?:--fo(?:r(?:ce?)?)?|--hard|-f|-D)$|^--force-/
const GIT_ADD_FORCE = /^--f(?:o(?:r(?:ce?)?)?)?$|^-[A-Za-z]*f/
const GIT_OUTPUT_OPTION = /^--ou(?:t(?:p(?:ut?)?)?)?(?:=|$)/
const BRANCH_LISTING = new Set([
  '-a',
  '-r',
  '-v',
  '-vv',
  '-l',
  '--all',
  '--remotes',
  '--verbose',
  '--list',
  '--show-current',
  '--color',
  '--no-color',
])

/**
 * Git is safe only with a subcommand that reads or adds. Others discard work or history, and a
 * `-c` option can name a command git runs, as an alias, pager or fsmonitor.
 */
function unsafeGit(args: readonly string[], open: boolean): boolean {
  let i = 0
  for (; i < args.length && args[i]!.startsWith('-'); i++) {
    const arg = args[i]!
    if (GIT_VALUE_OPTIONS.has(arg)) i++
    else if (!GIT_OPTIONS.has(arg) && !/^--namespace=/.test(arg)) return true
  }
  const sub = args[i]
  if (sub === undefined) return open
  const rest = args.slice(i + 1)
  if (GIT_OPEN.has(sub)) return gitWrites(sub, rest)
  if (rest.some((arg) => GIT_FORCE.test(arg))) return true
  switch (sub) {
    case 'fetch':
      return open || rest.some((arg) => /^--upl|^-[A-Za-z]*f/.test(arg))
    case 'ls-remote':
      return open || rest.some((arg) => /^(?:--u|--exe|-u)/.test(arg))
    case 'grep':
      return open || rest.some((arg) => /^-[^-]*O|^--op/.test(arg))
    case 'branch':
      return open || !rest.every((arg) => BRANCH_LISTING.has(arg))
    case 'tag':
      return open || !rest.every((arg) => arg === '-l' || arg === '--list')
    case 'remote':
      return (
        open ||
        !(
          rest.length === 0 ||
          (rest.length === 1 && (rest[0] === '-v' || rest[0] === '--verbose')) ||
          (rest.length === 2 &&
            (rest[0] === 'show' || rest[0] === 'get-url') &&
            !rest[1]!.startsWith('-'))
        )
      )
    case 'stash':
      return (rest[0] !== 'list' && rest[0] !== 'show') || gitWrites(sub, rest)
    case 'worktree':
      return rest[0] !== 'list'
    default:
      return true
  }
}

/** A command's options: its words up to `--`, unless that is the value of the option before it. */
function optionWords(args: readonly string[]): readonly string[] {
  const end = args.findIndex((arg, i) => arg === '--' && !/^-[^=]*$/.test(args[i - 1] ?? ''))
  return end === -1 ? args : args.slice(0, end)
}

/** Whether a subcommand that reads or adds has an option that forces it or writes to a file. */
export function gitWrites(sub: string, rest: readonly string[]): boolean {
  const options = optionWords(rest)
  if (sub === 'add') return options.some((arg) => GIT_ADD_FORCE.test(arg))
  if (sub === 'commit') return options.some((arg) => GIT_FORCE.test(arg))
  return gitTakesOutput(sub, rest) && options.some((arg) => GIT_OUTPUT_OPTION.test(arg))
}

function gitTakesOutput(sub: string, rest: readonly string[]): boolean {
  return GIT_OUTPUT.has(sub) || (sub === 'stash' && (rest[0] === 'list' || rest[0] === 'show'))
}

const AWK = new Set(['awk', 'gawk', 'mawk', 'nawk'])

/** Awk's long options that only read; any other, or a shortened one, counts as unsafe. */
const AWK_LONG_OPTIONS = new Set([
  '--assign',
  '--bignum',
  '--characters-as-bytes',
  '--copyright',
  '--csv',
  '--field-separator',
  '--help',
  '--lint',
  '--lint-old',
  '--no-optimize',
  '--non-decimal-data',
  '--numeric',
  '--optimize',
  '--posix',
  '--re-interval',
  '--sandbox',
  '--source',
  '--traditional',
  '--use-lc-numeric',
  '--version',
])
const AWK_VALUE_OPTIONS = new Set(['--assign', '--field-separator', '--source'])

// Only a print statement writes to a file or a pipe. `@name(` calls a function its text may hide.
const AWK_WRITES =
  /system|getline|print[\s\S]*(?:>|(?<!\|)\|(?!\|))|@\s*(?:load|include)|@\s*[A-Za-z_][\w:]*\s*\(/

const AWK_VAL = /^(?!(?:do|else|exit|print|printf|return)$)[A-Za-z_]|^[\d\]]|^\+\+$|^--$/
const AWK_STR = /"(?:\\[^\r\n]|[^"\\\r\n])*"/y
const AWK_RE = /\/(?:\\[^\r\n]|[^/\\[\r\n]|\[(?:\^?[^^\]\\/"[\r\n])[^\]\\/"[\r\n]*\])*\//y
const AWK_TOK = /[ \t\r]+|\n|#[^\n]*|[A-Za-z_]\w*(?:::\w+)*|\d+(?:\.\d*)?|\+\+|--|[!-[\]-~]/y
// Mask strings in one unambiguous awk program arg; return raw args on ambiguity or -e/--source.
export function maskAwkArgs(args: readonly string[]): readonly string[] {
  let prog = -1
  for (let i = 0, end = false; i < args.length; i++) {
    const a = args[i]!
    if (!end && a === '--') end = true
    else if (!end && a[0] === '-' && a.length > 1) {
      if (/^--source(?:=|$)|^-[^-FvL]*e/.test(a)) return args
      if (AWK_VALUE_OPTIONS.has(a) || /^-[^-FvL]*[Fv]$/.test(a)) i++
    } else if (prog < 0) prog = i
  }
  if (prog < 0) return args
  const src = args[prog]!
  let out = ''
  let prev: 'op' | 'val' | 'ambig' = 'op'
  for (let i = 0; i < src.length;) {
    const ch = src[i]!
    if (ch === '/' && prev === 'ambig') return args
    const re: RegExp = ch === '"' ? AWK_STR : ch === '/' && prev === 'op' ? AWK_RE : AWK_TOK
    re.lastIndex = i
    const tok = re.exec(src)?.[0]
    if (tok === undefined) return args
    out += re === AWK_STR ? '""' : tok
    i = re.lastIndex
    if (re !== AWK_TOK) prev = re === AWK_STR ? 'val' : 'ambig'
    else if (!/[ \t\r#]/.test(ch))
      prev = /^(?:\)|case|length)$/.test(tok) ? 'ambig' : AWK_VAL.test(tok) ? 'val' : 'op'
  }
  return args.map((a, i) => (i === prog ? out : a))
}

/**
 * Whether awk writes a file, runs a command, or takes code from a file or an extension. Options
 * are read after the program too, since not every awk stops at it.
 */
export function awkWrites(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') break
    if (!arg.startsWith('-') || arg === '-') continue
    if (arg.startsWith('--')) {
      const name = arg.replace(/=[\s\S]*$/, '')
      if (!AWK_LONG_OPTIONS.has(name)) return true
      if (name === arg && AWK_VALUE_OPTIONS.has(name)) i++
      continue
    }
    for (let j = 1; j < arg.length; j++) {
      if ('fEilopdDW'.includes(arg[j]!)) return true
      if (arg[j] === 'L') break
      if ('Fve'.includes(arg[j]!)) {
        if (j === arg.length - 1) i++
        break
      }
    }
  }
  return AWK_WRITES.test(maskAwkArgs(args).join('\n'))
}

/** Shell words that stand before a command in the same step. */
const STEP_WORDS = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', '{', '('])

/** The git or awk command a step runs, itself or through a wrapper or package runner. */
function judgedCommand(words: readonly string[]): { head: string; args: string[] } | null {
  let i = 0
  while (i < words.length && (STEP_WORDS.has(words[i]!) || ASSIGNMENT.test(words[i]!))) i++
  const judged = (word: string): boolean =>
    commandName(word) === 'git' || AWK.has(commandName(word))
  const first = words[i]
  if (first === undefined) return null
  if (!judged(first)) {
    const head = commandName(first)
    if (!WRAPPERS.has(head) && !PACKAGE_MANAGERS.has(head) && !RUNNERS.has(head)) return null
    while (i < words.length && !judged(words[i]!)) i++
    if (i === words.length) return null
  }
  return { head: commandName(words[i]!), args: words.slice(i + 1) }
}

function gitSubcommand(args: readonly string[]): { sub: string; rest: string[] } | null {
  let i = 0
  for (; i < args.length && args[i]!.startsWith('-'); i++) {
    if (GIT_VALUE_OPTIONS.has(args[i]!) || GIT_OTHER_VALUE_OPTIONS.has(args[i]!)) i++
  }
  const sub = args[i]
  return sub === undefined ? null : { sub, rest: args.slice(i + 1) }
}

/** Whether a step has options that ask again even when a rule allows the command they follow. */
export function stepWrites(words: readonly string[]): boolean {
  const command = judgedCommand(words)
  if (!command) return false
  if (command.head !== 'git') return awkWrites(command.args)
  const git = gitSubcommand(command.args)
  return git !== null && gitWrites(git.sub, git.rest)
}

/** Whether words after a step could be such options. */
function stepMayWrite(words: readonly string[]): boolean {
  const command = judgedCommand(words)
  if (!command) return false
  if (command.head !== 'git') return true
  const git = gitSubcommand(command.args)
  return git === null || git.sub === 'add' || gitTakesOutput(git.sub, git.rest)
}
