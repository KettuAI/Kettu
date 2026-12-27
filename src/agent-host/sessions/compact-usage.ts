// Shared context-usage helpers and background-compaction primitives used independently by both
// post-turn threshold auto-compaction (`acp/agy-compact.ts`) and idle prompt-cache-expiry
// auto-compaction (`sessions/idle-compact.ts`).

import type { SessionUsage } from '@shared/thread'

/** Which Kettu-initiated background compaction path triggered a `/compact` run. */
export type BackgroundCompactTrigger = 'idle' | 'threshold'

/** Outcome of a Kettu-initiated background compaction; `aborted` when it yielded to other activity. */
export type BackgroundCompactOutcome = 'succeeded' | 'failed' | 'aborted'

export type ContextUsageSample = Pick<SessionUsage, 'used' | 'size' | 'pending'>

/** Whether a context usage sample carries a live, non-pending positive used/size measurement. */
export function isKnownContextUsage(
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

/** Whether a known context usage has reached `percent` of its window. */
export function isContextAtLeast(
  usage: ContextUsageSample | null | undefined,
  percent: number,
): boolean {
  return isKnownContextUsage(usage) && usage.used * 100 >= usage.size * percent
}
