// Pure logic for the Marketplace Needs you inbox: deduplicating the same thing across computers,
// grouping by thing or by computer, snooze scheduling and wake-up, 7-day handled retention, and
// 24-hour once-only blocking toast gating.

import type { AttentionState, ComputerFacts, MatrixKind } from './marketplace-computers'

/** Type filter buckets in the inbox toolbar. */
export type InboxCategory = 'recalled' | 'sign-in' | 'not-installed' | 'review' | 'setup'

export type InboxCategoryFilter = 'all' | InboxCategory

/** Grouping mode inside the inbox panel. */
export type InboxGroupMode = 'thing' | 'computer'

/**
 * Blocking items interrupt agents, or are a plugin Kettu recalled, and toast once; waiting items only
 * raise the grey count.
 */
export type InboxSeverity = 'blocking' | 'waiting'

export type InboxItemKind = MatrixKind | 'themes'

export type SnoozeMode = '1h' | 'tomorrow' | 'next-check'

export const INBOX_SNOOZE_HOUR_MS = 60 * 60 * 1000
export const INBOX_TOAST_COOLDOWN_MS = 24 * 60 * 60 * 1000
export const INBOX_HANDLED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
export const INBOX_HANDLED_MAX_ENTRIES = 100

/** One per-computer issue before merging across computers. */
export interface InboxOccurrence {
  /** Stable key shared by the same thing across computers (e.g. `mcp:linear`). */
  thingKey: string
  hostId: string | null
  hostName: string
  kind: InboxItemKind
  name: string
  meta: string
  why: AttentionState
  category: InboxCategory
  notInstalled: boolean
  reason: string | null
  sinceAt?: number | null
  /** The Marketplace item its toast opens; Installed without one. */
  item?: string
}

/** One deduplicated row in "By thing" view; the same thing across several computers counts once. */
export interface InboxThing {
  /** Stable issue identifier used for snooze, 24h toast dedupe, focus, and handled history. */
  id: string
  thingKey: string
  kind: InboxItemKind
  name: string
  meta: string
  category: InboxCategory
  severity: InboxSeverity
  why: AttentionState
  notInstalled: boolean
  reason: string | null
  sinceAt: number | null
  occurrences: InboxOccurrence[]
}

/** One computer group in "By computer" view. */
export interface InboxComputerGroup {
  hostId: string | null
  hostName: string
  thisComputer: boolean
  occurrences: InboxOccurrence[]
}

export interface SnoozeEntry {
  mode: SnoozeMode
  snoozedAt: number
  /** Wall-clock timestamp when a timed snooze (`1h` or `tomorrow`) becomes due. */
  dueAt: number | null
  /** Update-check counter snapshot when snoozed with `next-check`. */
  checkEpoch: number
}

export interface HandledEntry {
  id: string
  thingKey: string
  name: string
  kind: InboxItemKind
  category: InboxCategory
  hostCount: number
  hostName: string | null
  handledAt: number
}

export interface InboxCategoryCounts {
  all: number
  recalled: number
  'sign-in': number
  'not-installed': number
  review: number
  setup: number
}

const CATEGORY_PRIORITY: Record<InboxCategory, number> = {
  recalled: 0,
  'sign-in': 1,
  'not-installed': 2,
  review: 3,
  setup: 4,
}

/** Maps an attention state into one of the inbox filter categories. */
export function categoryOfAttention(why: AttentionState): InboxCategory {
  switch (why) {
    case 'recalled':
      return 'recalled'
    case 'sign-in':
      return 'sign-in'
    case 'failed':
      return 'not-installed'
    case 'review':
      return 'review'
    case 'setup':
      return 'setup'
  }
}

/** Recalled, sign-in and failed/not-installed items block; review and setup wait for decisions. */
export function severityOfCategory(category: InboxCategory): InboxSeverity {
  return category === 'review' || category === 'setup' ? 'waiting' : 'blocking'
}

/** Stable identifier for a thing's active issue across computers. */
export function inboxIssueId(thingKey: string, category: InboxCategory): string {
  return `${thingKey}|${category}`
}

/**
 * Merges per-computer occurrences into one deduplicated row per thing. When the same thing has
 * issues on multiple computers, it counts once and inherits the highest-priority category
 * (`recalled` > `sign-in` > `not-installed` > `review` > `setup`). Sorted blocking first, then waiting; within
 * each group, more affected computers come first, then alphabetical by name.
 */
export function mergeInboxThings(occurrences: readonly InboxOccurrence[]): InboxThing[] {
  const byThing = new Map<string, InboxOccurrence[]>()
  for (const occ of occurrences) {
    const list = byThing.get(occ.thingKey)
    if (list) {
      // Avoid duplicate entries for the same computer and thing.
      if (!list.some((existing) => existing.hostId === occ.hostId)) {
        list.push(occ)
      }
    } else {
      byThing.set(occ.thingKey, [occ])
    }
  }

  const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true })
  const merged: InboxThing[] = []

  for (const [key, list] of byThing) {
    let lead = list[0]!
    for (let i = 1; i < list.length; i++) {
      const candidate = list[i]!
      if (CATEGORY_PRIORITY[candidate.category] < CATEGORY_PRIORITY[lead.category]) {
        lead = candidate
      }
    }
    let earliestSince: number | null = null
    let firstReason: string | null = lead.reason
    let anyNotInstalled = lead.notInstalled
    for (const occ of list) {
      if (occ.notInstalled) anyNotInstalled = true
      if (!firstReason && occ.reason) firstReason = occ.reason
      if (occ.sinceAt != null && (earliestSince === null || occ.sinceAt < earliestSince)) {
        earliestSince = occ.sinceAt
      }
    }
    merged.push({
      id: inboxIssueId(key, lead.category),
      thingKey: key,
      kind: lead.kind,
      name: lead.name,
      meta: lead.meta,
      category: lead.category,
      severity: severityOfCategory(lead.category),
      why: lead.why,
      notInstalled: anyNotInstalled,
      reason: firstReason,
      sinceAt: earliestSince,
      occurrences: list,
    })
  }

  return merged.sort((a, b) => {
    const sevA = a.severity === 'blocking' ? 0 : 1
    const sevB = b.severity === 'blocking' ? 0 : 1
    if (sevA !== sevB) return sevA - sevB
    if (a.occurrences.length !== b.occurrences.length) {
      return b.occurrences.length - a.occurrences.length
    }
    const prioDiff = CATEGORY_PRIORITY[a.category] - CATEGORY_PRIORITY[b.category]
    if (prioDiff !== 0) return prioDiff
    return collator.compare(a.name, b.name)
  })
}

/** Counts deduplicated items per type chip (`all` plus each category). */
export function countByCategory(things: readonly InboxThing[]): InboxCategoryCounts {
  const counts: InboxCategoryCounts = {
    all: things.length,
    recalled: 0,
    'sign-in': 0,
    'not-installed': 0,
    review: 0,
    setup: 0,
  }
  for (const thing of things) {
    counts[thing.category] += 1
  }
  return counts
}

/** Counts per-computer occurrences per type chip (`all` plus each category). */
export function countOccurrencesByCategory(things: readonly InboxThing[]): InboxCategoryCounts {
  const counts: InboxCategoryCounts = {
    all: 0,
    recalled: 0,
    'sign-in': 0,
    'not-installed': 0,
    review: 0,
    setup: 0,
  }
  for (const thing of things) {
    for (const occ of thing.occurrences) {
      counts.all += 1
      counts[occ.category] += 1
    }
  }
  return counts
}

/**
 * Groups active occurrences by computer, sorted by item count descending, then this computer
 * first, then alphabetical by computer name. Within each computer, blocking issues come first.
 */
export function groupInboxByComputer(
  things: readonly InboxThing[],
  computers: readonly ComputerFacts[],
  options?: { category?: InboxCategoryFilter; onlyHostId?: string | null | undefined },
): InboxComputerGroup[] {
  const filterCategory = options?.category ?? 'all'
  const onlyHostId = options?.onlyHostId
  const byHost = new Map<string | null, InboxOccurrence[]>()
  const computerMap = new Map(computers.map((c) => [c.id, c]))

  for (const thing of things) {
    for (const occ of thing.occurrences) {
      if (filterCategory !== 'all' && occ.category !== filterCategory) continue
      if (onlyHostId !== undefined && occ.hostId !== onlyHostId) continue
      const list = byHost.get(occ.hostId)
      if (list) list.push(occ)
      else byHost.set(occ.hostId, [occ])
    }
  }

  const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true })
  const groups: InboxComputerGroup[] = []

  for (const [hostId, list] of byHost) {
    const comp = computerMap.get(hostId)
    const sorted = [...list].sort((a, b) => {
      const sevA = severityOfCategory(a.category) === 'blocking' ? 0 : 1
      const sevB = severityOfCategory(b.category) === 'blocking' ? 0 : 1
      if (sevA !== sevB) return sevA - sevB
      const prioDiff = CATEGORY_PRIORITY[a.category] - CATEGORY_PRIORITY[b.category]
      if (prioDiff !== 0) return prioDiff
      return collator.compare(a.name, b.name)
    })
    groups.push({
      hostId,
      hostName: comp?.name ?? sorted[0]?.hostName ?? '',
      thisComputer: comp?.thisComputer ?? hostId === null,
      occurrences: sorted,
    })
  }

  return groups.sort((a, b) => {
    if (a.occurrences.length !== b.occurrences.length) {
      return b.occurrences.length - a.occurrences.length
    }
    if (a.thisComputer !== b.thisComputer) return a.thisComputer ? -1 : 1
    return collator.compare(a.hostName, b.hostName)
  })
}

/** Computes the snooze entry for `1h`, `tomorrow` (next calendar day 09:00 local), or `next-check`. */
export function computeSnoozeEntry(mode: SnoozeMode, now: number, checkEpoch: number): SnoozeEntry {
  if (mode === '1h') {
    return {
      mode,
      snoozedAt: now,
      dueAt: now + INBOX_SNOOZE_HOUR_MS,
      checkEpoch,
    }
  }
  if (mode === 'tomorrow') {
    const next = new Date(now)
    next.setHours(9, 0, 0, 0)
    next.setDate(next.getDate() + 1)
    return {
      mode,
      snoozedAt: now,
      dueAt: next.getTime(),
      checkEpoch,
    }
  }
  return {
    mode: 'next-check',
    snoozedAt: now,
    dueAt: null,
    checkEpoch,
  }
}

/** Whether a persisted snooze entry is still holding its item out of the active list. */
export function isSnoozeActive(
  entry: SnoozeEntry | undefined,
  now: number,
  checkEpoch: number,
): boolean {
  if (!entry) return false
  if (entry.mode === 'next-check') {
    return checkEpoch <= entry.checkEpoch
  }
  return entry.dueAt !== null && now < entry.dueAt
}

/** Drops expired snooze entries and reports which issue ids just became due. */
export function pruneSnoozed(
  snoozed: Readonly<Record<string, SnoozeEntry>>,
  now: number,
  checkEpoch: number,
): { next: Record<string, SnoozeEntry>; expiredIds: string[] } {
  const next: Record<string, SnoozeEntry> = {}
  const expiredIds: string[] = []
  for (const [id, entry] of Object.entries(snoozed)) {
    if (isSnoozeActive(entry, now, checkEpoch)) {
      next[id] = entry
    } else {
      expiredIds.push(id)
    }
  }
  return { next, expiredIds }
}

/** Splits merged items into active items vs currently snoozed items. */
export function partitionSnoozed(
  things: readonly InboxThing[],
  snoozed: Readonly<Record<string, SnoozeEntry>>,
  now: number,
  checkEpoch: number,
): {
  active: InboxThing[]
  snoozed: { thing: InboxThing; entry: SnoozeEntry }[]
  expiredIds: string[]
} {
  const active: InboxThing[] = []
  const snoozedList: { thing: InboxThing; entry: SnoozeEntry }[] = []
  const expiredIds: string[] = []

  for (const thing of things) {
    const entry = snoozed[thing.id]
    if (!entry) {
      active.push(thing)
    } else if (isSnoozeActive(entry, now, checkEpoch)) {
      snoozedList.push({ thing, entry })
    } else {
      expiredIds.push(thing.id)
      active.push(thing)
    }
  }

  return { active, snoozed: snoozedList, expiredIds }
}

/** Returns ms until the earliest timed snooze expires, or null if none are timed. */
export function nextSnoozeWakeMs(
  snoozed: Readonly<Record<string, SnoozeEntry>>,
  now: number,
): number | null {
  let earliest: number | null = null
  for (const entry of Object.values(snoozed)) {
    if (entry.dueAt === null) continue
    const remaining = Math.max(0, entry.dueAt - now)
    if (earliest === null || remaining < earliest) {
      earliest = remaining
    }
  }
  return earliest
}

/** Keeps only handled records from the last 7 days, newest first, capped for storage hygiene. */
export function pruneHandled(entries: readonly HandledEntry[], now: number): HandledEntry[] {
  const cutoff = now - INBOX_HANDLED_RETENTION_MS
  return entries
    .filter((entry) => entry.handledAt >= cutoff && entry.handledAt <= now + 60_000)
    .sort((a, b) => b.handledAt - a.handledAt)
    .slice(0, INBOX_HANDLED_MAX_ENTRIES)
}

/** Prepends a resolved item into the 7-day handled ledger, replacing any older record for the same id. */
export function recordHandled(
  entries: readonly HandledEntry[],
  resolved: HandledEntry,
  now: number,
): HandledEntry[] {
  const filtered = entries.filter((entry) => entry.id !== resolved.id)
  return pruneHandled([resolved, ...filtered], now)
}

/** Whether `issueId` is eligible to fire a toast (not toasted within the last 24 hours). */
export function canToastIssue(
  toastedAt: Readonly<Record<string, number>>,
  issueId: string,
  now: number,
): boolean {
  const previous = toastedAt[issueId]
  if (previous === undefined) return true
  return now - previous >= INBOX_TOAST_COOLDOWN_MS
}

/** Removes toast timestamps older than 24 hours. */
export function pruneToastedAt(
  toastedAt: Readonly<Record<string, number>>,
  now: number,
): Record<string, number> {
  const next: Record<string, number> = {}
  for (const [id, at] of Object.entries(toastedAt)) {
    if (now - at < INBOX_TOAST_COOLDOWN_MS) {
      next[id] = at
    }
  }
  return next
}

/**
 * Whether `issueId` is currently suppressed from firing an immediate toast (e.g. just returned
 * from snooze or appeared while the inbox was open). Suppression never outlives the 24-hour toast
 * cooldown.
 */
export function isToastSuppressed(
  suppressedAt: Readonly<Record<string, number>>,
  issueId: string,
  now: number,
): boolean {
  const at = suppressedAt[issueId]
  if (at === undefined || !Number.isFinite(at)) return false
  return now - at < INBOX_TOAST_COOLDOWN_MS
}

/**
 * Drops toast suppression entries that have aged past the 24-hour cooldown and, when `activeIds`
 * is provided (full online scope), entries whose issue is no longer active.
 */
export function pruneToastSuppressions(
  suppressedAt: Readonly<Record<string, number>>,
  now: number,
  activeIds?: ReadonlySet<string>,
): Record<string, number> {
  const next: Record<string, number> = {}
  for (const [id, at] of Object.entries(suppressedAt)) {
    if (!Number.isFinite(at)) continue
    if (now - at >= INBOX_TOAST_COOLDOWN_MS) continue
    if (activeIds && !activeIds.has(id)) continue
    next[id] = at
  }
  return next
}

/** Records immediate toast suppression timestamps for `ids` while evicting expired entries. */
export function recordToastSuppressions(
  suppressedAt: Readonly<Record<string, number>>,
  ids: readonly string[],
  now: number,
): Record<string, number> {
  const next = pruneToastSuppressions(suppressedAt, now)
  for (const id of ids) {
    next[id] = now
  }
  return next
}

/** Removes suppression entries for `ids` (e.g. resolved or re-snoozed) and evicts expired entries. */
export function clearToastSuppressions(
  suppressedAt: Readonly<Record<string, number>>,
  ids: readonly string[],
  now: number,
): Record<string, number> {
  const drop = new Set(ids)
  const next: Record<string, number> = {}
  for (const [id, at] of Object.entries(suppressedAt)) {
    if (drop.has(id)) continue
    if (!Number.isFinite(at)) continue
    if (now - at >= INBOX_TOAST_COOLDOWN_MS) continue
    next[id] = at
  }
  return next
}

/**
 * Identifies active items that were not active in the previous snapshot and are not currently
 * suppressed (e.g. just woke from snooze). Used to tag "Just now" while the inbox is open and
 * pulse the page-head count.
 */
export function findNewlyAppearedThings(
  active: readonly InboxThing[],
  previousActiveIds: ReadonlySet<string>,
  suppressedAt: Readonly<Record<string, number>>,
  now: number,
): InboxThing[] {
  return active.filter(
    (item) => !previousActiveIds.has(item.id) && !isToastSuppressed(suppressedAt, item.id, now),
  )
}

/**
 * Picks at most one blocking item to surface in a bottom toast. Returns null when the inbox is
 * already open, when no blocking items exist, or when every blocking item is either snoozed,
 * suppressed within the 24-hour cooldown (e.g. just woke from snooze or appeared while the inbox
 * was open), or already toasted within 24 hours.
 */
export function pickBlockingToast(
  active: readonly InboxThing[],
  options: {
    inboxOpen: boolean
    toastedAt: Readonly<Record<string, number>>
    suppressedAt?: Readonly<Record<string, number>>
    suppressIds?: ReadonlySet<string>
    now: number
  },
): InboxThing | null {
  if (options.inboxOpen) return null
  for (const item of active) {
    if (item.severity !== 'blocking') continue
    if (options.suppressIds?.has(item.id)) continue
    if (options.suppressedAt && isToastSuppressed(options.suppressedAt, item.id, options.now)) {
      continue
    }
    if (!canToastIssue(options.toastedAt, item.id, options.now)) continue
    return item
  }
  return null
}

/**
 * Identifies previously active items that disappeared because they were resolved rather than
 * because their computer went offline or the item was snoozed.
 */
export function detectResolvedThings(
  previousThings: readonly InboxThing[],
  currentThings: readonly InboxThing[],
  onlineHostIds: ReadonlySet<string | null>,
  snoozedIds: ReadonlySet<string>,
): InboxThing[] {
  const currentIds = new Set(currentThings.map((item) => item.id))
  const resolved: InboxThing[] = []
  for (const prev of previousThings) {
    if (currentIds.has(prev.id)) continue
    if (snoozedIds.has(prev.id)) continue
    // Only count as handled if at least one host that had the problem is still online.
    const anyOnline = prev.occurrences.some((occ) => onlineHostIds.has(occ.hostId))
    if (anyOnline) resolved.push(prev)
  }
  return resolved
}
