// One command as a line to paste into a shell, each argument passed on exactly as it is.

const PLAIN_POSIX = /^[A-Za-z0-9_@%+=:,./-]+$/
const PLAIN_WINDOWS = /^[A-Za-z0-9_+=:./\\-]+$/

/** For sh, bash, zsh and fish. */
export function posixCommandLine(argv: readonly string[]): string {
  return argv
    .map((arg) => (PLAIN_POSIX.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`))
    .join(' ')
}

/** For PowerShell, which runs a quoted path only after `&` and takes curly quotes as quotes. */
export function powershellCommandLine(argv: readonly string[]): string {
  const line = argv
    .map((arg) =>
      PLAIN_WINDOWS.test(arg)
        ? arg
        : `'${arg.replace(/['\u2018-\u201b]/g, (quote) => quote + quote)}'`,
    )
    .join(' ')
  return line.startsWith("'") ? `& ${line}` : line
}

/**
 * For the Command Prompt. It expands `%NAME%` even between quotes, and a caret escapes only outside
 * them, so each percent sign stands outside the quotes with one.
 */
export function cmdCommandLine(argv: readonly string[]): string {
  return argv
    .map((arg) => (PLAIN_WINDOWS.test(arg) ? arg : `"${arg.replaceAll('%', '"^%"')}"`))
    .join(' ')
}
