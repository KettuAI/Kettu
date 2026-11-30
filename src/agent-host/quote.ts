// Shell quoting for commands shown to the user or typed into a terminal.

import type { Platform } from '@shared/platform'

export type ShellKind = 'posix' | 'powershell' | 'cmd'

// A leading `=` expands in zsh and `^` is a zsh glob operator, so neither is left bare.
const POSIX_SAFE = /^[A-Za-z0-9_\-+.,/:@%][A-Za-z0-9_\-+=.,/:@%]*$/
// PowerShell treats spaces, `$`, `,`, `@`, `%`, `;`, quotes and punctuation specially.
const PS_SAFE = /^[A-Za-z0-9_\-+.:/\\][A-Za-z0-9_\-+=.:/\\]*$/
// cmd.exe treats these specially outside quotes; whitespace splits arguments.
const CMD_UNSAFE = /[\s&|<>()^"%!,;=]/

/** POSIX shells: single quotes, with embedded single quotes closed, escaped and reopened. */
export function quotePosix(arg: string): string {
  if (arg !== '' && POSIX_SAFE.test(arg)) return arg
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

/** PowerShell (5.1 and 7+): single quotes, with embedded single quotes doubled. */
export function quotePowerShell(arg: string): string {
  if (arg !== '' && PS_SAFE.test(arg)) return arg
  return `'${arg.replace(/'/g, "''")}'`
}

/** cmd.exe: double quotes, with embedded double quotes doubled. Windows paths cannot hold `"`. */
export function quoteCmd(arg: string): string {
  if (arg !== '' && !CMD_UNSAFE.test(arg)) return arg
  return `"${arg.replace(/"/g, '""')}"`
}

export interface CommandLine {
  command: string
  args: readonly string[]
  env?: Readonly<Record<string, string>>
}

/** Formats `line` for a specific shell syntax (`posix`, `powershell`, or `cmd`). */
export function formatCommandForShell(line: CommandLine, shell: ShellKind): string {
  const env = Object.entries(line.env ?? {})
  if (shell === 'posix') {
    const words = [line.command, ...line.args].map(quotePosix).join(' ')
    if (env.length === 0) return words
    return `${env.map(([name, value]) => `${name}=${quotePosix(value)}`).join(' ')} ${words}`
  }
  if (shell === 'cmd') {
    const words = [line.command, ...line.args].map(quoteCmd).join(' ')
    if (env.length === 0) return words
    return `${env.map(([name, value]) => `set ${quoteCmd(`${name}=${value}`)}`).join(' && ')} && ${words}`
  }
  // PowerShell: quoted executable paths require the call operator `&`.
  const quotedCmd = quotePowerShell(line.command)
  const invoked = quotedCmd.startsWith("'") ? `& ${quotedCmd}` : quotedCmd
  const rest = line.args.map(quotePowerShell).join(' ')
  const words = rest ? `${invoked} ${rest}` : invoked
  if (env.length === 0) return words
  const prefix = env
    .map(([name, value]) => `$env:${name}='${value.replace(/'/g, "''")}'`)
    .join('; ')
  return `${prefix}; ${words}`
}

/**
 * The command as one line for the platform's default interactive shell:
 * POSIX on macOS/Linux, PowerShell on Windows (matching Kettu's built-in terminal).
 */
export function formatCommand(line: CommandLine, platform: Platform, shell?: ShellKind): string {
  const target: ShellKind = shell ?? (platform === 'win32' ? 'powershell' : 'posix')
  return formatCommandForShell(line, target)
}
