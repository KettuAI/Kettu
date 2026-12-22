// Pure logic for the Usage page's plan-quota view: window pace, row tone and status,
// model-group grouping, account card sorting, and summary tile aggregation.

import type { LimitsErrorAction, PlanLimit } from './agent-host'
import {
  isResourcePackWindowKind,
  limitLevel,
  windowParts,
  type LimitLevel,
  type WindowKind,
} from './plan-limits'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** Minimum elapsed share of a window before projecting its run-out time. */
export const PACE_PROJECT_FROM = 0.05

/** Minimum elapsed share of a window before drawing the time-gone marker on its bar. */
export const TIME_GONE_MIN = 0.03

export type QuotaSortMode = 'risk' | 'reset' | 'name' | 'custom'

export const QUOTA_SORT_MODES: readonly QuotaSortMode[] = ['risk', 'reset', 'name', 'custom']

export function isQuotaSortMode(value: unknown): value is QuotaSortMode {
  return typeof value === 'string' && QUOTA_SORT_MODES.includes(value as QuotaSortMode)
}

export type QuotaWindowTone = 'idle' | 'ok' | 'warn' | 'bad'

function durationForKind(kind: WindowKind | null, count: number | null): number | null {
  switch (kind) {
    case 'five_hour':
      return 5 * HOUR
    case 'daily':
      return DAY
    case 'seven_day':
      return 7 * DAY
    case 'monthly':
      return 30 * DAY
    case 'annual':
      return 365 * DAY
    case 'minutes':
      return count !== null ? count * MINUTE : null
    case 'hours':
      return count !== null ? count * HOUR : null
    case 'days':
      return count !== null ? count * DAY : null
    default:
      return null
  }
}

/** The window's kind and count when its id names a duration; null when it does not. */
function timedParts(
  limit: Pick<PlanLimit, 'window' | 'label'>,
): { kind: WindowKind | null; length: number } | null {
  const parts = windowParts(limit)
  const resolved = durationForKind(parts.kind, parts.count)
  if (resolved !== null) return { kind: parts.kind, length: resolved }
  // Fallback when callers pass a bare suffixed pool id (e.g. `gpt_5_3_codex_spark_five_hour`) without label.
  const rawId = typeof limit.window === 'string' ? limit.window : ''
  const colon = rawId.indexOf(':')
  const id = colon >= 0 ? rawId.slice(colon + 1) : rawId
  const suffix = /_(five_hour|seven_day|daily|monthly|annual|\d+_(?:minute|hour|day))$/.exec(id)
  if (!suffix) return null
  const tail = windowParts({ window: suffix[1]!, label: '' })
  const length = durationForKind(tail.kind, tail.count)
  return length === null ? null : { kind: tail.kind, length }
}

/** How long a plan window runs, in ms; null when its id does not name a duration. */
export function windowLength(window: string | Pick<PlanLimit, 'window' | 'label'>): number | null {
  return timedParts(typeof window === 'string' ? { window, label: '' } : window)?.length ?? null
}

/** When a plan window under way started and when it resets. */
export interface QuotaWindowSpan {
  startsAt: number
  resetsAt: number
  /** The start is taken from the calendar, since a month or a year has no fixed length. */
  estimated: boolean
}

/** `months` calendar months before `at` in UTC, on the month's last day when it is shorter. */
function monthsBefore(at: number, months: number): number {
  const date = new Date(at)
  const day = date.getUTCDate()
  date.setUTCDate(1)
  date.setUTCMonth(date.getUTCMonth() - months)
  const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()
  date.setUTCDate(Math.min(day, last))
  return date.getTime()
}

/**
 * Some vendors report an untouched window as one that would start now, its reset a full length
 * after the reading; the slack covers their clocks and rounding.
 */
const UNSTARTED_SLACK = 5 * MINUTE

/**
 * The window under way for a limit; null for one that has not started, whose reset has passed, or
 * whose length is unknown.
 */
export function currentQuotaWindow(limit: PlanLimit, now: number): QuotaWindowSpan | null {
  const { resetsAt } = limit
  if (resetsAt === null || resetsAt <= now) return null
  const timed = timedParts(limit)
  if (!timed) return null
  const months = timed.kind === 'monthly' ? 1 : timed.kind === 'annual' ? 12 : null
  const startsAt = months === null ? resetsAt - timed.length : monthsBefore(resetsAt, months)
  if (startsAt > now) return null
  const untouched = !limit.usedPercent && limit.state !== 'reached'
  if (untouched && startsAt >= limit.observedAt - UNSTARTED_SLACK) return null
  return { startsAt, resetsAt, estimated: months !== null }
}

const QUARTER = 15 * MINUTE

/**
 * What the usage database counts for a window. It sums usage by quarter hour, so the quarters the
 * window starts and resets in count whole: nothing of the window is left out, and up to 15 minutes
 * before its start may be counted with it.
 */
export function countedSpan(window: Pick<QuotaWindowSpan, 'startsAt' | 'resetsAt'>): {
  from: number
  to: number
} {
  return {
    from: Math.floor(window.startsAt / QUARTER) * QUARTER,
    to: Math.ceil(window.resetsAt / QUARTER) * QUARTER,
  }
}

/** How a window's use stands against its elapsed time. */
export interface WindowPace {
  /** The share of the window already passed, 0 to 1. */
  passed: number
  /** Where its use heads by the reset at the rate so far, in percent; null too early to tell. */
  projected: number | null
  /** When it runs out at that rate, if that is before its reset; null otherwise. */
  outAt: number | null
}

/**
 * A window's pace, for one of known length and reset time that counts a share of the plan; null
 * for one counted in credits or requests, one of unknown length, and one whose reset has passed.
 */
export function windowPace(limit: PlanLimit, now: number): WindowPace | null {
  if (limit.amount || limit.usedPercent === null || limit.resetsAt === null) return null
  if (limit.resetsAt <= now) return null
  const length = windowLength(limit)
  if (length === null) return null
  const elapsed = length - Math.min(limit.resetsAt - now, length)
  const passed = elapsed / length
  if (passed < PACE_PROJECT_FROM) return { passed, projected: null, outAt: null }
  const used = Math.min(100, limit.usedPercent)
  const projected = used / passed
  const outAt =
    used > 0 && used < 100 && projected > 100 ? now + ((100 - used) / used) * elapsed : null
  return { passed, projected, outAt: outAt !== null && outAt < limit.resetsAt ? outAt : null }
}

/**
 * Elapsed share (0 to 1) of a window's cycle, including monthly overage caps that report a future
 * reset time; null when untimed or already past reset.
 */
export function windowElapsedShare(limit: PlanLimit, now: number): number | null {
  if (limit.resetsAt === null || limit.resetsAt <= now) return null
  const parts = windowParts(limit)
  const length = windowLength(limit) ?? (parts.kind === 'overage' ? 30 * DAY : null)
  if (length === null || length <= 0) return null
  const remaining = Math.min(limit.resetsAt - now, length)
  return (length - remaining) / length
}

export type QuotaWindowStatus =
  | { kind: 'idle'; tone: 'idle' }
  | {
      kind: 'covered'
      coveredBy: 'credits' | 'extraUsage' | 'resourcePack'
      tone: 'warn' | 'neutral'
    }
  | { kind: 'amount'; tone: 'bad' | 'neutral' }
  | { kind: 'recover'; resetsAt: number | null; tone: 'bad' }
  | { kind: 'paceOut'; outAt: number; tone: 'warn' | 'bad' }
  | { kind: 'reset'; resetsAt: number; tone: 'neutral' }
  | { kind: 'none'; tone: 'neutral' }

export interface QuotaWindowInput {
  limit: PlanLimit
  /** Whole percentage used (0..100); 0 once its reset has passed. */
  percent: number
  level: LimitLevel
  reached: boolean
  /** True when exhausted windows with extraUsage are covered by credits (e.g. Codex). */
  coveredByCredits?: boolean
  /** True when exhausted windows with extraUsage are covered by an active resource pack. */
  coveredByResourcePack?: boolean
}

export interface QuotaWindowAnalysis {
  idle: boolean
  covered: boolean
  isOverage: boolean
  reached: boolean
  tone: QuotaWindowTone
  ringLevel: LimitLevel
  pace: WindowPace | null
  passed: number | null
  showTimeGone: boolean
  status: QuotaWindowStatus
}

/**
 * Computes a quota bar row's single status hue, pace projection, time-gone visibility, and
 * status sentence kind. Percent stays ink; only the bar and warning sentences take a status hue.
 */
export function analyzeQuotaWindow(input: QuotaWindowInput, now: number): QuotaWindowAnalysis {
  const { limit, percent, coveredByCredits = false, coveredByResourcePack = false } = input
  const parts = windowParts(limit)
  const isOverage = parts.kind === 'overage'
  const isUntimedPack = isResourcePackWindowKind(parts.kind)
  const stale = limit.resetsAt !== null && limit.resetsAt <= now
  const hasFutureReset = limit.resetsAt !== null && limit.resetsAt > now
  const effectivePercent = stale ? 0 : Math.max(0, Math.min(100, Math.round(percent)))
  const effectiveLevel: LimitLevel = stale ? 'ok' : (input.level ?? limitLevel(limit))
  const effectiveReached =
    !stale && (input.reached || limit.state === 'reached' || effectivePercent >= 100)
  const idle =
    !effectiveReached &&
    !limit.amount &&
    !isUntimedPack &&
    effectivePercent === 0 &&
    !hasFutureReset
  const covered = effectiveReached && limit.extraUsage === true
  const pace = idle || effectiveReached ? null : windowPace(limit, now)
  const outAt =
    !idle && !effectiveReached && hasFutureReset && pace?.outAt != null ? pace.outAt : null
  const passed = idle ? null : (pace?.passed ?? windowElapsedShare(limit, now))
  const showTimeGone = !idle && !effectiveReached && passed !== null && passed >= TIME_GONE_MIN

  let tone: QuotaWindowTone
  if (idle) {
    tone = 'idle'
  } else if (covered) {
    tone = coveredByResourcePack ? 'bad' : 'warn'
  } else if (effectiveReached || effectiveLevel === 'bad') {
    tone = 'bad'
  } else if (outAt !== null || effectiveLevel === 'warn') {
    tone = 'warn'
  } else {
    tone = 'ok'
  }

  const ringLevel: LimitLevel = tone === 'bad' ? 'bad' : tone === 'warn' ? 'warn' : 'ok'

  let status: QuotaWindowStatus
  if (idle) {
    status = { kind: 'idle', tone: 'idle' }
  } else if (covered) {
    status = coveredByResourcePack
      ? { kind: 'covered', coveredBy: 'resourcePack', tone: 'neutral' }
      : {
          kind: 'covered',
          coveredBy: coveredByCredits ? 'credits' : 'extraUsage',
          tone: 'warn',
        }
  } else if (limit.amount) {
    status = { kind: 'amount', tone: effectiveReached ? 'bad' : 'neutral' }
  } else if (effectiveReached) {
    status = { kind: 'recover', resetsAt: hasFutureReset ? limit.resetsAt : null, tone: 'bad' }
  } else if (outAt !== null) {
    status = { kind: 'paceOut', outAt, tone: tone === 'bad' ? 'bad' : 'warn' }
  } else if (hasFutureReset) {
    status = { kind: 'reset', resetsAt: limit.resetsAt!, tone: 'neutral' }
  } else {
    status = { kind: 'none', tone: 'neutral' }
  }

  return {
    idle,
    covered,
    isOverage,
    reached: effectiveReached,
    tone,
    ringLevel,
    pace,
    passed,
    showTimeGone,
    status,
  }
}

export interface QuotaWindowGroup<T> {
  key: string
  kind: 'all' | 'scope' | 'overage'
  /** Scope display name when kind === 'scope'; null for 'all' and 'overage'. */
  name: string | null
  items: T[]
}

/**
 * Groups an account card's windows by model/pool scope in first-seen order, putting capped
 * extra-usage (`overage`) windows into their own trailing group.
 */
export function groupQuotaWindows<T>(
  items: readonly T[],
  getLimit: (item: T) => Pick<PlanLimit, 'window' | 'label'>,
  getScope: (limit: Pick<PlanLimit, 'window' | 'label'>) => string | null,
): QuotaWindowGroup<T>[] {
  const regular: QuotaWindowGroup<T>[] = []
  const byKey = new Map<string, QuotaWindowGroup<T>>()
  const overage: T[] = []

  for (const item of items) {
    const limit = getLimit(item)
    const parts = windowParts(limit)
    if (parts.kind === 'overage') {
      overage.push(item)
      continue
    }
    const scope = getScope(limit)
    const key = scope === null ? 'all' : `scope:${scope.trim().toLowerCase()}`
    let group = byKey.get(key)
    if (!group) {
      group = {
        key,
        kind: scope === null ? 'all' : 'scope',
        name: scope,
        items: [],
      }
      byKey.set(key, group)
      regular.push(group)
    }
    group.items.push(item)
  }

  if (overage.length > 0) {
    regular.push({
      key: 'overage',
      kind: 'overage',
      name: null,
      items: overage,
    })
  }
  return regular
}

/** Whether group headings should render: hidden only for a single unnamed plan-wide group. */
export function showQuotaGroupHeadings<T>(groups: readonly QuotaWindowGroup<T>[]): boolean {
  if (groups.length === 0) return false
  return groups.length > 1 || groups[0]!.kind !== 'all'
}

export interface QuotaCardMetricWindow {
  analysis: QuotaWindowAnalysis
  percent: number
  resetsAt: number | null
}

export interface SortableQuotaCard {
  key: string
  name: string
  tier: string | null
  state: 'ready' | 'reading' | 'notYet' | 'failed'
  windows: readonly QuotaCardMetricWindow[]
}

interface RiskMetrics {
  tier: number
  uncoveredReached: number
  coveredReached: number
  earliestOutAt: number
  maxPercent: number
  soonestResetAt: number
  emptyRank: number
}

function riskMetricsOf(card: SortableQuotaCard, now: number): RiskMetrics {
  const primary = card.windows.filter((w) => !w.analysis.isOverage)
  const pool = primary.length > 0 ? primary : card.windows

  let uncoveredReached = 0
  let coveredReached = 0
  let earliestOutAt = Infinity
  let maxPercent = -1
  let soonestResetAt = Infinity

  for (const w of pool) {
    if (w.analysis.reached) {
      if (w.analysis.covered) coveredReached++
      else uncoveredReached++
    }
    if (w.analysis.status.kind === 'paceOut' && w.analysis.status.outAt < earliestOutAt) {
      earliestOutAt = w.analysis.status.outAt
    }
    if (w.percent > maxPercent) maxPercent = w.percent
    if (w.resetsAt !== null && w.resetsAt > now && w.resetsAt < soonestResetAt) {
      soonestResetAt = w.resetsAt
    }
  }

  let tier: number
  if (uncoveredReached > 0) tier = 0
  else if (coveredReached > 0) tier = 1
  else if (earliestOutAt < Infinity) tier = 2
  else if (pool.length > 0) tier = 3
  else tier = 4

  const emptyRank = card.state === 'failed' ? 0 : card.state === 'notYet' ? 1 : 2
  return {
    tier,
    uncoveredReached,
    coveredReached,
    earliestOutAt,
    maxPercent,
    soonestResetAt,
    emptyRank,
  }
}

function soonestFutureResetOf(card: SortableQuotaCard, now: number): number {
  let soonest = Infinity
  for (const w of card.windows) {
    if (w.resetsAt !== null && w.resetsAt > now && w.resetsAt < soonest) {
      soonest = w.resetsAt
    }
  }
  return soonest
}

function compareByRisk(
  a: { card: SortableQuotaCard; risk: RiskMetrics; index: number },
  b: { card: SortableQuotaCard; risk: RiskMetrics; index: number },
): number {
  if (a.risk.tier !== b.risk.tier) return a.risk.tier - b.risk.tier
  switch (a.risk.tier) {
    case 0:
      return (
        b.risk.uncoveredReached - a.risk.uncoveredReached ||
        b.risk.coveredReached - a.risk.coveredReached ||
        b.risk.maxPercent - a.risk.maxPercent ||
        a.card.name.localeCompare(b.card.name, undefined, { sensitivity: 'base' }) ||
        a.index - b.index
      )
    case 1:
      return (
        b.risk.coveredReached - a.risk.coveredReached ||
        a.risk.earliestOutAt - b.risk.earliestOutAt ||
        b.risk.maxPercent - a.risk.maxPercent ||
        a.card.name.localeCompare(b.card.name, undefined, { sensitivity: 'base' }) ||
        a.index - b.index
      )
    case 2:
      return (
        a.risk.earliestOutAt - b.risk.earliestOutAt ||
        b.risk.maxPercent - a.risk.maxPercent ||
        a.card.name.localeCompare(b.card.name, undefined, { sensitivity: 'base' }) ||
        a.index - b.index
      )
    case 3:
      return (
        b.risk.maxPercent - a.risk.maxPercent ||
        a.risk.soonestResetAt - b.risk.soonestResetAt ||
        a.card.name.localeCompare(b.card.name, undefined, { sensitivity: 'base' }) ||
        a.index - b.index
      )
    default:
      return (
        a.risk.emptyRank - b.risk.emptyRank ||
        a.card.name.localeCompare(b.card.name, undefined, { sensitivity: 'base' }) ||
        a.index - b.index
      )
  }
}

/**
 * Sorts quota account cards by the chosen mode:
 * - `risk`: used-up (uncovered, then covered), then soonest to run out, then highest used %, then empty/loading;
 * - `reset`: soonest future window reset first, cards without upcoming resets last;
 * - `name`: case-insensitive account name, then plan tier;
 * - `custom`: saved card key order, with unplaced cards appended in `risk` order.
 */
export function sortQuotaCards<T extends SortableQuotaCard>(
  cards: readonly T[],
  mode: QuotaSortMode,
  now: number,
  customOrder: readonly string[] = [],
): T[] {
  const entries = cards.map((card, index) => ({
    card,
    index,
    risk: riskMetricsOf(card, now),
    soonestReset: soonestFutureResetOf(card, now),
  }))

  if (mode === 'risk') {
    entries.sort(compareByRisk)
    return entries.map((e) => e.card)
  }

  if (mode === 'reset') {
    entries.sort((a, b) => a.soonestReset - b.soonestReset || compareByRisk(a, b))
    return entries.map((e) => e.card)
  }

  if (mode === 'name') {
    entries.sort(
      (a, b) =>
        a.card.name.localeCompare(b.card.name, undefined, { sensitivity: 'base' }) ||
        (a.card.tier ?? '').localeCompare(b.card.tier ?? '', undefined, { sensitivity: 'base' }) ||
        a.card.key.localeCompare(b.card.key) ||
        a.index - b.index,
    )
    return entries.map((e) => e.card)
  }

  // custom: saved order first, unplaced cards follow in default risk order.
  const positions = new Map(customOrder.map((key, pos) => [key, pos]))
  entries.sort((a, b) => {
    const pa = positions.get(a.card.key)
    const pb = positions.get(b.card.key)
    if (pa !== undefined && pb !== undefined) return pa - pb
    if (pa !== undefined) return -1
    if (pb !== undefined) return 1
    return compareByRisk(a, b)
  })
  return entries.map((e) => e.card)
}

export type QuotaTileSummary =
  | { kind: 'none' }
  | { kind: 'loading'; count: number }
  | {
      kind: 'reached'
      reachedCount: number
      outCount: number
      nextResetAt: number | null
    }
  | {
      kind: 'paceOut'
      outCount: number
      nextResetAt: number | null
    }
  | {
      kind: 'ok'
      tightestPercent: number | null
      nextResetAt: number | null
      accountCount: number
    }

/** Summarizes all visible plan accounts for the Quota summary tile's single urgent sentence. */
export function summarizeQuotaCards(
  cards: readonly SortableQuotaCard[],
  now: number,
): QuotaTileSummary {
  if (cards.length === 0) return { kind: 'none' }
  if (cards.every((c) => c.state === 'reading' && c.windows.length === 0)) {
    return { kind: 'loading', count: cards.length }
  }

  let reachedCount = 0
  let outCount = 0
  let nextResetAt: number | null = null
  let tightestNonOverage: number | null = null
  let tightestAny: number | null = null

  for (const card of cards) {
    for (const w of card.windows) {
      if (w.analysis.reached) reachedCount++
      if (w.analysis.status.kind === 'paceOut') outCount++
      if (w.resetsAt !== null && w.resetsAt > now) {
        if (nextResetAt === null || w.resetsAt < nextResetAt) nextResetAt = w.resetsAt
      }
      if (tightestAny === null || w.percent > tightestAny) tightestAny = w.percent
      if (!w.analysis.isOverage) {
        if (tightestNonOverage === null || w.percent > tightestNonOverage) {
          tightestNonOverage = w.percent
        }
      }
    }
  }

  if (reachedCount > 0) {
    return { kind: 'reached', reachedCount, outCount, nextResetAt }
  }
  if (outCount > 0) {
    return { kind: 'paceOut', outCount, nextResetAt }
  }
  return {
    kind: 'ok',
    tightestPercent: tightestNonOverage ?? tightestAny,
    nextResetAt,
    accountCount: cards.length,
  }
}

/**
 * Reorders `visibleKeys` by moving the item at `from` to `to`, while keeping slots of keys on
 * other hosts intact inside the persisted `savedOrder`.
 */
export function reorderCardKeys(
  visibleKeys: readonly string[],
  savedOrder: readonly string[],
  from: number,
  to: number,
): string[] {
  if (from === to || from < 0 || to < 0 || from >= visibleKeys.length || to >= visibleKeys.length) {
    return [...savedOrder]
  }
  const reordered = [...visibleKeys]
  const [moved] = reordered.splice(from, 1)
  reordered.splice(to, 0, moved!)
  const visibleSet = new Set(visibleKeys)
  const nextVisible = reordered.values()
  return [...new Set([...savedOrder, ...visibleKeys])].map((key) =>
    visibleSet.has(key) ? (nextVisible.next().value ?? key) : key,
  )
}

export interface CardRing {
  limit: PlanLimit
  /** The whole percentage used; 0 once its reset has passed, since the window starts again. */
  percent: number
  level: LimitLevel
  /** Used up: the window is exhausted and not yet past its reset time. */
  reached: boolean
}

/** Max windows showing dedicated per-row reset times before folding non-urgent windows. */
export const PLAN_CARD_DETAIL_WINDOW_LIMIT = 2

export interface WindowResetSlot {
  ring: CardRing
  primaryKind: 'reached' | 'percent'
  pace: WindowPace | null
  projectedOutAt: number | null
  resetPlacement: 'below' | 'inline-wide' | 'none'
}

export type FooterResetSlot =
  { kind: 'none' } | { kind: 'not-started' } | { kind: 'compact-next'; ring: CardRing }

export interface PlanCardResetPlan {
  windows: WindowResetSlot[]
  footerReset: FooterResetSlot
}

/** Whether two future resets format to the same countdown bucket, deduplicating batch windows. */
function sameResetBucket(a: number, b: number, now: number): boolean {
  if (a === b) return true
  const leftA = a - now
  const leftB = b - now
  if (leftA < DAY && leftB < DAY) {
    return Math.max(1, Math.floor(leftA / MINUTE)) === Math.max(1, Math.floor(leftB / MINUTE))
  }
  if (leftA >= DAY && leftB >= DAY) {
    return Math.floor(leftA / HOUR) === Math.floor(leftB / HOUR)
  }
  return false
}

/**
 * Plans reset-time placements across a plan card's windows and footer so each upcoming reset shows
 * at most once, while untimed non-periodic windows (such as resource packs with `resetsAt === null`)
 * or already-consumed windows without reset timestamps do not falsely trigger "Not started".
 */
export function planCardResetPlan(rings: readonly CardRing[], now: number): PlanCardResetPlan {
  const showAllBelow = rings.length <= PLAN_CARD_DETAIL_WINDOW_LIMIT
  const windows: WindowResetSlot[] = rings.map((ring) => {
    const resetsAt = ring.limit.resetsAt
    const hasFutureReset = resetsAt !== null && resetsAt > now
    const pace = ring.reached ? null : windowPace(ring.limit, now)
    const projectedOutAt =
      !ring.reached && hasFutureReset && pace?.outAt != null ? pace.outAt : null
    const resetPlacement: WindowResetSlot['resetPlacement'] = !hasFutureReset
      ? 'none'
      : showAllBelow || ring.reached || projectedOutAt !== null
        ? 'below'
        : 'inline-wide'
    return {
      ring,
      primaryKind: ring.reached && hasFutureReset ? 'reached' : 'percent',
      pace,
      projectedOutAt,
      resetPlacement,
    }
  })

  if (windows.length === 0) {
    return { windows, footerReset: { kind: 'none' } }
  }

  const upcoming = windows
    .filter((slot) => slot.ring.limit.resetsAt !== null && slot.ring.limit.resetsAt > now)
    .sort((a, b) => a.ring.limit.resetsAt! - b.ring.limit.resetsAt!)

  if (upcoming.length === 0) {
    const hasNotStartedTimed = windows.some(
      (slot) =>
        windowLength(slot.ring.limit) !== null && !slot.ring.reached && slot.ring.percent === 0,
    )
    return {
      windows,
      footerReset: hasNotStartedTimed ? { kind: 'not-started' } : { kind: 'none' },
    }
  }

  const earliest = upcoming[0]!
  const earliestAt = earliest.ring.limit.resetsAt!
  const earliestAlreadyShownBelow = windows.some(
    (slot) =>
      slot.resetPlacement === 'below' &&
      slot.ring.limit.resetsAt !== null &&
      sameResetBucket(slot.ring.limit.resetsAt, earliestAt, now),
  )

  return {
    windows,
    footerReset: earliestAlreadyShownBelow
      ? { kind: 'none' }
      : { kind: 'compact-next', ring: earliest.ring },
  }
}

export interface ProjectedAtResetDisplay {
  mode: 'used' | 'left'
  percent: number
}

/**
 * Converts a window's projected used percentage at reset (`pace.projected`) into the percentage
 * and unit matching the active limit display mode (`'used'` or `'left'`).
 */
export function projectedAtResetDisplay(
  projectedUsed: number,
  view: 'used' | 'left',
): ProjectedAtResetDisplay {
  const clampedUsed = Math.min(100, Math.max(0, projectedUsed))
  if (view === 'left') {
    return {
      mode: 'left',
      percent: Math.round(Math.max(0, 100 - clampedUsed)) || 0,
    }
  }
  return {
    mode: 'used',
    percent: Math.round(clampedUsed) || 0,
  }
}

export type QuotaReadErrorKind = 'network' | 'verify-account' | 'auth' | 'unknown'

export interface ClassifiedQuotaReadError {
  kind: QuotaReadErrorKind
  /** Target hostname or proxy host:port extracted from the error, when available. */
  host: string | null
  /** Validated HTTPS account verification URL, when `kind === 'verify-account'`. */
  verifyUrl: string | null
  /** Validated HTTPS vendor help URL, when `kind === 'verify-account'`. */
  learnMoreUrl: string | null
  /** Concise single-line sanitized excerpt for fallback display. */
  excerpt: string | null
  /** Sanitized full error detail for hover tooltips (secrets redacted). */
  detail: string | null
}

const GOOGLE_VERIFY_LEARN_MORE_URL = 'https://support.google.com/accounts?p=al_alert'
const MAX_QUOTA_ERROR_DETAIL = 400
const MAX_QUOTA_ERROR_EXCERPT = 140

const QUOTA_NETWORK_ERROR_RE =
  /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EPIPE|ERR_SOCKET_CLOSED|ERR_SSL_[A-Z0-9_]+|CERT_[A-Z0-9_]+|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_SOCKET)\b|\b(?:unexpected\s+eof|eof)\b|tls\s+handshake\s+timeout|i\/o\s+timeout|timed\s+out|context\s+deadline\s+exceeded|client\.timeout|request\s+timeout|gateway\s+timeout|connection\s+(?:reset|refused|closed|aborted|timed\s*out)|broken\s+pipe|socket\s+(?:hang\s+up|closed|reset)|no\s+such\s+host|temporary\s+failure\s+in\s+name\s+resolution|getaddrinfo|network\s+(?:is\s+unreachable|unreachable|error)|host\s+is\s+unreachable|no\s+route\s+to\s+host|dial\s+tcp|proxyconnect|proxy\s+(?:error|connection|timeout|unreachable|authentication)|tunneling\s+socket\s+could\s+not\s+be\s+established|error\s+connecting\s+to|fetch\s+failed|failed\s+to\s+fetch|ssl\s+(?:error|handshake)|certificate\s+(?:error|expired|verify\s+failed)|bad\s+gateway|service\s+unavailable|\bHTTP(?:\/[\d.]+)?\s+50[234]\b|\b50[234]\s+(?:Bad\s+Gateway|Service\s+Unavailable|Gateway\s+Timeout)\b|gave\s+no\s+(?:plan\s+limits|answer)\s+within\s+\d+\s*s|did\s+not\s+answer\b.*?\bwithin\s+\d+\s*s|在\s*\d+\s*秒内没有给出套餐限额|没有在\s*\d+\s*秒内(?:给出回复|响应)/i

const QUOTA_VERIFY_ERROR_RE =
  /\bVALIDATION_REQUIRED\b|verify\s+your\s+account|account\s+verification|\bnot\s+eligible\b/i

const QUOTA_AUTH_ERROR_RE =
  /\bHTTP(?:\/[\d.]+)?\s+401\b|\bstatus(?:\s+code)?[:=\s]+401\b|\b401\s+Unauthorized\b|\bUNAUTHENTICATED\b|\bunauthorized(?:_client)?\b|\binvalid_(?:grant|token|client)\b|\bdeleted_client\b|token\s+(?:has\s+been\s+)?(?:expired|revoked|invalid)|refresh\s+token\s+was\s+rejected|session\s+(?:has\s+)?expired|sign-in\s+has\s+expired|authentication\s+(?:required|failed|expired)|not\s+signed\s+in|is\s+signed\s+out|\bsigned\s+out\b|sign\s+in\s+(?:again|required|to\s+view)|please\s+sign\s+in|login\s+(?:required|expired)|re-?authenticate|oauth2:\s*(?:token\s+expired|cannot\s+fetch\s+token|failed\s+to\s+refresh)|已登出|登录已过期|登录已失效|请重新登录|尚未登录|未登录|请先登录|刷新令牌被\s*Google\s*拒绝/i

const URL_MATCH_RE = /https?:\/\/[^\s"'<>)\]]+/gi
const GETADDRINFO_HOST_RE =
  /\bgetaddrinfo\s+(?:ENOTFOUND|EAI_AGAIN|EAI_NONAME|EAI_FAIL)\s+([^\s:,'"]+)/i
const LOOKUP_HOST_RE = /\blookup\s+([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::|\s|$)/i
const CONNECT_HOST_RE =
  /\bconnect\s+(?:ECONNREFUSED|ETIMEDOUT|ECONNRESET|EHOSTUNREACH|ENETUNREACH)\s+([a-z0-9.:[\]-]+)/i
const DIAL_TCP_HOST_RE = /\bdial\s+tcp(?:[46])?\s+([a-z0-9.:[\]-]+)/i
const ALLOWED_INLINE_VERIFY_HOSTS = new Set(['accounts.google.com', 'myaccount.google.com'])

function safeHttpsUrl(url: string | undefined): string | null {
  if (!url) return null
  const trimmed = url.trim()
  if (!trimmed || trimmed.length > 2_048 || /[\r\n\t\0]/.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
      return null
    }
    return parsed.href
  } catch {
    return null
  }
}

function extractInlineVerifyUrl(raw: string): string | null {
  URL_MATCH_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = URL_MATCH_RE.exec(raw)) !== null) {
    const candidate = match[0].replace(/[.,;:]+$/, '')
    const safe = safeHttpsUrl(candidate)
    if (!safe) continue
    const host = new URL(safe).hostname.toLowerCase()
    if (ALLOWED_INLINE_VERIFY_HOSTS.has(host)) return safe
  }
  return null
}

function trimTrailingPunct(text: string): string {
  return text.replace(/[.,;:]+$/, '')
}

function isPlausibleHost(candidate: string): boolean {
  if (!candidate || candidate.length > 253) return false
  if (candidate.startsWith('[') && candidate.includes(']')) return true
  if (/^\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?$/.test(candidate)) return true
  const withoutPort = candidate.replace(/:\d{1,5}$/, '')
  if (!withoutPort.includes('.')) return withoutPort.toLowerCase() === 'localhost'
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(
    withoutPort,
  )
}

/** Extracts the remote hostname (or proxy host:port) from a quota read error, if present. */
export function extractQuotaErrorHost(raw: string): string | null {
  URL_MATCH_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = URL_MATCH_RE.exec(raw)) !== null) {
    const cleaned = trimTrailingPunct(match[0])
    try {
      const parsed = new URL(cleaned)
      if (parsed.hostname) return parsed.hostname.toLowerCase()
    } catch {
      // Ignore malformed URL fragments.
    }
  }
  for (const pattern of [GETADDRINFO_HOST_RE, LOOKUP_HOST_RE, CONNECT_HOST_RE, DIAL_TCP_HOST_RE]) {
    const found = pattern.exec(raw)?.[1]
    if (!found) continue
    const cleaned = trimTrailingPunct(found)
    if (isPlausibleHost(cleaned)) return cleaned.toLowerCase()
  }
  return null
}

/** Redacts tokens, API keys, JWTs, and URL credentials from a quota read error before display. */
export function sanitizeQuotaErrorDetail(
  raw: string,
  maxLength: number = MAX_QUOTA_ERROR_DETAIL,
): string {
  let text = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (!text) return ''

  // Redact basic-auth credentials in URLs while preserving scheme and hostname.
  text = text.replace(/\b(https?|socks5h?|socks4a?):\/\/([^/\s@]+)@/gi, '$1://[redacted]@')
  // Redact Bearer / Authorization headers.
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [redacted]')
  // Redact JWTs (three base64url segments starting with header `eyJ`).
  text = text.replace(
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    '[redacted]',
  )
  // Redact common vendor OAuth tokens and API keys.
  text = text.replace(/\bya29\.[A-Za-z0-9._-]{8,}/g, '[redacted]')
  text = text.replace(/\b1\/\/[A-Za-z0-9._-]{8,}/g, '[redacted]')
  text = text.replace(/\bsk-(?:ant-|proj-)?[A-Za-z0-9._-]{12,}/g, '[redacted]')
  text = text.replace(/\bgh[pousr]_[A-Za-z0-9_]{12,}/g, '[redacted]')
  text = text.replace(/\bgithub_pat_[A-Za-z0-9_]{12,}/g, '[redacted]')
  text = text.replace(/\bAIza[0-9A-Za-z_-]{20,}/g, '[redacted]')
  text = text.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, '[redacted]')
  // Redact sensitive key=value / key: value pairs in error strings and URL query params.
  text = text.replace(
    /\b(access_token|refresh_token|id_token|api_key|apikey|token|secret|password|client_secret|plt)(\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s&;,)"']+)/gi,
    '$1$2[redacted]',
  )

  if (text.length > maxLength) {
    return `${text.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`
  }
  return text
}

function summarizeUnknownQuotaError(sanitized: string): string {
  let text = sanitized
  // Strip redundant RPC / wrapper prefixes so the card shows the underlying reason directly.
  text = text.replace(/^(?:agents\.refreshLimits\s+failed:\s*)+/i, '')
  text = text.replace(/^(?:HostError:\s*)+/i, '')
  text = text.replace(
    /^[^:：]{1,80}(?:\s+could not read its plan limits:\s*|\s*没能读出套餐限额[：:]\s*)/i,
    '',
  )
  text = text.replace(/^(?:Error:\s*)+/i, '')
  text = text.trim()
  if (!text) text = sanitized
  if (text.length > MAX_QUOTA_ERROR_EXCERPT) {
    return `${text.slice(0, MAX_QUOTA_ERROR_EXCERPT - 1).trimEnd()}…`
  }
  return text
}

/**
 * Classifies a failed plan-limits read error into a concise user-facing category, extracting safe
 * recovery details (target host, verified HTTPS links) and redacting any embedded secrets.
 */
export function classifyQuotaReadError(
  rawError: string | null | undefined,
  options?: {
    action?: LimitsErrorAction | null
    harnessId?: string | null
  },
): ClassifiedQuotaReadError | null {
  const raw = typeof rawError === 'string' ? rawError.trim() : ''
  const action = options?.action ?? null
  if (!raw && action?.kind !== 'verify-account') return null

  const detail = raw ? sanitizeQuotaErrorDetail(raw) : null
  const host = raw ? extractQuotaErrorHost(raw) : null
  const isNetwork = raw !== '' && QUOTA_NETWORK_ERROR_RE.test(raw)
  const isVerify =
    action?.kind === 'verify-account' || (raw !== '' && QUOTA_VERIFY_ERROR_RE.test(raw))

  if (isVerify) {
    const verifyUrl = safeHttpsUrl(action?.url) ?? (raw ? extractInlineVerifyUrl(raw) : null)
    const learnMoreUrl =
      safeHttpsUrl(action?.learnMoreUrl) ??
      (options?.harnessId === 'antigravity' &&
      (action?.kind === 'verify-account' ||
        /\bVALIDATION_REQUIRED\b|verify\s+your\s+account/i.test(raw))
        ? GOOGLE_VERIFY_LEARN_MORE_URL
        : null)
    return {
      kind: 'verify-account',
      host,
      verifyUrl,
      learnMoreUrl,
      excerpt: null,
      detail,
    }
  }

  if (isNetwork) {
    return {
      kind: 'network',
      host,
      verifyUrl: null,
      learnMoreUrl: null,
      excerpt: null,
      detail,
    }
  }

  if (raw !== '' && QUOTA_AUTH_ERROR_RE.test(raw)) {
    return {
      kind: 'auth',
      host,
      verifyUrl: null,
      learnMoreUrl: null,
      excerpt: null,
      detail,
    }
  }

  return {
    kind: 'unknown',
    host,
    verifyUrl: null,
    learnMoreUrl: null,
    excerpt: detail ? summarizeUnknownQuotaError(detail) : null,
    detail,
  }
}
