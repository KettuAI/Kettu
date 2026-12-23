// The machines of the user's own SSH config, for Add host's SSH tab. Only `Host` and `Include`
// lines are read, as OpenSSH reads them; each alias is then resolved by the system's `ssh -G`, so
// the address, user, port and jump hosts are what `ssh <alias>` uses. Kettu never writes the
// config and never opens a key file.

import { execFile } from 'node:child_process'
import { glob, readFile } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import path from 'node:path'
import {
  MAX_SSH_CONFIG_HOSTS,
  parseSshTarget,
  sameSshAddress,
  type KnownHost,
  type SshConfigHost,
  type SshConfigHosts,
} from '@shared/remote/hosts'
import { validateSshAlias } from '@shared/ssh-vault'

/** How deep `Include` may nest, as in OpenSSH. */
const MAX_DEPTH = 16

/** How many `ssh -G` run at once, so a long config cannot flood the process table. */
export const RESOLVE_CONCURRENCY = 4

/** How long one `ssh -G` may take. */
export const RESOLVE_TIMEOUT_MS = 5_000

/** Code hosts that take SSH logins for Git alone, which no daemon or shell can run on. */
const GIT_HOSTS: ReadonlySet<string> = new Set([
  'github.com',
  'ssh.github.com',
  'gitlab.com',
  'altssh.gitlab.com',
  'bitbucket.org',
  'gitee.com',
  'ssh.dev.azure.com',
  'codeberg.org',
  'git.sr.ht',
  'source.developers.google.com',
])

export const isGitHost = (hostname: string): boolean => GIT_HOSTS.has(hostname.toLowerCase())

/** True when a resolved SSH target only serves Git (user `git` or a known code hosting domain). */
export const isGitOnlySshHost = (hostname: string, username: string): boolean =>
  username.trim().toLowerCase() === 'git' || isGitHost(hostname)

/** Default `~/.ssh/config` path for `home` and `platform`. */
export function defaultSshConfigFile(
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  const join = platform === 'win32' ? path.win32 : path.posix
  return join.join(home, '.ssh', 'config')
}

/**
 * Returns `['-F', '<home>/.ssh/config']` only when `home` differs from the OS passwd home
 * (`userInfo().homedir`), because OpenSSH ignores `$HOME` on POSIX when locating the user config.
 * When `$HOME` matches `userInfo().homedir`, returns `[]` so `/etc/ssh/ssh_config` still applies.
 */
export function customSshConfigArgs(
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform === 'win32') return []
  try {
    const pwHome = userInfo().homedir
    if (!pwHome || path.resolve(home) === path.resolve(pwHome)) return []
    return ['-F', defaultSshConfigFile(home, platform)]
  } catch {
    return []
  }
}

/**
 * A config line's keyword, lowercased, and its arguments, split as OpenSSH splits them: a space
 * or one `=` after the keyword, quotes and backslash escapes in the arguments, and a `#` that
 * starts an argument ending the line. Null for a blank line, a comment, or unbalanced quotes.
 */
export function configLine(line: string): { keyword: string; args: string[] } | null {
  const head = /^[ \t]*([^ \t\r\n="']+)[ \t]*(?:=[ \t]*)?/.exec(line)
  if (!head || head[1]!.startsWith('#')) return null
  const args: string[] = []
  const rest = line.slice(head[0].length).replace(/[ \t\r\n\f]+$/, '')
  let i = 0
  while (i < rest.length) {
    if (rest[i] === ' ' || rest[i] === '\t') {
      i++
      continue
    }
    if (rest[i] === '#') break
    let arg = ''
    let quote = ''
    for (; i < rest.length; i++) {
      const char = rest[i]!
      const next = rest[i + 1]
      if (char === '\\') {
        if (next === "'" || next === '"' || next === '\\' || (!quote && next === ' ')) {
          arg += next
          i++
        } else arg += char
      } else if (!quote && (char === ' ' || char === '\t')) break
      else if (!quote && (char === '"' || char === "'")) quote = char
      else if (quote && char === quote) quote = ''
      else arg += char
    }
    if (quote) return null
    args.push(arg)
  }
  return { keyword: head[1]!.toLowerCase(), args }
}

/** The alias a `Host` line gives: its first pattern with no wildcard, negation or class. */
export function hostAlias(patterns: string[]): string | null {
  return patterns.find((pattern) => pattern.length > 0 && !/[*?![]/.test(pattern)) ?? null
}

/** The `Host` aliases and `Include` arguments of one config file, in order. */
export function configEntries(
  text: string,
): ({ kind: 'host'; alias: string } | { kind: 'include'; paths: string[] })[] {
  const entries: ({ kind: 'host'; alias: string } | { kind: 'include'; paths: string[] })[] = []
  for (const line of text.split('\n')) {
    const parsed = configLine(line)
    if (!parsed || parsed.args.length === 0) continue
    if (parsed.keyword === 'host') {
      const alias = hostAlias(parsed.args)
      if (alias !== null) entries.push({ kind: 'host', alias })
    } else if (parsed.keyword === 'include') {
      entries.push({ kind: 'include', paths: parsed.args })
    }
  }
  return entries
}

/** What reading the config gave: its aliases in order, or the file that could not be read. */
export type ConfigAliases = { aliases: string[] } | { failed: { path: string; detail: string } }

/** One `Host` alias paired with the config file that defined it. */
export interface ConfigAliasSource {
  alias: string
  file: string
}

export type ConfigAliasesWithSource =
  { entries: ConfigAliasSource[] } | { failed: { path: string; detail: string } }

interface ReadOptions {
  home: string
  platform?: NodeJS.Platform
}

/** `~` and `~/` expanded, and a relative path taken from `~/.ssh`, as OpenSSH does. */
function includePath(arg: string, { home, platform = process.platform }: ReadOptions): string {
  const join = platform === 'win32' ? path.win32 : path.posix
  if (arg === '~') return home
  if (arg.startsWith('~/') || (platform === 'win32' && arg.startsWith('~\\'))) {
    return join.join(home, arg.slice(2))
  }
  // Another user's home, which only ssh can look up: it reads as missing.
  if (arg.startsWith('~')) return arg
  return join.isAbsolute(arg) ? arg : join.join(home, '.ssh', arg)
}

const hasGlob = (pattern: string): boolean => /[*?[]/.test(pattern)

async function matches(pattern: string, platform: NodeJS.Platform): Promise<string[]> {
  if (!hasGlob(pattern)) return [pattern]
  const found: string[] = []
  // Node's glob takes forward slashes, which Windows accepts too.
  for await (const entry of glob(platform === 'win32' ? pattern.replace(/\\/g, '/') : pattern)) {
    found.push(entry)
  }
  // In the order glob(3) gives them.
  return found.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException)?.code

/**
 * The aliases of the user's SSH config at `file`, following `Include`, recording the file that
 * defined each alias. Each file is read once so an Include loop terminates.
 */
export async function readConfigAliasesWithSource(
  file: string,
  options: ReadOptions,
): Promise<ConfigAliasesWithSource> {
  const platform = options.platform ?? process.platform
  const entries: ConfigAliasSource[] = []
  const seen = new Set<string>()
  const read = new Set<string>()
  const visit = async (
    at: string,
    depth: number,
  ): Promise<{ path: string; detail: string } | null> => {
    const key = path.resolve(at)
    if (read.has(key) || depth > MAX_DEPTH) return null
    read.add(key)
    let text: string
    try {
      text = await readFile(at, 'utf8')
    } catch (error) {
      // A folder an `Include` glob matched reads as empty, as for ssh.
      if (errorCode(error) === 'ENOENT' || errorCode(error) === 'EISDIR') return null
      return { path: at, detail: error instanceof Error ? error.message : String(error) }
    }
    for (const entry of configEntries(text)) {
      if (entry.kind === 'host') {
        if (!seen.has(entry.alias)) {
          seen.add(entry.alias)
          entries.push({ alias: entry.alias, file: at })
        }
        continue
      }
      for (const arg of entry.paths) {
        for (const match of await matches(includePath(arg, options), platform)) {
          const failed = await visit(match, depth + 1)
          if (failed) return failed
        }
      }
    }
    return null
  }
  const failed = await visit(file, 0)
  return failed ? { failed } : { entries }
}

/**
 * The aliases of the user's SSH config at `file`, following `Include`: each file read once, so
 * a loop ends, and a missing one skipped as ssh skips it.
 */
export async function readConfigAliases(
  file: string,
  options: ReadOptions,
): Promise<ConfigAliases> {
  const result = await readConfigAliasesWithSource(file, options)
  if ('failed' in result) return result
  return { aliases: result.entries.map((entry) => entry.alias) }
}

/** Expanded fields printed by `ssh -G <alias>`. */
export interface ResolvedSshConfig {
  user: string
  hostname: string
  port: number
  proxyJump?: string
  proxyCommand?: string
  hostKeyAlias?: string
  userKnownHostsFiles: string[]
  globalKnownHostsFiles: string[]
  identityFiles: string[]
  identityAgent?: string
  hashKnownHosts: boolean
}

function expandSshPath(raw: string, home: string, platform: NodeJS.Platform): string {
  const join = platform === 'win32' ? path.win32 : path.posix
  if (raw === '~') return home
  if (raw.startsWith('~/') || (platform === 'win32' && raw.startsWith('~\\'))) {
    return join.join(home, raw.slice(2))
  }
  return raw
}

/**
 * Splits a `userknownhostsfile` / `globalknownhostsfile` value from `ssh -G` into paths.
 * `ssh -G` prints paths separated by spaces without quotes, so spaces inside a path are kept
 * whenever the next token does not begin a new path (`~/`, `/`, drive letter, or `none`).
 */
export function splitSshFileList(
  raw: string,
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  const tokens: string[] = []
  let i = 0
  while (i < trimmed.length) {
    while (i < trimmed.length && (trimmed[i] === ' ' || trimmed[i] === '\t')) i++
    if (i >= trimmed.length) break
    if (trimmed[i] === '"' || trimmed[i] === "'") {
      const quote = trimmed[i++]!
      let value = ''
      while (i < trimmed.length && trimmed[i] !== quote) value += trimmed[i++]
      if (i < trimmed.length) i++
      if (value) tokens.push(value)
      continue
    }
    const start = i
    while (i < trimmed.length && trimmed[i] !== ' ' && trimmed[i] !== '\t') i++
    const word = trimmed.slice(start, i)
    const startsPath =
      word === 'none' ||
      word.startsWith('~/') ||
      word.startsWith('~\\') ||
      word.startsWith('/') ||
      word.startsWith('\\\\') ||
      /^[A-Za-z]:[/\\]/.test(word)
    if (tokens.length > 0 && !startsPath) {
      tokens[tokens.length - 1] = `${tokens[tokens.length - 1]!} ${word}`
    } else {
      tokens.push(word)
    }
  }
  const out: string[] = []
  for (const token of tokens) {
    if (!token || token.toLowerCase() === 'none') continue
    const expanded = expandSshPath(token, home, platform)
    if (!out.includes(expanded)) out.push(expanded)
  }
  return out
}

/** Parses full resolved connection parameters from `ssh -G` output, or null when incomplete. */
export function parseResolvedConfig(
  stdout: string,
  options?: { home?: string; platform?: NodeJS.Platform },
): ResolvedSshConfig | null {
  const home = options?.home ?? homedir()
  const platform = options?.platform ?? process.platform
  const fields = new Map<string, string>()
  const identityFiles: string[] = []
  const userKnownHostsFiles: string[] = []
  const globalKnownHostsFiles: string[] = []

  for (const line of stdout.replace(/\r/g, '').split('\n')) {
    const space = line.indexOf(' ')
    if (space <= 0) continue
    const key = line.slice(0, space).toLowerCase()
    const val = line.slice(space + 1).trim()
    if (key === 'identityfile') {
      if (val && val.toLowerCase() !== 'none') {
        identityFiles.push(expandSshPath(val, home, platform))
      }
      continue
    }
    if (key === 'userknownhostsfile') {
      for (const filePath of splitSshFileList(val, home, platform)) {
        if (!userKnownHostsFiles.includes(filePath)) userKnownHostsFiles.push(filePath)
      }
      continue
    }
    if (key === 'globalknownhostsfile') {
      for (const filePath of splitSshFileList(val, home, platform)) {
        if (!globalKnownHostsFiles.includes(filePath)) globalKnownHostsFiles.push(filePath)
      }
      continue
    }
    if (!fields.has(key)) fields.set(key, val)
  }

  const hostname = fields.get('hostname')
  const user = fields.get('user')
  const port = Number(fields.get('port') ?? '22')
  if (!hostname || !user || !Number.isSafeInteger(port) || port < 1 || port > 65535) return null
  const jump = fields.get('proxyjump')
  const proxyCommand = fields.get('proxycommand')
  const hostKeyAlias = fields.get('hostkeyalias')
  const identityAgent = fields.get('identityagent')
  const hashKnownHosts = fields.get('hashknownhosts')?.toLowerCase() === 'yes'

  return {
    user,
    hostname,
    port,
    ...(jump && jump.toLowerCase() !== 'none' ? { proxyJump: jump } : {}),
    ...(proxyCommand && proxyCommand.toLowerCase() !== 'none' ? { proxyCommand } : {}),
    ...(hostKeyAlias && hostKeyAlias.toLowerCase() !== 'none' ? { hostKeyAlias } : {}),
    userKnownHostsFiles,
    globalKnownHostsFiles,
    identityFiles,
    ...(identityAgent && identityAgent.toLowerCase() !== 'none'
      ? { identityAgent: expandSshPath(identityAgent, home, platform) }
      : {}),
    hashKnownHosts,
  }
}

/** What `ssh -G` printed of a machine, or null when it names no host. */
export function parseResolved(
  stdout: string,
): Pick<SshConfigHost, 'user' | 'hostname' | 'port' | 'proxyJump'> | null {
  const parsed = parseResolvedConfig(stdout)
  if (!parsed) return null
  return {
    user: parsed.user,
    hostname: parsed.hostname,
    port: parsed.port,
    ...(parsed.proxyJump ? { proxyJump: parsed.proxyJump } : {}),
  }
}

/** Resolves one SSH config alias via `ssh -G` (or an injected resolver in tests). */
export async function resolveSshConfigAlias(
  alias: string,
  options?: { resolve?: Resolve; home?: string; platform?: NodeJS.Platform },
): Promise<{ ok: true; config: ResolvedSshConfig } | { ok: false; reason: 'missing' | 'failed' }> {
  const resolve = options?.resolve ?? createSystemResolve(options?.home, options?.platform)
  const answer = await resolve(alias)
  if (answer === 'missing' || answer === 'failed') return { ok: false, reason: answer }
  const config = parseResolvedConfig(answer.stdout, options)
  if (!config) return { ok: false, reason: 'failed' }
  return { ok: true, config }
}

/** Runs `ssh -G` on an alias: what it printed, or why it gave nothing. */
export type Resolve = (alias: string) => Promise<{ stdout: string } | 'missing' | 'failed'>

/** Creates a resolver running the system `ssh -G`, honoring a custom `$HOME` when overridden. */
export function createSystemResolve(
  home?: string,
  platform: NodeJS.Platform = process.platform,
): Resolve {
  const extra = customSshConfigArgs(home, platform)
  return (alias) =>
    new Promise((resolve) => {
      execFile(
        'ssh',
        [...extra, '-G', '--', alias],
        { timeout: RESOLVE_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 },
        (error, stdout) => {
          if (errorCode(error) === 'ENOENT') resolve('missing')
          else resolve(error ? 'failed' : { stdout })
        },
      )
    })
}

/** The system's `ssh -G`, killed once it takes too long. */
export const systemResolve: Resolve = (alias) => createSystemResolve()(alias)

/** One resolved entry from `~/.ssh/config` for Managed SSH Server discovery. */
export interface SshConfigEntry extends ResolvedSshConfig {
  alias: string
  configFile: string
  gitOnly: boolean
}

export type SshConfigEntriesResult =
  | { state: 'ok'; entries: SshConfigEntry[]; nonAscii?: string[] }
  | { state: 'failed'; reason: 'ssh_missing' }
  | { state: 'failed'; reason: 'unreadable'; path: string; detail: string }

/**
 * Resolves all concrete `Host` entries in the user's SSH config (following `Include`), including
 * Git-only hosts marked with `gitOnly: true` so the Managed SSH import UI can show them unchecked.
 * `nonAscii` has the aliases that are not ASCII, which `ssh` itself may refuse to resolve.
 */
export async function listSshConfigEntries(
  options: {
    home?: string
    file?: string
    platform?: NodeJS.Platform
    resolve?: Resolve
  } = {},
): Promise<SshConfigEntriesResult> {
  const home = options.home ?? homedir()
  const platform = options.platform ?? process.platform
  const file = options.file ?? defaultSshConfigFile(home, platform)
  const read = await readConfigAliasesWithSource(file, { home, platform })
  if ('failed' in read) return { state: 'failed', reason: 'unreadable', ...read.failed }
  const sources = read.entries.filter((entry) => parseSshTarget(entry.alias) === entry.alias)
  const nonAscii = sources
    .map((source) => source.alias)
    .filter((alias) => validateSshAlias(alias) === 'nonAscii')
  const resolve = options.resolve ?? createSystemResolve(home, platform)
  const found: (SshConfigEntry | null)[] = []
  let next = 0
  let kept = 0
  let missing = false
  const work = async (): Promise<void> => {
    while (next < sources.length && kept < MAX_SSH_CONFIG_HOSTS && !missing) {
      const index = next++
      const source = sources[index]!
      const answer = await resolve(source.alias)
      if (answer === 'missing') missing = true
      const resolved =
        typeof answer === 'object' ? parseResolvedConfig(answer.stdout, { home, platform }) : null
      if (!resolved) continue
      found[index] = {
        alias: source.alias,
        configFile: source.file,
        gitOnly: isGitOnlySshHost(resolved.hostname, resolved.user),
        ...resolved,
      }
      kept++
    }
  }
  await Promise.all(Array.from({ length: RESOLVE_CONCURRENCY }, work))
  if (missing) return { state: 'failed', reason: 'ssh_missing' }
  return {
    state: 'ok',
    entries: found
      .filter((entry): entry is SshConfigEntry => entry != null)
      .slice(0, MAX_SSH_CONFIG_HOSTS),
    ...(nonAscii.length > 0 ? { nonAscii } : {}),
  }
}

/**
 * The machines of the user's SSH config Add host lists: each alias ssh resolves, in the config's
 * order, at most `RESOLVE_CONCURRENCY` at once and `MAX_SSH_CONFIG_HOSTS` in all, the code hosts
 * left out, and each named with the known host already added at that alias.
 */
export async function listSshConfigHosts(options: {
  known: readonly KnownHost[]
  home?: string
  file?: string
  platform?: NodeJS.Platform
  resolve?: Resolve
}): Promise<SshConfigHosts> {
  const result = await listSshConfigEntries(options)
  if (result.state !== 'ok') return result
  const hosts: SshConfigHost[] = result.entries
    .filter((entry) => !isGitHost(entry.hostname))
    .map((entry) => ({
      alias: entry.alias,
      user: entry.user,
      hostname: entry.hostname,
      port: entry.port,
      ...(entry.proxyJump ? { proxyJump: entry.proxyJump } : {}),
    }))
  return {
    state: 'ok',
    hosts: hosts.map((host) => {
      const added = options.known.find(
        (known) => !known.removed && known.ssh && sameSshAddress(known.ssh, { target: host.alias }),
      )
      return added ? { ...host, hostId: added.id } : host
    }),
  }
}
