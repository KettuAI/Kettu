// How a program starts, with a Windows `.cmd` or `.bat` run through cmd.exe so that every argument
// reaches the script as given. The session router runs this file too, so it imports nothing.

export interface SpawnWords {
  file: string
  args: string[]
  /** Passed on to `spawn`: cmd.exe reads its own command line, so Node.js must not quote it again. */
  windowsVerbatimArguments: boolean
}

// Everything else is quoted, rather than listing all that cmd.exe or a program's globbing treats
// specially. A trailing backslash is quoted too, for scripts that use `"%~1"`.
const BARE = /^[A-Za-z0-9#$+\-./:@\\_~]*[A-Za-z0-9#$+\-./:@_~]$/
const CMD_EXE = /^(?:.*\\)?cmd(?:\.exe)?$/i

/**
 * Keeps cmd.exe from expanding `%NAME%`, which it does inside quotes as well and for which its
 * command line, unlike a batch file, has no escape. `%cd:~,%` is an empty substring of a variable
 * that always exists, so each `%` is left with no name to pair with.
 */
export function literalPercents(text: string): string {
  return text.replace(/%/g, '%%cd:~,%')
}

/**
 * One argument on a cmd.exe command line. Quotes, not carets, protect the special characters, as
 * they still do when a script passes `%*` on. A quote is doubled, which keeps cmd.exe's quoting
 * balanced and which the C runtime reads as one quote; backslashes before a quote are doubled.
 *
 * The rules are those of Rust's standard library and yt-dlp:
 * https://github.com/rust-lang/rust/blob/master/library/std/src/sys/args/windows.rs
 * https://learn.microsoft.com/cpp/c-language/parsing-c-command-line-arguments
 */
export function quoteBatchArg(arg: string): string {
  if (BARE.test(arg)) return arg
  const quoted = arg.replace(/(\\*)"/g, '$1$1""').replace(/\\+$/, '$&$&')
  return `"${literalPercents(quoted)}"`
}

/** The command line that runs the script `command` with `args`. */
export function batchCommandLine(command: string, args: readonly string[]): string {
  return [`"${literalPercents(command)}"`, ...args.map(quoteBatchArg)].join(' ')
}

/**
 * What to spawn for `command`. With `batch`, a `.cmd` or `.bat`, which Node.js refuses to start by
 * itself (CVE-2024-27980), that is cmd.exe with its extensions on, which `literalPercents` needs,
 * and delayed expansion off, which would take `!NAME!`; the registry can set either otherwise.
 * Throws for a character that ends the command line, since no quoting keeps it.
 */
export function spawnWords(command: string, args: readonly string[], batch: boolean): SpawnWords {
  if (!batch) return { file: command, args: [...args], windowsVerbatimArguments: false }
  if (/["\r\n\0]/.test(command)) {
    throw new Error('The path of a .cmd or .bat file cannot contain a quote or a line break')
  }
  if (args.some((arg) => /[\r\n\0]/.test(arg))) {
    throw new Error('An argument with a line break cannot be passed to a .cmd or .bat file')
  }
  const comspec = process.env.comspec ?? ''
  return {
    file: CMD_EXE.test(comspec) ? comspec : 'cmd.exe',
    args: ['/e:on', '/v:off', '/d', '/s', '/c', `"${batchCommandLine(command, args)}"`],
    windowsVerbatimArguments: true,
  }
}
