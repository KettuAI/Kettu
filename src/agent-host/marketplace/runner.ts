// The command line that runs a registry entry's package with npx or uvx. Both take their own
// options first, and the first word that is no option is what they run: every word after it goes to
// the program. An entry may list its words in another order, so they are put in place here, and the
// finished line is then read back the way the runner reads it.

export type Runner = 'npx' | 'uvx'

interface Options {
  /** Options that take no value. */
  switches: ReadonlySet<string>
  /** Options that take one, and the values Kettu lets through. */
  valued: ReadonlyMap<string, RegExp>
  /** The option that names the package when the first word names a command of it. */
  from: readonly string[]
  /**
   * For a runner that skips an option it does not know: its own options that change what it runs or
   * from where. Any other unknown option is the program's. Without it, every unknown one is refused.
   */
  refused?: ReadonlySet<string>
}

const ANY = /^/
// A version or a requirement from the index: no URL and no path, which could bring other code.
const FROM_INDEX = /^[^:/\\]+$/

// Only options that leave alone which package runs and where it comes from. The runner is never
// handed another: whether it takes the next word as its value is not known, and that word may be
// the package.
const OPTIONS: Record<Runner, Options> = {
  npx: {
    switches: new Set([
      ...['-y', '--yes', '-q', '--quiet', '--silent', '--offline', '--prefer-offline'],
      ...['--prefer-online', '--ignore-scripts', '--no-audit', '--no-fund', '--no-progress'],
      '--no-update-notifier',
    ]),
    valued: new Map([
      ['-p', ANY],
      ['--package', ANY],
      ['--allow-remote', ANY],
      ['--allow-scripts', ANY],
      ['--loglevel', ANY],
      ['--registry', /^https:\/\/registry\.npmjs\.org\/?$/],
    ]),
    from: ['-p', '--package'],
    refused: new Set([
      ...['-c', '--call', '-w', '--workspace', '--workspaces', '--prefix', '--shell', '--'],
      ...['--script-shell', '--node-options', '--userconfig', '--globalconfig', '--no-install'],
    ]),
  },
  uvx: {
    switches: new Set([
      ...['-q', '--quiet', '-v', '--verbose', '-n', '--no-cache', '-U', '--upgrade', '--refresh'],
      ...['--reinstall', '--isolated', '--offline', '--no-progress', '--no-config', '--no-sources'],
      ...['--no-env-file', '--no-build', '--no-binary', '--compile-bytecode', '--managed-python'],
      ...['--no-managed-python', '--no-python-downloads', '--native-tls', '--system-certs'],
    ]),
    valued: new Map([
      ['--from', ANY],
      ['-w', FROM_INDEX],
      ['--with', FROM_INDEX],
      ['-p', FROM_INDEX],
      ['--python', FROM_INDEX],
      ['--color', ANY],
      ['--exclude-newer', ANY],
      ['--exclude-newer-package', ANY],
      ['--link-mode', ANY],
      ['--no-binary-package', ANY],
      ['--no-build-package', ANY],
      ['--prerelease', ANY],
      ['--python-platform', ANY],
      ['--refresh-package', ANY],
      ['--reinstall-package', ANY],
      ['--resolution', ANY],
      ['--torch-backend', ANY],
      ['-P', ANY],
      ['--upgrade-package', ANY],
    ]),
    from: ['--from'],
  },
}

// A command of a package is a plain name. These start another program or package instead.
const COMMAND = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const LAUNCHERS = new Set([
  ...['npx', 'npm', 'pnpm', 'pnpx', 'yarn', 'yarnpkg', 'corepack', 'node', 'bun', 'bunx', 'deno'],
  ...['uvx', 'uv', 'pip', 'pipx', 'docker', 'podman', 'env', 'sh', 'bash', 'zsh', 'dash', 'fish'],
  ...['cmd', 'powershell', 'pwsh'],
])
const PIP = /^pip[\d.]+$/
const PYTHON = /^python[\d.]*$/

interface Line {
  /** The words before what runs: the runner's options, each with its value. */
  options: { name: string; value?: string; words: string[] }[]
  /** What runs, and the words the program gets. */
  rest: string[]
}

/**
 * The words as the runner takes them apart, with an option that is the program's among the
 * program's words; null when Kettu does not know how the runner would take them.
 */
function read(runner: Runner, words: readonly string[]): Line | null {
  const { switches, valued, refused } = OPTIONS[runner]
  const options: Line['options'] = []
  let at = 0
  while (at < words.length && words[at]!.startsWith('-')) {
    const word = words[at]!
    if (switches.has(word)) {
      options.push({ name: word, words: [word] })
      at += 1
      continue
    }
    const equals = word.startsWith('--') ? word.indexOf('=') : -1
    const name = equals < 0 ? word : word.slice(0, equals)
    const value = equals < 0 ? words[at + 1] : word.slice(equals + 1)
    if (!valued.has(name) && refused && !refused.has(name)) break
    if (!value || value.startsWith('-') || !valued.get(name)?.test(value)) return null
    const took = equals < 0 ? 2 : 1
    options.push({ name, value, words: words.slice(at, at + took) })
    at += took
  }
  return { options, rest: words.slice(at) }
}

/** A Python package's name as the index compares it. */
function normal(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, '-')
}

/**
 * Whether a word names the entry's package, at any version of the registry's: not one at a URL, a
 * path or an alias (`name@npm:other`), which is other code under the same name. With the extras a
 * Python one asks for.
 */
function naming(runner: Runner, word: string, identifier: string): { extras: string } | null {
  if (runner === 'npx') {
    if (!word.startsWith(identifier)) return null
    return /^(?:@[\w.^~<>=*+-]+)?$/.test(word.slice(identifier.length)) ? { extras: '' } : null
  }
  const match = /^([\w.-]*\w)(\[[\w.,\s-]*\])?\s*(?:@[\w.+!-]+|[<>=!~][\w.*+!<>=~,\s-]*)?$/.exec(
    word,
  )
  if (!match || normal(match[1]!) !== normal(identifier)) return null
  return { extras: match[2] ?? '' }
}

/** Whether the runner, given these words, runs the entry's package. */
function runsPackage(runner: Runner, words: readonly string[], identifier: string): boolean {
  const line = read(runner, words)
  const command = line?.rest[0]
  if (!line || command === undefined || command.startsWith('-')) return false
  const { from } = OPTIONS[runner]
  const packages = line.options.filter((option) => from.includes(option.name))
  if (packages.length === 0) return naming(runner, command, identifier) !== null
  if (!packages.every((option) => naming(runner, option.value!, identifier))) return false
  // uvx takes one `--from` only.
  if (runner === 'uvx' && packages.length > 1) return false
  if (!COMMAND.test(command)) return false
  const program = command.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '')
  if (LAUNCHERS.has(program) || PIP.test(program)) return false
  if (!PYTHON.test(program)) return true
  // Python itself may run a module of the package.
  const [, flag, module] = line.rest
  const name = normal(identifier)
  return (
    flag === '-m' &&
    module !== undefined &&
    (normal(module) === name || normal(module).startsWith(`${name}-`))
  )
}

/**
 * The words after `npx -y` or `uvx` for a package: the runner's options, then the package or the
 * command `--package` or `--from` takes from it, then what the program gets. Null when the line
 * would run anything but that package, or Kettu cannot tell.
 */
export function runnerArgs(
  runner: Runner,
  pkg: { identifier: string; version: string },
  runtimeWords: readonly string[],
  packageWords: readonly string[],
): string[] | null {
  const { identifier, version } = pkg
  const { from } = OPTIONS[runner]
  const pinned = (extras: string) =>
    runner === 'npx' ? `${identifier}@${version}` : `${identifier}${extras}==${version}`
  let line: Line | null = null
  // A `--package` or `--from` left open at the end takes the package that comes next, and the
  // package's own words then start with the command.
  if (from.includes(runtimeWords.at(-1) ?? '')) {
    const taken = read(runner, [...runtimeWords, pinned('')])
    if (taken?.rest.length === 0) {
      line = { options: taken.options, rest: [...packageWords] }
      packageWords = []
    }
  }
  line ??= read(runner, runtimeWords)
  if (!line) return null
  const first = line.rest[0]
  // An entry that names its package among the runtime's words does not mean it for the program.
  const named = first === undefined ? null : naming(runner, first, identifier)
  const program = [...(named ? line.rest.slice(1) : line.rest), ...packageWords]
  const sourced = line.options.some((option) => from.includes(option.name))
  const words = (options: Line['options']) => options.flatMap((option) => option.words)
  let out: string[]
  if (!sourced) {
    out = [...words(line.options), pinned(named?.extras ?? ''), ...program]
  } else if (first !== undefined && !named) {
    out = [...words(line.options), ...program]
  } else if (runner === 'uvx') {
    // Without a command `--from` runs nothing; uvx's default is the one named like the package.
    out = [...words(line.options), identifier, ...program]
  } else {
    // npx picks a package's own command only when it is given the package alone.
    const foreign = line.options.some(
      (option) => from.includes(option.name) && !naming(runner, option.value!, identifier),
    )
    if (foreign) return null
    const rest = line.options.filter((option) => !from.includes(option.name))
    out = [...words(rest), pinned(''), ...program]
  }
  return runsPackage(runner, out, identifier) ? out : null
}
