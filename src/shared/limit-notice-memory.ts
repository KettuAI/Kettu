// Remembers which plan limit notices were shown, so one limit is told once per period: by account,
// window and kind, with the session that showed it, until the window resets.

import type { PlanLimit } from './agent-host'
import type { ResolvedLimitReachedNotice } from './limit-reached-notice'

export type LimitNoticeKind = ResolvedLimitReachedNotice['kind']

export interface ShownLimitNotice {
  /** The reset of the period it was shown in; null when the agent told none. */
  resetsAt: number | null
  /** When it was shown. */
  at: number
  /** What showed it, which goes on showing it. */
  by: string
  /** The user asked not to be told again in this period. */
  muted: boolean
}

export type ShownLimitNotices = Readonly<Record<string, ShownLimitNotice>>

const KINDS: readonly LimitNoticeKind[] = ['stopped', 'other_models']
// A reset reported within this of the one before belongs to the same period of the window.
const SAME_PERIOD_MS = 60_000
// A record without a reset time is dropped after the longest usual period.
const UNKNOWN_RESET_KEPT_MS = 31 * 24 * 60 * 60_000

const keyOf = (account: string, window: string, kind: LimitNoticeKind): string =>
  `${account}\n${window}\n${kind}`

const isCurrent = (shown: ShownLimitNotice, now: number): boolean =>
  shown.resetsAt !== null ? shown.resetsAt > now : now - shown.at < UNKNOWN_RESET_KEPT_MS

/** The records in `stored` that are well formed and whose period still runs. */
export function currentLimitNotices(stored: unknown, now: number): ShownLimitNotices {
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return {}
  const kept: Record<string, ShownLimitNotice> = {}
  for (const [key, value] of Object.entries(stored as Record<string, unknown>)) {
    if (typeof value !== 'object' || value === null) continue
    const { resetsAt, at, by, muted } = value as Partial<ShownLimitNotice>
    if (resetsAt !== null && typeof resetsAt !== 'number') continue
    if (typeof at !== 'number' || typeof by !== 'string') continue
    const shown = { resetsAt, at, by, muted: muted === true }
    if (isCurrent(shown, now)) kept[key] = shown
  }
  return kept
}

export interface LimitNoticeRef {
  account: string
  window: PlanLimit['window']
  kind: LimitNoticeKind
  resetsAt: number | null
  by: string
}

function shownBefore(
  shown: ShownLimitNotices,
  ref: LimitNoticeRef,
  now: number,
): ShownLimitNotice | null {
  const before = shown[keyOf(ref.account, ref.window, ref.kind)]
  if (!before || !isCurrent(before, now)) return null
  const later =
    before.resetsAt !== null &&
    ref.resetsAt !== null &&
    ref.resetsAt - before.resetsAt > SAME_PERIOD_MS
  return later ? null : before
}

/** Whether to show the notice: not yet told in this period, or told by `ref.by` and not muted. */
export function showsLimitNotice(
  shown: ShownLimitNotices,
  ref: LimitNoticeRef,
  now: number,
): boolean {
  const before = shownBefore(shown, ref, now)
  return before === null || (!before.muted && before.by === ref.by)
}

/** `shown` with the notice recorded as told; the same object when it already was in this period. */
export function withLimitNotice(
  shown: ShownLimitNotices,
  ref: LimitNoticeRef,
  now: number,
): ShownLimitNotices {
  if (shownBefore(shown, ref, now)) return shown
  const { account, window, kind, resetsAt, by } = ref
  return { ...shown, [keyOf(account, window, kind)]: { resetsAt, at: now, by, muted: false } }
}

/** `shown` with every kind of notice about the window silenced for this period. */
export function withMutedLimit(
  shown: ShownLimitNotices,
  ref: LimitNoticeRef,
  now: number,
): ShownLimitNotices {
  const { account, window, resetsAt, by } = ref
  const next: Record<string, ShownLimitNotice> = { ...shown }
  for (const kind of KINDS)
    next[keyOf(account, window, kind)] = { resetsAt, at: now, by, muted: true }
  return next
}

/** `shown` without the account's windows that have room again, such as after an early reset. */
export function withoutResetLimits(
  shown: ShownLimitNotices,
  account: string,
  limits: readonly PlanLimit[],
): ShownLimitNotices {
  const gone = limits
    .filter(
      (limit) =>
        !limit.extraUsage &&
        limit.state !== 'reached' &&
        limit.usedPercent !== null &&
        Math.round(limit.usedPercent) < 100,
    )
    .flatMap((limit) => KINDS.map((kind) => keyOf(account, limit.window, kind)))
    .filter((key) => key in shown)
  if (gone.length === 0) return shown
  return Object.fromEntries(Object.entries(shown).filter(([key]) => !gone.includes(key)))
}
