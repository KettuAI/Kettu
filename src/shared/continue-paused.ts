// Structured metadata and validators for plan-limit auto-continue pause reasons.

/** Allowlisted reasons why automatic continuation after a plan limit reset was paused. */
export const CONTINUE_PAUSED_REASONS = ['cold_cache'] as const

export type ContinuePausedReason = (typeof CONTINUE_PAUSED_REASONS)[number]

/** Structured metadata explaining why Kettu paused automatic continuation on a limit-stopped turn. */
export interface ContinuePausedInfo {
  reason: ContinuePausedReason
  /** Context size in tokens that triggered the pause, when known. */
  contextTokens?: number
}

const CONTINUE_PAUSED_REASON_SET: ReadonlySet<unknown> = new Set(CONTINUE_PAUSED_REASONS)

export function isContinuePausedReason(value: unknown): value is ContinuePausedReason {
  return CONTINUE_PAUSED_REASON_SET.has(value)
}

/** Strict validator for persisted or wire `ContinuePausedInfo` objects. */
export function isContinuePausedInfo(value: unknown): value is ContinuePausedInfo {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (!isContinuePausedReason(record.reason)) return false
  if (record.contextTokens !== undefined) {
    if (
      typeof record.contextTokens !== 'number' ||
      !Number.isInteger(record.contextTokens) ||
      record.contextTokens <= 0
    ) {
      return false
    }
  }
  return true
}

/** Sanitizes persisted `ContinuePausedInfo`, dropping invalid token counts or unknown reasons. */
export function sanitizeContinuePaused(value: unknown): ContinuePausedInfo | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (!isContinuePausedReason(record.reason)) return undefined
  const rawTokens = record.contextTokens
  const contextTokens =
    typeof rawTokens === 'number' && Number.isInteger(rawTokens) && rawTokens > 0
      ? rawTokens
      : undefined
  return contextTokens !== undefined
    ? { reason: record.reason, contextTokens }
    : { reason: record.reason }
}
