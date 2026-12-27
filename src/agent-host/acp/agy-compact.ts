// agy's /compact as the compaction divider every agent gets. agy 1.5.9 compacts without saying
// so over ACP: the turn that sent the command ends with a usage_update and `end_turn`, and no
// compaction update comes in between. Because agy CLI has no built-in auto-compaction threshold,
// Kettu applies a host-side post-turn threshold auto-compaction (separate from idle cache-expiry
// compaction) once observed context usage crosses the configured threshold.

import { AGY_AUTO_COMPACT_DEFAULT_PERCENT } from '@shared/auto-compact'
import type { PromptBlock } from '../connection'
import {
  isContextAtLeast,
  isKnownContextUsage,
  type BackgroundCompactOutcome,
  type ContextUsageSample,
} from '../sessions/compact-usage'
import { compareVersions } from '../versions'

export const AGY_COMPACT_VERSION = '1.5.9'

/** Default context-window usage share (%) at which Kettu sends `/compact` after completed agy turns. */
export const AGY_AUTO_COMPACT_THRESHOLD_PERCENT = AGY_AUTO_COMPACT_DEFAULT_PERCENT

/** Minimum clean non-compact turns before retrying after a failed or non-reducing compaction. */
export const AGY_AUTO_COMPACT_RETRY_MIN_TURNS = 3

/** Minimum additional context-window share (%) beyond the last failed/non-reducing baseline to retry. */
export const AGY_AUTO_COMPACT_RETRY_MIN_GROWTH_PERCENT = 5

export interface AgyAutoCompactAttempt {
  /** `cleanTurnCount` when this attempt was triggered. */
  turnCount: number
  /** Observed context `used` tokens for anti-loop comparison, or null while post-compact usage is pending. */
  baselineUsed: number | null
  /** Observed context `size` tokens when this attempt was recorded. */
  baselineSize: number
  outcome: BackgroundCompactOutcome
}

export interface RecordAgyAutoCompactAttemptInput {
  turnCount: number
  outcome: BackgroundCompactOutcome
  preUsage: Pick<ContextUsageSample, 'used' | 'size'> | null
  postUsage: Pick<ContextUsageSample, 'used' | 'size'> | null
  fallbackSize?: number | null
  thresholdPercent?: number | null
}

export interface AgyAutoCompactState {
  /** Monotonic count of clean non-compact turns completed in this live session. */
  cleanTurnCount: number
  /** Armed `cleanTurnCount` eligible for a post-turn threshold compaction check, or null. */
  eligibleTurn: number | null
  /** Most recent compaction attempt that has not yet recovered below threshold. */
  lastAttempt: AgyAutoCompactAttempt | null
}

export interface AgyAutoCompactOptions {
  /** Threshold share (%), or `null` when Kettu's threshold `/compact` trigger is turned off. */
  thresholdPercent?: number | null
  retryMinTurns?: number
  retryMinGrowthPercent?: number
}

export function compactsAgy(version: string | null): boolean {
  return version !== null && compareVersions(version, AGY_COMPACT_VERSION) >= 0
}

/** Whether a prompt opens with agy's /compact, alone or followed by summarization instructions. */
export function sentCompact(prompt: readonly PromptBlock[]): boolean {
  const first = prompt[0]
  return first?.type === 'text' && /^\/compact(?:\s|$)/.test(first.text)
}

export function createAgyAutoCompactState(): AgyAutoCompactState {
  return { cleanTurnCount: 0, eligibleTurn: null, lastAttempt: null }
}

/** Whether observed Antigravity context usage meets or exceeds the proactive auto-compact threshold. */
export function isAgyContextAboveAutoCompactThreshold(
  usage: ContextUsageSample | null | undefined,
  thresholdPercent: number | null = AGY_AUTO_COMPACT_THRESHOLD_PERCENT,
): boolean {
  if (thresholdPercent === null) return false
  return isContextAtLeast(usage, thresholdPercent)
}

/** Resolves the freshest non-pending context usage from session usage or SQLite breakdown. */
export function effectiveAgyContextUsage(
  usage: ContextUsageSample | null | undefined,
  breakdown: Pick<ContextUsageSample, 'used' | 'size'> | null | undefined,
): { used: number; size: number } | null {
  if (usage?.pending === true) return null
  if (isKnownContextUsage(usage)) return { used: usage.used, size: usage.size }
  if (isKnownContextUsage(breakdown)) return { used: breakdown.used, size: breakdown.size }
  return null
}

/**
 * Records the result of a proactive or manual Antigravity `/compact` attempt.
 * Successful compactions use the actual post-compact usage (clearing cooldown once below
 * threshold, or deferring the baseline while usage is pending); failures retain a baseline so
 * non-reducing retries cool down without looping.
 */
export function recordAgyAutoCompactAttempt(
  state: AgyAutoCompactState,
  input: RecordAgyAutoCompactAttemptInput,
): void {
  const thresholdPercent =
    input.thresholdPercent === undefined
      ? AGY_AUTO_COMPACT_THRESHOLD_PERCENT
      : input.thresholdPercent
  const postUsage = isKnownContextUsage(input.postUsage) ? input.postUsage : null
  const preUsage = isKnownContextUsage(input.preUsage) ? input.preUsage : null

  if (input.outcome === 'aborted') {
    if (!preUsage) return
    state.lastAttempt = {
      turnCount: input.turnCount,
      baselineUsed: preUsage.used,
      baselineSize: preUsage.size,
      outcome: 'aborted',
    }
    return
  }

  if (input.outcome === 'failed') {
    const baseline = postUsage ?? preUsage
    if (!baseline) return
    if (postUsage && !isAgyContextAboveAutoCompactThreshold(postUsage, thresholdPercent)) {
      state.lastAttempt = null
      return
    }
    state.lastAttempt = {
      turnCount: input.turnCount,
      baselineUsed: baseline.used,
      baselineSize: baseline.size,
      outcome: 'failed',
    }
    return
  }

  if (postUsage) {
    if (!isAgyContextAboveAutoCompactThreshold(postUsage, thresholdPercent)) {
      state.lastAttempt = null
      return
    }
    state.lastAttempt = {
      turnCount: input.turnCount,
      baselineUsed: postUsage.used,
      baselineSize: postUsage.size,
      outcome: 'succeeded',
    }
    return
  }

  const size =
    preUsage?.size ??
    (typeof input.fallbackSize === 'number' &&
    Number.isFinite(input.fallbackSize) &&
    input.fallbackSize > 0
      ? input.fallbackSize
      : null)
  if (size === null) {
    state.lastAttempt = null
    return
  }
  state.lastAttempt = {
    turnCount: input.turnCount,
    baselineUsed: null,
    baselineSize: size,
    outcome: 'succeeded',
  }
}

/**
 * Clears prior anti-loop cooldown once a real non-pending measurement confirms usage dropped
 * below the threshold (e.g. after compaction succeeded or context shrank), or records the first
 * real post-compact baseline when a prior successful compaction left usage pending.
 */
export function observeAgyAutoCompactUsage(
  state: AgyAutoCompactState,
  usage: ContextUsageSample | null | undefined,
  thresholdPercent: number | null = AGY_AUTO_COMPACT_THRESHOLD_PERCENT,
): void {
  if (!isKnownContextUsage(usage)) return
  if (
    thresholdPercent === null ||
    !isAgyContextAboveAutoCompactThreshold(usage, thresholdPercent)
  ) {
    state.lastAttempt = null
    return
  }
  const last = state.lastAttempt
  if (last && last.baselineUsed === null) {
    state.lastAttempt =
      last.baselineSize !== usage.size
        ? null
        : { ...last, baselineUsed: usage.used, baselineSize: usage.size }
  }
}

/**
 * Evaluates whether an idle Antigravity session should run a proactive `/compact` now, enforcing
 * threshold, single-trigger-per-turn, and anti-loop cooldown guards.
 */
export function shouldTriggerAgyAutoCompact(
  state: Readonly<AgyAutoCompactState>,
  usage: ContextUsageSample | null | undefined,
  options: AgyAutoCompactOptions = {},
): boolean {
  const thresholdPercent =
    options.thresholdPercent === undefined
      ? AGY_AUTO_COMPACT_THRESHOLD_PERCENT
      : options.thresholdPercent
  if (thresholdPercent === null) return false
  const retryMinTurns = options.retryMinTurns ?? AGY_AUTO_COMPACT_RETRY_MIN_TURNS
  const retryMinGrowthPercent =
    options.retryMinGrowthPercent ?? AGY_AUTO_COMPACT_RETRY_MIN_GROWTH_PERCENT

  if (state.eligibleTurn === null || state.eligibleTurn !== state.cleanTurnCount) return false
  if (!isKnownContextUsage(usage)) return false
  if (!isAgyContextAboveAutoCompactThreshold(usage, thresholdPercent)) return false

  const last = state.lastAttempt
  if (!last) return true

  // Never re-trigger on the same clean turn.
  const turnsSinceAttempt = state.cleanTurnCount - last.turnCount
  if (turnsSinceAttempt <= 0) return false

  // A previous attempt that merely yielded for user activity may retry on the next clean idle turn.
  if (last.outcome === 'aborted') return true

  // A window-size change (e.g. model switch) establishes a fresh baseline.
  if (last.baselineSize !== usage.size) return true

  // Previous attempt failed or did not reduce usage below threshold: require both new clean turns
  // and meaningful token growth beyond the prior baseline to prevent retry loops.
  if (turnsSinceAttempt < retryMinTurns) return false
  if (last.baselineUsed === null) return true
  if (last.baselineUsed >= usage.size) return false
  const minGrowthTokens = Math.max(
    1,
    Math.min(Math.ceil((usage.size * retryMinGrowthPercent) / 100), usage.size - last.baselineUsed),
  )
  return usage.used >= last.baselineUsed + minGrowthTokens
}
