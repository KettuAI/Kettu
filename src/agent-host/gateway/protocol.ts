// Line-delimited JSON control protocol between agent-host and the Kettu gateway helper.

import type {
  GatewayErrorKind,
  GatewayRequestRecord,
  GatewayRequestSource,
  GatewayRequestStart,
  GatewayToHostMessage,
  HostToGatewayMessage,
} from '@shared/gateway'
import { isProviderProtocol } from '@shared/providers'

const ERROR_KINDS: ReadonlySet<string> = new Set<GatewayErrorKind>([
  'rate_limit',
  'balance',
  'auth',
  'timeout',
  'upstream',
  'cancelled',
])

const MAX_LINE_BYTES = 1024 * 1024

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseSource(value: unknown): GatewayRequestSource | null {
  if (!isRecord(value)) return null
  if (value.kind === 'key') {
    if (typeof value.key !== 'string' || value.key.length === 0) return null
    return { kind: 'key', key: value.key }
  }
  if (value.kind === 'session') {
    if (
      typeof value.agent !== 'string' ||
      typeof value.session !== 'string' ||
      typeof value.project !== 'string'
    ) {
      return null
    }
    return {
      kind: 'session',
      agent: value.agent,
      session: value.session,
      project: value.project,
    }
  }
  return null
}

function nonNegativeInt(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.trunc(value)
  return fallback
}

function parseRequestStart(raw: Record<string, unknown>): GatewayRequestStart | null {
  if (typeof raw.id !== 'string' || raw.id.length === 0) return null
  if (typeof raw.start !== 'number' || !Number.isFinite(raw.start)) return null
  if (typeof raw.provider !== 'string' || typeof raw.model !== 'string') return null
  const source = parseSource(raw.source)
  if (!source) return null
  return {
    id: raw.id,
    start: Math.trunc(raw.start),
    source,
    provider: raw.provider,
    model: raw.model,
    ...(isProviderProtocol(raw.protocol) ? { protocol: raw.protocol } : {}),
  }
}

function parseRequestRecord(raw: Record<string, unknown>): GatewayRequestRecord | null {
  const base = parseRequestStart(raw)
  if (!base || !isProviderProtocol(raw.protocol)) return null
  if (typeof raw.total_ms !== 'number' || !Number.isFinite(raw.total_ms) || raw.total_ms < 0) {
    return null
  }
  if (typeof raw.status !== 'number' || !Number.isSafeInteger(raw.status) || raw.status < 0) {
    return null
  }
  const ttft =
    raw.ttft_ms === null || raw.ttft_ms === undefined
      ? null
      : typeof raw.ttft_ms === 'number' && Number.isFinite(raw.ttft_ms) && raw.ttft_ms >= 0
        ? Math.trunc(raw.ttft_ms)
        : null
  const errorKind =
    typeof raw.error_kind === 'string' && ERROR_KINDS.has(raw.error_kind)
      ? (raw.error_kind as GatewayErrorKind)
      : null
  return {
    id: base.id,
    start: base.start,
    ttft_ms: ttft,
    total_ms: Math.trunc(raw.total_ms),
    source: base.source,
    provider: base.provider,
    protocol: raw.protocol,
    model: base.model,
    served_model:
      typeof raw.served_model === 'string' && raw.served_model ? raw.served_model : null,
    status: raw.status,
    error_kind: errorKind,
    error_text: typeof raw.error_text === 'string' && raw.error_text ? raw.error_text : null,
    response_id: typeof raw.response_id === 'string' && raw.response_id ? raw.response_id : null,
    input: nonNegativeInt(raw.input),
    output: nonNegativeInt(raw.output),
    cache_read: nonNegativeInt(raw.cache_read),
    cache_write: nonNegativeInt(raw.cache_write),
    reasoning: nonNegativeInt(raw.reasoning),
    ...(typeof raw.stream === 'boolean' ? { stream: raw.stream } : {}),
    ...(raw.max_tokens === null ||
    (typeof raw.max_tokens === 'number' && Number.isFinite(raw.max_tokens))
      ? { max_tokens: raw.max_tokens }
      : {}),
    ...(raw.stop_reason === null || typeof raw.stop_reason === 'string'
      ? { stop_reason: raw.stop_reason }
      : {}),
  }
}

/** Encodes one host -> gateway message as a single newline-terminated JSON line. */
export function encodeControlMessage(message: HostToGatewayMessage): string {
  // JSON.stringify escapes literal newlines inside strings; replace Unicode line separators too.
  const line = JSON.stringify(message)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
  return `${line}\n`
}

/** Parses one JSON line emitted by the gateway helper on stdout; returns null when invalid. */
export function parseGatewayMessage(rawLine: string): GatewayToHostMessage | null {
  const line = rawLine.trim()
  if (line.length === 0 || Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return null
  }
  if (!isRecord(parsed) || typeof parsed.type !== 'string') return null

  switch (parsed.type) {
    case 'ready': {
      const { port, version } = parsed
      if (
        typeof port !== 'number' ||
        !Number.isSafeInteger(port) ||
        port <= 0 ||
        port > 65535 ||
        typeof version !== 'string'
      ) {
        return null
      }
      return { type: 'ready', port, version }
    }
    case 'request.start': {
      const start = parseRequestStart(parsed)
      return start ? { type: 'request.start', ...start } : null
    }
    case 'request.end': {
      const record = parseRequestRecord(parsed)
      return record ? { type: 'request.end', ...record } : null
    }
    case 'error': {
      const { code, message } = parsed
      if (typeof code !== 'string' || code.length === 0 || typeof message !== 'string') {
        return null
      }
      return { type: 'error', code, message }
    }
    default:
      return null
  }
}
