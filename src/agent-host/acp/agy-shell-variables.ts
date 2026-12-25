// Shell variables a command sets for itself: which assignments are harmless on their own, and what
// the rest of the command does once their values are filled in.

import type { ParsedClause, ParsedCommand } from './shell-command'

export const ENV_ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/

/** Names that are harmless even when a command gets them, before it or through `export`. */
export const SAFE_ENV_VAR =
  /^(?:CI|NODE_ENV|DEBUG|PORT|HOST|TZ|LANG|LANGUAGE|LC_[A-Z0-9_]+|TERM|COLUMNS|LINES|FORCE_COLOR|NO_COLOR|CLICOLOR(?:_FORCE)?|VERBOSE|LOG_LEVEL|RUST_LOG|RUST_BACKTRACE|PYTHONUNBUFFERED|PYTHONDONTWRITEBYTECODE|NODE_NO_WARNINGS|GOOS|GOARCH|CGO_ENABLED|ELECTRON_RUN_AS_NODE|KETTU_[A-Z0-9_]+|(?:VITE|NEXT_PUBLIC|REACT_APP|PUBLIC)_[A-Z0-9_]+)$/

/**
 * Names the shell or programs act on. Setting one that is exported already changes the commands
 * after it even without `export`, so whole families are listed: asking once too often is fine.
 */
const ACTED_ON = [
  // The shell itself.
  /^(?:_|IFS|ENV|HOME|PWD|OLDPWD|SHELL|SHELLOPTS|SHLVL|USER|USERNAME|LOGNAME|UID|EUID|GID|EGID|PPID|GROUPS|HOSTNAME|HOSTTYPE|MACHTYPE|OSTYPE|CPUTYPE|VENDOR|ARGV0|RANDOM|SRANDOM|SECONDS|LINENO|REPLY|MAPFILE|COPROC|DIRSTACK|DIRSTACKSIZE|FUNCNAME|FUNCNEST|EXECIGNORE|GLOBIGNORE|GLOBSORT|FIGNORE|IGNOREEOF|INPUTRC|TMOUT|TIMEFMT|TIMEFORMAT|REPORTTIME|NULLCMD|READNULLCMD|WORDCHARS|KEYTIMEOUT|SAVEHIST|STTY|TTY|WATCH|WATCHFMT|LOGCHECK|LISTMAX|ERRNO|ZDOTDIR|POSIXLY_CORRECT|CHILD_MAX|PS[0-9]|RPS[0-9]|[RS]PROMPT[0-9]?|PSVAR)$/,
  /^(?:LD_|DYLD_|BASH|ZSH|ZLE|KSH|HIST|COMP|PROMPT|OPT|EPOCH|TRY_BLOCK|MAIL)/,
  // What programs start, load, or take their folders from.
  /^(?:EDITOR|VISUAL|FCEDIT|PAGER|BROWSER|TMP|TEMP|TMPDIR|TEMPDIR|TERMINFO|TERMINFO_DIRS|TERMCAP|DISPLAY|CC|CXX|CPP|LD|AR|AS|NM|LIBS|ARCH|CROSS_COMPILE|DESTDIR|PREFIX|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|USERPROFILE|HOMEDRIVE)$/,
  /^(?:GIT|SSH|SUDO|NODE|NPM|PNPM|YARN|BUN|DENO|COREPACK|NVM|PYTHON|PIP|PERL|RUBY|GEM|PHP|COMPOSER|JAVA|JDK|MAVEN|GRADLE|GO|CGO|CARGO|RUST|CMAKE|MAKE|SWIFT|XCODE|ELECTRON|LESS|MAN|GREP|RIPGREP|PG|MYSQL|MALLOC|GCONV|NLS|OPENSSL|SSL|GPG|GNUPG|XDG|HOMEBREW|KETTU)/,
  /^(?:GH|GITHUB|GITLAB|UV|POETRY|CONDA|VIRTUAL|SDK|DEVELOPER|ANDROID|DOCKER|COMPOSE|KUBE|HELM|TF|TERRAFORM|ANSIBLE|VAULT|AWS|AZURE|ARM|GOOGLE|GCLOUD|GCP|CLOUDSDK|CLOUDFLARE|CF|WRANGLER|VERCEL|NETLIFY|FLY|HEROKU|SENTRY|ANTHROPIC|OPENAI|GEMINI|CLAUDE|CODEX|AGY|ANTIGRAVITY|REDIS|MONGO|DATABASE|DB|CURL|WGET|HTTPS?|FTP|ALL|NO|REQUESTS|FZF|BAT|TAR|GZIP|XZ|ZIP|RSYNC|WAYLAND|DBUS|TMUX|SCREEN|VSCODE|JEST|VITEST|PLAYWRIGHT|PUPPETEER|CYPRESS|TURBO|NX)_/,
  /(?:PATH|FLAGS|OPTS?|OPTIONS|EDITOR|PAGER|PROXY|ASKPASS|PRELOAD|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|CONFIG|_(?:HOME|COMMAND|CMD|CONF|RC|KEY|URL|URI|HOST|ENDPOINT|REGISTRY|PROFILE|SHELL|BROWSER|STARTUP))$/,
  // Lower case: zsh's own parameters, proxies and npm's settings.
  /^(?:path|fpath|cdpath|manpath|mailpath|module_path|fignore|argv|status|pipestatus|prompt|psvar|watch|histchars|signals|options|commands|functions|builtins|aliases|galiases|saliases|modules|dirstack|history|nameddirs|userdirs|parameters|reswords|termcap|terminfo|dis_\w+|zle_\w+|\w+_proxy|p?npm_\w+|zsh_\w+)$/,
]

/** Builtins that export, change or re-read a variable, or run text later. */
const VARIABLE_BUILTINS = new Set(
  'export declare typeset readonly local integer float private eval source read mapfile readarray getopts let trap alias unalias unset shopt setopt unsetopt emulate enable hash autoload zmodload vared'.split(
    ' ',
  ),
)

const REFERENCE = /\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g
/** Expansions whose result is not simply the variable's value, such as `${!f}`, `${f#x}`, `$[f]`. */
const COMPLEX_EXPANSION = /\$\{(?![A-Za-z_]\w*\})|\$[[~=^+]/
/** Expansions that set a variable, run its text or reach another one while a value is read. */
const ACTIVE_EXPANSION = /\$\{[^}]*[=@[!]|\$\[|\$\(\([^)]*=/
/** A value that stays one harmless word when it lands in shell text that is parsed again. */
const PLAIN_VALUE = /^[\w./:@%+,=~-]*$/
/** More words of one clause than this that may or may not split: the user decides. */
const MAX_SPLIT_WORDS = 4

const mentions = (text: string, name: string): boolean =>
  new RegExp(`(?<!\\w)${name}(?!\\w)`).test(text)

/** zsh reads `$f[2]` and `$f:h` as a part of the value. */
const takesPart = (text: string, name: string): boolean =>
  new RegExp(`\\$${name}(?:\\[|:[A-Za-z&])`).test(text)

function isActedOn(name: string, platform: string): boolean {
  // Windows does not tell the case of a variable's name.
  const names = platform === 'win32' ? [name, name.toUpperCase()] : [name]
  return names.some((n) => ACTED_ON.some((pattern) => pattern.test(n)))
}

function fill(text: string, values: ReadonlyMap<string, string>, blank?: string): string {
  return text.replace(REFERENCE, (whole, braced?: string, bare?: string) => {
    const value = values.get(braced ?? bare ?? '')
    if (value === undefined) return whole
    return blank === undefined ? value : value.replace(/\s+/g, blank)
  })
}

/** The ways the shell may pass a word on: whole when it was quoted, split when it was not. */
function wordForms(word: string, values: ReadonlyMap<string, string>): string[][] {
  const whole = fill(word, values)
  const split = fill(word, values, '\0').split('\0').filter(Boolean)
  return split.length === 1 && split[0] === whole ? [[whole]] : [[whole], split]
}

function changesVariables(clause: ParsedClause): boolean {
  const { words } = clause
  if (words.some((word) => VARIABLE_BUILTINS.has(word))) return true
  if (words.some((w) => w === 'printf' || w === 'print') && words.some((w) => /^-\w*v/.test(w))) {
    return true
  }
  const at = words.indexOf('set')
  if (at === -1) return false
  // `set -euo pipefail` is fine; `set -a` exports what follows.
  return !words.slice(at + 1).every((w) => /^-[eux]*o?$|^(?:pipefail|errexit|nounset)$/.test(w))
}

function isSafeExport(clause: ParsedClause): boolean {
  if (clause.words.length < 2 || clause.words[0] !== 'export') return false
  return clause.words.slice(1).every((word) => {
    const match = ENV_ASSIGN.exec(word)
    return match ? SAFE_ENV_VAR.test(match[1]!) : SAFE_ENV_VAR.test(word)
  })
}

/**
 * The forms in which a command that sets shell variables is to be judged, the worst one standing:
 * as written without its harmless assignments, and with the values filled in where they are used.
 * Null when nothing is known to be harmless, and the command is judged with its assignments.
 */
export function withoutHarmlessAssignments(
  parsed: ParsedCommand,
  platform: string,
  home: string,
  exportsAssignments = false,
): ParsedCommand[] | null {
  const alone = parsed.clauses.map(
    (clause) =>
      clause.words.length > 0 &&
      !clause.quotedAssignment &&
      clause.words.every((word) => ENV_ASSIGN.test(word)),
  )
  const safeExport = parsed.clauses.map((clause) => isSafeExport(clause))
  const assignmentClauses = parsed.clauses.map((_, i) => alone[i]! || safeExport[i]!)
  const assigned = parsed.clauses
    .flatMap((clause, i) => {
      if (alone[i]) return clause.words
      if (safeExport[i]) return clause.words.slice(1).filter((word) => ENV_ASSIGN.test(word))
      return []
    })
    .map((word) => {
      const match = ENV_ASSIGN.exec(word)!
      return {
        name: match[1]!,
        appends: match[0].endsWith('+='),
        text: word.slice(match[0].length),
      }
    })
  if (assigned.length === 0) return null
  if (exportsAssignments && assigned.some(({ name }) => !SAFE_ENV_VAR.test(name))) return null
  if (assigned.some(({ name }) => !SAFE_ENV_VAR.test(name) && isActedOn(name, platform)))
    return null
  // An array, whose elements are not followed here.
  if (assigned.some(({ text }) => text.startsWith('('))) return null
  if (assigned.some(({ text }) => ACTIVE_EXPANSION.test(text))) return null
  if (parsed.clauses.some((clause, i) => !safeExport[i] && changesVariables(clause))) return null

  const times = new Map<string, number>()
  for (const { name } of assigned) times.set(name, (times.get(name) ?? 0) + 1)
  const known = new Map<string, string>([['HOME', home]])
  const unknown = new Set<string>()
  for (const { name, appends, text } of assigned) {
    const value = fill(text, known)
    if (times.get(name) === 1 && !appends && !/[$`]/.test(value)) known.set(name, value)
    else unknown.add(name)
  }
  known.delete('HOME')

  const uses = parsed.clauses.flatMap((clause, i) => (assignmentClauses[i] ? [] : clause.words))
  const elsewhere = parsed.clauses.flatMap((clause) => [
    ...clause.writeRedirects,
    ...clause.readRedirects,
    clause.heredocBody ?? '',
  ])
  const everywhere = [...uses, ...elsewhere, ...parsed.substitutions]
  if (everywhere.some((text) => COMPLEX_EXPANSION.test(text))) return null
  for (const name of times.keys()) {
    if ([...everywhere, ...assigned.map(({ text }) => text)].some((t) => takesPart(t, name))) {
      return null
    }
  }

  // A value that is not known may only be printed or copied to another variable.
  for (const name of unknown) {
    const own = times.get(name) === 1 ? assigned.find((a) => a.name === name)!.text : ''
    const substitutions = [...parsed.substitutions]
    for (const sub of parsed.substitutions) {
      if (own.includes(sub)) substitutions.splice(substitutions.indexOf(sub), 1)
    }
    if ([...elsewhere, ...substitutions].some((text) => mentions(text, name))) return null
    const onlyNamed = (text: string): boolean =>
      !mentions(text, name) ||
      (!/`|\$[({[]/.test(text.replace(REFERENCE, '')) &&
        !mentions(text.replace(REFERENCE, ' '), name))
    if (!assigned.every((a) => (times.get(name) === 1 && a.name === name) || onlyNamed(a.text))) {
      return null
    }
    for (const [i, clause] of parsed.clauses.entries()) {
      if (assignmentClauses[i] || !clause.words.some((word) => mentions(word, name))) continue
      if (clause.words[0] !== 'echo' || parsed.clauses[i + 1]?.pipedFromPrev) return null
      if (!clause.words.every(onlyNamed)) return null
    }
  }

  // Filled into text that is parsed again, a value with quotes or operators could change its shape.
  for (const [name, value] of known) {
    if (!PLAIN_VALUE.test(value) && parsed.substitutions.some((sub) => mentions(sub, name))) {
      return null
    }
  }

  const forms: string[][][] = []
  for (const [i, clause] of parsed.clauses.entries()) {
    let clauseForms: string[][] = [[]]
    for (const word of assignmentClauses[i] ? [] : clause.words) {
      const next = wordForms(word, known)
      clauseForms = clauseForms.flatMap((form) => next.map((words) => [...form, ...words]))
      if (clauseForms.length > 2 ** MAX_SPLIT_WORDS) return null
    }
    forms.push(clauseForms)
  }
  const written: ParsedCommand = {
    ...parsed,
    clauses: parsed.clauses.map((clause, i) =>
      assignmentClauses[i] ? { ...clause, words: [] } : clause,
    ),
  }
  const count = Math.max(...forms.map((clauseForms) => clauseForms.length))
  const filled = Array.from({ length: count }, (_, n): ParsedCommand => ({
    ...parsed,
    substitutions: parsed.substitutions.map((sub) => fill(sub, known)),
    clauses: parsed.clauses.map((clause, i) => ({
      ...clause,
      words: forms[i]![n % forms[i]!.length]!,
      writeRedirects: clause.writeRedirects.map((target) => fill(target, known)),
      readRedirects: clause.readRedirects.map((target) => fill(target, known)),
      heredocBody: clause.heredocBody === null ? null : fill(clause.heredocBody, known),
    })),
  }))
  return [written, ...filled]
}
