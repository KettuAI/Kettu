import { createHash } from 'node:crypto'
import type {
  AuthInfo,
  AuthenticationResponseDetails,
  Event as ElectronEvent,
  ProxyConfig,
  WebContents,
} from 'electron'
import { appliesCustomProxyToBrowser, type ProxySettings } from '@shared/settings'

/**
 * Local dev-server and loopback hosts that Kettu's built-in browser always reaches directly so
 * local previews and remote loopback forwards keep working when a custom proxy is enabled.
 */
export const BROWSER_LOOPBACK_BYPASS_RULES = [
  'localhost',
  '*.localhost',
  '127.0.0.1',
  '[::1]',
  '*.test',
] as const

const LOOPBACK_SUBTRACT_HOSTS = new Set([
  'localhost',
  '*.localhost',
  '.localhost',
  '127.0.0.1',
  '[::1]',
  '::1',
  '*.test',
  '.test',
])

/**
 * Whether a Chromium proxy bypass token tries to disable loopback/local-dev bypass protection
 * (such as `<-loopback>` or subtract rules targeting local dev hosts).
 */
function isLoopbackSubtractRule(rule: string): boolean {
  const lower = rule.toLowerCase()
  if (lower === '<-loopback>') return true
  if (!lower.startsWith('-')) return false
  let target = lower.slice(1).trim()
  target = target.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
  if (target.startsWith('[')) {
    const closing = target.indexOf(']')
    if (closing > 0) target = target.slice(0, closing + 1)
  } else {
    const firstColon = target.indexOf(':')
    const lastColon = target.lastIndexOf(':')
    if (firstColon > 0 && firstColon === lastColon) {
      target = target.slice(0, firstColon)
    }
  }
  target = target.replace(/\.$/, '')
  return (
    LOOPBACK_SUBTRACT_HOSTS.has(target) ||
    target.endsWith('.localhost') ||
    target.endsWith('.test') ||
    target.startsWith('127.')
  )
}

/**
 * Normalizes a user's `No proxy for` list for Chromium's `proxyBypassRules` and guarantees that
 * local dev-server and loopback hosts remain bypassed.
 */
export function browserProxyBypassRules(noProxy: string): string {
  const rules: string[] = []
  const seen = new Set<string>()
  const add = (entry: string): void => {
    const key = entry.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    rules.push(entry)
  }

  for (const rawEntry of noProxy.split(/[,;\r\n]+/)) {
    const entry = rawEntry.trim()
    if (!entry || isLoopbackSubtractRule(entry)) continue
    add(entry === '::1' ? '[::1]' : entry)
  }

  for (const loopbackRule of BROWSER_LOOPBACK_BYPASS_RULES) {
    add(loopbackRule)
  }

  return rules.join(',')
}

/** 将环境变量中的 NO_PROXY 规范为 Chromium 可接受的 proxyBypassRules 字符串。 */
function normalizeSessionBypassRules(noProxy: string): string {
  const rules: string[] = []
  const seen = new Set<string>()
  for (const rawEntry of noProxy.split(/[,;\r\n]+/)) {
    const entry = rawEntry.trim()
    if (!entry) continue
    const normalized = entry === '::1' ? '[::1]' : entry
    const key = normalized.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    rules.push(normalized)
  }
  return rules.join(',')
}

/** 从环境变量读取代理配置项（POSIX 优先大写并回退小写，Windows 大小写不敏感）。 */
function readProxyEnvVar(
  env: NodeJS.ProcessEnv,
  upperName: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform === 'win32') {
    const exact = env[upperName]?.trim()
    if (exact) return exact
    const target = upperName.toLowerCase()
    for (const [key, value] of Object.entries(env)) {
      if (key.toLowerCase() === target && value?.trim()) return value.trim()
    }
    return undefined
  }
  return env[upperName]?.trim() || env[upperName.toLowerCase()]?.trim() || undefined
}

const ENV_PROXY_PROTOCOL_MAP: Readonly<Record<string, 'http:' | 'https:' | 'socks4:' | 'socks5:'>> =
  {
    'http:': 'http:',
    'https:': 'https:',
    'socks:': 'socks5:',
    'socks4:': 'socks4:',
    'socks4a:': 'socks4:',
    'socks5:': 'socks5:',
    'socks5h:': 'socks5:',
  }

interface ParsedEnvProxy {
  /** 规范化后给 Chromium 使用的代理协议。 */
  protocol: 'http:' | 'https:' | 'socks4:' | 'socks5:'
  /** 剥离凭据与路径后的 Chromium 代理规则地址（scheme://host:port）。 */
  rule: string
  /** 原始解析后的 URL 对象，用于提取端口与认证凭据。 */
  url: URL
}

/**
 * 解析环境变量中的单个代理 URL；支持裸 `host:port`（默认补 `http://`）以及
 * HTTP/HTTPS/SOCKS4/SOCKS4A/SOCKS5/SOCKS5H 协议。
 */
function parseEnvProxyUrl(raw: string | undefined): ParsedEnvProxy | null {
  const trimmed = raw?.trim()
  if (!trimmed || /\s/.test(trimmed)) return null
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  const parsed = URL.parse(candidate)
  if (!parsed || !parsed.hostname) return null
  const protocol = ENV_PROXY_PROTOCOL_MAP[parsed.protocol]
  if (!protocol) return null
  return {
    protocol,
    rule: `${protocol}//${parsed.host}`,
    url: parsed,
  }
}

/** 从环境变量解析主进程会话的代理配置；未设置任何有效代理变量时返回 null。 */
function resolveEnvironmentSessionProxy(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): ProxyConfig | null {
  const httpEnv = parseEnvProxyUrl(readProxyEnvVar(env, 'HTTP_PROXY', platform))
  const httpsEnv = parseEnvProxyUrl(readProxyEnvVar(env, 'HTTPS_PROXY', platform))
  const allEnv = parseEnvProxyUrl(readProxyEnvVar(env, 'ALL_PROXY', platform))

  const httpProxy = httpEnv ?? allEnv
  const httpsProxy = httpsEnv ?? allEnv
  if (!httpProxy && !httpsProxy) return null

  let proxyRules: string
  if (httpProxy && httpsProxy && httpProxy.rule === httpsProxy.rule) {
    proxyRules = httpProxy.rule
  } else {
    const entries: string[] = []
    if (httpProxy) entries.push(`http=${httpProxy.rule}`)
    if (httpsProxy) entries.push(`https=${httpsProxy.rule}`)
    proxyRules = entries.join(';')
  }

  const noProxy = normalizeSessionBypassRules(readProxyEnvVar(env, 'NO_PROXY', platform) ?? '')
  return {
    mode: 'fixed_servers',
    proxyRules,
    proxyBypassRules: noProxy,
  }
}

/**
 * 主进程独立会话的代理配置：
 * - `custom` 模式使用用户自定义的代理与绕过规则；
 * - `environment` 模式优先遵循 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` 环境变量，
 *   未设置有效环境变量时回退到操作系统代理（`{ mode: 'system' }`）。
 */
export function sessionProxy(
  proxy: ProxySettings,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ProxyConfig {
  if (proxy.mode !== 'custom') {
    return resolveEnvironmentSessionProxy(env, platform) ?? { mode: 'system' }
  }
  // Chromium 要求 proxyRules 仅包含 scheme://host:port，不能带路径或账密凭据。
  const url = URL.parse(proxy.url.trim())
  if (!url || !url.hostname) return { mode: 'system' }
  return { proxyRules: `${url.protocol}//${url.host}`, proxyBypassRules: proxy.noProxy }
}

/**
 * The proxy setting for Kettu's built-in browser partition: follows the OS system proxy by default
 * and applies the custom proxy plus loopback-protected bypass rules only when opted in.
 */
export function browserSessionProxy(proxy: ProxySettings): ProxyConfig {
  if (!appliesCustomProxyToBrowser(proxy)) return { mode: 'system' }
  // Chromium wants scheme://host:port, without a path or credentials.
  const url = URL.parse(proxy.url.trim())
  if (!url || !url.hostname) return { mode: 'system' }
  return {
    mode: 'fixed_servers',
    proxyRules: `${url.protocol}//${url.host}`,
    proxyBypassRules: browserProxyBypassRules(proxy.noProxy),
  }
}

/** Minimal Electron session surface needed to apply proxy settings. */
export interface ProxySession {
  setProxy(config: ProxyConfig): Promise<void>
  clearAuthCache?(): Promise<void>
}

export interface BrowserProxySyncOptions {
  /** Called if `session.setProxy` fails so callers can log without unhandled rejections. */
  onError?: (error: unknown, config: ProxyConfig) => void
}

/**
 * Serializes dynamic `setProxy` updates for the built-in browser partition.
 * Leaves the session untouched while the opt-in toggle remains off, deduplicates unchanged
 * configs, coalesces rapid updates, and restores `{ mode: 'system' }` when turned off.
 */
export class BrowserProxySync {
  private appliedCustom = false
  private lastKey: string | null = null
  private pending: ProxyConfig | null = null
  private queue: Promise<void> = Promise.resolve()

  constructor(
    private readonly session: ProxySession,
    private readonly options: BrowserProxySyncOptions = {},
  ) {}

  sync(proxy: ProxySettings): Promise<void> {
    const config = browserSessionProxy(proxy)
    // Preserve native default behavior until the user opts into a custom browser proxy.
    if (config.mode === 'system' && !this.appliedCustom) return this.queue

    const key = JSON.stringify(config)
    if (key === this.lastKey) return this.queue

    this.lastKey = key
    if (config.mode === 'fixed_servers') this.appliedCustom = true
    this.pending = config
    this.queue = this.queue.then(async () => {
      const next = this.pending
      if (!next) return
      this.pending = null
      try {
        await this.session.setProxy(next)
        await this.session.clearAuthCache?.().catch(() => {})
      } catch (error) {
        // Allow the same config to be retried if no newer update superseded it.
        if (this.pending === null) this.lastKey = null
        this.options.onError?.(error, next)
      }
    })
    return this.queue
  }

  /** Resolves once all currently queued `setProxy` updates have settled. */
  ready(): Promise<void> {
    return this.queue
  }
}

const HTTP_PROXY_DEFAULT_PORTS: Readonly<Record<string, number>> = {
  'http:': 80,
  'https:': 443,
}

const SOCKS_PROTOCOLS: ReadonlySet<string> = new Set([
  'socks:',
  'socks4:',
  'socks4a:',
  'socks5:',
  'socks5h:',
])

const DEFAULT_MAX_ATTEMPTS_PER_REQUEST = 2
const DEFAULT_MAX_REJECTED_CHALLENGES = 2
const DEFAULT_RETRY_WINDOW_MS = 15_000

function safeDecodeURIComponent(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

/**
 * Normalizes a proxy host name or IPv6 literal for case-insensitive, bracket-agnostic matching.
 * Returns an empty string for blank input.
 */
export function normalizeProxyHost(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase()
  if (!trimmed) return ''
  const unwrapped =
    trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
  if (unwrapped.includes(':')) {
    const parsed = URL.parse(`http://[${unwrapped}]/`)
    if (parsed?.hostname) {
      const host = parsed.hostname.toLowerCase()
      return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
    }
  }
  return unwrapped
}

function formatSafeProxyEndpoint(protocol: string, host: string, port: number): string {
  const formattedHost = host.includes(':') ? `[${host}]` : host
  return `${protocol}//${formattedHost}:${port}`
}

export interface CustomProxyAuth {
  protocol: 'http:' | 'https:'
  /** Normalized host (lowercase, without surrounding IPv6 brackets). */
  host: string
  /** Effective proxy port (explicit or protocol default 80/443). */
  port: number
  username: string
  password: string
  /** Redacted endpoint summary without credentials, safe for logs. */
  endpoint: string
  /** Non-reversible hash fingerprint of endpoint + credentials for retry tracking. */
  fingerprint: string
}

/** 从已解析的 HTTP/HTTPS 代理 URL 中提取认证凭据与规范化主机端口信息。 */
function parseHttpProxyAuthFromUrl(url: URL): CustomProxyAuth | null {
  if (!url.hostname) return null
  const defaultPort = HTTP_PROXY_DEFAULT_PORTS[url.protocol]
  if (defaultPort === undefined) return null
  if (url.username === '' && url.password === '') return null

  const port = url.port === '' ? defaultPort : Number(url.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null

  const host = normalizeProxyHost(url.hostname)
  if (!host) return null

  const username = safeDecodeURIComponent(url.username)
  const password = safeDecodeURIComponent(url.password)
  const endpoint = formatSafeProxyEndpoint(url.protocol, host, port)
  const fingerprint = createHash('sha256')
    .update(`${endpoint}\0${username}\0${password}`)
    .digest('hex')
    .slice(0, 16)

  return {
    protocol: url.protocol as 'http:' | 'https:',
    host,
    port,
    username,
    password,
    endpoint,
    fingerprint,
  }
}

/**
 * Extracts HTTP/HTTPS custom proxy credentials and normalized host/port from `proxy`.
 * Returns `null` when custom proxy is off, contains no credentials, cannot be parsed, or uses
 * a protocol (such as SOCKS5) that does not support HTTP 407 authentication via `app.on('login')`.
 */
export function parseCustomProxyAuth(proxy: ProxySettings): CustomProxyAuth | null {
  if (proxy.mode !== 'custom') return null
  const url = URL.parse(proxy.url.trim())
  if (!url) return null
  return parseHttpProxyAuthFromUrl(url)
}

/** 根据请求目标 URL 实际命中的环境变量代理规则，查找匹配的 HTTP/HTTPS 代理凭据。 */
function matchEnvironmentProxyAuth(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  requestUrl: string | undefined,
  authInfo: Pick<AuthInfo, 'isProxy' | 'host' | 'port'>,
): CustomProxyAuth | null {
  const httpEnv = parseEnvProxyUrl(readProxyEnvVar(env, 'HTTP_PROXY', platform))
  const httpsEnv = parseEnvProxyUrl(readProxyEnvVar(env, 'HTTPS_PROXY', platform))
  const allEnv = parseEnvProxyUrl(readProxyEnvVar(env, 'ALL_PROXY', platform))

  const parsedRequest = requestUrl ? URL.parse(requestUrl) : null
  const candidates: Array<ParsedEnvProxy | null> =
    parsedRequest?.protocol === 'http:' || parsedRequest?.protocol === 'ws:'
      ? [httpEnv ?? allEnv]
      : parsedRequest?.protocol === 'https:' || parsedRequest?.protocol === 'wss:'
        ? [httpsEnv ?? allEnv]
        : [httpsEnv ?? allEnv, httpEnv ?? allEnv]

  for (const parsed of candidates) {
    if (!parsed) continue
    const auth = parseHttpProxyAuthFromUrl(parsed.url)
    if (auth && matchesCustomProxyAuth(auth, authInfo)) return auth
  }
  return null
}

export interface UnsupportedSocksProxyAuth {
  protocol: 'socks:' | 'socks4:' | 'socks5:'
  /** Redacted endpoint summary without credentials, safe for logs. */
  endpoint: string
}

/** 检查单个代理 URL 是否包含 Chromium/Electron 不支持的 SOCKS 内联凭据。 */
function detectUnsupportedSocksAuthFromUrl(url: URL | null): UnsupportedSocksProxyAuth | null {
  if (!url || !url.hostname || !SOCKS_PROTOCOLS.has(url.protocol)) return null
  if (url.username === '' && url.password === '') return null
  const host = normalizeProxyHost(url.hostname)
  if (!host) return null
  const port = url.port === '' ? 1080 : Number(url.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  const normalizedProtocol =
    url.protocol === 'socks5h:'
      ? 'socks5:'
      : url.protocol === 'socks4a:'
        ? 'socks4:'
        : (url.protocol as 'socks:' | 'socks4:' | 'socks5:')
  return {
    protocol: normalizedProtocol,
    endpoint: formatSafeProxyEndpoint(normalizedProtocol, host, port),
  }
}

/**
 * 检测自定义代理或环境变量代理中是否包含 SOCKS 内联凭据；
 * Chromium/Electron 会话无法通过 HTTP 407 `login` 回调完成 SOCKS 认证。
 */
export function detectUnsupportedSocksProxyAuth(
  proxy: ProxySettings,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): UnsupportedSocksProxyAuth | null {
  if (proxy.mode === 'custom') {
    return detectUnsupportedSocksAuthFromUrl(URL.parse(proxy.url.trim()))
  }
  for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY'] as const) {
    const parsed = parseEnvProxyUrl(readProxyEnvVar(env, name, platform))
    const detected = detectUnsupportedSocksAuthFromUrl(parsed?.url ?? null)
    if (detected) return detected
  }
  return null
}

/**
 * Checks whether an Electron `login` challenge targets the configured custom proxy endpoint.
 * Strictly requires `authInfo.isProxy === true` and an exact normalized host + port match so
 * proxy credentials are never sent to origin servers (HTTP 401) or unrelated proxies.
 */
export function matchesCustomProxyAuth(
  auth: Pick<CustomProxyAuth, 'host' | 'port'>,
  authInfo: Pick<AuthInfo, 'isProxy' | 'host' | 'port'>,
): boolean {
  if (!authInfo.isProxy) return false
  if (!Number.isInteger(authInfo.port) || authInfo.port !== auth.port) return false
  return normalizeProxyHost(authInfo.host) === auth.host
}

export interface CustomProxyAuthHandlerOptions {
  /** 读取当前生效的代理设置。 */
  getProxy: () => ProxySettings
  /** 读取用于环境变量代理认证匹配的进程环境变量（默认 `process.env`）。 */
  getEnv?: () => NodeJS.ProcessEnv
  /** 运行平台，决定环境变量大小写匹配规则（默认 `process.platform`）。 */
  platform?: NodeJS.Platform
  /**
   * Decides whether a `WebContents`-scoped `login` challenge may receive custom proxy credentials
   * (e.g. only Kettu's built-in browser partition when `applyToBrowser` is enabled).
   * Main-process `session.fetch` / `netSession` requests pass `webContents = null` and are
   * always eligible while custom proxy mode is enabled.
   */
  allowWebContents?: (webContents: WebContents, proxy: ProxySettings) => boolean
  /** Redacted warning callback; never receives plaintext usernames or passwords. */
  onWarn?: (message: string) => void
  /** Max submissions per `(credential, request URL)` within `windowMs` before cancelling (default 2). */
  maxAttemptsPerRequest?: number
  /** Max rejected (`firstAuthAttempt === false`) challenges per credential within `windowMs` before tripping circuit breaker (default 2). */
  maxRejectedChallenges?: number
  /** Rolling retry window in milliseconds (default 15_000). */
  windowMs?: number
  /** Clock override for deterministic tests. */
  now?: () => number
}

interface CounterEntry {
  count: number
  lastAt: number
}

/**
 * Handles Electron `app.on('login', ...)` HTTP 407 challenges for Kettu's configured custom proxy.
 * Enforces strict proxy/host/port/session scoping and guards against 407 credential retry loops.
 */
export class CustomProxyAuthHandler {
  private readonly attemptsByRequest = new Map<string, CounterEntry>()
  private readonly rejectedByFingerprint = new Map<string, CounterEntry>()
  private readonly warnedByKey = new Map<string, number>()

  constructor(private readonly options: CustomProxyAuthHandlerOptions) {}

  /** Clears retry and circuit-breaker state (call whenever proxy settings change). */
  reset(): void {
    this.attemptsByRequest.clear()
    this.rejectedByFingerprint.clear()
    this.warnedByKey.clear()
  }

  /**
   * Processes one Electron `login` event. Returns `true` when the challenge matched the active
   * custom proxy and was handled (either authenticated or explicitly cancelled after retry failure),
   * or `false` when the event was ignored so unrelated auth flows remain untouched.
   */
  handleLogin(
    event: Pick<ElectronEvent, 'preventDefault'>,
    webContents: WebContents | null,
    details: Pick<AuthenticationResponseDetails, 'url' | 'firstAuthAttempt'>,
    authInfo: Pick<AuthInfo, 'isProxy' | 'host' | 'port'>,
    callback: (username?: string, password?: string) => void,
  ): boolean {
    if (!authInfo.isProxy) return false

    const proxy = this.options.getProxy()
    let auth: CustomProxyAuth | null = null
    if (proxy.mode === 'custom') {
      if (webContents !== null && !this.options.allowWebContents?.(webContents, proxy)) {
        return false
      }
      const parsed = parseCustomProxyAuth(proxy)
      if (parsed && matchesCustomProxyAuth(parsed, authInfo)) auth = parsed
    } else {
      // 环境变量代理仅作用于主进程自身会话（webContents === null），绝不向内置浏览器或页面下发凭据。
      if (webContents !== null) return false
      const env = this.options.getEnv ? this.options.getEnv() : process.env
      const platform = this.options.platform ?? process.platform
      auth = matchEnvironmentProxyAuth(env, platform, details.url, authInfo)
    }
    if (!auth) return false

    const now = this.options.now ? this.options.now() : Date.now()
    const windowMs = this.options.windowMs ?? DEFAULT_RETRY_WINDOW_MS
    const maxAttemptsPerRequest =
      this.options.maxAttemptsPerRequest ?? DEFAULT_MAX_ATTEMPTS_PER_REQUEST
    const maxRejectedChallenges =
      this.options.maxRejectedChallenges ?? DEFAULT_MAX_REJECTED_CHALLENGES

    this.prune(now, windowMs)

    const sourceLabel = proxy.mode === 'custom' ? 'Custom proxy' : 'Environment proxy'
    const hint =
      proxy.mode === 'custom'
        ? 'check proxy credentials in Settings > Advanced > Proxy.'
        : 'check proxy credentials in your environment variables.'

    // Chromium marks subsequent 407 challenges on the same request with `firstAuthAttempt: false`
    // after credentials were rejected. Cancel immediately instead of looping forever.
    if (details.firstAuthAttempt === false) {
      const prev = this.rejectedByFingerprint.get(auth.fingerprint)
      const count = prev && now - prev.lastAt <= windowMs ? prev.count + 1 : 1
      this.rejectedByFingerprint.set(auth.fingerprint, { count, lastAt: now })
      event.preventDefault()
      callback()
      this.warnOnce(
        `rejected:${auth.fingerprint}`,
        now,
        windowMs,
        `${sourceLabel} authentication rejected by ${auth.endpoint}; ${hint}`,
      )
      return true
    }

    // Circuit breaker: once consecutive requests with the same credential have been rejected,
    // stop resubmitting until the window expires or the user updates proxy settings.
    const rejected = this.rejectedByFingerprint.get(auth.fingerprint)
    if (rejected && now - rejected.lastAt <= windowMs && rejected.count >= maxRejectedChallenges) {
      event.preventDefault()
      callback()
      this.warnOnce(
        `breaker:${auth.fingerprint}`,
        now,
        windowMs,
        `Suppressing repeated ${sourceLabel.toLowerCase()} authentication attempts to ${auth.endpoint} after consecutive rejections; update proxy settings to retry.`,
      )
      return true
    }

    // Fallback guard in case a request repeats 407 challenges with `firstAuthAttempt: true`.
    const requestKey = `${auth.fingerprint}\0${details.url ?? ''}`
    const prevAttempt = this.attemptsByRequest.get(requestKey)
    const nextCount =
      prevAttempt && now - prevAttempt.lastAt <= windowMs ? prevAttempt.count + 1 : 1
    if (nextCount > maxAttemptsPerRequest) {
      event.preventDefault()
      callback()
      this.warnOnce(
        `attempts:${requestKey}`,
        now,
        windowMs,
        `Stopped ${sourceLabel.toLowerCase()} authentication retries for ${auth.endpoint} after ${maxAttemptsPerRequest} attempts; check proxy credentials.`,
      )
      return true
    }

    this.attemptsByRequest.set(requestKey, { count: nextCount, lastAt: now })
    event.preventDefault()
    callback(auth.username, auth.password)
    return true
  }

  private warnOnce(key: string, now: number, windowMs: number, message: string): void {
    const prev = this.warnedByKey.get(key)
    if (prev !== undefined && now - prev <= windowMs) return
    this.warnedByKey.set(key, now)
    this.options.onWarn?.(message)
  }

  private prune(now: number, windowMs: number): void {
    for (const [key, entry] of this.attemptsByRequest) {
      if (now - entry.lastAt > windowMs) this.attemptsByRequest.delete(key)
    }
    for (const [key, entry] of this.rejectedByFingerprint) {
      if (now - entry.lastAt > windowMs) this.rejectedByFingerprint.delete(key)
    }
    for (const [key, ts] of this.warnedByKey) {
      if (now - ts > windowMs) this.warnedByKey.delete(key)
    }
  }
}
