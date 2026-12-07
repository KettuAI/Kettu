// Kettu local model gateway contracts: helper control protocol, request record lines,
// gateway keys, status, and renderer API.

import type { Platform } from './platform'
import type { ProviderAuthKind, ProviderEndpoints, ProviderProtocol } from './providers'
import type { AgentId } from './thread'

export const GATEWAY_HELPER_NAME = 'kettu-gateway'
export const GATEWAY_DEFAULT_HOST = '127.0.0.1'
export const GATEWAY_DEFAULT_PORT = 7425
export const GATEWAY_KEY_PREFIX = 'kgw_'
export const GATEWAY_KEY_MIN_LENGTH = 16
export const GATEWAY_KEY_MAX_LENGTH = 512
export const GATEWAY_KEY_NAME_MAX_CHARS = 128
export const GATEWAY_MAX_KEYS = 256
export const GATEWAY_MAX_RESTARTS = 2
export const GATEWAY_REQUESTS_DIRNAME = 'gateway'
export const GATEWAY_REQUESTS_FILE_PREFIX = 'requests-'
export const GATEWAY_REQUESTS_FILE_EXT = '.jsonl'
export const GATEWAY_RETENTION_DAYS = 90
export const GATEWAY_KEY_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

export function gatewayHelperFile(platform: Platform): string {
  return platform === 'win32' ? `${GATEWAY_HELPER_NAME}.exe` : GATEWAY_HELPER_NAME
}

/** Who originated a request forwarded by the Kettu gateway. */
export type GatewayRequestSource =
  | {
      kind: 'session'
      agent: string
      session: string
      project: string
    }
  | {
      kind: 'key'
      /** Gateway key id (never the raw key or hash). */
      key: string
    }

export type GatewayErrorKind =
  'rate_limit' | 'balance' | 'auth' | 'timeout' | 'upstream' | 'cancelled'

/** Live notification emitted when the gateway accepts a request. */
export interface GatewayRequestStart {
  id: string
  /** Request start timestamp in Unix milliseconds. */
  start: number
  source: GatewayRequestSource
  provider: string
  model: string
  protocol?: ProviderProtocol
}

/**
 * One request metadata line written by the gateway to `<data>/gateway/requests-YYYY-MM-DD.jsonl`
 * and streamed live on `request.end`. Never holds prompts, replies, or credentials.
 */
export interface GatewayRequestRecord {
  id: string
  /** Request start timestamp in Unix milliseconds. */
  start: number
  /** Time to first token in ms, or null when no content arrived. */
  ttft_ms: number | null
  /** Total request duration in ms. */
  total_ms: number
  source: GatewayRequestSource
  /** Provider id. */
  provider: string
  protocol: ProviderProtocol
  /** Requested model id after stripping any `<provider>/` prefix. */
  model: string
  /** Model id reported by the upstream response, when present. */
  served_model: string | null
  /** HTTP status code, or 0 for transport/timeout errors without a response. */
  status: number
  error_kind: GatewayErrorKind | null
  /** First 2 KB of upstream error text with keys and tokens stripped, or null. */
  error_text: string | null
  /** Upstream response id used for deduplication with agent logs, or null. */
  response_id: string | null
  /** Input tokens excluding cache. */
  input: number
  /** Output tokens. */
  output: number
  /** Cache read tokens. */
  cache_read: number
  /** Cache write tokens. */
  cache_write: number
  /** Reasoning tokens when reported separately from output. */
  reasoning: number
  /** Optional non-content request/response parameters for the request log inspector. */
  stream?: boolean
  max_tokens?: number | null
  stop_reason?: string | null
}

export type GatewayState = 'stopped' | 'starting' | 'running' | 'error'

export type GatewayErrorCode = 'helper_missing' | 'port_in_use' | 'crashed' | 'start_failed'

export interface GatewayStatus {
  state: GatewayState
  /** Always `127.0.0.1`. */
  host: string
  /** Bound port while running, or configured/last port, or null. */
  port: number | null
  /** Loopback URL such as `http://127.0.0.1:7425` while running, else null. */
  url: string | null
  /** Helper version reported in `ready`, or null. */
  version: string | null
  /** Automatic restarts used since the last start/retry (capped at 2). */
  restarts: number
  errorCode: GatewayErrorCode | null
  error: string | null
  startedAt: number | null
  /** Count of currently in-flight requests. */
  inFlight: number
}

export type GatewayKeyOrigin = 'generated' | 'self_filled'

export interface GatewayKeyCap {
  amount: number
  currency: string
}

/** Public metadata of a gateway key; never contains the raw key or SHA-256 hash. */
export interface GatewayKeyInfo {
  id: string
  name: string
  origin: GatewayKeyOrigin
  /** Provider ids this key may call, or null for all providers. */
  providers: readonly string[] | null
  /** Optional monthly spend cap in the provider's currency. */
  monthlyCap: GatewayKeyCap | null
  /** Optional expiry timestamp in Unix ms, or null when it never expires. */
  expiresAt: number | null
  /** True while the host has blocked this key (e.g. monthly cap reached). */
  blocked: boolean
  /** One-line reason sent in 429 responses while blocked, or null. */
  blockedReason: string | null
  /** Set when Kettu created this key for an agent's "also write to terminal config". */
  managedForAgentId: AgentId | null
  createdAt: number
  lastUsedAt: number | null
  revokedAt: number | null
}

export interface GatewayKeyCreateInput {
  name: string
  /** Provider ids this key may call, or null for all providers. */
  providers: readonly string[] | null
  monthlyCap?: GatewayKeyCap | null
  expiresAt?: number | null
  /**
   * Omitted or null: Kettu generates a `kgw_` random key and returns it once.
   * Provided: must be at least 16 characters and unique; not returned in the result.
   */
  secret?: string | null
  /** Links a generated key to an agent's terminal config so revocation turns it off. */
  managedForAgentId?: AgentId | null
}

export interface GatewayKeyCreateResult {
  key: GatewayKeyInfo
  /** Shown once for generated keys; always null for self-filled keys. */
  secret: string | null
}

export interface GatewayKeyUpdatePatch {
  id: string
  name?: string
  providers?: readonly string[] | null
  monthlyCap?: GatewayKeyCap | null
  expiresAt?: number | null
}

// ---------------------------------------------------------------- Control protocol (host <-> helper)

export interface GatewayControlModel {
  id: string
  protocols: readonly ProviderProtocol[]
}

/** Provider config pushed to the helper in memory only; never written to disk by the helper. */
export interface GatewayControlProvider {
  id: string
  endpoints: ProviderEndpoints
  /** Real API key for upstream auth, or empty string for keyless local gateways. */
  key: string
  auth?: ProviderAuthKind
  headers: Record<string, string>
  local: boolean
  models?: readonly GatewayControlModel[]
}

/** Active gateway key pushed to the helper (SHA-256 hash only). */
export interface GatewayControlKey {
  id: string
  name: string
  /** Lowercase hex SHA-256 of the raw key. */
  hash: string
  /** Allowed provider ids, or null for all providers. */
  providers: readonly string[] | null
  blocked: boolean
  blocked_reason?: string
  /** Expiry timestamp in Unix ms, or null. */
  expires: number | null
}

/** Host -> gateway JSONL messages over stdin. */
export type HostToGatewayMessage =
  | { type: 'config'; providers: readonly GatewayControlProvider[] }
  | {
      type: 'session.add'
      token: string
      source: Extract<GatewayRequestSource, { kind: 'session' }>
      provider: string
    }
  | { type: 'session.remove'; token: string }
  | { type: 'keys'; keys: readonly GatewayControlKey[] }
  | { type: 'shutdown' }

/** Gateway -> host JSONL messages over stdout. */
export type GatewayToHostMessage =
  | { type: 'ready'; port: number; version: string }
  | ({ type: 'request.start' } & GatewayRequestStart)
  | ({ type: 'request.end' } & GatewayRequestRecord)
  | { type: 'error'; code: string; message: string }

export interface GatewayApi {
  status(): Promise<GatewayStatus>
  retry(): Promise<GatewayStatus>
  activeRequests(): Promise<GatewayRequestStart[]>
  listKeys(): Promise<GatewayKeyInfo[]>
  createKey(input: GatewayKeyCreateInput): Promise<GatewayKeyCreateResult>
  updateKey(patch: GatewayKeyUpdatePatch): Promise<GatewayKeyInfo>
  revokeKey(keyId: string): Promise<void>
  onStatus(listener: (status: GatewayStatus) => void): () => void
  onKeysChanged(listener: () => void): () => void
  onRequestStart(listener: (request: GatewayRequestStart) => void): () => void
  onRequestEnd(listener: (record: GatewayRequestRecord) => void): () => void
}
