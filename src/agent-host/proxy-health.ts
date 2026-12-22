// Generalized proxy/transient network error classification, lightweight TCP proxy reachability
// probing, active proxy health tracking, recovery polling, and Settings "Test connection" RPC.

import net from 'node:net'
import type { Platform } from '@shared/platform'
import {
  healthyProxyStatus,
  isAgentAffectedByProxyOutage,
  sameProxyHealthStatus,
  sanitizeProxyDisplayUrl,
  type ActiveProxySource,
  type ProxyHealthStatus,
  type ProxySource,
  type ProxyTestParams,
  type ProxyTestResult,
} from '@shared/proxy-health'
import {
  checkCustomProxyUrl,
  resolveEffectiveAgentProxy,
  type HostSettings,
} from '@shared/settings'
import type { AgentId } from '@shared/thread'
import type { Env } from './find-command'
import {
  redactCredentialsInText,
  resolveProxyForUrl,
  resolveProxyFromEnv,
  type SystemProxyResolver,
} from './proxy-resolve'

const PROBE_HTTPS_URL = new URL('https://example.com/')
const PROBE_HTTP_URL = new URL('http://example.com/')

const DEFAULT_PROBE_TIMEOUT_MS = 1_500
const DEFAULT_TEST_TIMEOUT_MS = 3_000
const DEFAULT_CACHE_TTL_MS = 3_000
const DEFAULT_RECOVERY_POLL_MS = 10_000

const DEFAULT_PROXY_PORTS: Readonly<Record<string, number>> = {
  'http:': 80,
  'https:': 443,
  'socks:': 1080,
  'socks4:': 1080,
  'socks4a:': 1080,
  'socks5:': 1080,
  'socks5h:': 1080,
}

const TRANSIENT_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EPIPE',
  'ERR_SOCKET_CLOSED',
  'ERR_PROXY_CONNECTION_FAILED',
  'ERR_TUNNEL_CONNECTION_FAILED',
  'ERR_SOCKS_CONNECTION_FAILED',
  'ERR_CONNECTION_REFUSED',
  'ERR_CONNECTION_RESET',
  'ERR_CONNECTION_TIMED_OUT',
  'ERR_NAME_NOT_RESOLVED',
  'ERR_NETWORK_CHANGED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_FAILED',
])

const TRANSIENT_OR_PROXY_ERROR_RE =
  /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EPIPE|ERR_SOCKET_CLOSED|ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|ERR_SOCKS_CONNECTION_FAILED|ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_CONNECTION_TIMED_OUT|ERR_NAME_NOT_RESOLVED|ERR_NETWORK_CHANGED|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_SOCKET|UND_ERR_CONNECT_FAILED)\b|\b(?:unexpected\s+eof|eof)\b|tls\s+handshake\s+timeout|i\/o\s+timeout|timed\s+out|context\s+deadline\s+exceeded|client\.timeout|request\s+timeout|gateway\s+timeout|connection\s+(?:reset|refused|closed|aborted|timed\s*out)|tcp\s+connect\s+error|error\s+trying\s+to\s+connect|(?:failed|unable|could\s+not|cannot)\s+(?:to\s+)?connect(?:\s+to\s+proxy)?|broken\s+pipe|socket\s+(?:hang\s+up|closed|reset)|fetch\s+failed|no\s+such\s+host|temporary\s+failure\s+in\s+name\s+resolution|getaddrinfo|dns\s+lookup\s+failed|network\s+(?:is\s+unreachable|unreachable|error)|host\s+is\s+unreachable|no\s+route\s+to\s+host|dial\s+tcp|proxyconnect|proxy\s+(?:error|connection|timeout|authentication\s+required)|socks[45]?\s+(?:proxy|tunnel|handshake)|tunneling\s+socket\s+could\s+not\s+be\s+established|error\s+connecting\s+to|token\s+(?:refresh|validation)\s+failed\s+due\s+to\s+network\s+error|skipping\s+keyring\s+auth|\bHTTP(?:\/[\d.]+)?\s+(?:407|5\d\d)\b|\bstatus(?:\s+code)?[:=\s]+(?:407|5\d\d)\b|\b407\s+Proxy\s+Authentication\s+Required\b|oauth2:\s*cannot\s+fetch\s+token:\s*5\d\d\b|\b50[0234]\s+(?:Internal\s+Server\s+Error|Bad\s+Gateway|Service\s+Unavailable|Gateway\s+Timeout)\b|Internal\s+Server\s+Error|Bad\s+Gateway|Service\s+Unavailable|Gateway\s+Timeout/i

const EXPLICIT_OAUTH_REJECTION_RE =
  /\b(?:unauthorized_client|invalid_client|deleted_client|invalid_grant|invalid_token|token_revoked|invalid_api_key)\b|oauth2:\s*token\s+expired\s+and\s+refresh\s+token\s+is\s+not\s+set|token\s+has\s+been\s+expired\s+or\s+revoked|incorrect\s+api\s+key/i

const EXPLICIT_HTTP_AUTH_RE =
  /\bHTTP(?:\/[\d.]+)?\s+40[13]\b|\bstatus(?:\s+code)?[:=\s]+40[13]\b|\b401\s+Unauthorized\b|\b403\s+Forbidden\b|\bUNAUTHENTICATED\b|\bauthentication_error\b/i

function collectErrorSignals(
  input: unknown,
  texts: string[],
  codes: string[],
  httpStatuses: number[],
  depth = 0,
): void {
  if (input === null || input === undefined || depth > 4) return
  if (typeof input === 'string') {
    if (input.trim()) texts.push(input)
    return
  }
  if (typeof input !== 'object') return

  if (input instanceof Error) {
    if (input.message) texts.push(input.message)
    const errWithCode = input as Error & { code?: unknown; cause?: unknown; data?: unknown }
    if (typeof errWithCode.code === 'string' && errWithCode.code) codes.push(errWithCode.code)
    if (errWithCode.cause !== undefined) {
      collectErrorSignals(errWithCode.cause, texts, codes, httpStatuses, depth + 1)
    }
    if (errWithCode.data !== undefined) {
      collectErrorSignals(errWithCode.data, texts, codes, httpStatuses, depth + 1)
    }
    if ('errors' in input && Array.isArray((input as { errors?: unknown }).errors)) {
      for (const child of (input as { errors: unknown[] }).errors) {
        collectErrorSignals(child, texts, codes, httpStatuses, depth + 1)
      }
    }
    return
  }

  const record = input as Record<string, unknown>
  if (typeof record.message === 'string' && record.message) texts.push(record.message)
  if (typeof record.details === 'string' && record.details) texts.push(record.details)
  if (typeof record.error === 'string' && record.error) texts.push(record.error)
  if (typeof record.code === 'string' && record.code) codes.push(record.code)
  for (const field of ['status', 'statusCode', 'httpStatusCode'] as const) {
    const value = record[field]
    if (typeof value === 'number' && Number.isInteger(value)) httpStatuses.push(value)
  }
  if (record.cause !== undefined) {
    collectErrorSignals(record.cause, texts, codes, httpStatuses, depth + 1)
  }
  if (record.data !== undefined) {
    collectErrorSignals(record.data, texts, codes, httpStatuses, depth + 1)
  }
  if (typeof record.error === 'object' && record.error !== null) {
    collectErrorSignals(record.error, texts, codes, httpStatuses, depth + 1)
  }
}

/**
 * Whether an error or message indicates a proxy disconnect, socket/DNS/TLS failure,
 * proxy 407 challenge, or transient upstream 5xx outage rather than an account sign-out.
 */
export function isTransientOrProxyNetworkError(input: unknown): boolean {
  const texts: string[] = []
  const codes: string[] = []
  const httpStatuses: number[] = []
  collectErrorSignals(input, texts, codes, httpStatuses)
  for (const code of codes) {
    if (TRANSIENT_ERROR_CODES.has(code)) return true
  }
  for (const status of httpStatuses) {
    if (status === 407 || (status >= 500 && status <= 599)) return true
  }
  return texts.some((text) => TRANSIENT_OR_PROXY_ERROR_RE.test(text))
}

/**
 * Whether an error explicitly confirms credential rejection (such as HTTP 401 or `invalid_grant`)
 * without being caused by a proxy or transient network failure.
 */
export function isExplicitAuthRejectionError(input: unknown): boolean {
  if (isTransientOrProxyNetworkError(input)) return false
  const texts: string[] = []
  const codes: string[] = []
  const httpStatuses: number[] = []
  collectErrorSignals(input, texts, codes, httpStatuses)
  if (httpStatuses.some((status) => status === 401 || status === 403)) return true
  return texts.some(
    (text) => EXPLICIT_OAUTH_REJECTION_RE.test(text) || EXPLICIT_HTTP_AUTH_RE.test(text),
  )
}

export type AuthOrNetworkClassification = 'proxy-or-network' | 'explicit-auth' | 'unknown'

/** Classifies a failure into proxy/transient network error, explicit auth rejection, or unknown. */
export function classifyAuthOrNetworkError(input: unknown): AuthOrNetworkClassification {
  if (isTransientOrProxyNetworkError(input)) return 'proxy-or-network'
  if (isExplicitAuthRejectionError(input)) return 'explicit-auth'
  return 'unknown'
}

export interface ProxyTcpProbeResult {
  reachable: boolean
  /** Sanitized proxy address without credentials, paths, or query strings. */
  proxyUrl: string
  latencyMs: number
  errorCode: string | null
  error: string | null
}

export interface ProxyTcpProbeOptions {
  timeoutMs?: number
  connect?: (options: { host: string; port: number }) => net.Socket
  now?: () => number
}

function parseProbeEndpoint(
  raw: string,
): { host: string; port: number; displayUrl: string } | null {
  const displayUrl = sanitizeProxyDisplayUrl(raw)
  if (!displayUrl) return null
  const parsed = URL.parse(displayUrl)
  if (!parsed || !parsed.hostname) return null
  const defaultPort = DEFAULT_PROXY_PORTS[parsed.protocol]
  if (defaultPort === undefined) return null
  const port = parsed.port === '' ? defaultPort : Number(parsed.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  if (!host) return null
  return { host, port, displayUrl }
}

/**
 * Performs a lightweight TCP handshake probe against a proxy endpoint to verify whether the
 * proxy listener is accepting connections. Never sends credentials or external HTTP traffic.
 */
export function probeProxyTcp(
  proxyUrl: string,
  options: ProxyTcpProbeOptions = {},
): Promise<ProxyTcpProbeResult> {
  const now = options.now ?? (() => Date.now())
  const startedAt = now()
  const endpoint = parseProbeEndpoint(proxyUrl)
  if (!endpoint) {
    return Promise.resolve({
      reachable: false,
      proxyUrl: sanitizeProxyDisplayUrl(proxyUrl) ?? '',
      latencyMs: 0,
      errorCode: 'INVALID',
      error: 'Invalid proxy URL',
    })
  }
  const timeoutMs = Math.max(100, options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS)
  const connect = options.connect ?? ((opts: { host: string; port: number }) => net.connect(opts))

  return new Promise((resolve) => {
    let settled = false
    let socket: net.Socket | null = null
    const finish = (reachable: boolean, errorCode: string | null, error: string | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (socket) {
        socket.removeAllListeners()
        socket.destroy()
      }
      resolve({
        reachable,
        proxyUrl: endpoint.displayUrl,
        latencyMs: Math.max(0, Math.round(now() - startedAt)),
        errorCode,
        error,
      })
    }

    const timer = setTimeout(() => {
      finish(false, 'ETIMEDOUT', 'Connection timed out')
    }, timeoutMs)
    timer.unref?.()

    try {
      socket = connect({ host: endpoint.host, port: endpoint.port })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      const message =
        error instanceof Error ? redactCredentialsInText(error.message) : String(error)
      finish(false, typeof code === 'string' ? code : 'UNKNOWN', message)
      return
    }

    socket.once('connect', () => finish(true, null, null))
    socket.once('error', (error) => {
      const code = (error as NodeJS.ErrnoException | null)?.code
      const message = redactCredentialsInText(error.message || 'Connection failed')
      finish(false, typeof code === 'string' ? code : 'UNKNOWN', message)
    })
  })
}

export interface ActiveProxyTarget {
  /** Normalized proxy URL for probing (null when connecting directly). */
  probeUrl: string | null
  /** Sanitized display URL without credentials (null when connecting directly). */
  displayUrl: string | null
  source: ProxySource
}

function resolveEnvProxySync(
  env: Env | undefined,
  platform: Platform,
): { target: ActiveProxyTarget | null; bypassedByNoProxy: boolean } {
  const httpsEnv = resolveProxyFromEnv(PROBE_HTTPS_URL, env, platform)
  if (httpsEnv.resolved.url) {
    return {
      target: {
        probeUrl: httpsEnv.resolved.url,
        displayUrl: sanitizeProxyDisplayUrl(httpsEnv.resolved.url),
        source: 'env',
      },
      bypassedByNoProxy: false,
    }
  }
  if (!httpsEnv.bypassedByNoProxy) {
    const httpEnv = resolveProxyFromEnv(PROBE_HTTP_URL, env, platform)
    if (httpEnv.resolved.url) {
      return {
        target: {
          probeUrl: httpEnv.resolved.url,
          displayUrl: sanitizeProxyDisplayUrl(httpEnv.resolved.url),
          source: 'env',
        },
        bypassedByNoProxy: false,
      }
    }
  }
  return { target: null, bypassedByNoProxy: httpsEnv.bypassedByNoProxy }
}

async function resolveEnvOrSystemProxy(
  env: Env | undefined,
  platform: Platform,
  resolveSystemProxy?: SystemProxyResolver,
): Promise<ActiveProxyTarget> {
  const envResult = resolveEnvProxySync(env, platform)
  if (envResult.target) return envResult.target
  if (envResult.bypassedByNoProxy || !resolveSystemProxy) {
    return { probeUrl: null, displayUrl: null, source: 'direct' }
  }
  const httpsSystem = await resolveProxyForUrl(PROBE_HTTPS_URL, env, platform, resolveSystemProxy)
  if (httpsSystem.url) {
    return {
      probeUrl: httpsSystem.url,
      displayUrl: sanitizeProxyDisplayUrl(httpsSystem.url),
      source: httpsSystem.source === 'system' ? 'system' : 'env',
    }
  }
  const httpSystem = await resolveProxyForUrl(PROBE_HTTP_URL, env, platform, resolveSystemProxy)
  if (httpSystem.url) {
    return {
      probeUrl: httpSystem.url,
      displayUrl: sanitizeProxyDisplayUrl(httpSystem.url),
      source: httpSystem.source === 'system' ? 'system' : 'env',
    }
  }
  return { probeUrl: null, displayUrl: null, source: 'direct' }
}

/** Resolves the effective proxy target for the global scope or a specific agent. */
export async function resolveActiveProxyTarget(input: {
  settings: Pick<HostSettings, 'proxy' | 'agentProxies'>
  env: Env | undefined
  platform: Platform
  resolveSystemProxy?: SystemProxyResolver
  agentId?: AgentId
}): Promise<ActiveProxyTarget> {
  const { settings, env, platform, resolveSystemProxy, agentId } = input
  if (agentId !== undefined) {
    const effective = resolveEffectiveAgentProxy(settings.proxy, settings.agentProxies?.[agentId])
    if (effective.kind === 'direct') {
      return { probeUrl: null, displayUrl: null, source: 'direct' }
    }
    if (effective.kind === 'custom') {
      const displayUrl = sanitizeProxyDisplayUrl(effective.url)
      if (!displayUrl) return { probeUrl: null, displayUrl: null, source: 'direct' }
      return {
        probeUrl: effective.url.trim(),
        displayUrl,
        source: effective.source === 'agent' ? 'agent-custom' : 'custom',
      }
    }
    return resolveEnvOrSystemProxy(env, platform, resolveSystemProxy)
  }

  if (settings.proxy.mode === 'off') {
    return { probeUrl: null, displayUrl: null, source: 'direct' }
  }
  if (settings.proxy.mode === 'custom') {
    const displayUrl = sanitizeProxyDisplayUrl(settings.proxy.url)
    if (!displayUrl) return { probeUrl: null, displayUrl: null, source: 'direct' }
    return {
      probeUrl: settings.proxy.url.trim(),
      displayUrl,
      source: 'custom',
    }
  }
  return resolveEnvOrSystemProxy(env, platform, resolveSystemProxy)
}

export interface ProxyAgentCheckResult {
  unreachable: boolean
  proxyUrl: string | null
  source: ProxySource
  errorCode: string | null
}

export interface ProxyHealthMonitorDeps {
  settings: () => Pick<HostSettings, 'proxy' | 'agentProxies' | 'disabledAgents'>
  env: (agentId?: AgentId) => Env | undefined
  platform: Platform
  resolveSystemProxy?: SystemProxyResolver
  agentIds?: () => readonly AgentId[]
  probeTcp?: (proxyUrl: string, options?: ProxyTcpProbeOptions) => Promise<ProxyTcpProbeResult>
  onChange: (status: ProxyHealthStatus) => void
  onRecovered?: (info: { scope: 'global' | 'agent'; affectedAgents: AgentId[] }) => void
  log?: (level: 'info' | 'warn', message: string) => void
  timings?: {
    probeTimeoutMs?: number
    testTimeoutMs?: number
    cacheTtlMs?: number
    recoveryPollMs?: number
  }
  now?: () => number
}

interface OutageRecord {
  proxyUrl: string
  source: ActiveProxySource
  errorCode: string | null
  checkedAt: number
}

interface TrackedProbeResult {
  result: ProxyTcpProbeResult
  seq: number
}

interface CachedProbe {
  result: ProxyTcpProbeResult
  seq: number
  expiresAt: number
}

function sameTarget(a: ActiveProxyTarget, b: ActiveProxyTarget): boolean {
  return a.source === b.source && a.displayUrl === b.displayUrl
}

function hasInvalidCustomProxyUrl(proxy: { mode: string; url?: string } | undefined): boolean {
  if (!proxy || proxy.mode !== 'custom') return false
  const trimmed = proxy.url?.trim() ?? ''
  return trimmed !== '' && sanitizeProxyDisplayUrl(trimmed) === null
}

/**
 * Tracks TCP reachability of the host's active proxy (global and per-agent custom overrides),
 * powers false-sign-in suppression during proxy outages, polls for recovery while unreachable,
 * and handles explicit "Test connection" requests from Settings.
 */
export class ProxyHealthMonitor {
  private current: ProxyHealthStatus = healthyProxyStatus(0)
  private globalOutage: OutageRecord | null = null
  private readonly agentOutages = new Map<AgentId, OutageRecord>()
  private prevGlobalOutage: OutageRecord | null = null
  private prevAgentOutages = new Map<AgentId, OutageRecord>()
  private prevGlobalAffectedAgents = new Set<AgentId>()
  private readonly probeCache = new Map<string, CachedProbe>()
  private readonly inFlightProbes = new Map<string, Promise<TrackedProbeResult>>()
  private settingsGeneration = 0
  private probeSeq = 0
  private globalAppliedSeq = 0
  private readonly agentAppliedSeq = new Map<AgentId, number>()
  private recoveryTimer: ReturnType<typeof setInterval> | null = null
  private stopped = false

  constructor(private readonly deps: ProxyHealthMonitorDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  private probeTimeoutMs(): number {
    return this.deps.timings?.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  }

  private testTimeoutMs(): number {
    return this.deps.timings?.testTimeoutMs ?? DEFAULT_TEST_TIMEOUT_MS
  }

  private cacheTtlMs(): number {
    return this.deps.timings?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
  }

  private recoveryPollMs(): number {
    return this.deps.timings?.recoveryPollMs ?? DEFAULT_RECOVERY_POLL_MS
  }

  /** Returns the current host proxy health snapshot. */
  status(): ProxyHealthStatus {
    return {
      ...this.current,
      affectedAgents: [...this.current.affectedAgents],
    }
  }

  private isAgentDisabled(
    agentId: AgentId,
    settings: Pick<HostSettings, 'disabledAgents'>,
  ): boolean {
    return settings.disabledAgents?.includes(agentId) === true
  }

  private isKnownAgent(agentId: AgentId): boolean {
    return !this.deps.agentIds || this.deps.agentIds().includes(agentId)
  }

  private matchesCurrentGlobalTarget(
    target: Pick<ActiveProxyTarget, 'displayUrl' | 'source'>,
    settings: Pick<
      HostSettings,
      'proxy' | 'agentProxies' | 'disabledAgents'
    > = this.deps.settings(),
  ): boolean {
    if (target.source === 'direct') {
      if (settings.proxy.mode === 'off') return true
      if (settings.proxy.mode === 'custom') {
        return sanitizeProxyDisplayUrl(settings.proxy.url) === null
      }
      return resolveEnvProxySync(this.deps.env(), this.deps.platform).target === null
    }
    if (!target.displayUrl) return false
    if (target.source === 'custom') {
      return (
        settings.proxy.mode === 'custom' &&
        sanitizeProxyDisplayUrl(settings.proxy.url) === target.displayUrl
      )
    }
    if (settings.proxy.mode !== 'environment') return false
    const envResult = resolveEnvProxySync(this.deps.env(), this.deps.platform)
    if (target.source === 'env') {
      return envResult.target?.displayUrl === target.displayUrl
    }
    if (target.source === 'system') {
      return (
        envResult.target === null &&
        !envResult.bypassedByNoProxy &&
        this.deps.resolveSystemProxy !== undefined
      )
    }
    return false
  }

  private matchesCurrentAgentTarget(
    agentId: AgentId,
    target: Pick<ActiveProxyTarget, 'displayUrl' | 'source'>,
    settings: Pick<
      HostSettings,
      'proxy' | 'agentProxies' | 'disabledAgents'
    > = this.deps.settings(),
  ): boolean {
    if (this.isAgentDisabled(agentId, settings)) return false
    const effective = resolveEffectiveAgentProxy(settings.proxy, settings.agentProxies?.[agentId])
    if (target.source === 'direct') {
      if (effective.kind === 'direct') return true
      if (effective.kind === 'custom') {
        return sanitizeProxyDisplayUrl(effective.url) === null
      }
      return resolveEnvProxySync(this.deps.env(agentId), this.deps.platform).target === null
    }
    if (!target.displayUrl) return false
    if (target.source === 'agent-custom') {
      return (
        this.isKnownAgent(agentId) &&
        effective.kind === 'custom' &&
        effective.source === 'agent' &&
        sanitizeProxyDisplayUrl(effective.url) === target.displayUrl
      )
    }
    if (target.source === 'custom') {
      return (
        effective.kind === 'custom' &&
        effective.source === 'global' &&
        sanitizeProxyDisplayUrl(effective.url) === target.displayUrl
      )
    }
    if (effective.kind !== 'environment') return false
    const envResult = resolveEnvProxySync(this.deps.env(agentId), this.deps.platform)
    if (target.source === 'env') {
      return envResult.target?.displayUrl === target.displayUrl
    }
    if (target.source === 'system') {
      return (
        envResult.target === null &&
        !envResult.bypassedByNoProxy &&
        this.deps.resolveSystemProxy !== undefined
      )
    }
    return false
  }

  private matchesCurrentTarget(
    agentId: AgentId | undefined,
    target: Pick<ActiveProxyTarget, 'displayUrl' | 'source'>,
    settings: Pick<
      HostSettings,
      'proxy' | 'agentProxies' | 'disabledAgents'
    > = this.deps.settings(),
  ): boolean {
    return agentId !== undefined
      ? this.matchesCurrentAgentTarget(agentId, target, settings)
      : this.matchesCurrentGlobalTarget(target, settings)
  }

  private resolveCurrentTarget(agentId?: AgentId): Promise<ActiveProxyTarget> {
    return resolveActiveProxyTarget({
      settings: this.deps.settings(),
      env: this.deps.env(agentId),
      platform: this.deps.platform,
      resolveSystemProxy: this.deps.resolveSystemProxy,
      ...(agentId !== undefined ? { agentId } : {}),
    })
  }

  /** The OS proxy changes without a settings change, so a system target is resolved again. */
  private async isStaleSystemTarget(
    agentId: AgentId | undefined,
    target: ActiveProxyTarget,
  ): Promise<boolean> {
    return (
      target.source === 'system' && !sameTarget(await this.resolveCurrentTarget(agentId), target)
    )
  }

  /**
   * Whose health a finished check of `target` describes, or null when it is out of date. An
   * agent's environment can name another proxy than the host's, which says nothing about the
   * global one.
   */
  private async outcomeScope(
    agentId: AgentId | undefined,
    target: ActiveProxyTarget,
    generation: number,
  ): Promise<'global' | 'agent' | null> {
    if (await this.isStaleSystemTarget(agentId, target)) return null
    let scope: 'global' | 'agent' = 'global'
    if (agentId !== undefined && target.source !== 'custom') {
      const own =
        target.source === 'agent-custom' || !sameTarget(await this.resolveCurrentTarget(), target)
      if (own) scope = 'agent'
    }
    if (this.stopped || generation !== this.settingsGeneration) return null
    return this.matchesCurrentTarget(agentId, target) ? scope : null
  }

  /** Whether the agent's environment leads to another proxy than the global one that is down. */
  private bypassesGlobalOutage(
    agentId: AgentId,
    settings: Pick<HostSettings, 'proxy' | 'agentProxies' | 'disabledAgents'>,
  ): boolean {
    const outage = this.globalOutage
    if (!outage) return false
    const effective = resolveEffectiveAgentProxy(settings.proxy, settings.agentProxies?.[agentId])
    return (
      effective.kind === 'environment' &&
      !this.matchesCurrentAgentTarget(
        agentId,
        { displayUrl: outage.proxyUrl, source: outage.source },
        settings,
      )
    )
  }

  private isAffected(
    agentId: AgentId,
    status: ProxyHealthStatus,
    settings: Pick<HostSettings, 'proxy' | 'agentProxies' | 'disabledAgents'>,
  ): boolean {
    if (!isAgentAffectedByProxyOutage(agentId, status, settings)) return false
    return this.agentOutages.has(agentId) || !this.bypassesGlobalOutage(agentId, settings)
  }

  private currentAgentCheckResult(agentId: AgentId): ProxyAgentCheckResult {
    if (this.stopped) {
      return { unreachable: false, proxyUrl: null, source: 'direct', errorCode: null }
    }
    const settings = this.deps.settings()
    if (this.isAgentDisabled(agentId, settings)) {
      return { unreachable: false, proxyUrl: null, source: 'direct', errorCode: null }
    }
    const agentOutage = this.agentOutages.get(agentId)
    if (
      agentOutage &&
      this.matchesCurrentAgentTarget(
        agentId,
        { displayUrl: agentOutage.proxyUrl, source: agentOutage.source },
        settings,
      )
    ) {
      return {
        unreachable: true,
        proxyUrl: agentOutage.proxyUrl,
        source: agentOutage.source,
        errorCode: agentOutage.errorCode,
      }
    }
    if (
      this.globalOutage &&
      this.matchesCurrentGlobalTarget(
        { displayUrl: this.globalOutage.proxyUrl, source: this.globalOutage.source },
        settings,
      )
    ) {
      const effective = resolveEffectiveAgentProxy(settings.proxy, settings.agentProxies?.[agentId])
      if (effective.kind === 'direct') {
        return { unreachable: false, proxyUrl: null, source: 'direct', errorCode: null }
      }
      if (effective.kind === 'custom' && effective.source === 'agent') {
        const agentUrl = sanitizeProxyDisplayUrl(effective.url)
        if (agentUrl !== null && agentUrl === this.globalOutage.proxyUrl) {
          return {
            unreachable: true,
            proxyUrl: this.globalOutage.proxyUrl,
            source: 'agent-custom',
            errorCode: this.globalOutage.errorCode,
          }
        }
        return { unreachable: false, proxyUrl: null, source: 'direct', errorCode: null }
      }
      if (this.bypassesGlobalOutage(agentId, settings)) {
        return { unreachable: false, proxyUrl: null, source: 'direct', errorCode: null }
      }
      return {
        unreachable: true,
        proxyUrl: this.globalOutage.proxyUrl,
        source: this.globalOutage.source,
        errorCode: this.globalOutage.errorCode,
      }
    }
    return { unreachable: false, proxyUrl: null, source: 'direct', errorCode: null }
  }

  /** Synchronous check for whether `agentId` is already known to be behind an unreachable proxy. */
  isKnownUnreachableFor(agentId: AgentId): boolean {
    return this.currentAgentCheckResult(agentId).unreachable
  }

  /**
   * Synchronous check for whether `agentId` (or the global scope) might be using a proxy.
   * Returns false synchronously when no custom/env proxy is configured and no OS system proxy
   * resolver is attached, avoiding async latency in direct-connection environments and unit tests.
   */
  mightHaveActiveProxy(agentId?: AgentId): boolean {
    const settings = this.deps.settings()
    if (agentId !== undefined) {
      if (this.isAgentDisabled(agentId, settings)) return false
      const effective = resolveEffectiveAgentProxy(settings.proxy, settings.agentProxies?.[agentId])
      if (effective.kind === 'direct') return false
      if (effective.kind === 'custom') {
        if (effective.source === 'agent' && !this.isKnownAgent(agentId)) return false
        return sanitizeProxyDisplayUrl(effective.url) !== null
      }
    } else {
      if (settings.proxy.mode === 'off') return false
      if (settings.proxy.mode === 'custom') {
        return sanitizeProxyDisplayUrl(settings.proxy.url) !== null
      }
    }
    const envResult = resolveEnvProxySync(this.deps.env(agentId), this.deps.platform)
    if (envResult.target) return true
    if (envResult.bypassedByNoProxy) return false
    return this.deps.resolveSystemProxy !== undefined
  }

  private async runProbe(
    probeUrl: string,
    options: { timeoutMs: number; force?: boolean; generation: number },
  ): Promise<TrackedProbeResult> {
    const key = sanitizeProxyDisplayUrl(probeUrl) ?? probeUrl
    const now = this.now()
    if (!options.force) {
      const cached = this.probeCache.get(key)
      if (cached && cached.expiresAt > now) {
        return { result: cached.result, seq: cached.seq }
      }
      const existing = this.inFlightProbes.get(key)
      if (existing) return existing
    }
    const seq = ++this.probeSeq
    const probe = this.deps.probeTcp ?? probeProxyTcp
    const run: Promise<TrackedProbeResult> = probe(probeUrl, {
      timeoutMs: options.timeoutMs,
      ...(this.deps.now ? { now: this.deps.now } : {}),
    })
      .then((result) => {
        if (!this.stopped && options.generation === this.settingsGeneration) {
          const existing = this.probeCache.get(key)
          if (!existing || seq >= existing.seq) {
            this.probeCache.set(key, {
              result,
              seq,
              expiresAt: this.now() + this.cacheTtlMs(),
            })
          }
        }
        return { result, seq }
      })
      .finally(() => {
        if (this.inFlightProbes.get(key) === run) this.inFlightProbes.delete(key)
      })
    if (!this.stopped && options.generation === this.settingsGeneration) {
      this.inFlightProbes.set(key, run)
    }
    return run
  }

  /**
   * Probes the effective proxy for `agentId` (coalesced and cached briefly) and updates health
   * state. Never falls back to direct connections.
   */
  async checkForAgent(
    agentId: AgentId,
    options: { force?: boolean } = {},
  ): Promise<ProxyAgentCheckResult> {
    if (this.stopped) {
      return { unreachable: false, proxyUrl: null, source: 'direct', errorCode: null }
    }
    const generation = this.settingsGeneration
    const startSeq = ++this.probeSeq
    const settings = this.deps.settings()
    if (this.isAgentDisabled(agentId, settings)) {
      return { unreachable: false, proxyUrl: null, source: 'direct', errorCode: null }
    }
    const target = await resolveActiveProxyTarget({
      settings,
      env: this.deps.env(agentId),
      platform: this.deps.platform,
      resolveSystemProxy: this.deps.resolveSystemProxy,
      agentId,
    })
    if (this.stopped || generation !== this.settingsGeneration) {
      return this.currentAgentCheckResult(agentId)
    }
    if (target.source === 'agent-custom' && !this.isKnownAgent(agentId)) {
      return { unreachable: false, proxyUrl: null, source: 'direct', errorCode: null }
    }
    if (!target.probeUrl || !target.displayUrl || target.source === 'direct') {
      const scope = await this.outcomeScope(agentId, target, generation)
      if (!scope) return this.currentAgentCheckResult(agentId)
      const currentSettings = this.deps.settings()
      let applied = false
      const prevAgentSeq = this.agentAppliedSeq.get(agentId) ?? 0
      if (startSeq >= prevAgentSeq) {
        this.agentOutages.delete(agentId)
        this.agentAppliedSeq.set(agentId, startSeq)
        applied = true
      }
      const effective = resolveEffectiveAgentProxy(
        currentSettings.proxy,
        currentSettings.agentProxies?.[agentId],
      )
      if (
        scope === 'global' &&
        (effective.kind === 'environment' || currentSettings.proxy.mode === 'off') &&
        startSeq >= this.globalAppliedSeq
      ) {
        this.globalOutage = null
        this.globalAppliedSeq = startSeq
        applied = true
      }
      if (applied) {
        this.reconcile({ checkedAgentId: agentId })
      }
      return { unreachable: false, proxyUrl: null, source: 'direct', errorCode: null }
    }

    const { result, seq } = await this.runProbe(target.probeUrl, {
      timeoutMs: this.probeTimeoutMs(),
      force: options.force,
      generation,
    })
    const scope = await this.outcomeScope(agentId, target, generation)
    if (!scope) return this.currentAgentCheckResult(agentId)
    const checkedAt = this.now()
    if (scope === 'agent') {
      const prevSeq = this.agentAppliedSeq.get(agentId) ?? 0
      if (seq < prevSeq) {
        return this.currentAgentCheckResult(agentId)
      }
      if (result.reachable) {
        this.agentOutages.delete(agentId)
      } else {
        this.agentOutages.set(agentId, {
          proxyUrl: result.proxyUrl || target.displayUrl,
          source: target.source,
          errorCode: result.errorCode,
          checkedAt,
        })
      }
      this.agentAppliedSeq.set(agentId, seq)
    } else {
      if (seq < this.globalAppliedSeq) {
        return this.currentAgentCheckResult(agentId)
      }
      const prevAgentSeq = this.agentAppliedSeq.get(agentId) ?? 0
      if (seq >= prevAgentSeq) {
        this.agentOutages.delete(agentId)
        this.agentAppliedSeq.set(agentId, seq)
      }
      if (result.reachable) {
        this.globalOutage = null
      } else {
        this.globalOutage = {
          proxyUrl: result.proxyUrl || target.displayUrl,
          source: target.source,
          errorCode: result.errorCode,
          checkedAt,
        }
      }
      this.globalAppliedSeq = seq
    }
    this.reconcile({ checkedAgentId: agentId })
    return {
      unreachable: !result.reachable,
      proxyUrl: result.proxyUrl || target.displayUrl,
      source: target.source,
      errorCode: result.errorCode,
    }
  }

  /** Probes the active global proxy and any enabled per-agent custom proxies. */
  async checkActiveProxies(options: { force?: boolean } = {}): Promise<ProxyHealthStatus> {
    if (this.stopped) return this.status()
    const generation = this.settingsGeneration
    const startSeq = ++this.probeSeq
    const settings = this.deps.settings()
    const disabled = new Set(settings.disabledAgents ?? [])
    const globalTarget = await resolveActiveProxyTarget({
      settings,
      env: this.deps.env(),
      platform: this.deps.platform,
      resolveSystemProxy: this.deps.resolveSystemProxy,
    })
    // Agents whose own environment proxy is known to be down are checked again here, or nothing
    // would notice their recovery.
    const ownTargets = new Map<AgentId, ActiveProxyTarget>()
    const sharedAgents = new Set<AgentId>()
    for (const [id, outage] of [...this.agentOutages]) {
      if (outage.source === 'agent-custom' || disabled.has(id)) continue
      const target = await this.resolveCurrentTarget(id)
      if (target.source === 'direct' || sameTarget(target, globalTarget)) sharedAgents.add(id)
      else if (target.source !== 'agent-custom') ownTargets.set(id, target)
    }
    if (this.stopped || generation !== this.settingsGeneration) return this.status()

    // Deduplicate forced probes for identical host:port within one sweep so shared global and
    // per-agent custom URLs share the same probe sequence instead of superseding each other.
    const batchProbes = new Map<string, Promise<TrackedProbeResult>>()
    const probeOnce = (probeUrl: string): Promise<TrackedProbeResult> => {
      const key = sanitizeProxyDisplayUrl(probeUrl) ?? probeUrl
      const existing = batchProbes.get(key)
      if (existing) return existing
      const run = this.runProbe(probeUrl, {
        timeoutMs: this.probeTimeoutMs(),
        force: options.force,
        generation,
      })
      batchProbes.set(key, run)
      return run
    }

    const tasks: Promise<void>[] = []
    let globalOutcome: { outage: OutageRecord | null; seq: number } = {
      outage: null,
      seq: startSeq,
    }
    if (globalTarget.probeUrl && globalTarget.displayUrl && globalTarget.source !== 'direct') {
      const source = globalTarget.source
      const fallbackDisplay = globalTarget.displayUrl
      tasks.push(
        probeOnce(globalTarget.probeUrl).then(({ result, seq }) => {
          globalOutcome = {
            outage: result.reachable
              ? null
              : {
                  proxyUrl: result.proxyUrl || fallbackDisplay,
                  source,
                  errorCode: result.errorCode,
                  checkedAt: this.now(),
                },
            seq,
          }
        }),
      )
    }

    const activeCustomAgents = new Set<AgentId>()
    const agentOutcomes = new Map<AgentId, { outage: OutageRecord | null; seq: number }>()
    const knownAgents = this.deps.agentIds ? new Set(this.deps.agentIds()) : null
    const probeAgent = (id: AgentId, target: ActiveProxyTarget): void => {
      const { probeUrl, displayUrl, source } = target
      if (!probeUrl || !displayUrl || source === 'direct') return
      ownTargets.set(id, target)
      tasks.push(
        probeOnce(probeUrl).then(({ result, seq }) => {
          agentOutcomes.set(id, {
            outage: result.reachable
              ? null
              : {
                  proxyUrl: result.proxyUrl || displayUrl,
                  source,
                  errorCode: result.errorCode,
                  checkedAt: this.now(),
                },
            seq,
          })
        }),
      )
    }
    for (const [id, target] of [...ownTargets]) probeAgent(id, target)
    for (const [rawId, proxy] of Object.entries(settings.agentProxies ?? {})) {
      const id = rawId as AgentId
      if (!proxy || proxy.mode !== 'custom' || disabled.has(id)) continue
      if (knownAgents && !knownAgents.has(id)) continue
      const displayUrl = sanitizeProxyDisplayUrl(proxy.url)
      if (!displayUrl) continue
      activeCustomAgents.add(id)
      probeAgent(id, { probeUrl: proxy.url.trim(), displayUrl, source: 'agent-custom' })
    }

    await Promise.all(tasks)
    const globalStale = await this.isStaleSystemTarget(undefined, globalTarget)
    for (const [id, target] of ownTargets) {
      if (await this.isStaleSystemTarget(id, target)) agentOutcomes.delete(id)
    }
    if (this.stopped || generation !== this.settingsGeneration) return this.status()

    const currentSettings = this.deps.settings()
    const currentDisabled = new Set(currentSettings.disabledAgents ?? [])
    const currentKnownAgents = this.deps.agentIds ? new Set(this.deps.agentIds()) : null

    let appliedAny = false
    if (
      !globalStale &&
      globalOutcome.seq >= this.globalAppliedSeq &&
      this.matchesCurrentGlobalTarget(globalTarget, currentSettings)
    ) {
      this.globalOutage = globalOutcome.outage
      this.globalAppliedSeq = globalOutcome.seq
      appliedAny = true
    }

    for (const [id, target] of ownTargets) {
      const outcome = agentOutcomes.get(id)
      if (!outcome) continue
      const prevSeq = this.agentAppliedSeq.get(id) ?? 0
      if (outcome.seq >= prevSeq && this.matchesCurrentAgentTarget(id, target, currentSettings)) {
        if (outcome.outage) {
          this.agentOutages.set(id, outcome.outage)
        } else {
          this.agentOutages.delete(id)
        }
        this.agentAppliedSeq.set(id, outcome.seq)
        appliedAny = true
      }
    }

    for (const [tracked, outage] of [...this.agentOutages]) {
      const proxy = currentSettings.agentProxies?.[tracked]
      const stillOwn =
        outage.source === 'agent-custom'
          ? Boolean(proxy && proxy.mode === 'custom' && sanitizeProxyDisplayUrl(proxy.url))
          : !sharedAgents.has(tracked) &&
            this.matchesCurrentAgentTarget(
              tracked,
              { displayUrl: outage.proxyUrl, source: outage.source },
              currentSettings,
            )
      const stillActive =
        stillOwn &&
        !currentDisabled.has(tracked) &&
        (!currentKnownAgents || currentKnownAgents.has(tracked))
      if (!stillActive) {
        const prevSeq = this.agentAppliedSeq.get(tracked) ?? 0
        if (startSeq >= prevSeq) {
          this.agentOutages.delete(tracked)
          this.agentAppliedSeq.set(tracked, startSeq)
          appliedAny = true
        }
      }
    }

    let checkedAllActive = true
    for (const [rawId, proxy] of Object.entries(currentSettings.agentProxies ?? {})) {
      const id = rawId as AgentId
      if (!proxy || proxy.mode !== 'custom' || currentDisabled.has(id)) continue
      if (currentKnownAgents && !currentKnownAgents.has(id)) continue
      if (!sanitizeProxyDisplayUrl(proxy.url)) continue
      if (!activeCustomAgents.has(id)) {
        checkedAllActive = false
        break
      }
    }

    if (appliedAny) {
      this.reconcile({ checkedAllActive })
    }
    return this.status()
  }

  /** Clears cached probes and immediately re-evaluates active proxies after settings change. */
  async onSettingsChanged(): Promise<void> {
    if (this.stopped) return
    this.settingsGeneration++
    this.probeCache.clear()
    this.inFlightProbes.clear()
    await this.checkActiveProxies({ force: true })
  }

  /**
   * Explicit connectivity test invoked by Settings (`proxy.test`).
   * Tests either an explicit URL (including unsaved drafts) or the active effective proxy for the
   * global or per-agent scope, updating host health when testing the active configuration.
   */
  async testProxy(params: ProxyTestParams = {}): Promise<ProxyTestResult> {
    if (params.url !== undefined) {
      const trimmed = params.url.trim()
      const issue = checkCustomProxyUrl(trimmed)
      if (issue) {
        return { status: 'invalid', issue, proxyUrl: null }
      }
      const displayUrl = sanitizeProxyDisplayUrl(trimmed)
      if (!displayUrl) {
        return { status: 'invalid', issue: 'invalid', proxyUrl: null }
      }
      const source: ActiveProxySource = params.agentId ? 'agent-custom' : 'custom'
      const generation = this.settingsGeneration
      const { result, seq } = await this.runProbe(trimmed, {
        timeoutMs: this.testTimeoutMs(),
        force: true,
        generation,
      })

      // Update active host health only when settings have not changed and the tested URL still
      // matches the saved active proxy so probing an unsaved or superseded URL never triggers or
      // clears unrelated health warnings.
      if (!this.stopped && generation === this.settingsGeneration) {
        const currentSettings = this.deps.settings()
        const active = await resolveActiveProxyTarget({
          settings: currentSettings,
          env: this.deps.env(params.agentId),
          platform: this.deps.platform,
          resolveSystemProxy: this.deps.resolveSystemProxy,
          ...(params.agentId ? { agentId: params.agentId } : {}),
        })
        if (active.source !== 'direct' && active.displayUrl === displayUrl) {
          const scope = await this.outcomeScope(params.agentId, active, generation)
          if (scope) {
            this.applyTargetProbeResult(
              params.agentId,
              scope,
              active.source,
              displayUrl,
              result,
              seq,
            )
          }
        }
      }

      if (result.reachable) {
        return {
          status: 'reachable',
          proxyUrl: result.proxyUrl || displayUrl,
          source,
          latencyMs: result.latencyMs,
        }
      }
      return {
        status: 'unreachable',
        proxyUrl: result.proxyUrl || displayUrl,
        source,
        errorCode: result.errorCode,
        latencyMs: result.latencyMs,
      }
    }

    const generation = this.settingsGeneration
    const startSeq = ++this.probeSeq
    const settings = this.deps.settings()
    const active = await resolveActiveProxyTarget({
      settings,
      env: this.deps.env(params.agentId),
      platform: this.deps.platform,
      resolveSystemProxy: this.deps.resolveSystemProxy,
      ...(params.agentId ? { agentId: params.agentId } : {}),
    })
    if (!active.probeUrl || !active.displayUrl || active.source === 'direct') {
      const scope = await this.outcomeScope(params.agentId, active, generation)
      if (scope) {
        const currentSettings = this.deps.settings()
        let applied = false
        if (params.agentId) {
          const prevAgentSeq = this.agentAppliedSeq.get(params.agentId) ?? 0
          if (startSeq >= prevAgentSeq) {
            this.agentOutages.delete(params.agentId)
            this.agentAppliedSeq.set(params.agentId, startSeq)
            applied = true
          }
          const effective = resolveEffectiveAgentProxy(
            currentSettings.proxy,
            currentSettings.agentProxies?.[params.agentId],
          )
          if (
            scope === 'global' &&
            (effective.kind === 'environment' || currentSettings.proxy.mode === 'off') &&
            startSeq >= this.globalAppliedSeq
          ) {
            this.globalOutage = null
            this.globalAppliedSeq = startSeq
            applied = true
          }
        } else if (startSeq >= this.globalAppliedSeq) {
          this.globalOutage = null
          this.globalAppliedSeq = startSeq
          applied = true
        }
        if (applied) {
          this.reconcile(params.agentId ? { checkedAgentId: params.agentId } : undefined)
        }
      }
      return { status: 'direct', proxyUrl: null, source: 'direct' }
    }

    const { result, seq } = await this.runProbe(active.probeUrl, {
      timeoutMs: this.testTimeoutMs(),
      force: true,
      generation,
    })
    const scope = await this.outcomeScope(params.agentId, active, generation)
    if (scope) {
      this.applyTargetProbeResult(
        params.agentId,
        scope,
        active.source,
        active.displayUrl,
        result,
        seq,
      )
    }
    if (result.reachable) {
      return {
        status: 'reachable',
        proxyUrl: result.proxyUrl || active.displayUrl,
        source: active.source,
        latencyMs: result.latencyMs,
      }
    }
    return {
      status: 'unreachable',
      proxyUrl: result.proxyUrl || active.displayUrl,
      source: active.source,
      errorCode: result.errorCode,
      latencyMs: result.latencyMs,
    }
  }

  private applyTargetProbeResult(
    agentId: AgentId | undefined,
    scope: 'global' | 'agent',
    source: ActiveProxySource,
    displayUrl: string,
    result: ProxyTcpProbeResult,
    seq: number,
  ): void {
    const checkedAt = this.now()
    if (agentId && scope === 'agent') {
      const prevSeq = this.agentAppliedSeq.get(agentId) ?? 0
      if (seq < prevSeq) return
      if (result.reachable) {
        this.agentOutages.delete(agentId)
      } else {
        this.agentOutages.set(agentId, {
          proxyUrl: result.proxyUrl || displayUrl,
          source,
          errorCode: result.errorCode,
          checkedAt,
        })
      }
      this.agentAppliedSeq.set(agentId, seq)
    } else {
      if (seq < this.globalAppliedSeq) return
      if (agentId) {
        const prevAgentSeq = this.agentAppliedSeq.get(agentId) ?? 0
        if (seq >= prevAgentSeq) {
          this.agentOutages.delete(agentId)
          this.agentAppliedSeq.set(agentId, seq)
        }
      }
      if (result.reachable) {
        this.globalOutage = null
      } else {
        this.globalOutage = {
          proxyUrl: result.proxyUrl || displayUrl,
          source,
          errorCode: result.errorCode,
          checkedAt,
        }
      }
      this.globalAppliedSeq = seq
    }
    this.reconcile(agentId ? { checkedAgentId: agentId } : undefined)
  }

  private computeStatus(): ProxyHealthStatus {
    if (this.globalOutage) {
      return {
        state: 'unreachable',
        proxyUrl: this.globalOutage.proxyUrl,
        source: this.globalOutage.source,
        scope: 'global',
        affectedAgents: [...this.agentOutages.keys()],
        errorCode: this.globalOutage.errorCode,
        checkedAt: this.globalOutage.checkedAt,
      }
    }
    const entries = [...this.agentOutages.entries()]
    if (entries.length > 0) {
      const [, first] = entries[0]!
      return {
        state: 'unreachable',
        proxyUrl: first.proxyUrl,
        source: first.source,
        scope: 'agent',
        affectedAgents: entries.map(([id]) => id),
        errorCode: first.errorCode,
        checkedAt: first.checkedAt,
      }
    }
    return healthyProxyStatus(this.now())
  }

  private currentGlobalAffectedAgents(
    status: ProxyHealthStatus,
    settings: Pick<HostSettings, 'proxy' | 'agentProxies' | 'disabledAgents'>,
  ): Set<AgentId> {
    const affected = new Set<AgentId>()
    if (!this.globalOutage || !this.deps.agentIds) return affected
    const disabled = new Set(settings.disabledAgents ?? [])
    for (const id of this.deps.agentIds()) {
      if (disabled.has(id) || this.agentOutages.has(id)) continue
      if (this.isAffected(id, status, settings)) {
        affected.add(id)
      }
    }
    return affected
  }

  private reconcile(options: { checkedAllActive?: boolean; checkedAgentId?: AgentId } = {}): void {
    if (this.stopped) return
    const settings = this.deps.settings()
    const disabled = new Set(settings.disabledAgents ?? [])
    const knownAgents = this.deps.agentIds ? new Set(this.deps.agentIds()) : null
    const previous = this.current
    const prevGlobal = this.prevGlobalOutage
    const prevAgents = this.prevAgentOutages
    const prevGlobalAffected = this.prevGlobalAffectedAgents
    const next = this.computeStatus()

    const globalRecovered =
      prevGlobal !== null && this.globalOutage === null && !hasInvalidCustomProxyUrl(settings.proxy)

    const recoveredAgentSet = new Set<AgentId>()
    const deferredGlobalAffected = new Set<AgentId>()

    for (const id of prevAgents.keys()) {
      if (this.agentOutages.has(id)) continue
      if (disabled.has(id)) continue
      if (knownAgents && !knownAgents.has(id)) continue
      if (hasInvalidCustomProxyUrl(settings.agentProxies?.[id])) continue
      if (this.isAffected(id, next, settings)) continue
      recoveredAgentSet.add(id)
    }

    for (const id of prevGlobalAffected) {
      if (this.agentOutages.has(id)) continue
      if (disabled.has(id)) continue
      if (knownAgents && !knownAgents.has(id)) continue
      const agentProxy = settings.agentProxies?.[id]
      if (hasInvalidCustomProxyUrl(agentProxy)) continue
      if (this.isAffected(id, next, settings)) continue
      const mode = agentProxy?.mode ?? 'follow'
      if (globalRecovered && mode === 'follow') continue
      if (
        agentProxy?.mode === 'custom' &&
        !options.checkedAllActive &&
        options.checkedAgentId !== id &&
        !(globalRecovered && sanitizeProxyDisplayUrl(agentProxy.url) === prevGlobal?.proxyUrl)
      ) {
        deferredGlobalAffected.add(id)
        continue
      }
      recoveredAgentSet.add(id)
    }

    if (globalRecovered && prevGlobal) {
      for (const [rawId, proxy] of Object.entries(settings.agentProxies ?? {})) {
        const id = rawId as AgentId
        if (!proxy || proxy.mode !== 'custom') continue
        if (this.agentOutages.has(id) || disabled.has(id)) continue
        if (knownAgents && !knownAgents.has(id)) continue
        const displayUrl = sanitizeProxyDisplayUrl(proxy.url)
        if (!displayUrl || displayUrl !== prevGlobal.proxyUrl) continue
        if (this.isAffected(id, next, settings)) continue
        recoveredAgentSet.add(id)
      }
    }

    const recoveredAgents = [...recoveredAgentSet]

    this.current = next
    this.prevGlobalOutage = this.globalOutage ? { ...this.globalOutage } : null
    this.prevAgentOutages = new Map(this.agentOutages)
    const nextGlobalAffected = this.currentGlobalAffectedAgents(next, settings)
    for (const id of deferredGlobalAffected) nextGlobalAffected.add(id)
    this.prevGlobalAffectedAgents = nextGlobalAffected

    if (next.state === 'unreachable') {
      this.startRecoveryPolling()
    } else {
      this.stopRecoveryPolling()
    }

    if (!sameProxyHealthStatus(previous, next)) {
      if (next.state === 'unreachable') {
        this.deps.log?.(
          'warn',
          `Proxy ${next.proxyUrl ?? 'unknown'} (${next.source ?? 'unknown'}) is unreachable${next.errorCode ? ` (${next.errorCode})` : ''}`,
        )
      } else if (previous.state === 'unreachable') {
        this.deps.log?.(
          'info',
          `Proxy ${previous.proxyUrl ?? 'unknown'} recovered; clearing unreachable notice`,
        )
      }
      this.deps.onChange(this.status())
    }

    if (globalRecovered || recoveredAgents.length > 0) {
      if (next.state === 'unreachable') {
        const summary = [
          ...(globalRecovered ? [`global proxy ${prevGlobal?.proxyUrl ?? 'unknown'}`] : []),
          ...(recoveredAgents.length > 0 ? [`agent proxy for ${recoveredAgents.join(', ')}`] : []),
        ].join(' and ')
        this.deps.log?.(
          'info',
          `Recovered ${summary}; another proxy remains unreachable (${next.proxyUrl ?? 'unknown'})`,
        )
      }
      this.deps.onRecovered?.({
        scope: globalRecovered ? 'global' : 'agent',
        affectedAgents: recoveredAgents,
      })
    }
  }

  private startRecoveryPolling(): void {
    if (this.recoveryTimer || this.stopped) return
    const ms = this.recoveryPollMs()
    if (ms <= 0) return
    this.recoveryTimer = setInterval(() => {
      void this.checkActiveProxies({ force: true }).catch(() => {})
    }, ms)
    this.recoveryTimer.unref?.()
  }

  private stopRecoveryPolling(): void {
    if (!this.recoveryTimer) return
    clearInterval(this.recoveryTimer)
    this.recoveryTimer = null
  }

  stop(): void {
    this.stopped = true
    this.settingsGeneration++
    this.stopRecoveryPolling()
    this.probeCache.clear()
    this.inFlightProbes.clear()
  }
}
