// Client-side UI state for the Overview & Inbox page:
// - Remembers last chosen tab (`overview` default on first open, persisted in localStorage)
// - Kind filter, folded projects, expanded subsessions, selected item & workflow step
// - Multi-select batch mode
// - Local presence / away tracker using only existing browser focus/visibility signals

import { create } from 'zustand'
import { layoutStorage } from '@renderer/lib/storage'

export type OverviewTab = 'overview' | 'inbox'
export type OverviewFilterKind = 'all' | 'flow' | 'chat' | 'bot' | 'time'

const TAB_STORAGE_KEY = 'kettu:overview:tab'
const AWAY_DISMISSED_KEY = 'kettu:overview:away-dismissed'

/** Minimum time away (window blurred or hidden) before the "While you were away" card can appear (15 minutes, aligned with iOS). */
export const OVERVIEW_AWAY_THRESHOLD_MS = 15 * 60 * 1000

interface AwayDismissedState {
  watermark: number
  ids: string[]
}

function readStoredTab(): OverviewTab {
  try {
    const raw = layoutStorage.getItem(TAB_STORAGE_KEY)
    if (raw === 'inbox' || raw === 'overview') return raw
  } catch {
    // Ignore storage read errors in restricted sandboxes.
  }
  return 'overview'
}

function writeStoredTab(tab: OverviewTab): void {
  try {
    layoutStorage.setItem(TAB_STORAGE_KEY, tab)
  } catch {
    // Ignore storage write errors.
  }
}

function readDismissedAway(): AwayDismissedState {
  try {
    const raw = layoutStorage.getItem(AWAY_DISMISSED_KEY)
    if (!raw) return { watermark: 0, ids: [] }
    const parsed = JSON.parse(raw) as Partial<AwayDismissedState>
    const watermark =
      typeof parsed.watermark === 'number' && Number.isFinite(parsed.watermark)
        ? parsed.watermark
        : 0
    const ids = Array.isArray(parsed.ids)
      ? parsed.ids.filter((id): id is string => typeof id === 'string').slice(-200)
      : []
    return { watermark, ids }
  } catch {
    return { watermark: 0, ids: [] }
  }
}

function writeDismissedAway(state: AwayDismissedState): void {
  try {
    layoutStorage.setItem(
      AWAY_DISMISSED_KEY,
      JSON.stringify({
        watermark: state.watermark,
        ids: state.ids.slice(-200),
      }),
    )
  } catch {
    // Ignore storage write errors.
  }
}

interface OverviewUiState {
  tab: OverviewTab
  kind: OverviewFilterKind
  inboxProjectFilter: string | null
  foldedProjects: Record<string, boolean>
  expandedSubs: Record<string, boolean>
  idleExpanded: boolean
  selectedKey: string | null
  selectedStepId: string | null
  pickMode: boolean
  pickedKeys: string[]
  /** Timestamp when the user went away, set on return if away >= threshold; null when none/dismissed. */
  awaySince: number | null
  /** Timestamp when the user returned from being away. */
  returnedAt: number | null
  /** Last observed departure timestamp while window is hidden/blurred. */
  leftAt: number | null
  /** Permanently dismissed watermark & item keys so the same batch never reappears. */
  dismissedWatermark: number
  dismissedAwayIds: string[]
  setTab(tab: OverviewTab): void
  setKind(kind: OverviewFilterKind): void
  setInboxProjectFilter(projectKey: string | null): void
  toggleProject(projectKey: string): void
  toggleSubs(itemKey: string): void
  setIdleExpanded(expanded: boolean): void
  selectItem(key: string | null, stepId?: string | null): void
  selectStep(stepId: string | null): void
  enterPickMode(): void
  exitPickMode(): void
  togglePicked(key: string): void
  setPicked(keys: string[]): void
  noteWindowLeft(now?: number): void
  noteWindowReturned(now?: number, minAwayMs?: number): void
  dismissAwayBatch(itemIds: readonly string[], now?: number): void
  resetForTests(): void
}

const initialDismissed = readDismissedAway()

export const useOverviewUiStore = create<OverviewUiState>()((set, get) => ({
  tab: readStoredTab(),
  kind: 'all',
  inboxProjectFilter: null,
  foldedProjects: {},
  expandedSubs: {},
  idleExpanded: false,
  selectedKey: null,
  selectedStepId: null,
  pickMode: false,
  pickedKeys: [],
  awaySince: null,
  returnedAt: null,
  leftAt: null,
  dismissedWatermark: initialDismissed.watermark,
  dismissedAwayIds: initialDismissed.ids,

  setTab(tab) {
    writeStoredTab(tab)
    set({ tab, pickMode: false, pickedKeys: [] })
  },

  setKind(kind) {
    set({ kind })
  },

  setInboxProjectFilter(inboxProjectFilter) {
    set({ inboxProjectFilter })
  },

  toggleProject(projectKey) {
    set((s) => ({
      foldedProjects: { ...s.foldedProjects, [projectKey]: !s.foldedProjects[projectKey] },
    }))
  },

  toggleSubs(itemKey) {
    set((s) => ({
      expandedSubs: { ...s.expandedSubs, [itemKey]: !s.expandedSubs[itemKey] },
    }))
  },

  setIdleExpanded(idleExpanded) {
    set({ idleExpanded })
  },

  selectItem(key, stepId) {
    set((s) => {
      if (key === null) return { selectedKey: null, selectedStepId: null }
      const nextStep =
        stepId !== undefined ? stepId : s.selectedKey === key ? s.selectedStepId : null
      return { selectedKey: key, selectedStepId: nextStep }
    })
  },

  selectStep(stepId) {
    set({ selectedStepId: stepId })
  },

  enterPickMode() {
    set({ pickMode: true, pickedKeys: [], selectedKey: null, selectedStepId: null })
  },

  exitPickMode() {
    set({ pickMode: false, pickedKeys: [] })
  },

  togglePicked(key) {
    set((s) => {
      const exists = s.pickedKeys.includes(key)
      return {
        pickedKeys: exists ? s.pickedKeys.filter((k) => k !== key) : [...s.pickedKeys, key],
      }
    })
  },

  setPicked(keys) {
    set({ pickedKeys: [...new Set(keys)] })
  },

  noteWindowLeft(now = Date.now()) {
    const state = get()
    if (state.leftAt !== null) return
    set({ leftAt: now })
  },

  noteWindowReturned(now = Date.now(), minAwayMs = OVERVIEW_AWAY_THRESHOLD_MS) {
    const state = get()
    if (state.leftAt === null) return
    const elapsed = now - state.leftAt
    if (elapsed >= minAwayMs) {
      set({ awaySince: state.leftAt, returnedAt: now, leftAt: null })
    } else {
      set({ leftAt: null })
    }
  },

  dismissAwayBatch(itemIds, now = Date.now()) {
    const state = get()
    const mergedIds = [...new Set([...state.dismissedAwayIds, ...itemIds])].slice(-200)
    const watermark = Math.max(state.dismissedWatermark, now)
    writeDismissedAway({ watermark, ids: mergedIds })
    set({
      awaySince: null,
      returnedAt: null,
      dismissedWatermark: watermark,
      dismissedAwayIds: mergedIds,
    })
  },

  resetForTests() {
    set({
      tab: 'overview',
      kind: 'all',
      inboxProjectFilter: null,
      foldedProjects: {},
      expandedSubs: {},
      idleExpanded: false,
      selectedKey: null,
      selectedStepId: null,
      pickMode: false,
      pickedKeys: [],
      awaySince: null,
      returnedAt: null,
      leftAt: null,
      dismissedWatermark: 0,
      dismissedAwayIds: [],
    })
  },
}))
