// Preserves queue pause state across Kettu-initiated session releases while keeping explicit user
// closes and host restarts paused as before, and computes when an idle session may be released.

import { harnessOf } from '@shared/agents'
import type { AgentId, QueuedPrompt } from '@shared/thread'
import type { IdleRelease } from '../idle-release'
import type { SessionRecord } from '../storage'
import { canSend } from './agent-tasks'
import { MINUTE } from './constants'
import type { Live } from './live'
import { cacheExpiresAt, explicitCacheExpiresAt } from './usage-values'

/**
 * In-memory map of `queuePaused` for sessions Kettu released on its own (out of view, account
 * changes, idle recycling). Empty after a host restart and cleared on explicit close/archive/delete
 * so those paths keep pausing queued prompts until the user resumes them.
 */
export class ReleasedQueues {
  private readonly paused = new Map<string, boolean>()

  /** Remembers the queue pause state of a live session that Kettu is releasing. */
  note(live: Pick<Live, 'id' | 'thread'>): void {
    const { queue, queuePaused } = live.thread.session
    if (queue.length > 0) this.paused.set(live.id, queuePaused)
    else this.paused.delete(live.id)
  }

  /** Clears remembered state when a session revives, closes explicitly, archives, or disappears. */
  forget(sessionId: string): void {
    this.paused.delete(sessionId)
  }

  /** Clears remembered state for a set of sessions. */
  forgetAll(records: readonly Pick<SessionRecord, 'id'>[]): void {
    for (const record of records) this.paused.delete(record.id)
  }

  /** Clears all remembered state on host shutdown. */
  clear(): void {
    this.paused.clear()
  }

  /**
   * Computes `queuePaused` for a closed/revived session view. Sessions Kettu released keep their
   * prior pause state; user-closed or restarted sessions pause unless only external Bot jobs wait.
   */
  pausedFor(sessionId: string, queue: readonly QueuedPrompt[] | undefined): boolean {
    if (!queue || queue.length === 0) return false
    const kept = this.paused.get(sessionId)
    if (kept !== undefined) return kept
    return queue.some((one) => !one.from?.job)
  }

  /** Whether a closed record still has unpaused prompts from a Kettu-initiated release. */
  hasUnpaused(sessionId: string, queue: readonly QueuedPrompt[] | undefined): boolean {
    return (queue?.length ?? 0) > 0 && this.paused.get(sessionId) === false
  }
}

/** Whether a live session currently holds unpaused queued prompts waiting to run. */
export function hasUnpausedQueue(live: Pick<Live, 'thread'>): boolean {
  const { queue, queuePaused } = live.thread.session
  return queue.length > 0 && !queuePaused
}

/** Whether reopening a stored session should revive and drain an unpaused released queue. */
export function shouldReviveReleasedQueue(
  record: SessionRecord,
  releasedQueues: ReleasedQueues,
  checks: {
    archived: boolean
    hasAgent: (agentId: AgentId) => boolean
    isDisabled?: (agentId: AgentId) => boolean
  },
): boolean {
  return (
    !checks.archived &&
    record.origin !== 'subagent' &&
    record.worktree?.removed !== 'branch' &&
    releasedQueues.hasUnpaused(record.id, record.queue) &&
    checks.hasAgent(record.agentId) &&
    checks.isDisabled?.(record.agentId) !== true
  )
}

/** Whether an opened live session is idle and ready to drain an unpaused queue. */
export function canDrainQueueOnOpen(live: Live, archived: boolean): boolean {
  return (
    !archived &&
    !live.closing &&
    !live.removing &&
    live.turn === null &&
    live.opening === null &&
    canSend(live.thread.session.status) &&
    hasUnpausedQueue(live)
  )
}

export interface ReleasePlanTimings {
  releaseHiddenMs: number
  releaseShownMs: number
  releaseUnusedMs: number
  agyRecycleSubagents: number
  releaseAgySubagentMs: number
}

/**
 * Computes when an idle session lets its agent go and why; null while nothing ends it for
 * idleness. Forced releases (`releaseAfterIdle`) and critical memory pressure still proceed, while
 * non-critical idle timers (including `out of view`) hold off while unpaused queued prompts remain.
 */
export function computeReleasePlan(
  live: Live,
  now: number,
  options: {
    front: boolean
    idle: IdleRelease | undefined
    timings: ReleasePlanTimings
    cacheGuarded: boolean
  },
): { due: number; why: string } | null {
  if (live.releaseAfterIdle !== null) {
    return { due: now, why: live.releaseAfterIdle }
  }
  const unpausedQueue = hasUnpausedQueue(live)
  const idleSince = live.idleSince ?? now
  const { releaseHiddenMs, releaseShownMs, releaseUnusedMs } = options.timings
  if (!live.used && !unpausedQueue) return { due: idleSince + releaseUnusedMs, why: 'unused' }
  const { front, idle } = options
  const hiddenFrom = Math.max(idleSince, live.hiddenSince ?? now)
  const harness = harnessOf(live.record.agentId)
  if (!idle) {
    if (unpausedQueue) return null
    const expiry = explicitCacheExpiresAt(live)
    let due = front ? idleSince + releaseShownMs : hiddenFrom + releaseHiddenMs
    let why = front ? 'idle in view' : 'out of view'
    if (expiry !== null && expiry > now && expiry > due) {
      due = expiry
      why = 'cache expired'
    }
    if (
      harness === 'antigravity' &&
      live.agyCompletedSubagentIds.size >= options.timings.agyRecycleSubagents
    ) {
      const recycleDue = idleSince + options.timings.releaseAgySubagentMs
      if (recycleDue < due) {
        due = recycleDue
        why = 'subagent recycle'
      }
    }
    return { due, why }
  }
  const rule = idle.rule()
  if (!rule) return null
  if (rule.now) return { due: now, why: 'memory critical' }
  if (unpausedQueue) return null
  if (harness === 'claude-code') {
    const expiry = cacheExpiresAt(live)
    // Never sooner than the shortest wait, as when an attach sent nothing to renew the cache.
    const floor = idleSince + releaseUnusedMs
    // On a version whose resumes lost the cache, a released session would write it all again.
    if (expiry !== null && options.cacheGuarded) {
      return { due: Math.max(expiry, floor), why: 'cache expired' }
    }
    let due = front ? idleSince + rule.inView * MINUTE : hiddenFrom + rule.outOfView * MINUTE
    let why = front ? 'idle in view' : 'out of view'
    // Past it the next turn writes the whole context again anyway, and the process saves little.
    if (expiry !== null && expiry < due) {
      due = expiry
      why = 'cache expired'
    }
    return { due: Math.max(due, floor), why }
  }
  const expiry = explicitCacheExpiresAt(live)
  let due = front ? idleSince + rule.inView * MINUTE : hiddenFrom + rule.outOfView * MINUTE
  let why = front ? 'idle in view' : 'out of view'
  if (expiry !== null && expiry > now && expiry > due) {
    due = expiry
    why = 'cache expired'
  }
  // Recycle a long-lived agy process once it has completed enough subagents and sits idle;
  // the session stays open in the UI and resumes in a clean process on the next prompt.
  if (
    harness === 'antigravity' &&
    live.agyCompletedSubagentIds.size >= options.timings.agyRecycleSubagents
  ) {
    const recycleDue = idleSince + options.timings.releaseAgySubagentMs
    if (recycleDue < due) {
      due = recycleDue
      why = 'subagent recycle'
    }
  }
  return { due, why }
}
