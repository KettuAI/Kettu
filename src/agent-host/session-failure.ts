// Trusted structured failure classification and explicit-source retry-after extraction for
// sub-session failure notifications. Outputs are strictly bounded to the `SessionFailureReason`
// allowlist and validated numeric epoch timestamps; raw error prose never crosses to parent
// sessions.

import type { LastTurn, SessionSummary } from '@shared/agent-host'
import { isNonLimitTurnError } from '@shared/plan-limits'
import {
  isSessionFailureReason,
  MAX_RETRY_AT_HORIZON_MS,
  sanitizeRetryAt,
  type SessionEndedFailure,
  type SessionFailureReason,
} from '@shared/session-failure'
import type { SessionStatus } from '@shared/thread'
import { AgentRequestError } from './connection'
import { isContextOverflowError } from './context-overflow'
import type { HostError } from './errors'
import { isOutOfCredit } from './out-of-credit'
import { isProviderKeyError } from './claude/request-errors'

export interface ClassifySessionFailureInput {
  /** Raw thrown error from the harness/transport layer, if available. */
  error?: unknown
  /** Normalized HostError after agentError() and harness auth normalization. */
  mapped?: Pick<HostError, 'code' | 'message' | 'data'> | null
  /** Computed LastTurn for the failed turn (carries authoritative limit resetsAt when known). */
  lastTurn?: Pick<LastTurn, 'reason' | 'error' | 'limit' | 'failureReason' | 'retryAt'> | null
  /** Local protocol-conversion sidecar failure; never classify as auth or quota. */
  conversionFailure?: boolean
  /** Whether failTurn already confirmed context-window overflow. */
  contextOverflow?: boolean
  /** Whether the turn ended due to an internal stall timeout (for example BotReportStallError). */
  stalled?: boolean
  /** Whether the agent process exited or closed unexpectedly. */
  agentStopped?: boolean
  /** Current session status, if already resolved (for example auth_required). */
  sessionStatus?: SessionStatus | null
  /** Failure epoch ms used to resolve relative durations and reject past/out-of-range times. */
  now: number
}

const MAX_META_DEPTH = 4
const MAX_JSON_SCAN_CHARS = 16_384
const DAY_MS = 24 * 60 * 60 * 1000
const SHORT_CODE_RE = /^[a-z0-9_.-]{2,64}$/i

const WRAPPER_CODES = new Set([
  'error',
  'agent_error',
  'internal',
  'invalid_params',
  'unknown',
  'failed',
  'failure',
])

const AUTH_CODES = new Set([
  'auth_required',
  'unauthenticated',
  'authentication_error',
  'invalid_api_key',
  'invalid_grant',
  'unauthorized_client',
  'invalid_client',
  'unauthorized',
])

const OUT_OF_CREDIT_CODES = new Set([
  'insufficient_quota',
  'insufficient_balance',
  'out_of_credit',
  'billing_hard_limit_reached',
  'credit_balance_too_low',
])

const CODEX_USAGE_LIMIT_INFOS = new Set([
  'usageLimitExceeded',
  'sessionBudgetExceeded',
  'projectSpendLimitExceeded',
  'organizationSpendLimitExceeded',
])

const USAGE_LIMIT_CODES = new Set([
  'usage_limit_exceeded',
  'usage_limit',
  'quota_exceeded',
  'quota_reached',
  'plan_limit_reached',
])

const RATE_LIMIT_CODES = new Set([
  'rate_limit',
  'rate_limited',
  'rate_limit_error',
  'rate_limit_exceeded',
  'too_many_requests',
])

const CONTEXT_OVERFLOW_CODES = new Set([
  'context_length_exceeded',
  'context_window_exceeded',
  'contextwindowexceeded',
])

const SERVICE_UNAVAILABLE_CODES = new Set([
  'overloaded_error',
  'overloaded',
  'service_unavailable',
  'temporarily_unavailable',
  'unavailable',
])

const TIMEOUT_CODES = new Set([
  'etimedout',
  'und_err_connect_timeout',
  'und_err_headers_timeout',
  'und_err_body_timeout',
  'deadline_exceeded',
  'request_timeout',
  'gateway_timeout',
  'timeout',
])

const NETWORK_CODES = new Set([
  'enotfound',
  'eai_again',
  'econnrefused',
  'econnreset',
  'econnaborted',
  'enetunreach',
  'ehostunreach',
  'epipe',
  'err_socket_closed',
  'err_ssl',
  'und_err_socket',
])

const API_ENVELOPE_RE =
  /^\s*(?:\{|(?:(?:API|Upstream|Provider|Request)\s+Error|HTTP\s+\d{3}|Error)\b)/i

const ANCHORED_USAGE_LIMIT_RE =
  /^\s*(?:(?:API|Upstream|Provider)\s+Error(?:\s*:\s*(?:HTTP\s*)?\d{3})?\s*[:\-–—]?\s*)?(?:you['’]ve\s+(?:hit|reached)\s+your\s+(?:usage|5[- ]?hour|weekly|daily|monthly|plan)\s+limit|you\s+have\s+(?:hit|reached)\s+your\s+(?:usage|5[- ]?hour|weekly|daily|monthly|plan)\s+limit|(?:individual|third[- ]party|model|plan|weekly|daily|5[- ]?hour|usage)\s+(?:quota|limit)\s+(?:reached|exhausted|exceeded))\b/i

const ANCHORED_HTTP_429_RE = /^\s*(?:(?:API|Upstream|Provider)\s+Error:\s*)?(?:HTTP\s+)?429\b/i

const ANCHORED_HTTP_503_529_RE =
  /^\s*(?:(?:API|Upstream|Provider)\s+Error:\s*)?(?:HTTP\s+)?(?:503|529)\b/i

const ABSOLUTE_RETRY_KEYS = new Set([
  'resetsat',
  'resets_at',
  'resetat',
  'reset_at',
  'retryat',
  'retry_at',
  'nextretryat',
  'next_retry_at',
  'availableat',
  'available_at',
  'x-ratelimit-reset',
  'anthropic-ratelimit-unified-reset',
  'anthropic-ratelimit-requests-reset',
  'anthropic-ratelimit-tokens-reset',
])

const DELAY_MS_KEYS = new Set([
  'retryafterms',
  'retry_after_ms',
  'retrydelayms',
  'retry_delay_ms',
  'delayms',
  'delay_ms',
])

const DELAY_SECONDS_KEYS = new Set([
  'retryafterseconds',
  'retry_after_seconds',
  'retryaftersec',
  'retry_after_sec',
  'retryinseconds',
  'retry_in_seconds',
  'resetsinseconds',
  'resets_in_seconds',
])

const RETRY_AFTER_KEYS = new Set([
  'retryafter',
  'retry_after',
  'retry-after',
  'retrydelay',
  'retry_delay',
])

// Spaces before a comma or an "and" and after it are apart, so that there is one way to read a list.
const RELATIVE_DURATION_PHRASE_RE =
  /\b(?:resets?|reset|try\s+again|retry|available\s+again)\s+(?:in|after)\s+(\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?:\s*(?:(?:,|\band\b)\s*)?\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s))*)(?![a-z0-9])/i

const DURATION_TOKEN_RE =
  /(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![a-z])/gi

const STRICT_DURATION_STRING_RE =
  /^\s*(\d+(?:\.\d+)?\s*(?:ms|milliseconds?|days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?:\s*(?:(?:,|\band\b)\s*)?\d+(?:\.\d+)?\s*(?:ms|milliseconds?|days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s))*)\s*$/i

const STRICT_DURATION_PART_RE =
  /(\d+(?:\.\d+)?)\s*(ms|milliseconds?|days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![a-z])/gi

const ISO_EXPLICIT_TZ_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})$/i

const TEXT_ISO_EXPLICIT_TZ_RE =
  /\b(?:resets?|reset|try\s+again|retry|available\s+again|until)\s+(?:(?:at|after|on)\s+)?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2}))(?![0-9a-z])/i

const TEXT_ISO_NAMED_OFFSET_RE =
  /\b(?:resets?|reset|try\s+again|retry|available\s+again|until)\s+(?:(?:at|after|on)\s+)?(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?\s+(?:\((UTC|GMT(?:[+-]\d{1,2}(?::\d{2})?)?)\)|(UTC|GMT(?:[+-]\d{1,2}(?::\d{2})?)?))(?![0-9a-z:+-])/i

const HTTP_DATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{4})\s+(\d{2}):(\d{2}):(\d{2})\s+(GMT|UTC)$/i

const TEXT_HTTP_DATE_RE =
  /\b(?:resets?|reset|try\s+again|retry|available\s+again|until)\s+(?:(?:at|after|on)\s+)?((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+(?:GMT|UTC))(?![0-9a-z])/i

const TEXT_ENGLISH_DATE_TZ_RE =
  /\b(?:resets?|reset|try\s+again|retry|available\s+again|until)\s+(?:(?:at|after|on)\s+)?(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:(?:,\s*|\s+)(\d{4}))?(?:,\s*|\s+at\s+|\s+)(\d{1,2})(?::(\d{2})(?::(\d{2}))?)?\s*([AP]M)?\s+(?:\((UTC|GMT(?:[+-]\d{1,2}(?::\d{2})?)?)\)|(UTC|GMT(?:[+-]\d{1,2}(?::\d{2})?)?))(?![0-9a-z:+-])/i

const MONTH_INDEX: Record<string, number> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
}

interface StructuredMeta {
  codexInfos: Set<string>
  httpStatuses: Set<number>
  codes: Set<string>
  retryAt: number | undefined
}

function emptyMeta(): StructuredMeta {
  return {
    codexInfos: new Set(),
    httpStatuses: new Set(),
    codes: new Set(),
    retryAt: undefined,
  }
}

function recordCode(codes: Set<string>, value: unknown): void {
  if (typeof value !== 'string') return
  const trimmed = value.trim()
  if (!SHORT_CODE_RE.test(trimmed)) return
  const lower = trimmed.toLowerCase()
  if (!WRAPPER_CODES.has(lower)) codes.add(lower)
}

function recordHttpStatus(statuses: Set<number>, value: unknown): void {
  if (typeof value !== 'number' || !Number.isInteger(value)) return
  if (value >= 100 && value <= 599) statuses.add(value)
}

function parseExplicitZoneOffsetMs(zone: string): number | null {
  const trimmed = zone.trim().toUpperCase()
  if (trimmed === 'Z' || trimmed === 'UTC' || trimmed === 'GMT') return 0
  const match = /^(?:(?:UTC|GMT))?([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(trimmed)
  if (!match) return null
  const hours = Number(match[2])
  const minutes = Number(match[3] ?? '0')
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || hours > 14 || minutes >= 60) {
    return null
  }
  const totalMinutes = hours * 60 + minutes
  if (totalMinutes > 14 * 60) return null
  return (match[1] === '-' ? -totalMinutes : totalMinutes) * 60_000
}

function validatedUtcTimestamp(
  year: number,
  monthIndex: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  ms: number,
  offsetMs: number,
): number | null {
  if (
    monthIndex < 0 ||
    monthIndex > 11 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59 ||
    ms < 0 ||
    ms > 999
  ) {
    return null
  }
  const wallUtc = Date.UTC(year, monthIndex, day, hour, minute, second, ms)
  const check = new Date(wallUtc)
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== monthIndex ||
    check.getUTCDate() !== day
  ) {
    return null
  }
  return wallUtc - offsetMs
}

function parseIsoWithExplicitTimezone(text: string): number | null {
  const match = ISO_EXPLICIT_TZ_RE.exec(text.trim())
  if (!match) return null
  const offsetMs = parseExplicitZoneOffsetMs(match[8]!)
  if (offsetMs === null) return null
  const msStr = match[7] ? match[7].padEnd(3, '0') : '0'
  return validatedUtcTimestamp(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6] ?? '0'),
    Number(msStr),
    offsetMs,
  )
}

function parseHttpDate(text: string): number | null {
  const match = HTTP_DATE_RE.exec(text.trim())
  if (!match) return null
  const monthIndex = MONTH_INDEX[match[2]!.slice(0, 3).toLowerCase()]
  if (monthIndex === undefined) return null
  return validatedUtcTimestamp(
    Number(match[3]),
    monthIndex,
    Number(match[1]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
    0,
    0,
  )
}

function parseStrictDurationMs(text: string): number | null {
  const match = STRICT_DURATION_STRING_RE.exec(text)
  if (!match?.[1]) return null
  let totalMs = 0
  let matched = false
  for (const part of match[1].matchAll(STRICT_DURATION_PART_RE)) {
    const amount = Number(part[1])
    if (!Number.isFinite(amount) || amount < 0) return null
    const unit = part[2]!.toLowerCase()
    matched = true
    if (unit === 'ms' || unit.startsWith('millisecond')) totalMs += amount
    else if (unit.startsWith('d')) totalMs += amount * DAY_MS
    else if (unit.startsWith('h')) totalMs += amount * 3_600_000
    else if (unit.startsWith('m')) totalMs += amount * 60_000
    else if (unit.startsWith('s')) totalMs += amount * 1_000
  }
  if (!matched || totalMs <= 0 || totalMs > MAX_RETRY_AT_HORIZON_MS) return null
  return Math.round(totalMs)
}

function parseEpochNumber(value: number, now: number): number | undefined {
  if (!Number.isFinite(value) || value <= 0) return undefined
  const ms = value < 1e12 ? value * 1000 : value
  return sanitizeRetryAt(ms, now)
}

function parseStructuredAbsoluteField(value: unknown, now: number): number | undefined {
  if (typeof value === 'number') return parseEpochNumber(value, now)
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return parseEpochNumber(Number(trimmed), now)
  const parsed = parseIsoWithExplicitTimezone(trimmed) ?? parseHttpDate(trimmed)
  return parsed !== null ? sanitizeRetryAt(parsed, now) : undefined
}

function parseStructuredRetryAfterField(value: unknown, now: number): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Values below 1e9 are relative seconds (RFC 9110 Retry-After); larger values are Unix epochs.
    if (value < 1e9) return sanitizeRetryAt(now + value * 1000, now)
    return parseEpochNumber(value, now)
  }
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const numeric = Number(trimmed)
    if (numeric > 0 && numeric < 1e9) return sanitizeRetryAt(now + numeric * 1000, now)
    return parseEpochNumber(numeric, now)
  }
  const durationMs = parseStrictDurationMs(trimmed)
  if (durationMs !== null) return sanitizeRetryAt(now + durationMs, now)
  const parsed = parseIsoWithExplicitTimezone(trimmed) ?? parseHttpDate(trimmed)
  return parsed !== null ? sanitizeRetryAt(parsed, now) : undefined
}

function parseStructuredDelayMsField(value: unknown, now: number): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return sanitizeRetryAt(now + value, now)
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return sanitizeRetryAt(now + Number(trimmed), now)
    }
    const durationMs = parseStrictDurationMs(trimmed)
    if (durationMs !== null) return sanitizeRetryAt(now + durationMs, now)
  }
  return undefined
}

function parseStructuredDelaySecondsField(value: unknown, now: number): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return sanitizeRetryAt(now + value * 1000, now)
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return sanitizeRetryAt(now + Number(trimmed) * 1000, now)
    }
    const durationMs = parseStrictDurationMs(trimmed)
    if (durationMs !== null) return sanitizeRetryAt(now + durationMs, now)
  }
  return undefined
}

function collectStructuredMeta(
  value: unknown,
  meta: StructuredMeta,
  now: number,
  visited: Set<object>,
  depth = 0,
): void {
  if (
    depth > MAX_META_DEPTH ||
    value === null ||
    value === undefined ||
    typeof value !== 'object'
  ) {
    return
  }
  if (visited.has(value)) return
  visited.add(value)

  if (Array.isArray(value)) {
    for (const item of value) {
      collectStructuredMeta(item, meta, now, visited, depth + 1)
    }
    return
  }

  if (value instanceof Map || (typeof Headers !== 'undefined' && value instanceof Headers)) {
    if (meta.retryAt === undefined) {
      for (const [key, fieldValue] of value.entries()) {
        if (typeof key !== 'string') continue
        const lower = key.toLowerCase()
        let candidate: number | undefined
        if (ABSOLUTE_RETRY_KEYS.has(lower)) {
          candidate = parseStructuredAbsoluteField(fieldValue, now)
        } else if (DELAY_MS_KEYS.has(lower)) {
          candidate = parseStructuredDelayMsField(fieldValue, now)
        } else if (DELAY_SECONDS_KEYS.has(lower)) {
          candidate = parseStructuredDelaySecondsField(fieldValue, now)
        } else if (RETRY_AFTER_KEYS.has(lower)) {
          candidate = parseStructuredRetryAfterField(fieldValue, now)
        }
        if (candidate !== undefined) {
          meta.retryAt = candidate
          break
        }
      }
    }
    return
  }

  const record = value as Record<string, unknown>

  if (
    'codexErrorInfo' in record &&
    record.codexErrorInfo !== undefined &&
    record.codexErrorInfo !== null
  ) {
    const info = record.codexErrorInfo
    if (typeof info === 'string') {
      meta.codexInfos.add(info)
    } else if (typeof info === 'object' && !Array.isArray(info)) {
      for (const [key, nested] of Object.entries(info as Record<string, unknown>)) {
        meta.codexInfos.add(key)
        collectStructuredMeta(nested, meta, now, visited, depth + 1)
      }
    }
  }

  recordHttpStatus(meta.httpStatuses, record.status)
  recordHttpStatus(meta.httpStatuses, record.statusCode)
  recordHttpStatus(meta.httpStatuses, record.httpStatusCode)

  recordCode(meta.codes, record.code)
  recordCode(meta.codes, record.type)
  recordCode(meta.codes, record.errorCode)
  recordCode(meta.codes, record.error_code)
  recordCode(meta.codes, record.reason)
  if (typeof record.status === 'string') recordCode(meta.codes, record.status)

  if (meta.retryAt === undefined) {
    for (const [key, fieldValue] of Object.entries(record)) {
      const lower = key.toLowerCase()
      let candidate: number | undefined
      if (ABSOLUTE_RETRY_KEYS.has(lower)) {
        candidate = parseStructuredAbsoluteField(fieldValue, now)
      } else if (DELAY_MS_KEYS.has(lower)) {
        candidate = parseStructuredDelayMsField(fieldValue, now)
      } else if (DELAY_SECONDS_KEYS.has(lower)) {
        candidate = parseStructuredDelaySecondsField(fieldValue, now)
      } else if (RETRY_AFTER_KEYS.has(lower)) {
        candidate = parseStructuredRetryAfterField(fieldValue, now)
      }
      if (candidate !== undefined) {
        meta.retryAt = candidate
        break
      }
    }
  }

  for (const nestedKey of ['data', 'error', 'cause', 'details', 'response', 'headers'] as const) {
    if (nestedKey in record && record[nestedKey] !== undefined) {
      collectStructuredMeta(record[nestedKey], meta, now, visited, depth + 1)
    }
  }
}

/**
 * Extracts balanced JSON objects from a provider API error envelope (for example
 * `API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}`) without scanning
 * arbitrary free-text prose.
 */
function collectEmbeddedApiJsonMeta(text: string, meta: StructuredMeta, now: number): void {
  if (!text || !text.includes('{') || !API_ENVELOPE_RE.test(text)) return
  const slice = text.length > MAX_JSON_SCAN_CHARS ? text.slice(0, MAX_JSON_SCAN_CHARS) : text
  const visited = new Set<object>()
  let start = -1
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = 0; i < slice.length; i++) {
    const ch = slice[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      if (depth > 0) inString = true
      continue
    }
    if (ch === '{') {
      if (depth === 0) start = i
      depth++
    } else if (ch === '}' && depth > 0) {
      depth--
      if (depth === 0 && start !== -1) {
        const candidate = slice.slice(start, i + 1)
        start = -1
        try {
          const parsed: unknown = JSON.parse(candidate)
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            collectStructuredMeta(parsed, meta, now, visited, 0)
          }
        } catch {
          // Ignore malformed JSON blocks inside the error envelope.
        }
      }
    }
  }
}

/**
 * Extracts an explicit-source retry-after timestamp from a provider error message that has
 * ALREADY been classified into a retryable limit/availability category. Accepts only unambiguous
 * relative durations or timestamps with an explicit UTC/numeric timezone offset; rejects bare
 * timezone-less wall-clock strings and ambiguous zone abbreviations.
 */
export function extractExplicitRetryAtFromText(text: string, now: number): number | undefined {
  if (!text || !Number.isFinite(now)) return undefined

  const relMatch = RELATIVE_DURATION_PHRASE_RE.exec(text)
  if (relMatch?.[1]) {
    let totalMs = 0
    let matched = false
    for (const part of relMatch[1].matchAll(DURATION_TOKEN_RE)) {
      const amount = Number(part[1])
      if (!Number.isFinite(amount) || amount < 0) continue
      const unit = part[2]!.toLowerCase()
      matched = true
      if (unit.startsWith('d')) totalMs += amount * DAY_MS
      else if (unit.startsWith('h')) totalMs += amount * 3_600_000
      else if (unit.startsWith('m')) totalMs += amount * 60_000
      else if (unit.startsWith('s')) totalMs += amount * 1_000
    }
    if (matched && totalMs > 0) {
      const candidate = sanitizeRetryAt(now + totalMs, now)
      if (candidate !== undefined) return candidate
    }
  }

  const isoMatch = TEXT_ISO_EXPLICIT_TZ_RE.exec(text)
  if (isoMatch?.[1]) {
    const parsed = parseIsoWithExplicitTimezone(isoMatch[1])
    if (parsed !== null) {
      const candidate = sanitizeRetryAt(parsed, now)
      if (candidate !== undefined) return candidate
    }
  }

  const isoZoneMatch = TEXT_ISO_NAMED_OFFSET_RE.exec(text)
  if (isoZoneMatch) {
    const zone = isoZoneMatch[7] ?? isoZoneMatch[8]
    const offsetMs = zone ? parseExplicitZoneOffsetMs(zone) : null
    if (offsetMs !== null) {
      const parsed = validatedUtcTimestamp(
        Number(isoZoneMatch[1]),
        Number(isoZoneMatch[2]) - 1,
        Number(isoZoneMatch[3]),
        Number(isoZoneMatch[4]),
        Number(isoZoneMatch[5]),
        Number(isoZoneMatch[6] ?? '0'),
        0,
        offsetMs,
      )
      if (parsed !== null) {
        const candidate = sanitizeRetryAt(parsed, now)
        if (candidate !== undefined) return candidate
      }
    }
  }

  const httpMatch = TEXT_HTTP_DATE_RE.exec(text)
  if (httpMatch?.[1]) {
    const parsed = parseHttpDate(httpMatch[1])
    if (parsed !== null) {
      const candidate = sanitizeRetryAt(parsed, now)
      if (candidate !== undefined) return candidate
    }
  }

  const engMatch = TEXT_ENGLISH_DATE_TZ_RE.exec(text)
  if (engMatch) {
    const monthIndex = MONTH_INDEX[engMatch[1]!.slice(0, 3).toLowerCase()]
    const day = Number(engMatch[2])
    const explicitYear = engMatch[3] ? Number(engMatch[3]) : null
    const rawHour = Number(engMatch[4])
    const minute = engMatch[5] ? Number(engMatch[5]) : 0
    const second = engMatch[6] ? Number(engMatch[6]) : 0
    const meridiem = engMatch[7]?.toUpperCase()
    const zone = engMatch[8] ?? engMatch[9]
    const offsetMs = zone ? parseExplicitZoneOffsetMs(zone) : null
    // Require either minutes or AM/PM so bare numbers never match as hours.
    const hasValidClock = engMatch[5] !== undefined || meridiem !== undefined
    if (monthIndex !== undefined && offsetMs !== null && hasValidClock) {
      let hour = rawHour
      if (meridiem) {
        if (rawHour < 1 || rawHour > 12) hour = -1
        else hour = (rawHour % 12) + (meridiem === 'PM' ? 12 : 0)
      }
      if (hour >= 0 && hour <= 23) {
        const resolveYear = (year: number): number | null =>
          validatedUtcTimestamp(year, monthIndex, day, hour, minute, second, 0, offsetMs)
        let parsed: number | null
        if (explicitYear !== null) {
          parsed = resolveYear(explicitYear)
        } else {
          const baseYear = new Date(now + offsetMs).getUTCFullYear()
          parsed = resolveYear(baseYear)
          if (parsed !== null && parsed < now - DAY_MS) {
            parsed = resolveYear(baseYear + 1)
          }
        }
        if (parsed !== null) {
          const candidate = sanitizeRetryAt(parsed, now)
          if (candidate !== undefined) return candidate
        }
      }
    }
  }

  return undefined
}

function hasAny(set: ReadonlySet<string>, candidates: ReadonlySet<string>): boolean {
  for (const value of set) {
    if (candidates.has(value)) return true
  }
  return false
}

function hasUsageLimitCode(codes: ReadonlySet<string>): boolean {
  for (const code of codes) {
    if (USAGE_LIMIT_CODES.has(code) || code.endsWith('_quota_exceeded')) return true
  }
  return false
}

function hasRateLimitCode(codes: ReadonlySet<string>): boolean {
  for (const code of codes) {
    if (RATE_LIMIT_CODES.has(code) || code.endsWith('_rate_limit_exceeded')) return true
  }
  return false
}

function matchesAnchoredUsageLimitMessage(text: string): boolean {
  if (!text || isNonLimitTurnError(text)) return false
  return ANCHORED_USAGE_LIMIT_RE.test(text)
}

function resolveRetryAt(
  reason: SessionFailureReason,
  input: ClassifySessionFailureInput,
  meta: StructuredMeta,
  errorText: string,
  allowTextExtraction: boolean,
): number | undefined {
  if (
    reason !== 'usage_limit' &&
    reason !== 'rate_limit' &&
    reason !== 'out_of_credit' &&
    reason !== 'service_unavailable'
  ) {
    return undefined
  }
  const fromLastTurn =
    sanitizeRetryAt(input.lastTurn?.retryAt, input.now) ??
    sanitizeRetryAt(input.lastTurn?.limit?.resetsAt, input.now)
  if (fromLastTurn !== undefined) return fromLastTurn
  if (meta.retryAt !== undefined) return meta.retryAt
  if (allowTextExtraction && errorText) {
    return extractExplicitRetryAtFromText(errorText, input.now)
  }
  return undefined
}

/**
 * Classifies a failed sub-session turn into a strictly allowlisted `SessionFailureReason` and an
 * optional explicit-source `retryAt` timestamp. Returns `null` when the failure cannot be reliably
 * classified so callers fall back to the generic failure message without leaking raw prose.
 */
export function classifySessionFailure(
  input: ClassifySessionFailureInput,
): SessionEndedFailure | null {
  // A gateway's key is no sign-in, though its reply may carry the codes of one.
  if (input.conversionFailure || isProviderKeyError(input.error)) return null

  const { error, mapped, lastTurn, now } = input
  const isAgentError = mapped?.code === 'agent_error'
  const errorText = mapped?.message ?? (error instanceof Error ? error.message : '')

  const meta = emptyMeta()
  const visited = new Set<object>()
  collectStructuredMeta(error, meta, now, visited)
  collectStructuredMeta(mapped, meta, now, visited)
  if (isAgentError && errorText) {
    collectEmbeddedApiJsonMeta(errorText, meta, now)
  }

  // 1. Authentication / sign-in required.
  const isAuth =
    input.sessionStatus === 'auth_required' ||
    mapped?.code === 'auth_required' ||
    (error instanceof AgentRequestError &&
      error.kind === 'auth_required' &&
      mapped?.code !== 'agent_error') ||
    meta.codexInfos.has('unauthorized') ||
    meta.httpStatuses.has(401) ||
    hasAny(meta.codes, AUTH_CODES)
  if (isAuth) {
    return { reason: 'auth_required' }
  }

  // 2. Credit / billing balance exhausted (checked before rate_limit/usage_limit so HTTP 429
  //    insufficient_quota is reported as out_of_credit rather than a temporary rate limit).
  const isCredit =
    (mapped !== null && mapped !== undefined && isOutOfCredit(mapped)) ||
    meta.httpStatuses.has(402) ||
    hasAny(meta.codes, OUT_OF_CREDIT_CODES)
  if (isCredit) {
    const retryAt = resolveRetryAt('out_of_credit', input, meta, errorText, isAgentError)
    return { reason: 'out_of_credit', ...(retryAt !== undefined ? { retryAt } : {}) }
  }

  // 3. Plan / subscription usage quota reached.
  const isUsageLimit =
    lastTurn?.reason === 'limit' ||
    hasAny(meta.codexInfos, CODEX_USAGE_LIMIT_INFOS) ||
    hasUsageLimitCode(meta.codes) ||
    (isAgentError &&
      !(mapped && isContextOverflowError(mapped)) &&
      matchesAnchoredUsageLimitMessage(errorText))
  if (isUsageLimit) {
    const retryAt = resolveRetryAt('usage_limit', input, meta, errorText, isAgentError)
    return { reason: 'usage_limit', ...(retryAt !== undefined ? { retryAt } : {}) }
  }

  // 4. Short-term API rate limit.
  const isRateLimit =
    meta.codexInfos.has('rateLimitExceeded') ||
    meta.httpStatuses.has(429) ||
    hasRateLimitCode(meta.codes) ||
    (isAgentError && !isNonLimitTurnError(errorText) && ANCHORED_HTTP_429_RE.test(errorText))
  if (isRateLimit) {
    const retryAt = resolveRetryAt('rate_limit', input, meta, errorText, isAgentError)
    return { reason: 'rate_limit', ...(retryAt !== undefined ? { retryAt } : {}) }
  }

  // 5. Model context window exceeded.
  const isOverflow =
    input.contextOverflow === true ||
    meta.codexInfos.has('contextWindowExceeded') ||
    hasAny(meta.codes, CONTEXT_OVERFLOW_CODES) ||
    (isAgentError && mapped !== null && mapped !== undefined && isContextOverflowError(mapped))
  if (isOverflow) {
    return { reason: 'context_overflow' }
  }

  // 6. Agent process exited or closed unexpectedly.
  const isStopped =
    input.agentStopped === true ||
    mapped?.code === 'agent_unavailable' ||
    (error instanceof AgentRequestError && error.kind === 'closed')
  if (isStopped) {
    return { reason: 'agent_stopped' }
  }

  // 7. Provider overloaded / temporarily unavailable (structured signals or anchored HTTP 503/529).
  const isUnavailable =
    meta.httpStatuses.has(503) ||
    meta.httpStatuses.has(529) ||
    hasAny(meta.codes, SERVICE_UNAVAILABLE_CODES) ||
    (isAgentError && ANCHORED_HTTP_503_529_RE.test(errorText))
  if (isUnavailable) {
    const retryAt = resolveRetryAt('service_unavailable', input, meta, errorText, isAgentError)
    return { reason: 'service_unavailable', ...(retryAt !== undefined ? { retryAt } : {}) }
  }

  // 8. Request / stall timeout (structured signals only).
  const isTimeout =
    input.stalled === true ||
    meta.httpStatuses.has(408) ||
    meta.httpStatuses.has(504) ||
    hasAny(meta.codes, TIMEOUT_CODES)
  if (isTimeout) {
    return { reason: 'timeout' }
  }

  // 9. Network / transport failure (structured signals only).
  const isNetwork =
    meta.codexInfos.has('httpConnectionFailed') ||
    meta.codexInfos.has('responseStreamDisconnected') ||
    hasAny(meta.codes, NETWORK_CODES)
  if (isNetwork) {
    return { reason: 'network_error' }
  }

  return null
}

/**
 * Resolves allowlisted failure metadata from a remote host's `SessionSummary` without parsing
 * untrusted raw error strings across host boundaries. Supports both newer hosts (`lastTurn.failureReason`
 * / `lastTurn.retryAt`) and older hosts (`status: 'auth_required'`, `lastTurn.reason: 'limit'`).
 */
export function classifyRemoteSessionFailure(
  summary: Pick<SessionSummary, 'status' | 'lastTurn'>,
  hasNewTurn: boolean,
  now: number,
): SessionEndedFailure | null {
  if (summary.status === 'auth_required') {
    return { reason: 'auth_required' }
  }
  const lastTurn = summary.lastTurn
  if (!lastTurn || (!hasNewTurn && summary.status !== 'failed')) return null
  if (isSessionFailureReason(lastTurn.failureReason)) {
    const retryAt =
      sanitizeRetryAt(lastTurn.retryAt, now) ??
      (lastTurn.failureReason === 'usage_limit'
        ? sanitizeRetryAt(lastTurn.limit?.resetsAt, now)
        : undefined)
    return {
      reason: lastTurn.failureReason,
      ...(retryAt !== undefined ? { retryAt } : {}),
    }
  }
  if (lastTurn.reason === 'limit') {
    const retryAt = sanitizeRetryAt(lastTurn.limit?.resetsAt, now)
    return {
      reason: 'usage_limit',
      ...(retryAt !== undefined ? { retryAt } : {}),
    }
  }
  return null
}
