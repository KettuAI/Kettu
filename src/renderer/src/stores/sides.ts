// The side chats of each session: open floating windows, their column/stack/free state,
// hidden-together floats, and the preferred home for new side chats. The side chats themselves
// are real sessions held in the sessions store.

import { useSyncExternalStore } from 'react'
import { create } from 'zustand'
import type { SessionSummary } from '@shared/agent-host'
import type { SideSessions, SideWay } from '@shared/side-sessions'
import { isSummaryBotWorkReadOnly } from './bots'
import { useProjectsStore } from './projects'
import { useSessionsStore } from './sessions'
import { shownDoc, shownPanel, useViewStore } from './view'

/** Where a new side chat opens by default. */
export type SideHome = 'float' | 'panel'

/** How a new side chat of a session would answer; `old` when its host knows no side chats yet. */
export interface SideSetup extends Pick<SideSessions, 'readOnly' | 'rereads'> {
  way: SideWay | 'old'
}

/** A pending float slot waiting on `sessions.sideOpen`, or showing why opening failed. */
export interface PendingFloat {
  token: string
  error: string | null
}

/** Where a manually moved or resized floating window stands inside the main area. */
export interface SidePlace {
  right: number
  bottom: number
  width: number
  /** Null while its height follows what it holds. */
  height: number | null
}

/** Floating windows hidden together by Mod+J / Hide all, with their layout kept for restore. */
export interface AwayFloats {
  floats: readonly string[]
  front: Readonly<Partial<Record<0 | 1, string>>>
  free: Readonly<Record<string, SidePlace>>
  zOrder: readonly string[]
}

export interface SessionSides {
  /** Open floating side chat ids, in the order they were opened. */
  floats: readonly string[]
  /** Pending new floats currently waiting on `sessions.sideOpen` or showing an error. */
  pending: readonly PendingFloat[]
  /** Asked floats hidden together by Mod+J / Hide all, restored verbatim on the next Mod+J. */
  away: AwayFloats | null
  /** Front float key per auto-layout column (0 = right column, 1 = left column). */
  front: Readonly<Partial<Record<0 | 1, string>>>
  /** Floats dragged or resized out of automatic layout, keyed by sideId or pending token. */
  free: Readonly<Record<string, SidePlace>>
  /** Stack order of floating windows, most recently focused/clicked last. */
  zOrder: readonly string[]
  setup: SideSetup | null
  /** Where the CannotAsk notice is shown for an agent without side chats, or null when closed. */
  cannotAskHome: SideHome | null
  /** Side chat ids whose summaries are currently being written. */
  digesting: readonly string[]
}

export const SIDE_MAX_FLOATS = 4
export const SIDE_WIDTH = 420
export const SIDE_EDGE = 14
export const SIDE_COL_GAP = 10
/** Minimum main area width (`14 + 420 + 10 + 420 + 14`) that fits two float columns side by side. */
export const SIDE_TWO_COL_WIDTH = 878
/** Peeking header height exposed above the front float for each stacked back float. */
export const SIDE_STACK_PEEK = 42
/** Horizontal inset per stacked layer on each side (`width = base - lv * 14`). */
export const SIDE_STACK_INSET = 7
export const SIDE_MARGIN = 8
export const SIDE_MIN = { width: 320, height: 240 }
/** Maximum auto-growing height of a floating side chat window. */
export const SIDE_MAX_HEIGHT = 540
/** Viewport width below which side chats fall back to a single full-screen view. */
export const SIDE_NARROW_WIDTH = 720
export const SIDE_NARROW_QUERY = `(max-width: ${SIDE_NARROW_WIDTH - 1}px)`

export const SIDE_HOME: SidePlace = {
  right: SIDE_EDGE,
  bottom: SIDE_EDGE,
  width: SIDE_WIDTH,
  height: null,
}

const EMPTY: SessionSides = {
  floats: [],
  pending: [],
  away: null,
  front: {},
  free: {},
  zOrder: [],
  setup: null,
  cannotAskHome: null,
  digesting: [],
}

interface SidesStore {
  bySession: Record<string, SessionSides>
  /** Default home for new side chats, remembered on this computer. */
  defaultHome: SideHome
  /** The side chat (or pending token) currently holding keyboard focus. */
  active: string | null
  /** A side chat whose composer sends what it holds, or takes focus, once mounted. */
  arriving: { id: string; send: boolean } | null
  /** Deleted, but still within the undo window, so hidden everywhere. */
  leaving: readonly string[]
}

const PLACE_KEY = 'kettu.side-window.v1'
// Legacy drafts from an older side panel build; drop if still present.
const OLD_DRAFT = 'side-draft:'

/** Reads the saved default home safely, tolerating legacy `{ right, bottom, width, height }` data. */
export function readSideDefaultHome(raw?: string | null): SideHome {
  try {
    if (raw === undefined) {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith(OLD_DRAFT)) localStorage.removeItem(key)
      }
      raw = localStorage.getItem(PLACE_KEY)
    }
    if (!raw) return 'float'
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const home = (parsed as { home?: unknown }).home
      if (home === 'float' || home === 'panel') return home
    }
  } catch {
    // Corrupt or unavailable storage falls back to floating windows.
  }
  return 'float'
}

export function setSideDefaultHome(home: SideHome): void {
  useSidesStore.setState({ defaultHome: home })
  try {
    localStorage.setItem(PLACE_KEY, JSON.stringify({ home }))
  } catch {
    // Keeps the preference in memory until reload.
  }
}

export const useSidesStore = create<SidesStore>()(() => ({
  bySession: {},
  defaultHome: readSideDefaultHome(),
  active: null,
  arriving: null,
  leaving: [],
}))

let pendingSeq = 0
export function randomPendingToken(): string {
  pendingSeq += 1
  return `pending:${pendingSeq}`
}

export const sideWindowOf = (sessionId: string): SessionSides =>
  useSidesStore.getState().bySession[sessionId] ?? EMPTY

export function useSideWindow<T>(sessionId: string, read: (window: SessionSides) => T): T {
  return useSidesStore((s) => read(s.bySession[sessionId] ?? EMPTY))
}

export function setSideWindow(sessionId: string, changes: Partial<SessionSides>): void {
  useSidesStore.setState((s) => ({
    bySession: {
      ...s.bySession,
      [sessionId]: { ...(s.bySession[sessionId] ?? EMPTY), ...changes },
    },
  }))
}

export function updateSideWindow(
  sessionId: string,
  updater: (current: SessionSides) => SessionSides,
): void {
  useSidesStore.setState((s) => {
    const current = s.bySession[sessionId] ?? EMPTY
    const next = updater(current)
    if (next === current) return s
    return {
      bySession: {
        ...s.bySession,
        [sessionId]: next,
      },
    }
  })
}

/** Lets go of what it holds for a session that is archived or gone. */
export function clearSideWindow(sessionId: string): void {
  const current = useSidesStore.getState()
  const existing = current.bySession[sessionId]
  if (!existing) return
  useSidesStore.setState((s) => {
    const bySession = { ...s.bySession }
    delete bySession[sessionId]
    const removed = new Set<string>([
      sessionId,
      ...existing.floats,
      ...existing.pending.map((p) => p.token),
    ])
    return {
      bySession,
      ...(s.active && removed.has(s.active) ? { active: null } : {}),
      ...(s.arriving && removed.has(s.arriving.id) ? { arriving: null } : {}),
    }
  })
}

/** Whether a session's page has side chats; a Bot's chat and a subagent have none. */
export function hasSideChats(summary: SessionSummary | undefined): boolean {
  return (
    summary !== undefined &&
    !summary.side &&
    !summary.archivedAt &&
    summary.origin !== 'subagent' &&
    summary.origin !== 'bot_main' &&
    !isSummaryBotWorkReadOnly(summary)
  )
}

/** Whether the viewport is narrower than 720 px (both desktop and web). */
export function isSideNarrow(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(SIDE_NARROW_QUERY).matches
    : false
}

function subscribeSideNarrow(onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {}
  const list = window.matchMedia(SIDE_NARROW_QUERY)
  list.addEventListener('change', onChange)
  return () => list.removeEventListener('change', onChange)
}

/** Reactive hook for `< 720 px` single full-screen side-chat mode. */
export function useSideNarrow(): boolean {
  return useSyncExternalStore(subscribeSideNarrow, isSideNarrow, () => false)
}

/** Topmost float id in `win`, used when narrow mode displays only one side chat at a time. */
export function topFloatId(win: SessionSides): string | null {
  for (let i = win.zOrder.length - 1; i >= 0; i--) {
    const key = win.zOrder[i]!
    if (win.floats.includes(key)) return key
  }
  return win.floats.at(-1) ?? null
}

/** Side chat ids currently open as tabs in `sessionId`'s side panel. */
export function panelSideIdsOf(sessionId: string, view = useViewStore.getState()): string[] {
  const docs = view.sideDocs[sessionId]
  if (!docs || docs.length === 0) return []
  const ids: string[] = []
  for (const tab of docs) {
    if (tab.kind === 'side') ids.push(tab.id)
  }
  return ids
}

/**
 * The side chat ids of `sessionId` that are currently visible on screen:
 * open floating windows (only the topmost one when `< 720 px`, and none when the side panel covers
 * the main area), plus the selected side chat tab when this session's side panel is open.
 */
export function visibleSideIdsOf(
  sessionId: string,
  view = useViewStore.getState(),
  projects = useProjectsStore.getState().projects,
): string[] {
  const { byId } = useSessionsStore.getState()
  const { leaving } = useSidesStore.getState()
  const win = sideWindowOf(sessionId)
  const out: string[] = []
  const activePanel = view.settings.open ? null : shownPanel(view, projects)
  const panelOpen = activePanel !== null && view.sidePane[activePanel] !== undefined
  const narrow = isSideNarrow()
  const floatsCovered = panelOpen && (view.sidePaneMaximized || narrow)
  if (!floatsCovered) {
    const floatList = narrow
      ? (() => {
          const top = topFloatId(win)
          return top ? [top] : []
        })()
      : win.floats
    for (const sideId of floatList) {
      if (!leaving.includes(sideId) && byId[sideId]?.side) out.push(sideId)
    }
  }
  if (activePanel === sessionId) {
    const doc = shownDoc(view, sessionId)
    if (
      doc?.kind === 'side' &&
      !leaving.includes(doc.id) &&
      byId[doc.id]?.side &&
      !out.includes(doc.id)
    ) {
      out.push(doc.id)
    }
  }
  return out
}

/** The side chats of these sessions that are visible now, which their hosts count as seen. */
export function shownSides(sessionIds: readonly string[]): string[] {
  const view = useViewStore.getState()
  const projects = useProjectsStore.getState().projects
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of sessionIds) {
    for (const sideId of visibleSideIdsOf(id, view, projects)) {
      if (!seen.has(sideId)) {
        seen.add(sideId)
        out.push(sideId)
      }
    }
  }
  return out
}

/** Whether something was asked in it, so that it has a name, a place in the list and a way back. */
export const sideAsked = (side: Pick<SessionSummary, 'side'>): boolean =>
  (side.side?.readAt ?? null) !== null

/** Of the side chats of a session those that were asked something, the one asked last first. */
export function askedAmong(
  sides: readonly SessionSummary[],
  leaving: readonly string[],
): SessionSummary[] {
  return sides
    .filter((side) => sideAsked(side) && !leaving.includes(side.id))
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

/** What the unseen side chats of a session have for the user. */
export type SideNews = 'needs' | 'running' | 'news' | null

export function sideNews(sides: readonly SessionSummary[]): SideNews {
  if (sides.some((side) => side.status === 'awaiting_permission')) return 'needs'
  if (sides.some((side) => side.status === 'running' || side.status === 'starting')) {
    return 'running'
  }
  return sides.some((side) => side.attention === 'unread') ? 'news' : null
}

/** The place as it fits an area of this size, whole and off its edges. */
export function placeWithin(
  place: SidePlace,
  area: { width: number; height: number },
  heightNow: number,
): SidePlace {
  const most = {
    width: Math.max(0, area.width - 2 * SIDE_MARGIN),
    height: Math.max(0, area.height - 2 * SIDE_MARGIN),
  }
  const width = Math.min(place.width, most.width)
  const height = place.height === null ? null : Math.min(place.height, most.height)
  const tall = Math.min(height ?? heightNow, most.height)
  const between = (value: number, end: number): number =>
    Math.max(SIDE_MARGIN, Math.min(value, Math.max(SIDE_MARGIN, end - SIDE_MARGIN)))
  return {
    width,
    height,
    right: between(place.right, area.width - width),
    bottom: between(place.bottom, area.height - tall),
  }
}
