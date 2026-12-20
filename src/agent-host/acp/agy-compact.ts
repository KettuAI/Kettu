// agy's /compact as the compaction divider every agent gets. agy 1.5.9 compacts without saying
// so over ACP: the turn that sent the command ends with a usage_update and `end_turn`, and no
// compaction update comes in between. Because agy CLI has no built-in auto-compaction threshold,
// Kettu also applies a pure host-side idle-boundary fallback once estimated context usage crosses
// a conservative threshold.

import type { SessionUsage } from '@shared/thread'
import type { PromptBlock } from '../connection'
import { compareVersions } from '../versions'

export const AGY_COMPACT_VERSION = '1.5.9'

/** Context-window usage share (%) at which Kettu proactively triggers `/compact` on idle agy turns. */
export const AGY_AUTO_COMPACT_THRESHOLD_PERCENT = 85

/** Minimum clean non-compact turns before retrying after a failed or non-reducing compaction. */
export const AGY_AUTO_COMPACT_RETRY_MIN_TURNS = 3

/** Minimum additional context-window share (%) beyond the last failed/non-reducing baseline to retry. */
export const AGY_AUTO_COMPACT_RETRY_MIN_GROWTH_PERCENT = 5

export type ContextUsageSample = Pick<SessionUsage, 'used' | 'size' | 'pending'>

export type AgyAutoCompactOutcome = 'succeeded' | 'failed' | 'aborted'

export interface AgyAutoCompactAttempt {
  /** `cleanTurnCount` when this attempt was triggered. */
  turnCount: number
  /** Observed context `used` tokens when this attempt was triggered. */
  baselineUsed: number
  /** Observed context `size` tokens when this attempt was triggered. */
  baselineSize: number
  outcome: AgyAutoCompactOutcome
}

export interface AgyAutoCompactState {
  /** Monotonic count of clean non-compact turns completed in this live session. */
  cleanTurnCount: number
  /** Armed `cleanTurnCount` eligible for an idle proactive compaction check, or null. */
  eligibleTurn: number | null
  /** Most recent compaction attempt that has not yet recovered below threshold. */
  lastAttempt: AgyAutoCompactAttempt | null
}

export interface AgyAutoCompactOptions {
  thresholdPercent?: number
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

/** Whether a context usage sample carries a live, non-pending positive used/size measurement. */
export function isKnownAgyContextUsage(
  usage: ContextUsageSample | null | undefined,
): usage is { used: number; size: number; pending?: false } {
  return (
    usage != null &&
    usage.pending !== true &&
    Number.isFinite(usage.size) &&
    usage.size > 0 &&
    Number.isFinite(usage.used) &&
    usage.used > 0
  )
}

/** Whether observed Antigravity context usage meets or exceeds the proactive auto-compact threshold. */
export function isAgyContextAboveAutoCompactThreshold(
  usage: ContextUsageSample | null | undefined,
  thresholdPercent = AGY_AUTO_COMPACT_THRESHOLD_PERCENT,
): boolean {
  if (!isKnownAgyContextUsage(usage)) return false
  return usage.used * 100 >= usage.size * thresholdPercent
}

/** Resolves the freshest non-pending context usage from session usage or SQLite breakdown. */
export function effectiveAgyContextUsage(
  usage: ContextUsageSample | null | undefined,
  breakdown: Pick<ContextUsageSample, 'used' | 'size'> | null | undefined,
): { used: number; size: number } | null {
  if (usage?.pending === true) return null
  if (isKnownAgyContextUsage(usage)) return { used: usage.used, size: usage.size }
  if (isKnownAgyContextUsage(breakdown)) return { used: breakdown.used, size: breakdown.size }
  return null
}

/**
 * Clears prior anti-loop cooldown once a real non-pending measurement confirms usage dropped
 * below the threshold (e.g. after compaction succeeded or context shrank).
 */
export function observeAgyAutoCompactUsage(
  state: AgyAutoCompactState,
  usage: ContextUsageSample | null | undefined,
  thresholdPercent = AGY_AUTO_COMPACT_THRESHOLD_PERCENT,
): void {
  if (!isKnownAgyContextUsage(usage)) return
  if (!isAgyContextAboveAutoCompactThreshold(usage, thresholdPercent)) {
    state.lastAttempt = null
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
  const thresholdPercent = options.thresholdPercent ?? AGY_AUTO_COMPACT_THRESHOLD_PERCENT
  const retryMinTurns = options.retryMinTurns ?? AGY_AUTO_COMPACT_RETRY_MIN_TURNS
  const retryMinGrowthPercent =
    options.retryMinGrowthPercent ?? AGY_AUTO_COMPACT_RETRY_MIN_GROWTH_PERCENT

  if (state.eligibleTurn === null || state.eligibleTurn !== state.cleanTurnCount) return false
  if (!isKnownAgyContextUsage(usage)) return false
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
  if (last.baselineUsed >= usage.size) return false
  const minGrowthTokens = Math.max(
    1,
    Math.min(Math.ceil((usage.size * retryMinGrowthPercent) / 100), usage.size - last.baselineUsed),
  )
  return usage.used >= last.baselineUsed + minGrowthTokens
}
