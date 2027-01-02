// A program's command line as the plugin's page shows it, with what looks like a secret masked.

import { REDACTED } from '@shared/log/redact'
import { secretKind } from '@shared/secret-shapes'

const WORD =
  '(?:token|secret|passwo?r?d|passphrase|pass|credentials?|api-?key|private-?key|access-?key|auth|authorization|bearer|cookie|jwt|pat)'
/** An option named for a secret, whose value follows it or is the next argument. */
const SECRET_OPTION = new RegExp(`^--?(?:[\\w.]+-)*${WORD}(?:-[\\w.-]+)?$`, 'i')
const SECRET_OPTION_VALUE = new RegExp(`^(--?(?:[\\w.]+-)*${WORD}(?:-[\\w.-]+)?=)[\\s\\S]+$`, 'i')
/** curl's `-u name:password`, and the like. */
const USER_OPTION = /^(?:-u|-U|--user|--proxy-user)$/
const HEADER = new RegExp(`^([\\w-]*${WORD}[\\w-]*\\s*:\\s*)[\\s\\S]+$`, 'i')

/** The same in a line for the shell, where only quotes tell the arguments apart. */
const VALUE = `(?:"(?:[^"\\\\]|\\\\.)*"?|'[^']*'?|[^\\s"';|&]+)+`
const LINE_OPTION = new RegExp(
  `(^|\\s)(--?(?:[\\w.]+-)*${WORD}(?:-[\\w.-]+)?(?:=|\\s+))${VALUE}`,
  'gi',
)
const LINE_USER = new RegExp(`(^|\\s)((?:-u|-U|--user|--proxy-user)(?:=|\\s+))${VALUE}`, 'g')
const LINE_HEADER = new RegExp(`([\\w-]*${WORD}[\\w-]*\\s*:\\s*)[^"'\\n]+`, 'gi')

function maskArgs(args: readonly string[]): string[] {
  let next = false
  return args.map((arg) => {
    const masked = next && arg !== '' ? REDACTED : maskArg(arg)
    next = !next && (SECRET_OPTION.test(arg) || USER_OPTION.test(arg))
    return masked
  })
}

function maskArg(arg: string): string {
  const masked = arg.replace(SECRET_OPTION_VALUE, `$1${REDACTED}`).replace(HEADER, `$1${REDACTED}`)
  return masked === arg && secretKind(arg) !== null ? REDACTED : masked
}

function quoted(arg: string): string {
  if (arg.includes(REDACTED) || /^[\w@%+=:,./\\~-]+$/.test(arg)) return arg
  return `'${arg.replaceAll("'", "'\\''")}'`
}

/**
 * The line that ran, with every secret masked. `redact` masks the ones Kettu knows, and the shapes
 * that no name gives away. With `shell`, `command` is the whole line.
 */
export function commandLine(
  command: string,
  args: readonly string[],
  shell: boolean,
  redact: (text: string) => string,
): string {
  const line = shell
    ? command
        .replace(LINE_OPTION, `$1$2${REDACTED}`)
        .replace(LINE_USER, `$1$2${REDACTED}`)
        .replace(LINE_HEADER, `$1${REDACTED}`)
    : [command, ...maskArgs(args)].map(quoted).join(' ')
  const masked = redact(line)
  return secretKind(masked.replaceAll(REDACTED, '')) === null
    ? masked
    : `${redact(firstWord(command))} ${REDACTED}`
}

function firstWord(command: string): string {
  return /^\s*[\w@%+:,./\\~-]+/.exec(command)?.[0]?.trim() ?? ''
}
