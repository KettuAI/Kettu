// Shared allowlist and timezone-explicit retry-time formatters for sub-session failure reports.
// Cross-session reports only carry allowlisted enum reasons and validated numeric timestamps,
// never raw error prose or sub-session replies.

/**
 * Strictly allowlisted structured failure categories that may cross from a failed sub-session
 * turn into its parent session's notification text and `from.ended` metadata.
 */
export type SessionFailureReason =
  | 'usage_limit'
  | 'out_of_credit'
  | 'rate_limit'
  | 'auth_required'
  | 'context_overflow'
  | 'service_unavailable'
  | 'agent_stopped'
  | 'timeout'
  | 'network_error'

export const SESSION_FAILURE_REASONS: ReadonlySet<SessionFailureReason> = new Set([
  'usage_limit',
  'out_of_credit',
  'rate_limit',
  'auth_required',
  'context_overflow',
  'service_unavailable',
  'agent_stopped',
  'timeout',
  'network_error',
])

export function isSessionFailureReason(value: unknown): value is SessionFailureReason {
  return typeof value === 'string' && SESSION_FAILURE_REASONS.has(value as SessionFailureReason)
}

/** Allowlisted failure summary carried for a failed sub-session turn (`stopReason === null`). */
export interface SessionEndedFailure {
  reason: SessionFailureReason
  /** Explicit-source epoch ms when retrying is expected to succeed. */
  retryAt?: number
}

/** Upper bound for retry-after timestamps relative to the failure timestamp (365 days). */
export const MAX_RETRY_AT_HORIZON_MS = 365 * 24 * 60 * 60 * 1000

const MAX_DATE_MS = 8.64e15

/**
 * Validates an epoch-millisecond retry-after timestamp. When `referenceMs` is given, also requires
 * the timestamp to lie strictly after `referenceMs` and within `MAX_RETRY_AT_HORIZON_MS`.
 */
export function sanitizeRetryAt(value: unknown, referenceMs?: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  const rounded = Math.round(value)
  if (!Number.isSafeInteger(rounded) || rounded <= 0 || rounded > MAX_DATE_MS) return undefined
  if (referenceMs !== undefined && Number.isFinite(referenceMs)) {
    if (rounded <= referenceMs || rounded - referenceMs > MAX_RETRY_AT_HORIZON_MS) {
      return undefined
    }
  }
  return rounded
}

/** Sanitizes a candidate `SessionEndedFailure`, dropping non-allowlisted reasons and invalid times. */
export function sanitizeSessionEndedFailure(
  value: unknown,
  referenceMs?: number,
): SessionEndedFailure | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (!isSessionFailureReason(raw.reason)) return null
  const retryAt = sanitizeRetryAt(raw.retryAt, referenceMs)
  return {
    reason: raw.reason,
    ...(retryAt !== undefined ? { retryAt } : {}),
  }
}

interface OffsetParts {
  iso: string
  label: string
}

function parseLongOffsetPart(raw: string | undefined): OffsetParts {
  if (!raw) return { iso: 'Z', label: 'UTC' }
  const normalized = raw.replace(/\u2212/g, '-').trim()
  if (normalized === 'GMT' || normalized === 'UTC') return { iso: 'Z', label: 'UTC' }
  const match = /^(?:GMT|UTC)([+-])(\d{2}):(\d{2})$/.exec(normalized)
  if (!match) return { iso: 'Z', label: 'UTC' }
  const sign = match[1]!
  const hh = match[2]!
  const mm = match[3]!
  if (hh === '00' && mm === '00') return { iso: 'Z', label: 'UTC' }
  const hourNum = Number(hh)
  const label = mm === '00' ? `UTC${sign}${hourNum}` : `UTC${sign}${hourNum}:${mm}`
  return { iso: `${sign}${hh}:${mm}`, label }
}

function datePartsInZone(
  ms: number,
  timeZone?: string,
): {
  year: string
  month: string
  day: string
  hour: string
  minute: string
  second: string
  offset: OffsetParts
} | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      ...(timeZone ? { timeZone } : {}),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'longOffset',
    }).formatToParts(ms)
    const map = new Map<string, string>()
    for (const part of parts) {
      if (part.type !== 'literal') map.set(part.type, part.value)
    }
    const year = map.get('year')
    const month = map.get('month')
    const day = map.get('day')
    const rawHour = map.get('hour')
    const minute = map.get('minute')
    const second = map.get('second')
    if (!year || !month || !day || !rawHour || !minute || !second) return null
    const hour = rawHour === '24' ? '00' : rawHour
    const offset = parseLongOffsetPart(map.get('timeZoneName'))
    return { year, month, day, hour, minute, second, offset }
  } catch {
    return null
  }
}

/**
 * Formats an epoch-ms retry-after timestamp as RFC 3339 with an explicit timezone offset
 * (for example `2026-12-20T18:30:00+08:00` or `2026-12-20T10:30:00Z`). Falls back to UTC
 * if `timeZone` is invalid; returns null for invalid timestamps.
 */
export function formatRetryAtIso(retryAt: number, timeZone?: string): string | null {
  const valid = sanitizeRetryAt(retryAt)
  if (valid === undefined) return null
  const parts = datePartsInZone(valid, timeZone) ?? datePartsInZone(valid, 'UTC')
  if (!parts) return new Date(valid).toISOString().replace(/\.\d{3}Z$/, 'Z')
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${parts.offset.iso}`
}

export interface FormattedRetryAtDisplay {
  /** Compact localized date/time with explicit timezone offset (e.g. `6:30 PM UTC+8`). */
  label: string
  /** Full localized date/time with explicit timezone offset for tooltips. */
  title: string
  /** RFC 3339 timestamp with explicit timezone offset for `<time dateTime>`. */
  iso: string
}

/**
 * Formats a retry-after timestamp for UI display with an explicit timezone label (`UTC`,
 * `UTC+8`, `UTC-5`, `UTC+5:30`), keeping same-day timestamps compact while adding date/year
 * when the retry falls on a later day or year in the target timezone.
 */
export function formatRetryAtDisplay(
  retryAt: number,
  now: number,
  locale: string,
  timeZone?: string,
): FormattedRetryAtDisplay | null {
  const valid = sanitizeRetryAt(retryAt)
  if (valid === undefined) return null
  const targetParts = datePartsInZone(valid, timeZone)
  const resolvedZone = targetParts ? timeZone : 'UTC'
  const effectiveTarget = targetParts ?? datePartsInZone(valid, 'UTC')
  const nowParts = Number.isFinite(now) ? datePartsInZone(now, resolvedZone) : null
  const iso = formatRetryAtIso(valid, resolvedZone)
  if (!effectiveTarget || !iso) return null

  const sameYear = nowParts !== null && effectiveTarget.year === nowParts.year
  const sameDay =
    sameYear && effectiveTarget.month === nowParts.month && effectiveTarget.day === nowParts.day

  const tzLabel = effectiveTarget.offset.label
  const formatOptions: Intl.DateTimeFormatOptions = sameDay
    ? { ...(resolvedZone ? { timeZone: resolvedZone } : {}), hour: 'numeric', minute: '2-digit' }
    : sameYear
      ? {
          ...(resolvedZone ? { timeZone: resolvedZone } : {}),
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
        }
      : {
          ...(resolvedZone ? { timeZone: resolvedZone } : {}),
          year: 'numeric',
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
        }

  const labelText = new Intl.DateTimeFormat(locale, formatOptions).format(valid)
  const fullText = new Intl.DateTimeFormat(locale, {
    ...(resolvedZone ? { timeZone: resolvedZone } : {}),
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(valid)

  return {
    label: `${labelText} ${tzLabel}`,
    title: `${fullText} ${tzLabel}`,
    iso,
  }
}
