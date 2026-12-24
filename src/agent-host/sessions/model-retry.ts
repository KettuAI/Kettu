import type { TurnWaitState } from '@shared/thread'
import { sanitizeModelRetryError, type MapperEffect } from '../session-updates'

const positive = (value: number | undefined): number | undefined =>
  value !== undefined && Number.isInteger(value) && value > 0 ? value : undefined

/** What a session shows while its agent asks the model again, after what it showed before. */
export function retryWaitState(
  effect: Extract<MapperEffect, { kind: 'modelRetry' }>,
  before: TurnWaitState | null,
  quietSince: number,
  now: number,
): TurnWaitState {
  const maxAttempts = positive(effect.maxAttempts)
  const error = effect.error ? sanitizeModelRetryError(effect.error) : ''
  const next = effect.nextRetryAt
  return {
    since: before?.since ?? quietSince,
    attempt: positive(effect.attempt) ?? (before?.attempt ?? 0) + 1,
    ...(maxAttempts !== undefined ? { maxAttempts } : {}),
    ...(error ? { error } : {}),
    ...(next !== undefined && Number.isFinite(next) && next > now
      ? { nextRetryAt: Math.round(next) }
      : {}),
  }
}
