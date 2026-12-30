// Shared contracts for Kettu's opt-in Local Control API (127.0.0.1 loopback HTTP + Bearer token).

export const LOCAL_API_MAX_MODES = ['read-only', 'auto', 'full-access'] as const
export type LocalApiMaxMode = (typeof LOCAL_API_MAX_MODES)[number]

export function isLocalApiMaxMode(value: unknown): value is LocalApiMaxMode {
  return typeof value === 'string' && (LOCAL_API_MAX_MODES as readonly string[]).includes(value)
}

export interface LocalApiConfig {
  /** Opt-in switch: disabled by default until explicitly enabled by the user. */
  enabled: boolean
  /** Optional fixed loopback port (1024..65535); null picks an ephemeral port automatically. */
  port: number | null
  /** Maximum permission level sessions started through the Local Control API may request. */
  maxMode: LocalApiMaxMode
  /** Whether POST /sessions/:id/send may target sessions not created by the Local Control API. */
  allowSendToUserSessions: boolean
}

export interface LocalApiStatus {
  config: LocalApiConfig
  running: boolean
  url: string | null
  port: number | null
  connectFile: string
  /** Current per-run Bearer token while running; null when stopped. */
  token: string | null
  activeSseClients: number
  startedAt: number | null
  error: string | null
}

export interface LocalApiSaveInput {
  enabled?: boolean
  port?: number | null
  maxMode?: LocalApiMaxMode
  allowSendToUserSessions?: boolean
}

export const DEFAULT_LOCAL_API_CONFIG: LocalApiConfig = {
  enabled: false,
  port: null,
  maxMode: 'auto',
  allowSendToUserSessions: false,
}

export interface LocalApiContract {
  'localApi.status': { params: void; result: LocalApiStatus }
  'localApi.save': { params: LocalApiSaveInput; result: LocalApiStatus }
  'localApi.rotateToken': { params: void; result: LocalApiStatus }
}

export const LOCAL_API_METHODS = [
  'localApi.status',
  'localApi.save',
  'localApi.rotateToken',
] as const
