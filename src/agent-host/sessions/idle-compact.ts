// Compacting an idle session once just before its prompt cache expires, while reading the context
// still costs what a cache read does. Completely separate from post-turn threshold auto-compaction
// (`acp/agy-compact.ts`).

import {
  DEFAULT_IDLE_COMPACT_LEAD_MINUTES,
  DEFAULT_IDLE_COMPACT_MIN_PERCENT,
  IDLE_COMPACT_LEAD_MINUTES,
  IDLE_COMPACT_MIN_PERCENTS,
  type IdleSessionsSettings,
} from '@shared/idle-release'
import { harnessOf, type AgentId, type SessionUsage } from '@shared/thread'
import {
  isContextAtLeast,
  isKnownContextUsage,
  type BackgroundCompactOutcome,
  type ContextUsageSample,
} from './compact-usage'
import { MINUTE } from './constants'

export { isContextAtLeast, isKnownContextUsage, type ContextUsageSample }

/** The default share of the context (%) from which an idle session is compacted before cache expiry. */
export const IDLE_COMPACT_MIN_PERCENT = DEFAULT_IDLE_COMPACT_MIN_PERCENT

/** Short prompt caches below this duration (such as 5-minute caches) are skipped unless opted in. */
export const IDLE_COMPACT_LONG_CACHE_MIN_MS = 15 * MINUTE

/** Short caches trigger at most one fifth of their lifetime before expiry when opted in. */
const IDLE_COMPACT_LEAD_SHARE = 0.2

/** With less than this left, the request might reach the provider after the cache is gone. */
export const IDLE_COMPACT_MIN_LEFT_MS = 10_000

/**
 * The harnesses with a `/compact` of their own whose records say how long the prompt cache lasts.
 * Every other one leaves the lifetime unknown, and its sessions are left alone.
 */
const IDLE_COMPACT_HARNESSES: ReadonlySet<string> = new Set(['claude-code'])

/** How a compaction of an idle session went; `aborted` when it gave way to something else. */
export type IdleCompactOutcome = BackgroundCompactOutcome

export interface IdleCompactPolicy {
  /** Minimum share of the context window (%) required before compacting while idle. */
  minPercent: number
  /** Minutes before prompt cache expiry when compaction triggers for long caches. */
  leadMinutes: number
  /** Whether short prompt caches (< 15 minutes, such as 5-minute caches) are also eligible. */
  shortCache: boolean
}

export const DEFAULT_IDLE_COMPACT_POLICY: Readonly<IdleCompactPolicy> = {
  minPercent: DEFAULT_IDLE_COMPACT_MIN_PERCENT,
  leadMinutes: DEFAULT_IDLE_COMPACT_LEAD_MINUTES,
  shortCache: false,
}

/** Resolves effective idle compaction settings, filling safe defaults for omitted fields. */
export function resolveIdleCompactPolicy(
  settings?: Partial<IdleSessionsSettings> | null,
): IdleCompactPolicy {
  const minPercent =
    typeof settings?.compactMinPercent === 'number' &&
    (IDLE_COMPACT_MIN_PERCENTS as readonly number[]).includes(settings.compactMinPercent)
      ? settings.compactMinPercent
      : DEFAULT_IDLE_COMPACT_MIN_PERCENT
  const leadMinutes =
    typeof settings?.compactLeadMinutes === 'number' &&
    (IDLE_COMPACT_LEAD_MINUTES as readonly number[]).includes(settings.compactLeadMinutes)
      ? settings.compactLeadMinutes
      : DEFAULT_IDLE_COMPACT_LEAD_MINUTES
  return {
    minPercent,
    leadMinutes,
    shortCache: settings?.compactShortCache === true,
  }
}

export interface IdleCompactPlan {
  due: number
  /** When the cache expires, after which there is nothing left to save. */
  expiresAt: number
}

export interface IdleCompactTarget {
  agentId: AgentId
  usage: SessionUsage | null | undefined
}

/** When an idle session is to be compacted; null when its agent, cache or context rule it out. */
export function idleCompactPlan(
  agentId: AgentId,
  usage: SessionUsage | null | undefined,
  policy: IdleCompactPolicy = DEFAULT_IDLE_COMPACT_POLICY,
): IdleCompactPlan | null {
  const ttl = usage?.cache?.ttl
  if (!usage?.cache || !ttl || ttl <= 0) return null
  if (!IDLE_COMPACT_HARNESSES.has(harnessOf(agentId))) return null
  if (ttl < IDLE_COMPACT_LONG_CACHE_MIN_MS && !policy.shortCache) return null
  const size = Math.min(usage.size, usage.autoCompactWindow ?? usage.size)
  if (!isContextAtLeast({ ...usage, size }, policy.minPercent)) return null
  const expiresAt = usage.cache.lastRequestAt + ttl
  const leadMs = Math.min(policy.leadMinutes * MINUTE, ttl * IDLE_COMPACT_LEAD_SHARE)
  return {
    due: expiresAt - leadMs,
    expiresAt,
  }
}

interface Armed {
  target: IdleCompactTarget | null
  timer: ReturnType<typeof setTimeout> | null
}

/**
 * The sessions that may still be compacted in their current idle stretch: armed as a turn ends,
 * and taken off as the next one starts or a compaction is tried, so a stretch has one at most and a
 * failed one is not repeated. In memory only: a host that starts again waits for a turn. The timers
 * outlive the session's agent, which is often let go before the cache expires, and recompute their
 * schedule when the user changes idle-compaction settings.
 */
export class IdleCompacts {
  private readonly armed = new Map<string, Armed>()

  constructor(
    private readonly deps: {
      enabled(): boolean
      policy?(): IdleCompactPolicy
      now(): number
      due(sessionId: string): void
    },
  ) {}

  arm(sessionId: string): void {
    this.disarm(sessionId)
    this.armed.set(sessionId, { target: null, timer: null })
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

  /**
   * The session is idle: its timer runs by `target`, or by its last known usage snapshot when the
   * session's agent has been released and settings changed.
   */
  schedule(sessionId: string, target?: IdleCompactTarget | null): void {
    const armed = this.armed.get(sessionId)
    if (!armed) return
    this.hold(sessionId)
    if (target !== undefined) armed.target = target
    if (!armed.target || !this.deps.enabled()) return
    const policy = this.deps.policy?.() ?? DEFAULT_IDLE_COMPACT_POLICY
    const plan = idleCompactPlan(armed.target.agentId, armed.target.usage, policy)
    if (!plan) return
    const now = this.deps.now()
    if (now >= plan.expiresAt) return
    armed.timer = setTimeout(
      () => {
        armed.timer = null
        this.deps.due(sessionId)
      },
      Math.max(0, plan.due - now),
    )
    armed.timer.unref?.()
  }

  clear(): void {
    for (const id of this.ids()) this.disarm(id)
  }
}
