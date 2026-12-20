// Shared UI state, local persistence, and single public entrypoint (`openMarketInbox`) for the
// Marketplace Needs you inbox drawer, snooze ledger, 7-day handled log, and 24-hour toast dedupe.

import { create } from 'zustand'
import {
  clearToastSuppressions,
  computeSnoozeEntry,
  pruneHandled,
  pruneSnoozed,
  pruneToastedAt,
  pruneToastSuppressions,
  recordHandled,
  recordToastSuppressions,
  type HandledEntry,
  type InboxCategoryFilter,
  type InboxGroupMode,
  type InboxThing,
  type SnoozeEntry,
  type SnoozeMode,
} from '@shared/marketplace-inbox'
import { readJson, writeJson } from '@renderer/lib/storage'
import { cachedHostScopeOf, LOCAL_SCOPE } from '@renderer/stores/host-scope'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { openMarketplace, setMarketplaceTab, useViewStore } from '@renderer/stores/view'

const MODE_KEY = 'kettu.marketplace.inbox.mode'
const SNOOZED_KEY = 'kettu.marketplace.inbox.snoozed'
const HANDLED_KEY = 'kettu.marketplace.inbox.handled'
const TOASTED_KEY = 'kettu.marketplace.inbox.toasted'
const CHECK_EPOCH_KEY = 'kettu.marketplace.inbox.checkEpoch'

export type InboxOpenSource = 'button' | 'toast' | 'host-link' | 'rail'

export interface OpenMarketInboxOptions {
  /** Scope to a single computer (`null` for this computer); opens in `computer` mode with an "Only" chip. */
  hostId?: string | null
  /** Focus and scroll to one merged item id (opens in `thing` mode, clears category/host filters). */
  focus?: string
  /** Override grouping mode for this open without changing the remembered choice. */
  mode?: InboxGroupMode
  /** Highlight the focused row for 2 s and tag it "Just now" (when opened from toast "Go to it"). */
  fromToast?: boolean
  /** Describes how the inbox was opened for contextual subtitle copy. */
  source?: InboxOpenSource
  /** Navigate to Marketplace > Installed when not already there (default true). */
  navigate?: boolean
}

function loadMode(): InboxGroupMode {
  const saved = readJson<unknown>(MODE_KEY, 'thing')
  return saved === 'computer' ? 'computer' : 'thing'
}

function loadCheckEpoch(): number {
  const saved = readJson<unknown>(CHECK_EPOCH_KEY, 0)
  return typeof saved === 'number' && Number.isFinite(saved) && saved >= 0 ? Math.floor(saved) : 0
}

function loadSnoozed(checkEpoch: number): Record<string, SnoozeEntry> {
  const raw = readJson<unknown>(SNOOZED_KEY, {})
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const cleaned: Record<string, SnoozeEntry> = {}
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue
    const entry = value as Partial<SnoozeEntry>
    if (entry.mode !== '1h' && entry.mode !== 'tomorrow' && entry.mode !== 'next-check') continue
    if (typeof entry.snoozedAt !== 'number') continue
    cleaned[id] = {
      mode: entry.mode,
      snoozedAt: entry.snoozedAt,
      dueAt: typeof entry.dueAt === 'number' ? entry.dueAt : null,
      checkEpoch: typeof entry.checkEpoch === 'number' ? entry.checkEpoch : 0,
    }
  }
  return pruneSnoozed(cleaned, Date.now(), checkEpoch).next
}

function loadHandled(): HandledEntry[] {
  const raw = readJson<unknown>(HANDLED_KEY, [])
  if (!Array.isArray(raw)) return []
  const valid: HandledEntry[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const entry = item as Partial<HandledEntry>
    if (
      typeof entry.id !== 'string' ||
      typeof entry.thingKey !== 'string' ||
      typeof entry.name !== 'string' ||
      typeof entry.kind !== 'string' ||
      typeof entry.category !== 'string' ||
      typeof entry.handledAt !== 'number'
    ) {
      continue
    }
    valid.push({
      id: entry.id,
      thingKey: entry.thingKey,
      name: entry.name,
      kind: entry.kind,
      category: entry.category,
      hostCount: typeof entry.hostCount === 'number' ? entry.hostCount : 1,
      hostName: typeof entry.hostName === 'string' ? entry.hostName : null,
      handledAt: entry.handledAt,
    })
  }
  return pruneHandled(valid, Date.now())
}

function loadToastedAt(): Record<string, number> {
  const raw = readJson<unknown>(TOASTED_KEY, {})
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const cleaned: Record<string, number> = {}
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      cleaned[id] = value
    }
  }
  return pruneToastedAt(cleaned, Date.now())
}

function sameTimestampMap(
  a: Readonly<Record<string, number>>,
  b: Readonly<Record<string, number>>,
): boolean {
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (a[key] !== b[key]) return false
  }
  return true
}

export interface MarketInboxState {
  open: boolean
  mode: InboxGroupMode
  rememberedMode: InboxGroupMode
  category: InboxCategoryFilter
  /** `undefined` means all computers; `null` means this computer; string means a remote host id. */
  onlyHostId: string | null | undefined
  focusId: string | null
  focusSeq: number
  source: InboxOpenSource | null
  /** Items tagged "Just now" (arrived while inbox was open or jumped to from a toast). */
  justNowIds: Record<string, true>
  /** Items briefly fading out after resolution while the inbox is open. */
  fadingThings: Record<string, InboxThing>
  /** Persisted snoozes keyed by stable issue id. */
  snoozed: Record<string, SnoozeEntry>
  /** Persisted resolved items over the last 7 days. */
  handled: HandledEntry[]
  /** Persisted toast timestamps keyed by stable issue id (24-hour dedupe). */
  toastedAt: Record<string, number>
  /** Monotonic counter bumped after update checks to wake `next-check` snoozes. */
  checkEpoch: number
  /** In-memory toast suppression timestamps (woke from snooze or arrived while inbox was open). */
  toastSuppressedAt: Record<string, number>
  /** Drives the 2-second pulse ring around the head button count when the count goes up. */
  pulsing: boolean
  pulseSeq: number

  setMode: (mode: InboxGroupMode) => void
  setCategory: (category: InboxCategoryFilter) => void
  setOnlyHostId: (hostId: string | null | undefined) => void
  clearFocus: () => void
  snoozeItem: (issueId: string, mode: SnoozeMode, now?: number) => void
  unsnoozeItem: (issueId: string, now?: number) => void
  pruneExpiredSnoozes: (now?: number) => string[]
  bumpCheckEpoch: (now?: number) => void
  markToasted: (issueId: string, now?: number) => void
  suppressToastIds: (ids: readonly string[], now?: number) => void
  pruneToastSuppressions: (now?: number, activeIds?: ReadonlySet<string>) => void
  markJustNow: (ids: readonly string[]) => void
  recordResolved: (
    things: readonly InboxThing[],
    options?: { fadeWhileOpen?: boolean; now?: number },
  ) => void
  clearFading: (issueId: string) => void
  triggerPulse: () => void
}

const initialCheckEpoch = loadCheckEpoch()
const initialMode = loadMode()

let pulseTimer: ReturnType<typeof setTimeout> | null = null
const fadingTimers = new Map<string, ReturnType<typeof setTimeout>>()

export const useMarketInboxStore = create<MarketInboxState>()((set, get) => ({
  open: false,
  mode: initialMode,
  rememberedMode: initialMode,
  category: 'all',
  onlyHostId: undefined,
  focusId: null,
  focusSeq: 0,
  source: null,
  justNowIds: {},
  fadingThings: {},
  snoozed: loadSnoozed(initialCheckEpoch),
  handled: loadHandled(),
  toastedAt: loadToastedAt(),
  checkEpoch: initialCheckEpoch,
  toastSuppressedAt: {},
  pulsing: false,
  pulseSeq: 0,

  setMode: (mode) => {
    writeJson(MODE_KEY, mode)
    set({ mode, rememberedMode: mode, source: null })
  },

  setCategory: (category) => set({ category }),

  setOnlyHostId: (hostId) =>
    set((state) => ({
      onlyHostId: hostId,
      ...(hostId === undefined && state.source === 'host-link' ? { source: null } : {}),
    })),

  clearFocus: () => set({ focusId: null }),

  snoozeItem: (issueId, mode, now = Date.now()) => {
    const { checkEpoch, snoozed } = get()
    const entry = computeSnoozeEntry(mode, now, checkEpoch)
    const next = { ...snoozed, [issueId]: entry }
    writeJson(SNOOZED_KEY, next)
    set((state) => {
      const nextJustNow = { ...state.justNowIds }
      delete nextJustNow[issueId]
      const nextSuppressed = clearToastSuppressions(state.toastSuppressedAt, [issueId], now)
      return {
        snoozed: next,
        justNowIds: nextJustNow,
        ...(sameTimestampMap(state.toastSuppressedAt, nextSuppressed)
          ? {}
          : { toastSuppressedAt: nextSuppressed }),
      }
    })
  },

  unsnoozeItem: (issueId, now = Date.now()) => {
    const { snoozed } = get()
    if (!(issueId in snoozed)) return
    const next = { ...snoozed }
    delete next[issueId]
    writeJson(SNOOZED_KEY, next)
    set((state) => ({
      snoozed: next,
      toastSuppressedAt: recordToastSuppressions(state.toastSuppressedAt, [issueId], now),
    }))
  },

  pruneExpiredSnoozes: (now = Date.now()) => {
    const { snoozed, checkEpoch } = get()
    const { next, expiredIds } = pruneSnoozed(snoozed, now, checkEpoch)
    if (expiredIds.length === 0) return []
    writeJson(SNOOZED_KEY, next)
    set((state) => ({
      snoozed: next,
      toastSuppressedAt: recordToastSuppressions(state.toastSuppressedAt, expiredIds, now),
    }))
    return expiredIds
  },

  bumpCheckEpoch: (now = Date.now()) => {
    const nextEpoch = get().checkEpoch + 1
    writeJson(CHECK_EPOCH_KEY, nextEpoch)
    const { next, expiredIds } = pruneSnoozed(get().snoozed, now, nextEpoch)
    if (expiredIds.length > 0) writeJson(SNOOZED_KEY, next)
    set((state) => {
      const nextSuppressed = recordToastSuppressions(state.toastSuppressedAt, expiredIds, now)
      return {
        checkEpoch: nextEpoch,
        snoozed: next,
        ...(sameTimestampMap(state.toastSuppressedAt, nextSuppressed)
          ? {}
          : { toastSuppressedAt: nextSuppressed }),
      }
    })
  },

  markToasted: (issueId, now = Date.now()) => {
    const nextToasted = pruneToastedAt({ ...get().toastedAt, [issueId]: now }, now)
    writeJson(TOASTED_KEY, nextToasted)
    set((state) => {
      const nextSuppressed = clearToastSuppressions(state.toastSuppressedAt, [issueId], now)
      return {
        toastedAt: nextToasted,
        ...(sameTimestampMap(state.toastSuppressedAt, nextSuppressed)
          ? {}
          : { toastSuppressedAt: nextSuppressed }),
      }
    })
  },

  suppressToastIds: (ids, now = Date.now()) => {
    if (ids.length === 0) return
    set((state) => ({
      toastSuppressedAt: recordToastSuppressions(state.toastSuppressedAt, ids, now),
    }))
  },

  pruneToastSuppressions: (now = Date.now(), activeIds) => {
    set((state) => {
      if (Object.keys(state.toastSuppressedAt).length === 0) return state
      const next = pruneToastSuppressions(state.toastSuppressedAt, now, activeIds)
      return sameTimestampMap(state.toastSuppressedAt, next) ? state : { toastSuppressedAt: next }
    })
  },

  markJustNow: (ids) => {
    if (ids.length === 0) return
    set((state) => {
      const next = { ...state.justNowIds }
      for (const id of ids) next[id] = true
      return { justNowIds: next }
    })
  },

  recordResolved: (things, options) => {
    if (things.length === 0) return
    const now = options?.now ?? Date.now()
    const resolvedIds = things.map((thing) => thing.id)
    let nextHandled = get().handled
    const nextSnoozed = { ...get().snoozed }
    let snoozedChanged = false
    for (const thing of things) {
      nextHandled = recordHandled(
        nextHandled,
        {
          id: thing.id,
          thingKey: thing.thingKey,
          name: thing.name,
          kind: thing.kind,
          category: thing.category,
          hostCount: thing.occurrences.length,
          hostName:
            thing.occurrences.length === 1 ? (thing.occurrences[0]?.hostName ?? null) : null,
          handledAt: now,
        },
        now,
      )
      if (thing.id in nextSnoozed) {
        delete nextSnoozed[thing.id]
        snoozedChanged = true
      }
    }
    writeJson(HANDLED_KEY, nextHandled)
    if (snoozedChanged) writeJson(SNOOZED_KEY, nextSnoozed)

    const shouldFade = Boolean(options?.fadeWhileOpen && get().open && !prefersReducedMotion())
    set((state) => {
      const nextFading = shouldFade ? { ...state.fadingThings } : state.fadingThings
      const nextJustNow = { ...state.justNowIds }
      const nextSuppressed = clearToastSuppressions(state.toastSuppressedAt, resolvedIds, now)
      for (const thing of things) {
        delete nextJustNow[thing.id]
        if (shouldFade) {
          nextFading[thing.id] = thing
          const prevTimer = fadingTimers.get(thing.id)
          if (prevTimer) clearTimeout(prevTimer)
          fadingTimers.set(
            thing.id,
            setTimeout(() => {
              fadingTimers.delete(thing.id)
              get().clearFading(thing.id)
            }, 320),
          )
        }
      }
      return {
        handled: nextHandled,
        ...(snoozedChanged ? { snoozed: nextSnoozed } : {}),
        justNowIds: nextJustNow,
        ...(sameTimestampMap(state.toastSuppressedAt, nextSuppressed)
          ? {}
          : { toastSuppressedAt: nextSuppressed }),
        ...(shouldFade ? { fadingThings: nextFading } : {}),
      }
    })
  },

  clearFading: (issueId) =>
    set((state) => {
      if (!(issueId in state.fadingThings)) return state
      const next = { ...state.fadingThings }
      delete next[issueId]
      return { fadingThings: next }
    }),

  triggerPulse: () => {
    if (prefersReducedMotion()) return
    if (pulseTimer) clearTimeout(pulseTimer)
    set((state) => ({ pulsing: true, pulseSeq: state.pulseSeq + 1 }))
    pulseTimer = setTimeout(() => {
      pulseTimer = null
      set({ pulsing: false })
    }, 2000)
  },
}))

/**
 * Single public entrypoint to open the Marketplace Needs you inbox from the page-head button,
 * bottom toast ("Go to it"), Installed subtitle link ("N need you"), or rail count badge.
 */
export function openMarketInbox(options: OpenMarketInboxOptions = {}): void {
  const { navigate = true, focus, hostId, mode, fromToast = false, source } = options

  if (navigate) {
    const main = useViewStore.getState().main
    // Clear any active rail search so Installed is visible behind the inbox.
    if (LOCAL_SCOPE.useMarketplaceStore.getState().query) {
      LOCAL_SCOPE.useMarketplaceStore.setState({ query: '' })
    }
    if (main.kind === 'marketplace' && main.hostId) {
      const pinned = cachedHostScopeOf(main.hostId)
      if (pinned?.useMarketplaceStore.getState().query) {
        pinned.useMarketplaceStore.setState({ query: '' })
      }
    }
    if (main.kind !== 'marketplace') {
      openMarketplace({ tab: 'installed', subtab: 'overview' })
    } else if (main.item || main.tab !== 'installed') {
      setMarketplaceTab('installed', 'overview')
    }
  }

  useMarketInboxStore.setState((state) => {
    const nextMode: InboxGroupMode = focus
      ? 'thing'
      : hostId !== undefined
        ? 'computer'
        : (mode ?? state.rememberedMode)

    const nextJustNow =
      focus && fromToast ? { ...state.justNowIds, [focus]: true as const } : state.justNowIds

    return {
      open: true,
      mode: nextMode,
      category: focus || hostId !== undefined ? 'all' : state.category,
      onlyHostId: focus ? undefined : hostId,
      focusId: focus ?? null,
      focusSeq: focus ? state.focusSeq + 1 : state.focusSeq,
      source: source ?? (fromToast ? 'toast' : hostId !== undefined ? 'host-link' : null),
      justNowIds: nextJustNow,
    }
  })
}

/** Closes the Needs you inbox panel and clears transient highlight markers. */
export function closeMarketInbox(): void {
  useMarketInboxStore.setState({
    open: false,
    focusId: null,
    justNowIds: {},
    fadingThings: {},
    source: null,
  })
}

/** Toggles the Needs you inbox from the page-head button. */
export function toggleMarketInbox(): void {
  if (useMarketInboxStore.getState().open) {
    closeMarketInbox()
  } else {
    openMarketInbox({ navigate: false, source: 'button' })
  }
}

/** Wakes any items snoozed with "At the next check" once an update check runs. */
export function notifyMarketUpdateCheckCompleted(): void {
  useMarketInboxStore.getState().bumpCheckEpoch()
}
