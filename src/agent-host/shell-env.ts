// The environment agents run in: the login shell's, resolved once the way VS Code does it,
// because apps started from the Dock or a desktop launcher get a minimal PATH.

import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import type { EnvironmentInfo } from '@shared/agent-host'
import type { NodeRuntime } from '@shared/host-control'
import { withLongPaths } from '@shared/git'
import type { Platform } from '@shared/platform'
import {
  isUnusableSavedCustomProxyUrl,
  normalizeCustomProxyUrl,
  resolveEffectiveAgentProxy,
  type AgentProxySettings,
  type ProxySettings,
} from '@shared/settings'
import { harnessOf, type AgentId } from '@shared/agents'
import { readsSocksProxy } from '@shared/socks-support'
import { powerShellScriptArgs } from '@shared/windows-shell'
import {
  deleteEnv,
  findCommand,
  getEnv,
  isExecutableFile,
  pathEntries,
  type Env,
} from './find-command'
import { t, translate, type HostMessage } from './i18n'
import { runTool } from './process-tree'
import {
  withPosixToolchainPaths,
  type NpmGlobalPrefixReader,
  type PosixToolchainFs,
} from './posix-toolchain-path'
import { quotePosix } from './quote'
import type { SystemProxyEnv } from './system-proxy-env'
import { withWindowsGitBashEnv, type WindowsGitBashFs } from './windows-git-bash'
import { withWindowsToolchainPaths, type WindowsToolchainFs } from './windows-toolchain-path'

export const SHELL_ENV_TIMEOUT_MS = 10_000
/** The first wait before a read that fell back is tried again; each one after it doubles it. */
const RETRY_MS = 5_000
const MAX_RETRY_MS = 5 * 60_000
const MAX_PROBE_OUTPUT = 8 * 1024 * 1024

function isUsableShell(shell: string | null | undefined): shell is string {
  return (
    typeof shell === 'string' &&
    path.posix.isAbsolute(shell) &&
    !/(?:^|\/)(?:nologin|false)$/.test(shell)
  )
}

function loginUserShell(platform: Platform): string | null {
  if (platform === 'win32' || platform !== process.platform) return null
  try {
    const shell = os.userInfo().shell
    return isUsableShell(shell) ? shell : null
  } catch {
    return null
  }
}

export function defaultShell(
  platform: Platform,
  env: Env,
  userShell: string | null = loginUserShell(platform),
): string {
  const shell = env.SHELL
  if (shell && path.posix.isAbsolute(shell)) return shell
  if (isUsableShell(userShell)) return userShell
  return platform === 'darwin' ? '/bin/zsh' : '/bin/sh'
}

/**
 * Arguments that make `shell` print the environment between two markers through `node`, the
 * program that runs as Node.js. csh and tcsh accept `-l` only as their sole flag, so they run
 * interactive without it (`-ic`), as in VS Code; pwsh and nu need their own syntax.
 */
export function shellProbeArgs(shell: string, node: string, mark: string): string[] {
  const name = path.posix.basename(shell).replace(/\.exe$/i, '')
  const exe = quotePosix(node)
  if (/^(?:pwsh|powershell)(?:-preview)?$/.test(name)) {
    const ps = `'${node.replace(/'/g, "''")}'`
    return [
      '-Login',
      '-Command',
      `& ${ps} -p '''${mark}'' + JSON.stringify(process.env) + ''${mark}'''`,
    ]
  }
  const command = `${name === 'nu' ? '^' : ''}${exe} -p '"${mark}" + JSON.stringify(process.env) + "${mark}"'`
  if (name === 'tcsh' || name === 'csh') return ['-ic', command]
  return ['-i', '-l', '-c', command]
}

/** The environment printed between the markers, or null when the output has none. */
export function parseProbeOutput(stdout: string, mark: string): Env | null {
  const start = stdout.indexOf(mark)
  if (start < 0) return null
  const end = stdout.indexOf(mark, start + mark.length)
  if (end < 0) return null
  try {
    const parsed: unknown = JSON.parse(stdout.slice(start + mark.length, end))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const env: Env = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') env[key] = value
    }
    return env
  } catch {
    return null
  }
}

/**
 * Harnesses whose subprocess sanitizer strips variables with `KEY` in their name. Injecting git's
 * `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_0`/`GIT_CONFIG_VALUE_0` triplet on Windows leaves
 * `GIT_CONFIG_COUNT` orphaned without `GIT_CONFIG_KEY_0`, causing every git command to fail.
 */
const KEY_SCRUBBING_HARNESSES = new Set<string>(['deepseek', 'codex', 'gemini'])

/** Removes Electron's variables, which would make an agent's Node.js behave like Electron. */
export function withoutElectronVars(env: Env, platform: Platform): Env {
  const out: Env = {}
  for (const [key, value] of Object.entries(env)) {
    const upper = platform === 'win32' ? key.toUpperCase() : key
    if (upper.startsWith('ELECTRON_') || value === undefined) continue
    out[key] = value
  }
  return out
}

const PROXY_NAMES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'] as const
const ALL_PROXY_UPPER = new Set<string>(PROXY_NAMES)
const PROXY_TARGET_NAMES = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'])
const LOOPBACK_NO_PROXY = ['localhost', '127.0.0.1', '::1'] as const
const LOOPBACK_LOWER = new Set<string>(LOOPBACK_NO_PROXY)

/** Removes all proxy environment variables (HTTP_PROXY, HTTPS_PROXY, ALL_PROXY, NO_PROXY) in any case. */
export function stripProxyEnv(env: Env): Env {
  const out: Env = {}
  for (const [key, value] of Object.entries(env)) {
    if (ALL_PROXY_UPPER.has(key.toUpperCase())) continue
    out[key] = value
  }
  return out
}

export interface ApplyProxyOptions {
  /** Legacy primary self-hosted relay URL whose hostname/IP should automatically bypass the proxy. */
  ownRelayUrl?: string | null
  /** All active self-hosted relay URLs whose hostnames/IPs should automatically bypass the proxy. */
  ownRelayUrls?: readonly string[]
  /** Additional hostnames or IPs to merge into NO_PROXY when a proxy is active. */
  extraNoProxy?: readonly string[]
}

/**
 * Extracts a bare, lowercased hostname or IP suitable for `NO_PROXY` from a URL (stripping
 * IPv6 brackets and trailing dots), or returns `null` when the input is empty or invalid.
 */
export function extractNoProxyHost(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  const parsed = URL.parse(trimmed)
  if (!parsed || !parsed.hostname) return null
  const normalized = parsed.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase()
  return normalized || null
}

function extraNoProxyHosts(options?: ApplyProxyOptions): string[] {
  const hosts: string[] = []
  const relayHost = extractNoProxyHost(options?.ownRelayUrl)
  if (relayHost) hosts.push(relayHost)
  if (options?.ownRelayUrls) {
    for (const url of options.ownRelayUrls) {
      const host = extractNoProxyHost(url)
      if (host && !hosts.includes(host)) hosts.push(host)
    }
  }
  if (options?.extraNoProxy) {
    for (const entry of options.extraNoProxy) {
      if (typeof entry === 'string' && entry.trim() !== '') hosts.push(entry)
    }
  }
  return hosts
}

/**
 * 合并用户原有绕过列表与本机回环地址（`localhost`、`127.0.0.1`、`::1`）以及额外直连主机：
 * - 兼容逗号、Windows 分号与换行分隔，并统一规范化为标准逗号分隔；
 * - 保留用户原有项与 Windows `<local>` 标记，按大小写无关去重；
 * - 保证本地 MCP、回调等回环流量与自建中继在任意代理环境下始终直连。
 */
export function mergeLoopbackNoProxy(
  noProxy: string | readonly string[],
  extraHosts: readonly string[] = [],
): string {
  const inputs = typeof noProxy === 'string' ? [noProxy] : noProxy
  const entries: string[] = []
  const seen = new Set<string>()
  const add = (value: string): void => {
    const trimmed = value.trim()
    if (!trimmed) return
    const lower = trimmed.toLowerCase()
    if (seen.has(lower)) return
    seen.add(lower)
    entries.push(lower === '<local>' || LOOPBACK_LOWER.has(lower) ? lower : trimmed)
  }
  for (const raw of inputs) {
    for (const item of raw.split(/[,;\r\n]+/)) add(item)
  }
  for (const loopback of LOOPBACK_NO_PROXY) add(loopback)
  for (const extra of extraHosts) {
    for (const item of extra.split(/[,;\r\n]+/)) add(item)
  }
  return entries.join(',')
}

/** 判断环境变量中是否存在任意非空代理变量（大小写不敏感）。 */
function hasProxyEnv(env: Env): boolean {
  for (const [key, value] of Object.entries(env)) {
    if (
      PROXY_TARGET_NAMES.has(key.toUpperCase()) &&
      typeof value === 'string' &&
      value.trim() !== ''
    ) {
      return true
    }
  }
  return false
}

/** 按稳定顺序收集环境中所有大小写变体的非空 `NO_PROXY` 值。 */
function collectNoProxyValues(env: Env): string[] {
  const values: string[] = []
  const push = (value: string | undefined): void => {
    if (typeof value === 'string' && value.trim() !== '') values.push(value)
  }
  push(env.NO_PROXY)
  push(env.no_proxy)
  for (const [key, value] of Object.entries(env)) {
    if (key === 'NO_PROXY' || key === 'no_proxy') continue
    if (key.toUpperCase() === 'NO_PROXY') push(value)
  }
  return values
}

/**
 * 若最终环境中存在任意代理变量（大小写不敏感），强制将本机回环地址合并进 `NO_PROXY`：
 * - Windows 下清除所有大小写变体后仅写入 `NO_PROXY`，避免大小写不敏感环境键冲突；
 * - 非 Windows 平台同时写入 `NO_PROXY` 与 `no_proxy`，兼容不同 HTTP 客户端。
 */
export function ensureLoopbackNoProxy(
  env: Env,
  platform: Platform,
  extraHosts: readonly string[] = [],
): Env {
  if (!hasProxyEnv(env)) return env
  const merged = mergeLoopbackNoProxy(collectNoProxyValues(env), extraHosts)
  const out = { ...env }
  deleteEnv(out, 'NO_PROXY', platform)
  if (platform !== 'win32') deleteEnv(out, 'no_proxy', platform)
  out.NO_PROXY = merged
  if (platform !== 'win32') out.no_proxy = merged
  return out
}

function applyCustomProxy(
  env: Env,
  rawUrl: string,
  rawNoProxy: string,
  platform: Platform,
  extraHosts: readonly string[] = [],
): Env {
  const out = stripProxyEnv(env)
  const url = rawUrl.trim()
  if (url === '' || isUnusableSavedCustomProxyUrl(url)) return out
  const normalized = normalizeCustomProxyUrl(url)
  const values: [string, string][] = [
    ['HTTP_PROXY', normalized],
    ['HTTPS_PROXY', normalized],
  ]
  if (/^socks/i.test(normalized)) values.push(['ALL_PROXY', normalized])
  if (rawNoProxy.trim() !== '') values.push(['NO_PROXY', rawNoProxy.trim()])
  for (const [name, value] of values) {
    out[name] = value
    if (platform !== 'win32') out[name.toLowerCase()] = value
  }
  return ensureLoopbackNoProxy(out, platform, extraHosts)
}

/**
 * `env` with an HTTP proxy it names in one letter case named in the other too. Some programs read
 * only the uppercase names and connect directly without them, as Cursor's CLI does, while what
 * proxy apps offer to copy into a shell is in lowercase. A SOCKS address stays where it is, since
 * some programs stop at one instead of ignoring it.
 */
function withBothProxyCases(env: Env, platform: Platform): Env {
  if (platform === 'win32') return env
  const added: Env = {}
  for (const upper of ['HTTPS_PROXY', 'HTTP_PROXY']) {
    const lower = upper.toLowerCase()
    const value = env[upper] ?? env[lower]
    if (!value?.trim() || /^\s*socks/i.test(value)) continue
    if (env[upper] === undefined) added[upper] = value
    if (env[lower] === undefined) added[lower] = value
  }
  return Object.keys(added).length > 0 ? { ...env, ...added } : env
}

/** The environment's own proxy, in both letter cases and around this computer. */
function applyEnvironmentProxy(env: Env, platform: Platform, extraHosts: readonly string[]): Env {
  return ensureLoopbackNoProxy(withBothProxyCases(env, platform), platform, extraHosts)
}

/**
 * 应用 Kettu 代理设置并确保代理生效时本机回环地址与自建中继始终绕过代理：
 * - `off` 模式清除所有代理环境变量以强制直连；
 * - 自定义代理覆盖大小写代理变量（Windows 仅写大写键防止冲突）；
 * - 继承环境代理时同样为任意大小写代理变量强制补全回环及自建中继 `NO_PROXY`。
 */
export function applyProxy(
  env: Env,
  proxy: ProxySettings,
  platform: Platform,
  options?: ApplyProxyOptions,
): Env {
  if (proxy.mode === 'off') return stripProxyEnv(env)
  const extra = extraNoProxyHosts(options)
  if (proxy.mode !== 'custom') return applyEnvironmentProxy(env, platform, extra)
  return applyCustomProxy(env, proxy.url, proxy.noProxy, platform, extra)
}

/**
 * Applies the effective proxy policy for a single agent instance:
 * - `follow` (or absent): delegates to global proxy handling;
 * - `direct`: strips every proxy variable (upper/lower/mixed case) so the agent connects directly;
 * - `custom`: replaces every proxy variable with the agent's custom URL and loopback-safe NO_PROXY.
 */
export function applyAgentProxy(
  env: Env,
  globalProxy: ProxySettings,
  agentProxy: AgentProxySettings | undefined,
  platform: Platform,
  options?: ApplyProxyOptions,
): Env {
  const effective = resolveEffectiveAgentProxy(globalProxy, agentProxy)
  if (effective.kind === 'direct') return stripProxyEnv(env)
  const extra = extraNoProxyHosts(options)
  if (effective.kind === 'custom') {
    return applyCustomProxy(env, effective.url, effective.noProxy, platform, extra)
  }
  return applyEnvironmentProxy(env, platform, extra)
}

/** An agent's own configuration folder, which wins over the same variable from the shell. */
export function applyConfigFolder(
  env: Env,
  folder: ConfigFolder | undefined,
  platform: Platform,
): Env {
  if (!folder) return env
  const out = { ...env }
  for (const [name, value] of Object.entries({ [folder.variable]: folder.path, ...folder.also })) {
    deleteEnv(out, name, platform)
    out[name] = value
  }
  return out
}

/**
 * `env` with the home folder moved to `home`, as a program reads it: USERPROFILE on Windows, HOME
 * elsewhere. Only for a command that runs nothing of the user's, whose tools read the home folder.
 */
export function withHome(env: Env, home: string, platform: Platform): Env {
  const name = platform === 'win32' ? 'USERPROFILE' : 'HOME'
  const out = { ...env }
  deleteEnv(out, name, platform)
  out[name] = home
  return out
}

/** The variable that moves an agent's configuration folder, and the folder picked for it. */
export interface ConfigFolder {
  variable: string
  path: string
  /** Further variables made from the folder that keep the rest of the agent's state in it. */
  also?: Record<string, string>
}

export interface ShellEnvironment {
  env: Env
  source: EnvironmentInfo['source']
  shell: string | null
  durationMs: number
  // Kept as a message so Settings shows it in the language chosen later.
  warning: HostMessage | null
  /** What the registry held, when this read it. */
  registry?: RegistryEnvironment
}

export interface ResolveOptions {
  platform: Platform
  nodeRuntime: NodeRuntime
  baseEnv: Env
  timeoutMs?: number
  /**
   * Read again, as on Reload environment or after an install: on Windows, the user's and the
   * system's variables are read from the registry, where they and an installer leave changes.
   */
  again?: boolean
  /** The registry as last read, which applies while it is not read again or cannot be. */
  registry?: RegistryEnvironment
  /** The registry as it was when Kettu started; see `withRegistryVariables`. */
  registryBaseline?: RegistryEnvironment
  /** Windows 首次全新安装启动时读取一次注册表 PATH，避免从旧进程安装器拉起时继承过时 PATH。 */
  readRegistryOnStart?: boolean
  /** The registry's environment values; read through PowerShell when not given. */
  readRegistry?(env: Env, timeoutMs: number): Promise<RegistryEnvironment>
  /** Windows toolchain directory probe filesystem implementation (injectable for tests). */
  toolchainFs?: WindowsToolchainFs
  /** POSIX toolchain directory probe filesystem implementation (injectable for tests). */
  posixToolchainFs?: PosixToolchainFs
  /** Override for querying `npm prefix -g` on POSIX; pass `null` to skip spawning `npm`. */
  readNpmGlobalPrefix?: NpmGlobalPrefixReader | null
  /** Configured Kettu terminal shell path (`terminal.shellPath`), used on Windows for Git Bash. */
  terminalShellPath?: string | null
  /** Windows Git Bash probe filesystem implementation (injectable for tests). */
  gitBashFs?: WindowsGitBashFs
  /** Called when a configured Windows Git Bash path is invalid or missing. */
  onGitBashWarning?: (warning: string) => void
  /** Called with the variables once they are read, before anything is looked up with them. */
  onVariables?: (env: Env) => void
}

/** A value of the user's or the system's environment as the registry keeps it, unexpanded. */
export interface RegistryValue {
  name: string
  value: string
  /** A `REG_EXPAND_SZ`, whose `%NAME%` references Windows expands. */
  expand: boolean
}

export interface RegistryEnvironment {
  system: RegistryValue[]
  user: RegistryValue[]
}

/** How long after the first read the registry is read for `registryBaseline`, clear of startup. */
const BASELINE_DELAY_MS = 10_000

const SYSTEM_KEY = 'SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'

// Each string value of the two keys, unexpanded, as `<scope> <e|s> <name> <value>` with the name
// and the value in base64 of UTF-8, so the console's code page cannot change a non-ASCII path.
const REGISTRY_SCRIPT = [
  '$utf8 = [Text.Encoding]::UTF8',
  '$raw = [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames',
  "$keys = @(@('system', [Microsoft.Win32.Registry]::LocalMachine, '" + SYSTEM_KEY + "'),",
  "  @('user', [Microsoft.Win32.Registry]::CurrentUser, 'Environment'))",
  'foreach ($k in $keys) {',
  '  $key = $k[1].OpenSubKey($k[2])',
  '  if ($null -eq $key) { continue }',
  '  foreach ($name in $key.GetValueNames()) {',
  "    if ($name -eq '') { continue }",
  '    $kind = [string]$key.GetValueKind($name)',
  "    if ($kind -ne 'String' -and $kind -ne 'ExpandString') { continue }",
  "    $value = [string]$key.GetValue($name, '', $raw)",
  "    $flag = if ($kind -eq 'ExpandString') { 'e' } else { 's' }",
  '    $n = [Convert]::ToBase64String($utf8.GetBytes($name))',
  '    $v = [Convert]::ToBase64String($utf8.GetBytes($value))',
  '    "$($k[0]) $flag $n $v"',
  '  }',
  '  $key.Close()',
  '}',
].join('\n')

/** What the registry script printed. */
export function parseRegistryEnvironment(text: string): RegistryEnvironment {
  const found: RegistryEnvironment = { system: [], user: [] }
  const decode = (base64: string): string => Buffer.from(base64, 'base64').toString('utf8')
  for (const line of text.split(/\r?\n/)) {
    // An empty value leaves its field empty, which trimming the line takes with its space.
    const match = /^(system|user) ([es]) ([A-Za-z0-9+/=]+)(?: ([A-Za-z0-9+/=]*))?$/.exec(
      line.trim(),
    )
    const [, scope, kind, name = '', value = ''] = match ?? []
    if (scope !== 'system' && scope !== 'user') continue
    found[scope].push({ name: decode(name), value: decode(value), expand: kind === 'e' })
  }
  return found
}

/** `%NAME%` references replaced as Windows does: names in any case, an unknown one kept. */
export function expandWindows(value: string, vars: ReadonlyMap<string, string>): string {
  return value.replace(/%([^%]+)%/g, (whole, name: string) => vars.get(name.toUpperCase()) ?? whole)
}

/** 按 Windows 顺序展开注册表中的系统与用户环境变量，拆分出 PATH 片段与其他变量。 */
function collectRegistryVars(
  env: Env,
  registry: RegistryEnvironment,
): { vars: Map<string, string>; paths: string[] } {
  const vars = new Map<string, string>()
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined) vars.set(name.toUpperCase(), value)
  }
  const paths: string[] = []
  for (const scope of [registry.system, registry.user]) {
    // A scope's plain values are set before its expandable ones are expanded, as Windows does.
    for (const expanding of [false, true]) {
      for (const { name, value, expand } of scope) {
        if (expand !== expanding) continue
        // The system's own USERNAME is SYSTEM, which signing in replaces.
        if (scope === registry.system && name.toUpperCase() === 'USERNAME') continue
        const resolved = expand ? expandWindows(value, vars) : value
        if (name.toUpperCase() === 'PATH') paths.push(resolved)
        else vars.set(name.toUpperCase(), resolved)
      }
    }
  }
  return { vars, paths }
}

/** The names a registry's variables have, by their upper case; PATH is merged on its own. */
function registryNames(registry: RegistryEnvironment): Map<string, string> {
  const names = new Map<string, string>()
  for (const scope of [registry.system, registry.user]) {
    for (const { name } of scope) {
      const upper = name.toUpperCase()
      if (upper === 'PATH' || name.includes('=')) continue
      if (scope === registry.system && upper === 'USERNAME') continue
      if (!names.has(upper)) names.set(upper, name)
    }
  }
  return names
}

/**
 * The environment with the variables the registry holds now: new ones are added, and those Kettu
 * started with that came from the registry are changed or removed as they were there. A variable
 * is known to come from it when its value is the one `baseline`, the registry at Kettu's start,
 * gives it. Any other was set by Kettu or by the program that started it, and stays. PATH is
 * `withRegistryPath`'s.
 */
export function withRegistryVariables(
  env: Env,
  registry: RegistryEnvironment,
  baseline: RegistryEnvironment | null,
): Env {
  const out = { ...env }
  const names = registryNames(registry)
  const before = baseline ? collectRegistryVars(env, baseline).vars : new Map<string, string>()
  const inherited = new Set<string>()
  for (const upper of baseline ? registryNames(baseline).keys() : []) {
    if (getEnv(env, upper, 'win32') !== before.get(upper)) continue
    inherited.add(upper)
    // Gone before the rest expands, so no `%NAME%` brings its value back.
    if (!names.has(upper)) deleteEnv(out, upper, 'win32')
  }
  const { vars } = collectRegistryVars(out, registry)
  for (const [upper, name] of names) {
    if (getEnv(env, upper, 'win32') !== undefined && !inherited.has(upper)) continue
    const key = Object.keys(out).find((candidate) => candidate.toUpperCase() === upper) ?? name
    deleteEnv(out, upper, 'win32')
    // Windows gives a process no variable for an empty value.
    const value = vars.get(upper)
    if (value) out[key] = value
  }
  return out
}

/**
 * The environment with PATH as a new process would get it now: the system's PATH, then the
 * user's, each expanded as Windows expands it, then the entries of `env`'s own PATH they lack,
 * such as those the program that started Kettu added. Unchanged when the registry names no PATH.
 */
export function withRegistryPath(env: Env, registry: RegistryEnvironment): Env {
  const { paths } = collectRegistryVars(env, registry)
  if (paths.length === 0) return env
  const fresh = pathEntries({ PATH: paths.join(';') }, 'win32')
  const key = (entry: string): string => entry.toLowerCase().replace(/[\\/]+$/, '')
  const known = new Set(fresh.map(key))
  const kept = pathEntries(env, 'win32').filter((entry) => !known.has(key(entry)))
  const name = Object.keys(env).find((candidate) => candidate.toUpperCase() === 'PATH') ?? 'Path'
  const out = { ...env }
  deleteEnv(out, 'PATH', 'win32')
  out[name] = [...fresh, ...kept].join(';')
  return out
}

/** Reads the environment values of the registry through Windows PowerShell. */
async function readRegistryEnvironment(env: Env, timeoutMs: number): Promise<RegistryEnvironment> {
  const root = getEnv(env, 'SystemRoot', 'win32')
  const powershell = root
    ? path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe'
  return parseRegistryEnvironment(
    await runTool(powershell, powerShellScriptArgs(REGISTRY_SCRIPT), timeoutMs),
  )
}

function runProbe(shell: string, options: ResolveOptions, timeoutMs: number): Promise<Env> {
  const mark = randomBytes(8).toString('hex')
  const args = shellProbeArgs(shell, options.nodeRuntime.command, mark)
  return new Promise((resolve, reject) => {
    const child = spawn(shell, args, {
      // No controlling terminal, so an interactive profile cannot stop the probe for input.
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...options.baseEnv, ...options.nodeRuntime.env },
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (error: Error | null, env?: Env): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(env!)
    }
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
      finish(new Error(t('environment.shellTimeout', { seconds: timeoutMs / 1000 })))
    }, timeoutMs)
    child.stdout.setEncoding('utf8').on('data', (data: string) => {
      if (stdout.length < MAX_PROBE_OUTPUT) stdout += data
    })
    child.stderr.setEncoding('utf8').on('data', (data: string) => {
      if (stderr.length < 64 * 1024) stderr += data
    })
    child.on('error', (error) => finish(error))
    child.on('close', (code, signal) => {
      const env = parseProbeOutput(stdout, mark)
      if (env) return finish(null, env)
      const reason = signal
        ? t('environment.signal', { signal })
        : t('environment.exitCode', { code: String(code) })
      const detail = stderr.trim().split('\n').slice(-3).join(' ')
      const shellName = path.posix.basename(shell)
      finish(
        new Error(
          detail
            ? t('environment.noEnvironmentDetail', { shell: shellName, reason, detail })
            : t('environment.noEnvironment', { shell: shellName, reason }),
        ),
      )
    })
  })
}

/**
 * The login shell's environment on macOS and Linux, and the inherited one on Windows. On
 * timeout or failure the inherited environment is used, with a warning for Settings.
 */
export async function resolveShellEnvironment(options: ResolveOptions): Promise<ShellEnvironment> {
  const started = Date.now()
  const { platform, baseEnv } = options
  if (platform === 'win32') {
    const inherited = withoutElectronVars(baseEnv, platform)
    const result = (env: Env, warning: HostMessage): ShellEnvironment => ({
      env,
      source: 'inherited',
      shell: null,
      durationMs: Date.now() - started,
      warning,
    })
    const finishWindows = async (env: Env, warning: HostMessage): Promise<ShellEnvironment> => {
      const { env: withBash, resolution } = await withWindowsGitBashEnv(env, {
        terminalShellPath: options.terminalShellPath,
        fs: options.gitBashFs,
      })
      if (resolution.warning) options.onGitBashWarning?.(resolution.warning)
      return result(withBash, warning)
    }
    const withRegistry = async (registry: RegistryEnvironment | undefined): Promise<Env> => {
      if (!registry) {
        options.onVariables?.(inherited)
        return await withWindowsToolchainPaths(inherited, options.toolchainFs)
      }
      const variables = withoutElectronVars(
        withRegistryVariables(inherited, registry, options.registryBaseline ?? null),
        platform,
      )
      options.onVariables?.(variables)
      const { vars } = collectRegistryVars(variables, registry)
      return await withWindowsToolchainPaths(
        withRegistryPath(variables, registry),
        options.toolchainFs,
        Object.fromEntries(vars),
      )
    }
    // Routine cold starts read no registry; a reload or a fresh install does.
    if (!options.again && !options.readRegistryOnStart) {
      const env = await withRegistry(options.registry)
      return await finishWindows(env, { key: 'environment.inherited' })
    }
    try {
      const read = options.readRegistry ?? readRegistryEnvironment
      const registry = await read(inherited, options.timeoutMs ?? SHELL_ENV_TIMEOUT_MS)
      const env = await withRegistry(registry)
      return { ...(await finishWindows(env, { key: 'environment.inherited' })), registry }
    } catch (error) {
      const params = { error: (error as Error).message }
      const env = await withRegistry(options.registry)
      return await finishWindows(env, { key: 'environment.registryFailed', params })
    }
  }
  const shell = defaultShell(platform, baseEnv)
  const posixToolchain = {
    ...(options.posixToolchainFs ? { fs: options.posixToolchainFs } : {}),
    ...(options.readNpmGlobalPrefix !== undefined
      ? { readNpmGlobalPrefix: options.readNpmGlobalPrefix }
      : {}),
  }
  const complete = async (read: Env): Promise<Env> => {
    const variables = withoutElectronVars(read, platform)
    options.onVariables?.(variables)
    return await withPosixToolchainPaths(variables, posixToolchain)
  }
  try {
    const env = await runProbe(shell, options, options.timeoutMs ?? SHELL_ENV_TIMEOUT_MS)
    return {
      env: await complete(env),
      source: 'login-shell',
      shell,
      durationMs: Date.now() - started,
      warning: null,
    }
  } catch (error) {
    return {
      env: await complete(baseEnv),
      source: 'fallback',
      shell,
      durationMs: Date.now() - started,
      warning: {
        key: 'environment.fallback',
        params: { shell, error: (error as Error).message },
      },
    }
  }
}

export interface NodeProbe {
  nodeVersion: string | null
  npmPath: string | null
  nodePath: string | null
  /** Why the node found did not say its version, empty when it printed nothing; absent otherwise. */
  nodeError?: string
}

/** Finds `node` and `npm` and asks `node --version`, with the agent environment. */
export async function probeNode(env: Env, platform: Platform): Promise<NodeProbe> {
  const lookup = { platform, env, isExecutable: (file: string) => isExecutableFile(file, platform) }
  const [nodePath, npmPath] = await Promise.all([
    findCommand('node', lookup),
    findCommand('npm', lookup),
  ])
  if (!nodePath) return { nodeVersion: null, npmPath, nodePath }
  const answer = await new Promise<{ version: string } | { error: string }>((resolve) => {
    execFile(
      nodePath,
      ['--version'],
      { env: env as NodeJS.ProcessEnv, timeout: 10_000, windowsHide: true },
      (error, stdout) => {
        const version = stdout.trim()
        // An empty error is a node that printed nothing.
        if (error || !version) resolve({ error: error?.message ?? '' })
        else resolve({ version })
      },
    )
  })
  return 'version' in answer
    ? { nodeVersion: answer.version, npmPath, nodePath }
    : { nodeVersion: null, npmPath, nodePath, nodeError: answer.error }
}

/** Whether a `v24.1.0`-style version satisfies a `>=22.19.0`-style requirement, or a bare `22`. */
export function satisfiesNode(version: string, requirement: string): boolean {
  const have = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(version.trim())
  const need = /^(?:>=)?\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(requirement.trim())
  if (!have || !need) return false
  for (let part = 1; part <= 3; part++) {
    const [a, b] = [Number(have[part] ?? 0), Number(need[part] ?? 0)]
    if (a !== b) return a > b
  }
  return true
}

export interface EnvironmentServiceDeps {
  platform: Platform
  nodeRuntime: NodeRuntime
  baseEnv: Env
  /** Windows 首次全新安装启动时读取注册表最新 PATH，确保不遗漏刚写入系统/用户环境的 CLI。 */
  readRegistryOnStart?: boolean
  /** Configured Kettu terminal shell path (`terminal.shellPath`), forwarded on Windows. */
  terminalShellPath?: string | null
  /** Windows Git Bash probe filesystem implementation (injectable for tests). */
  gitBashFs?: WindowsGitBashFs
  /** POSIX toolchain directory probe filesystem implementation (injectable for tests). */
  posixToolchainFs?: PosixToolchainFs
  /** Override for querying `npm prefix -g` on POSIX; pass `null` to skip spawning `npm`. */
  readNpmGlobalPrefix?: NpmGlobalPrefixReader | null
  /** Called when a configured Windows Git Bash path is invalid or missing. */
  onGitBashWarning?: (warning: string) => void
  /** The registry's environment values; read through PowerShell on Windows when not given. */
  readRegistry?: ResolveOptions['readRegistry']
  resolve?: (options: ResolveOptions) => Promise<ShellEnvironment>
  probe?: (env: Env, platform: Platform) => Promise<NodeProbe>
}

/**
 * Resolves the environment once, in the background, and caches it for the life of the
 * host. Agents wait for it; `reload` resolves it again. A read that fell back is tried again in
 * the background until the login shell answers, since one at a busy start can time out.
 */
export class EnvironmentService {
  private resolved: ShellEnvironment | null = null
  /** The first read's variables, for as long as the rest of it takes. */
  private variablesRead: Env | null = null
  /** Settles once the variables of the read under way are known. */
  private variablesWait: Promise<void> | null = null
  private node: NodeProbe = { nodeVersion: null, npmPath: null, nodePath: null }
  private current: Promise<void> | null = null
  private proxy: ProxySettings = { mode: 'environment' }
  private ownRelayUrls: string[] = []
  private terminalShellPath: string | null = null
  private agentProxies: Partial<Record<AgentId, AgentProxySettings>> = {}
  private configFolders: Partial<Record<AgentId, ConfigFolder>> = {}
  private resolvedAt: number | null = null
  private listeners = new Set<(info: EnvironmentInfo) => void>()
  private recoveredListeners = new Set<() => void>()
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private retries = 0
  private registry: RegistryEnvironment | null = null
  private registryBaseline: RegistryEnvironment | null = null
  private baselineTimer: ReturnType<typeof setTimeout> | null = null
  private baselineRead: Promise<void> | null = null
  private system: SystemProxyEnv | null = null
  private systemListeners = new Set<() => void>()

  constructor(private readonly deps: EnvironmentServiceDeps) {
    this.terminalShellPath = deps.terminalShellPath ?? null
  }

  /** Puts the system's proxy into the environments below, for the settings that follow it. */
  followSystem(system: SystemProxyEnv): void {
    this.system = system
    system.onChange(() => {
      for (const listener of this.systemListeners) listener()
    })
  }

  /** The system's proxy changed, and with it what `agentEnv` gives. */
  onSystemProxy(listener: () => void): () => void {
    this.systemListeners.add(listener)
    return () => this.systemListeners.delete(listener)
  }

  /**
   * Starts resolving if nothing has yet; returns when the environment is known, with the system's
   * proxy as it is now. Wait for it before each start of a program, not once.
   */
  ready(): Promise<void> {
    this.current ??= this.read()
    if (!this.system || !this.systemWanted()) return this.current
    return Promise.all([this.current, this.system.refresh()]).then(() => {})
  }

  /**
   * The environment for what only looks up a variable, such as an agent's configuration folder.
   * It does not wait for the programs asked after the variables are read, so its `PATH` can lack
   * folders and Windows its Git Bash: whatever starts a program waits for `ready`.
   */
  async variables(agentId?: AgentId): Promise<Env> {
    await this.variablesPending()
    return this.agentEnv(agentId)
  }

  /** What `variables` still waits for; null once it answers at once. */
  variablesPending(): Promise<void> | null {
    this.current ??= this.read()
    return this.variablesWait
  }

  /** Re-reads the OS system proxy (returns true when the effective system proxy changed). */
  refreshSystemProxy(options?: { force?: boolean }): Promise<boolean> {
    if (!this.system || !this.systemWanted()) return Promise.resolve(false)
    return this.system.refresh(options)
  }

  /** Whether any agent, or what runs for none, follows the system's proxy. */
  private systemWanted(): boolean {
    const own = Object.keys(this.agentProxies) as AgentId[]
    return this.followsSystemProxy() || own.some((agentId) => this.followsSystemProxy(agentId))
  }

  reload(): Promise<void> {
    this.retries = 0
    this.current = this.read(true)
    if (!this.system || !this.systemWanted()) return this.current
    return Promise.all([this.current, this.system.refresh({ force: true })]).then(() => {})
  }

  private read(again = false): Promise<void> {
    const wait = Promise.withResolvers<void>()
    const known = (): void => {
      if (this.variablesWait === wait.promise) this.variablesWait = null
      wait.resolve()
    }
    this.variablesWait = wait.promise
    const run = this.run(again, known)
    void run.then(known, known)
    return run
  }

  /** `known` is called as soon as the variables are. */
  private async run(again: boolean, known: () => void): Promise<void> {
    const resolve = this.deps.resolve ?? resolveShellEnvironment
    if (again) await this.readBaseline()
    // A later read replaces the environment there is only once it is whole.
    const first = this.resolved === null
    const onVariables = (env: Env): void => {
      this.variablesRead = env
      known()
    }
    this.resolved = await resolve({
      platform: this.deps.platform,
      nodeRuntime: this.deps.nodeRuntime,
      baseEnv: this.deps.baseEnv,
      ...(again ? { again } : {}),
      ...(!again && this.deps.readRegistryOnStart ? { readRegistryOnStart: true } : {}),
      ...(this.deps.readRegistry ? { readRegistry: this.deps.readRegistry } : {}),
      ...(this.registry ? { registry: this.registry } : {}),
      ...(this.registryBaseline ? { registryBaseline: this.registryBaseline } : {}),
      ...(this.terminalShellPath !== null ? { terminalShellPath: this.terminalShellPath } : {}),
      ...(this.deps.gitBashFs ? { gitBashFs: this.deps.gitBashFs } : {}),
      ...(this.deps.posixToolchainFs ? { posixToolchainFs: this.deps.posixToolchainFs } : {}),
      ...(this.deps.readNpmGlobalPrefix !== undefined
        ? { readNpmGlobalPrefix: this.deps.readNpmGlobalPrefix }
        : {}),
      ...(this.deps.onGitBashWarning ? { onGitBashWarning: this.deps.onGitBashWarning } : {}),
      ...(first ? { onVariables } : {}),
    })
    this.variablesRead = null
    known()
    if (this.resolved.registry) {
      this.registry = this.resolved.registry
      this.registryBaseline ??= this.resolved.registry
    }
    this.scheduleBaseline()
    this.node = await (this.deps.probe ?? probeNode)(this.resolved.env, this.deps.platform)
    this.resolvedAt = Date.now()
    const info = this.info()
    for (const listener of this.listeners) listener(info)
    this.retryLater()
  }

  private scheduleBaseline(): void {
    if (this.deps.platform !== 'win32' || this.registryBaseline) return
    if (this.baselineTimer || this.baselineRead) return
    this.baselineTimer = setTimeout(() => void this.readBaseline(), BASELINE_DELAY_MS)
    this.baselineTimer.unref?.()
  }

  /**
   * Reads the registry once, soon after the start, so a later reload can tell a variable removed
   * from it from one set only for Kettu. When this fails, the first reload's read takes its place
   * and removes nothing.
   */
  private readBaseline(): Promise<void> {
    if (this.baselineTimer) clearTimeout(this.baselineTimer)
    this.baselineTimer = null
    const { platform, baseEnv } = this.deps
    const read =
      this.deps.readRegistry ?? (process.platform === 'win32' ? readRegistryEnvironment : null)
    if (platform !== 'win32' || this.registryBaseline || !read) return Promise.resolve()
    this.baselineRead ??= read(baseEnv, SHELL_ENV_TIMEOUT_MS).then(
      (registry) => {
        this.registryBaseline ??= registry
      },
      () => {},
    )
    return this.baselineRead
  }

  private retryLater(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    if (this.resolved?.source !== 'fallback') {
      this.retries = 0
      return
    }
    const delay = Math.min(RETRY_MS * 2 ** this.retries, MAX_RETRY_MS)
    this.retries++
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.current = this.read().then(() => {
        if (this.resolved?.source === 'fallback') return
        for (const listener of this.recoveredListeners) listener()
      })
    }, delay)
    this.retryTimer.unref?.()
  }

  setProxy(proxy: ProxySettings): void {
    this.proxy = proxy
  }

  setOwnRelayUrl(url: string | null): void {
    this.ownRelayUrls = url ? [url] : []
  }

  setOwnRelayUrls(urls: readonly string[]): void {
    this.ownRelayUrls = urls.filter((url) => typeof url === 'string' && url.trim().length > 0)
  }

  /** Updates the configured terminal shell path and re-normalizes Windows Git Bash env live. */
  setTerminalShellPath(shellPath: string | null): Promise<void> {
    if (this.terminalShellPath === shellPath) return Promise.resolve()
    this.terminalShellPath = shellPath
    if (this.deps.platform === 'win32' && this.current !== null) {
      this.current = this.read()
      return this.current
    }
    return Promise.resolve()
  }

  setAgentProxies(proxies: Partial<Record<AgentId, AgentProxySettings>>): void {
    this.agentProxies = proxies
  }

  setConfigFolders(folders: Partial<Record<AgentId, ConfigFolder>>): void {
    this.configFolders = folders
  }

  /**
   * The environment for agents, MCP servers, git and every other program the host starts:
   * resolved, without Electron's variables, with the proxy, the system's among them. An agent's
   * own adds its per-agent proxy override and configuration folder; the rest use the global proxy.
   * A system proxy that is a SOCKS one goes only to the agents known to read it.
   */
  agentEnv(agentId?: AgentId): Env {
    const socks = agentId === undefined || readsSocksProxy(agentId)
    return this.withFolder(this.childEnv(agentId, socks), agentId)
  }

  /** The environment that installs or updates an agent: its proxy, without its own folder. */
  toolEnv(agentId?: AgentId): Env {
    return this.childEnv(agentId, true)
  }

  /**
   * The environment without the system's proxy, for the host's own requests, which ask the system
   * about each address instead. Never for a program: it would go past the proxy.
   */
  ownEnv(agentId?: AgentId): Env {
    return this.withFolder(this.withProxy(this.baseEnv(), agentId), agentId)
  }

  private childEnv(agentId: AgentId | undefined, socks: boolean): Env {
    const base = this.baseEnv()
    const follows = this.system !== null && this.followsSystemProxy(agentId)
    return this.withProxy(follows ? this.system!.apply(base, { socks }) : base, agentId)
  }

  private baseEnv(): Env {
    return (
      this.resolved?.env ??
      this.variablesRead ??
      withoutElectronVars(this.deps.baseEnv, this.deps.platform)
    )
  }

  private withFolder(env: Env, agentId: AgentId | undefined): Env {
    return agentId ? applyConfigFolder(env, this.configFolders[agentId], this.deps.platform) : env
  }

  private withProxy(base: Env, agentId: AgentId | undefined): Env {
    const { platform } = this.deps
    const proxyOptions =
      this.ownRelayUrls.length > 0
        ? { ownRelayUrl: this.ownRelayUrls[0], ownRelayUrls: this.ownRelayUrls }
        : undefined
    const applied = agentId
      ? applyAgentProxy(base, this.proxy, this.agentProxies[agentId], platform, proxyOptions)
      : applyProxy(base, this.proxy, platform, proxyOptions)
    if (agentId !== undefined && KEY_SCRUBBING_HARNESSES.has(harnessOf(agentId))) {
      return applied
    }
    // Worktrees sit a level deeper than their projects, which passes MAX_PATH sooner on Windows.
    return withLongPaths(applied, platform)
  }

  /** Whether the system's proxy applies where no variable names one: not with a custom or none. */
  followsSystemProxy(agentId?: AgentId): boolean {
    const own = agentId ? this.agentProxies[agentId] : undefined
    return resolveEffectiveAgentProxy(this.proxy, own).kind === 'environment'
  }

  nodeProbe(): NodeProbe {
    return this.node
  }

  info(): EnvironmentInfo {
    const resolved = this.resolved
    return {
      source: resolved?.source ?? 'pending',
      shell: resolved?.shell ?? null,
      resolvedAt: this.resolvedAt,
      durationMs: resolved?.durationMs ?? null,
      warning: resolved?.warning ? translate(resolved.warning) : null,
      readFailed:
        resolved?.source === 'fallback' || resolved?.warning?.key === 'environment.registryFailed',
      nodeVersion: this.node.nodeVersion,
      npmPath: this.node.npmPath,
    }
  }

  get(name: string, agentId?: AgentId): string | undefined {
    return getEnv(this.agentEnv(agentId), name, this.deps.platform)
  }

  onChange(listener: (info: EnvironmentInfo) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** A background read replaced a fallback with the login shell's environment. */
  onRecovered(listener: () => void): () => void {
    this.recoveredListeners.add(listener)
    return () => this.recoveredListeners.delete(listener)
  }
}
