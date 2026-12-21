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

async function resolveEnvOrSystemProxy(
  env: Env | undefined,
  platform: Platform,
  resolveSystemProxy?: SystemProxyResolver,
): Promise<ActiveProxyTarget> {
  const httpsEnv = resolveProxyFromEnv(PROBE_HTTPS_URL, env, platform)
  if (httpsEnv.resolved.url) {
    return {
      probeUrl: httpsEnv.resolved.url,
      displayUrl: sanitizeProxyDisplayUrl(httpsEnv.resolved.url),
      source: 'env',
    }
  }
  if (!httpsEnv.bypassedByNoProxy) {
    const httpEnv = resolveProxyFromEnv(PROBE_HTTP_URL, env, platform)
    if (httpEnv.resolved.url) {
      return {
        probeUrl: httpEnv.resolved.url,
        displayUrl: sanitizeProxyDisplayUrl(httpEnv.resolved.url),
        source: 'env',
      }
    }
  }
  if (httpsEnv.bypassedByNoProxy || !resolveSystemProxy) {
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

interface CachedProbe {
  result: ProxyTcpProbeResult
  expiresAt: number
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
  private readonly inFlightProbes = new Map<string, Promise<ProxyTcpProbeResult>>()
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

  /** Synchronous check for whether `agentId` is already known to be behind an unreachable proxy. */
  isKnownUnreachableFor(agentId: AgentId): boolean {
    if (this.agentOutages.has(agentId)) return true
    return isAgentAffectedByProxyOutage(agentId, this.current, this.deps.settings())
  }

  /**
   * Synchronous check for whether `agentId` (or the global scope) might be using a proxy.
   * Returns false synchronously when no custom/env proxy is configured and no OS system proxy
   * resolver is attached, avoiding async latency in direct-connection environments and unit tests.
   */
  mightHaveActiveProxy(agentId?: AgentId): boolean {
    const settings = this.deps.settings()
    if (agentId !== undefined) {
      const effective = resolveEffectiveAgentProxy(settings.proxy, settings.agentProxies?.[agentId])
      if (effective.kind === 'direct') return false
      if (effective.kind === 'custom') return sanitizeProxyDisplayUrl(effective.url) !== null
    } else {
      if (settings.proxy.mode === 'off') return false
      if (settings.proxy.mode === 'custom') {
        return sanitizeProxyDisplayUrl(settings.proxy.url) !== null
      }
    }
    const env = this.deps.env(agentId)
    const httpsEnv = resolveProxyFromEnv(PROBE_HTTPS_URL, env, this.deps.platform)
    if (httpsEnv.resolved.url) return true
    if (httpsEnv.bypassedByNoProxy) return false
    const httpEnv = resolveProxyFromEnv(PROBE_HTTP_URL, env, this.deps.platform)
    if (httpEnv.resolved.url) return true
    return this.deps.resolveSystemProxy !== undefined
  }

  private async runProbe(
    probeUrl: string,
    options: { timeoutMs: number; force?: boolean },
  ): Promise<ProxyTcpProbeResult> {
    const key = sanitizeProxyDisplayUrl(probeUrl) ?? probeUrl
    const now = this.now()
    if (!options.force) {
      const cached = this.probeCache.get(key)
      if (cached && cached.expiresAt > now) return cached.result
      const existing = this.inFlightProbes.get(key)
      if (existing) return existing
    }
    const probe = this.deps.probeTcp ?? probeProxyTcp
    const run = probe(probeUrl, {
      timeoutMs: options.timeoutMs,
      ...(this.deps.now ? { now: this.deps.now } : {}),
    })
      .then((result) => {
        this.probeCache.set(key, {
          result,
          expiresAt: this.now() + this.cacheTtlMs(),
        })
        return result
      })
      .finally(() => {
        if (this.inFlightProbes.get(key) === run) this.inFlightProbes.delete(key)
      })
    this.inFlightProbes.set(key, run)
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
    const settings = this.deps.settings()
    const target = await resolveActiveProxyTarget({
      settings,
      env: this.deps.env(agentId),
      platform: this.deps.platform,
      resolveSystemProxy: this.deps.resolveSystemProxy,
      agentId,
    })
    if (this.stopped) {
      return { unreachable: false, proxyUrl: null, source: 'direct', errorCode: null }
    }
    if (!target.probeUrl || !target.displayUrl || target.source === 'direct') {
      this.agentOutages.delete(agentId)
      const effective = resolveEffectiveAgentProxy(settings.proxy, settings.agentProxies?.[agentId])
      if (effective.kind === 'environment' || settings.proxy.mode === 'off') {
        this.globalOutage = null
      }
      this.reconcile({ checkedAgentId: agentId })
      return { unreachable: false, proxyUrl: null, source: 'direct', errorCode: null }
    }

    const result = await this.runProbe(target.probeUrl, {
      timeoutMs: this.probeTimeoutMs(),
      force: options.force,
    })
    if (this.stopped) {
      return { unreachable: false, proxyUrl: null, source: 'direct', errorCode: null }
    }
    const checkedAt = this.now()
    if (target.source === 'agent-custom') {
      if (result.reachable) {
        this.agentOutages.delete(agentId)
      } else {
        this.agentOutages.set(agentId, {
          proxyUrl: result.proxyUrl || target.displayUrl,
          source: 'agent-custom',
          errorCode: result.errorCode,
          checkedAt,
        })
      }
    } else {
      this.agentOutages.delete(agentId)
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
    const settings = this.deps.settings()
    const disabled = new Set(settings.disabledAgents ?? [])
    const globalTarget = await resolveActiveProxyTarget({
      settings,
      env: this.deps.env(),
      platform: this.deps.platform,
      resolveSystemProxy: this.deps.resolveSystemProxy,
    })
    if (this.stopped) return this.status()

    const tasks: Promise<void>[] = []
    let nextGlobalOutage: OutageRecord | null = null
    if (globalTarget.probeUrl && globalTarget.displayUrl && globalTarget.source !== 'direct') {
      const source = globalTarget.source
      const fallbackDisplay = globalTarget.displayUrl
      tasks.push(
        this.runProbe(globalTarget.probeUrl, {
          timeoutMs: this.probeTimeoutMs(),
          force: options.force,
        }).then((result) => {
          if (!result.reachable) {
            nextGlobalOutage = {
              proxyUrl: result.proxyUrl || fallbackDisplay,
              source,
              errorCode: result.errorCode,
              checkedAt: this.now(),
            }
          }
        }),
      )
    }

    const activeCustomAgents = new Set<AgentId>()
    const nextAgentOutages = new Map<AgentId, OutageRecord>()
    const knownAgents = this.deps.agentIds ? new Set(this.deps.agentIds()) : null
    for (const [rawId, proxy] of Object.entries(settings.agentProxies ?? {})) {
      const id = rawId as AgentId
      if (!proxy || proxy.mode !== 'custom' || disabled.has(id)) continue
      if (knownAgents && !knownAgents.has(id)) continue
      const displayUrl = sanitizeProxyDisplayUrl(proxy.url)
      if (!displayUrl) continue
      activeCustomAgents.add(id)
      tasks.push(
        this.runProbe(proxy.url.trim(), {
          timeoutMs: this.probeTimeoutMs(),
          force: options.force,
        }).then((result) => {
          if (!result.reachable) {
            nextAgentOutages.set(id, {
              proxyUrl: result.proxyUrl || displayUrl,
              source: 'agent-custom',
              errorCode: result.errorCode,
              checkedAt: this.now(),
            })
          }
        }),
      )
    }

    await Promise.all(tasks)
    if (this.stopped) return this.status()
    this.globalOutage = nextGlobalOutage
    for (const id of activeCustomAgents) {
      const outage = nextAgentOutages.get(id)
      if (outage) {
        this.agentOutages.set(id, outage)
      } else {
        this.agentOutages.delete(id)
      }
    }
    for (const tracked of [...this.agentOutages.keys()]) {
      if (!activeCustomAgents.has(tracked)) this.agentOutages.delete(tracked)
    }
    this.reconcile({ checkedAllActive: true })
    return this.status()
  }

  /** Clears cached probes and immediately re-evaluates active proxies after settings change. */
  async onSettingsChanged(): Promise<void> {
    this.probeCache.clear()
    await this.checkActiveProxies({ force: true })
  }

  /**
   * Explicit connectivity test invoked by Settings (`proxy.test`).
   * Tests either an explicit URL (including unsaved drafts) or the active effective proxy for the
   * global or per-agent scope, updating host health when testing the active configuration.
   */
  async testProxy(params: ProxyTestParams = {}): Promise<ProxyTestResult> {
    const settings = this.deps.settings()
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
      const result = await this.runProbe(trimmed, {
        timeoutMs: this.testTimeoutMs(),
        force: true,
      })

      // Update active host health only when the tested URL matches the saved active proxy so
      // probing an unsaved draft URL never triggers or clears unrelated global warnings.
      const active = await resolveActiveProxyTarget({
        settings,
        env: this.deps.env(params.agentId),
        platform: this.deps.platform,
        resolveSystemProxy: this.deps.resolveSystemProxy,
        ...(params.agentId ? { agentId: params.agentId } : {}),
      })
      if (active.displayUrl === displayUrl) {
        this.applyTargetProbeResult(params.agentId, active.source, displayUrl, result)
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

    const active = await resolveActiveProxyTarget({
      settings,
      env: this.deps.env(params.agentId),
      platform: this.deps.platform,
      resolveSystemProxy: this.deps.resolveSystemProxy,
      ...(params.agentId ? { agentId: params.agentId } : {}),
    })
    if (!active.probeUrl || !active.displayUrl || active.source === 'direct') {
      if (params.agentId) {
        this.agentOutages.delete(params.agentId)
        const effective = resolveEffectiveAgentProxy(
          settings.proxy,
          settings.agentProxies?.[params.agentId],
        )
        if (effective.kind === 'environment' || settings.proxy.mode === 'off') {
          this.globalOutage = null
        }
      } else {
        this.globalOutage = null
      }
      this.reconcile(params.agentId ? { checkedAgentId: params.agentId } : undefined)
      return { status: 'direct', proxyUrl: null, source: 'direct' }
    }

    const result = await this.runProbe(active.probeUrl, {
      timeoutMs: this.testTimeoutMs(),
      force: true,
    })
    this.applyTargetProbeResult(params.agentId, active.source, active.displayUrl, result)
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
    source: ProxySource,
    displayUrl: string,
    result: ProxyTcpProbeResult,
  ): void {
    const checkedAt = this.now()
    if (agentId && source === 'agent-custom') {
      if (result.reachable) {
        this.agentOutages.delete(agentId)
      } else {
        this.agentOutages.set(agentId, {
          proxyUrl: result.proxyUrl || displayUrl,
          source: 'agent-custom',
          errorCode: result.errorCode,
          checkedAt,
        })
      }
    } else if (source !== 'direct') {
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
      if (isAgentAffectedByProxyOutage(id, status, settings)) {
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
      if (isAgentAffectedByProxyOutage(id, next, settings)) continue
      recoveredAgentSet.add(id)
    }

    for (const id of prevGlobalAffected) {
      if (this.agentOutages.has(id)) continue
      if (disabled.has(id)) continue
      if (knownAgents && !knownAgents.has(id)) continue
      const agentProxy = settings.agentProxies?.[id]
      if (hasInvalidCustomProxyUrl(agentProxy)) continue
      if (isAgentAffectedByProxyOutage(id, next, settings)) continue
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
        if (isAgentAffectedByProxyOutage(id, next, settings)) continue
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
    this.stopRecoveryPolling()
    this.probeCache.clear()
    this.inFlightProbes.clear()
  }
}
