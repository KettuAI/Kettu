// Whether a shell command only reads: the ones a side chat that may change nothing still runs.
// This is an allow list, unlike `command-safety.ts`, which names what is unsafe: a program or an
// option that is not known here counts as writing, and so does a line this cannot read whole.

import type { Shell } from './command-safety'

interface Word {
  text: string
  /** An unquoted glob stands in it, so what the program gets is whatever file names it matches. */
  glob: boolean
}

/** The folders programs of the system are in, which a command may name them by. */
const PROGRAM_FOLDER = /^(?:\/usr)?(?:\/local)?\/bin\/|^\/opt\/homebrew\/bin\//

/** A redirection that writes no file: to nowhere, or one stream into another. */
const HARMLESS_REDIRECTION = /^(?:&>>?|\d?>>?)[ \t]*\/dev\/null(?=[\s;|&]|$)|^\d?>&\d(?=[\s;|&]|$)/

/**
 * A command line's steps as words with their quotes removed, on `&&`, `||`, `;`, `|` and line
 * breaks. Null for what could hide a command or write a file: expansions, substitutions, subshells,
 * groups, redirections into files, here-documents, background jobs and comments.
 */
function readSteps(command: string): Word[][] | null {
  const steps: Word[][] = []
  let words: Word[] = []
  let word: Word | null = null
  const add = (text: string, glob = false): void => {
    word = { text: (word?.text ?? '') + text, glob: (word?.glob ?? false) || glob }
  }
  const endWord = (): void => {
    if (word) words.push(word)
    word = null
  }
  const endStep = (): boolean => {
    endWord()
    if (words.length === 0) return false
    steps.push(words)
    words = []
    return true
  }
  const text = command.trim()
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    const next = text[i + 1]
    if (c === ' ' || c === '\t') {
      endWord()
      continue
    }
    if (c === '\n' || (c === '\r' && next === '\n')) {
      // A blank line, or a line that goes on after its operator, ends no step of its own.
      endStep()
      continue
    }
    if (word === null || c === '&' || c === '>') {
      const redirected = HARMLESS_REDIRECTION.exec(text.slice(i))
      if (redirected) {
        endWord()
        i += redirected[0].length - 1
        continue
      }
    }
    if (c === "'") {
      const close = text.indexOf("'", i + 1)
      if (close === -1) return null
      add(text.slice(i + 1, close))
      i = close
    } else if (c === '"') {
      let quoted = ''
      let j = i + 1
      for (; j < text.length && text[j] !== '"'; j++) {
        const d = text[j]!
        const after = text[j + 1]
        if (d === '\\' && after !== undefined && '$`"\\'.includes(after)) {
          quoted += after
          j++
        } else if (d === '`' || (d === '$' && !literalDollar(after))) {
          return null
        } else {
          quoted += d
        }
      }
      if (j >= text.length) return null
      add(quoted)
      i = j
    } else if (c === '\\') {
      if (next === undefined) return null
      if (next !== '\n') add(next)
      i++
    } else if (c === '&' || c === '|' || c === ';') {
      if (c === '&' ? next !== '&' : next === '&') return null
      if (c === ';' && next === ';') return null
      if (c !== ';' && next === c) i++
      if (!endStep()) return null
    } else if (c === '*' || c === '?' || c === '[') {
      add(c, true)
    } else if (c === '{') {
      // Only `{}` and `@{...}` (git reflog/upstream syntax) stay literal outside quotes.
      const close = text.indexOf('}', i)
      const inside = close === -1 ? null : text.slice(i + 1, close)
      const current = word as Word | null
      const isGitAt = current !== null && current.text.endsWith('@')
      if (inside === null || !/^[\w-]*$/.test(inside) || (inside !== '' && !isGitAt)) return null
      add(`{${inside}}`)
      i = close
    } else if (c === '~' && next === '[') {
      return null
    } else if (c === '$' && next !== '"' && literalDollar(next)) {
      // Before a quote it would open a translated string, whose text comes without the `$`.
      add(c)
    } else if ('$`(){}<>'.includes(c) || c < ' ' || c === '\x7f' || (c === '#' && !word)) {
      return null
    } else if (c === '!' && !word) {
      return null
    } else {
      add(c)
    }
  }
  endStep()
  return steps.length > 0 ? steps : null
}

/** Whether a `$` stands for itself, as at the end of a pattern. */
function literalDollar(next: string | undefined): boolean {
  return next === undefined || /[\s"|;&]/.test(next)
}

/** Programs that only read whatever they are given. */
const READS = new Set(
  (
    'ls cat head tail wc pwd echo printf true false test [ stat which type whereis whoami id ' +
    'uname du df basename dirname realpath readlink cut tr nl tac rev fold fmt column comm cmp ' +
    'diff paste join expand unexpand od hexdump strings md5 md5sum shasum sha1sum sha256sum ' +
    'sha512sum cksum seq sleep uptime ps printenv grep egrep fgrep zgrep zcat jq nproc sw_vers ' +
    'lsof cd'
  ).split(' '),
)

/** Programs whose version alone may be asked for. */
const VERSIONED = new Set(
  (
    'node npm npx pnpm yarn bun deno python python3 pip pip3 go cargo rustc java javac ruby perl ' +
    'php tsc git gh docker make cmake gcc clang swift xcodebuild kotlin gradle mvn'
  ).split(' '),
)

const isOption = (word: string): boolean => word.startsWith('-') && word !== '-'

/** Whether one of the long options is named, whole or cut short as most programs take it. */
function names(words: readonly string[], options: readonly string[]): boolean {
  return words.some((word) => {
    if (!word.startsWith('--') || word === '--') return false
    const name = word.split('=', 1)[0]!
    return options.some((option) => option.startsWith(name))
  })
}

/** Whether a group of short options, such as `-uo`, holds one of the letters. */
function hasShort(words: readonly string[], letters: string): boolean {
  return words.some(
    (word) => /^-[^-]/.test(word) && [...word.slice(1)].some((letter) => letters.includes(letter)),
  )
}

const FIND_ACTIONS = /^-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/

/** One command of a sed script that only prints, drops or replaces text of its output. */
const SED_ADDRESS = String.raw`(?:\d+|\$|/(?:[^/\\]|\\.)*/)`
const SED_COMMAND = new RegExp(
  String.raw`^\s*(?:${SED_ADDRESS}(?:,\s*(?:\+?${SED_ADDRESS}))?)?\s*!?\s*` +
    String.raw`(?:[pdq=]|s([/|,#])(?:(?!\1)[^\\]|\\.)*\1(?:(?!\1)[^\\]|\\.)*\1[gpIi\d]*)?\s*$`,
)

function sedReads(args: readonly string[]): boolean {
  const scripts: string[] = []
  let files = 0
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '-e' || arg === '--expression') {
      const script = args[++i]
      if (script === undefined) return false
      scripts.push(script)
    } else if (isOption(arg)) {
      if (!/^(?:-[nEru]+|--quiet|--silent|--regexp-extended)$/.test(arg)) return false
    } else if (files++ === 0 && scripts.length === 0) {
      scripts.push(arg)
    }
  }
  return (
    scripts.length > 0 &&
    scripts.every((script) => script.split(/;|\n/).every((one) => SED_COMMAND.test(one)))
  )
}

function awkReads(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '-F' || arg === '-v') i++
    else if (/^-[Fv]./.test(arg)) continue
    else if (isOption(arg)) return false
    else return !/[>|@]|system|getline/.test(arg)
  }
  return false
}

const CURL_VALUED = new Set(['-H', '--header', '-A', '--user-agent', '-m', '--max-time'])
const CURL_FLAGS =
  /^(?:-[sSLfIivkG]+|--(?:silent|show-error|location|fail|head|include|verbose|compressed|get))$/

function curlReads(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (CURL_VALUED.has(arg)) {
      // `-H @file` sends what a file holds.
      if (args[++i]?.startsWith('@')) return false
    } else if (isOption(arg) && !CURL_FLAGS.test(arg)) return false
    else if (!isOption(arg) && !/^(?:https?:\/\/|localhost|127\.0\.0\.1)/i.test(arg)) return false
  }
  return true
}

const GIT_READS = new Set(
  (
    'status log show diff blame annotate grep ls-files ls-tree rev-parse rev-list describe ' +
    'shortlog cat-file name-rev merge-base for-each-ref show-ref count-objects diff-tree ' +
    'diff-index diff-files whatchanged version check-ignore cherry range-diff'
  ).split(' '),
)
/** Options that write a file or run a program, in any of git's own reading commands. */
const GIT_WRITES = ['--output', '--ext-diff', '--open-files-in-pager', '--exec', '--upload-pack']
const GIT_LISTS_BRANCHES =
  /^(?:-[arvil]+|--(?:all|remotes|list|show-current|verbose|ignore-case|column|no-color)|--(?:sort|format|color|column|abbrev)=.*)$/
const GIT_PICKS_BRANCHES = /^--(?:contains|no-contains|merged|no-merged|points-at)(?:=.*)?$/

function gitReads(args: readonly string[]): boolean {
  let i = 0
  for (; i < args.length && isOption(args[i]!); i++) {
    if (args[i] === '-C') i++
    else if (args[i] !== '--no-pager' && args[i] !== '-P' && args[i] !== '--version') return false
  }
  const [command, ...rest] = args.slice(i)
  if (command === undefined) return args.includes('--version')
  if (names(rest, GIT_WRITES)) return false
  const first = rest[0]
  switch (command) {
    case 'grep':
      return !hasShort(rest, 'O')
    case 'branch':
    case 'tag': {
      const lists = rest.some((arg) => /^(?:-l|--list)$/.test(arg) || GIT_PICKS_BRANCHES.test(arg))
      return rest.every((arg) =>
        isOption(arg)
          ? GIT_LISTS_BRANCHES.test(arg) || GIT_PICKS_BRANCHES.test(arg) || /^-n\d*$/.test(arg)
          : lists,
      )
    }
    case 'remote':
      // `-v` may stand ahead of a subcommand that writes.
      return /^(?:-v|--verbose)?$/.test(first ?? '')
        ? rest.length <= 1
        : first === 'show' || first === 'get-url'
    case 'stash':
      return first === 'list' || first === 'show'
    case 'worktree':
      return first === 'list'
    case 'reflog':
      return first === undefined || first === 'show' || isOption(first)
    case 'submodule':
      return first === 'status'
    case 'config':
      return (
        first !== undefined && /^(?:--get|--get-all|--get-regexp|--list|-l|get|list)$/.test(first)
      )
    default:
      return GIT_READS.has(command)
  }
}

const GH_READS: Record<string, RegExp> = {
  pr: /^(?:view|list|diff|checks|status)$/,
  issue: /^(?:view|list|status)$/,
  run: /^(?:view|list)$/,
  workflow: /^(?:view|list)$/,
  release: /^(?:view|list)$/,
  repo: /^(?:view|list)$/,
  label: /^list$/,
  search: /^(?:code|commits|issues|prs|repos)$/,
  auth: /^status$/,
}

function ghReads(args: readonly string[]): boolean {
  const [area, action] = args
  if (area === undefined) return false
  // Any of these makes a request that changes something, or takes its body from elsewhere.
  if (area === 'api') {
    return (
      !hasShort(args, 'XfF') &&
      !names(args, ['--method', '--field', '--raw-field', '--input', '--cache']) &&
      !args.includes('graphql')
    )
  }
  if (hasShort(args, 'w') || names(args, ['--web', '--show-token'])) return false
  if (area === 'auth' && hasShort(args, 't')) return false
  return action !== undefined && GH_READS[area]?.test(action) === true
}

const PACKAGE_READS = /^(?:ls|list|ll|la|why|view|info|outdated)$/
const DOCKER_READS = /^(?:ps|images|logs|inspect|version|info|top|stats|port|history)$/

/** Whether a program with options that write is used without them. */
function programReads(program: string, args: readonly string[], globbed: boolean): boolean {
  // Reject any unquoted wildcard expansion on option-checked programs.
  if (globbed) return false
  if (args.length === 1 && VERSIONED.has(program) && /^(?:--version|-[vV])$/.test(args[0]!)) {
    return true
  }
  if (program === 'command') return args[0] === '-v' || args[0] === '-V'
  switch (program) {
    case 'rg':
      return !args.some((arg) => /^--(?:pre|hostname-bin)(?:=|$)/.test(arg))
    case 'file':
      return !hasShort(args, 'C') && !names(args, ['--compile'])
    case 'find':
      return !args.some((arg) => FIND_ACTIONS.test(arg))
    case 'fd':
    case 'fdfind':
      return !hasShort(args, 'xX') && !names(args, ['--exec', '--exec-batch'])
    case 'sort':
      return !hasShort(args, 'oT') && !names(args, ['--output', '--compress-program'])
    case 'uniq':
      return args.filter((arg) => !isOption(arg)).length <= 1
    case 'tree':
      return !hasShort(args, 'oR') && !names(args, ['--output'])
    case 'date':
      return args.every((arg) => /^(?:\+.*|-u|-R|-I\w*|--utc|--iso-8601.*)$/s.test(arg))
    case 'env':
    case 'hostname':
      return args.length === 0
    case 'sed':
      return sedReads(args)
    case 'awk':
    case 'gawk':
      return awkReads(args)
    case 'curl':
      return curlReads(args)
    case 'git':
      return gitReads(args)
    case 'gh':
      return ghReads(args)
    case 'npm':
    case 'pnpm':
    case 'yarn':
      return PACKAGE_READS.test(args[0] ?? '') && !names(args, ['--fix'])
    case 'docker':
      return DOCKER_READS.test(args[0] ?? '')
    default:
      return false
  }
}

/** Settings of a single command that only shape its output. */
const PLAIN_SETTING = /^(?:LC_ALL|LANG|TZ|NO_COLOR|FORCE_COLOR|COLUMNS)=|^(?:GIT_)?PAGER=(?:cat)?$/

function stepReads(words: readonly Word[]): boolean {
  let at = 0
  while (at < words.length && !words[at]!.glob && PLAIN_SETTING.test(words[at]!.text)) at++
  const [first, ...rest] = words.slice(at)
  if (!first || first.glob) return false
  const program = first.text.replace(PROGRAM_FOLDER, '')
  const args = rest.map((word) => word.text)
  if (program === 'timeout') {
    return /^\d+[smh]?$/.test(args[0] ?? '') && rest.length > 1 && stepReads(rest.slice(1))
  }
  if (program === 'xargs') return xargsReads(rest)
  if (READS.has(program)) return true
  return programReads(
    program,
    args,
    rest.some((word) => word.glob),
  )
}

/** What xargs adds comes from its input, so it may only go to a program no option of which writes. */
function xargsReads(words: readonly Word[]): boolean {
  let at = 0
  for (; at < words.length && isOption(words[at]!.text); at++) {
    if (words[at]!.glob) return false
    const option = words[at]!.text
    if (/^-(?:[nPLI]|-max-args|-max-procs)$/.test(option)) {
      at++
      if (at >= words.length || words[at]!.glob) return false
    } else if (!/^-(?:0|r|t|0r|r0|[nPL]\d+|I\S+|-null|-no-run-if-empty)$/.test(option)) {
      return false
    }
  }
  const program = words[at]
  return program !== undefined && !program.glob && READS.has(program.text)
}

/** Whether a PowerShell command contains an unquoted `@` at the start of a word. */
function hasPowerShellSplat(command: string): boolean {
  let quote: "'" | '"' | null = null
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!
    if (quote !== null) {
      if (c === quote) quote = null
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      continue
    }
    if (c === '@' && (i === 0 || /[\s;|&]/.test(command[i - 1]!))) return true
  }
  return false
}

/** Characters that expand, group, redirect or glob in PowerShell and could hide what runs. */
const POWERSHELL_SYNTAX = new Set([...'$`(){}<>!*?[]'])

/**
 * Splits a plain PowerShell command into steps on `&&`, `||`, `;`, `|` and line breaks while
 * staying fail-closed on script blocks, subexpressions, expansions, redirections, globs,
 * comments, splats and incomplete trailing operators.
 */
function readPowerShellSteps(command: string): string[][] | null {
  if (hasPowerShellSplat(command)) return null
  const steps: string[][] = []
  let words: string[] = []
  let word: string | null = null
  let expectStep = false
  const endWord = (): void => {
    if (word !== null) words.push(word)
    word = null
  }
  const endStep = (): boolean => {
    endWord()
    if (words.length === 0) return false
    steps.push(words)
    words = []
    expectStep = false
    return true
  }
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!
    const next = command[i + 1]
    if (c === ' ' || c === '\t') {
      endWord()
    } else if (c === '\n' || (c === '\r' && next === '\n')) {
      if (c === '\r') i++
      // A blank line or line break after an operator continues without adding an empty step.
      if (word !== null || words.length > 0) endStep()
    } else if (c === "'") {
      let text = ''
      let j = i + 1
      let closed = false
      for (; j < command.length; j++) {
        const d = command[j]!
        if (d === "'") {
          if (command[j + 1] === "'") {
            text += "'"
            j++
            continue
          }
          closed = true
          break
        }
        if ((d < ' ' && d !== '\t') || d === '\x7f') return null
        text += d
      }
      if (!closed) return null
      word = (word ?? '') + text
      i = j
    } else if (c === '"') {
      let text = ''
      let j = i + 1
      for (; j < command.length && command[j] !== '"'; j++) {
        const d = command[j]!
        if (d === '$' || d === '`' || d === '!' || d < ' ' || d === '\x7f') return null
        text += d
      }
      if (j >= command.length) return null
      word = (word ?? '') + text
      i = j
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
      if (c !== ';') expectStep = true
    } else if (
      c < ' ' ||
      c === '\x7f' ||
      POWERSHELL_SYNTAX.has(c) ||
      (c === '#' && word === null)
    ) {
      return null
    } else {
      word = (word ?? '') + c
    }
  }
  if (word !== null || words.length > 0) endStep()
  return !expectStep && steps.length > 0 ? steps : null
}

/** Pure read-only PowerShell cmdlets that never take a script block parameter or write state. */
const POWERSHELL_READS = new Set(
  (
    'get-childitem gci ls dir get-content gc cat type select-string sls get-location pwd gl ' +
    'test-path measure-object measure select-object select sort-object sort get-item gi ' +
    'get-itemproperty gp get-itempropertyvalue gpv get-filehash get-acl get-host get-culture ' +
    'get-timezone get-uptime get-module gmo get-command gcm get-process gps ps resolve-path rvpa ' +
    'join-path split-path format-table ft format-list fl out-string get-date set-location cd sl ' +
    'write-output echo convertto-json convertfrom-json convertto-csv convertfrom-csv ' +
    'group-object group compare-object compare diff'
  ).split(' '),
)

/** Local-only inspection cmdlets that may query remote machines when given host/session flags. */
const POWERSHELL_LOCAL_QUERIES = new Set(['get-ciminstance', 'gcim', 'get-service', 'gsv'])
const POWERSHELL_REMOTE_FLAG =
  /^-(?:cn|comp(?:u(?:t(?:e(?:r(?:n(?:a(?:m(?:e)?)?)?)?)?)?)?)?|cim(?:s(?:e(?:s(?:s(?:i(?:o(?:n)?)?)?)?)?)?)?)(?::|$)/i

function powerShellStepReads(program: string, args: readonly string[]): boolean {
  if (args.includes('--%')) return false
  const name = program.toLowerCase()
  if (POWERSHELL_READS.has(name)) return true
  if (POWERSHELL_LOCAL_QUERIES.has(name)) {
    return !args.some((arg) => POWERSHELL_REMOTE_FLAG.test(arg))
  }
  return programReads(name, args, false)
}

/** Whether running `command` as written changes nothing: it only reads files, git or the web. */
export function readOnlyCommand(command: string, shell: Shell = 'posix'): boolean {
  if (shell === 'powershell') {
    const steps = readPowerShellSteps(command)
    return steps?.every(([program = '', ...args]) => powerShellStepReads(program, args)) ?? false
  }
  return readSteps(command)?.every(stepReads) ?? false
}
