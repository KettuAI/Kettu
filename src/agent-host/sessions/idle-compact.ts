// Compacting a session while it is idle. Two rules use it: Antigravity's, which has no compaction
// of its own and is compacted as its context fills up (`acp/agy-compact.ts`), and the user's
// setting, which compacts a session once just before its prompt cache expires, while reading the
// context still costs what a cache read does. This file has the second rule and what both share.

import { harnessOf, type AgentId, type SessionUsage } from '@shared/thread'
import { MINUTE } from './constants'

/** The share of the context (%) from which an idle session is compacted before its cache expires. */
export const IDLE_COMPACT_MIN_PERCENT = 50

/** How long before the cache expires, at most: a fifth of a short cache's lifetime is less. */
const IDLE_COMPACT_LEAD_MS = 5 * MINUTE
const IDLE_COMPACT_LEAD_SHARE = 0.2

/** With less than this left, the request might reach the provider after the cache is gone. */
export const IDLE_COMPACT_MIN_LEFT_MS = 10_000

/**
 * The harnesses with a `/compact` of their own whose records say how long the prompt cache lasts.
 * Every other one leaves the lifetime unknown, and its sessions are left alone.
 */
const IDLE_COMPACT_HARNESSES: ReadonlySet<string> = new Set(['claude-code'])

/** How a compaction of an idle session went; `aborted` when it gave way to something else. */
export type IdleCompactOutcome = 'succeeded' | 'failed' | 'aborted'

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

export interface IdleCompactPlan {
  due: number
  /** When the cache expires, after which there is nothing left to save. */
  expiresAt: number
}

/** When an idle session is to be compacted; null when its agent, cache or context rule it out. */
export function idleCompactPlan(
  agentId: AgentId,
  usage: SessionUsage | null | undefined,
): IdleCompactPlan | null {
  const ttl = usage?.cache?.ttl
  if (!usage?.cache || !ttl || ttl <= 0) return null
  if (!IDLE_COMPACT_HARNESSES.has(harnessOf(agentId))) return null
  const size = Math.min(usage.size, usage.autoCompactWindow ?? usage.size)
  if (!isContextAtLeast({ ...usage, size }, IDLE_COMPACT_MIN_PERCENT)) return null
  const expiresAt = usage.cache.lastRequestAt + ttl
  return {
    due: expiresAt - Math.min(IDLE_COMPACT_LEAD_MS, ttl * IDLE_COMPACT_LEAD_SHARE),
    expiresAt,
  }
}

interface Armed {
  plan: IdleCompactPlan | null
  timer: ReturnType<typeof setTimeout> | null
}

/**
 * The sessions that may still be compacted in their current idle stretch: armed as a turn ends,
 * and taken off as the next one starts or a compaction is tried, so a stretch has one at most and a
 * failed one is not repeated. In memory only: a host that starts again waits for a turn. The timers
 * outlive the session's agent, which is often let go before the cache expires.
 */
export class IdleCompacts {
  private readonly armed = new Map<string, Armed>()

  constructor(
    private readonly deps: {
      enabled(): boolean
      now(): number
      due(sessionId: string): void
    },
  ) {}

  arm(sessionId: string): void {
    this.disarm(sessionId)
    this.armed.set(sessionId, { plan: null, timer: null })
  }

  disarm(sessionId: string): void {
    this.hold(sessionId)
    this.armed.delete(sessionId)
  }

  has(sessionId: string): boolean {
    return this.armed.has(sessionId)
  }

  ids(): string[] {
    return [...this.armed.keys()]
  }

  /** Something needs the session: it waits until `schedule` says it is idle again. */
  hold(sessionId: string): void {
    const armed = this.armed.get(sessionId)
    if (!armed?.timer) return
    clearTimeout(armed.timer)
    armed.timer = null
  }

  /** The session is idle: its timer runs by `plan`, or by the last one when it is not live. */
  schedule(sessionId: string, plan?: IdleCompactPlan | null): void {
    const armed = this.armed.get(sessionId)
    if (!armed) return
    this.hold(sessionId)
    if (plan !== undefined) armed.plan = plan
    if (!armed.plan || !this.deps.enabled()) return
    const now = this.deps.now()
    if (now >= armed.plan.expiresAt) return
    armed.timer = setTimeout(
      () => {
        armed.timer = null
        this.deps.due(sessionId)
      },
      Math.max(0, armed.plan.due - now),
    )
    armed.timer.unref?.()
  }

  clear(): void {
    for (const id of this.ids()) this.disarm(id)
  }
}
