// The side chat windows: for each session whether its window is open and which side chat it shows,
// and where the window stands. The side chats are sessions, so the sessions store keeps them.

import { create } from 'zustand'
import type { SessionSummary } from '@shared/agent-host'
import type { SideSessions, SideWay } from '@shared/side-sessions'
import { isSummaryBotWorkReadOnly } from './bots'
import { useSessionsStore } from './sessions'

/** How a new side chat of a session would answer; `old` when its host knows no side chats yet. */
export interface SideSetup extends Pick<SideSessions, 'readOnly' | 'rereads'> {
  way: SideWay | 'old'
}

export interface SideWindow {
  open: boolean
  /** The side chat it shows; null before there is one. */
  shown: string | null
  /** True while opening a fresh side chat so any prior `shown` session stays unmounted. */
  openingFresh: boolean
  setup: SideSetup | null
  /** Why no side chat could be opened. */
  error: string | null
  /** The side chat whose summary is being written. */
  digesting: string | null
}

/** Where the window stands: how far from the bottom right corner, and its size. */
export interface SidePlace {
  right: number
  bottom: number
  width: number
  /** Null while it is as high as what it holds. */
  height: number | null
}

/** Its margins, which it also keeps when it is moved and the area around it gets smaller. */
export const SIDE_EDGE = 14
export const SIDE_MARGIN = 8
export const SIDE_MIN = { width: 320, height: 240 }
/** As high as it gets while its height follows what it holds. */
export const SIDE_MAX_HEIGHT = 540

export const SIDE_HOME: SidePlace = {
  right: SIDE_EDGE,
  bottom: SIDE_EDGE,
  width: 420,
  height: null,
}

const CLOSED: SideWindow = {
  open: false,
  shown: null,
  openingFresh: false,
  setup: null,
  error: null,
  digesting: null,
}

interface SidesStore {
  bySession: Record<string, SideWindow>
  place: SidePlace
  /** The side chat the keyboard is in, whose keys and events the session around it leaves alone. */
  active: string | null
  /** A side chat whose composer sends what it holds, or takes the focus, once it is there. */
  arriving: { id: string; send: boolean } | null
  /** Deleted, but still to be brought back for a moment, which nothing shows. */
  leaving: readonly string[]
}

export const useSidesStore = create<SidesStore>()(() => ({
  bySession: {},
  place: readPlace(),
  active: null,
  arriving: null,
  leaving: [],
}))

export const sideWindowOf = (sessionId: string): SideWindow =>
  useSidesStore.getState().bySession[sessionId] ?? CLOSED

export function useSideWindow<T>(sessionId: string, read: (window: SideWindow) => T): T {
  return useSidesStore((s) => read(s.bySession[sessionId] ?? CLOSED))
}

export function setSideWindow(sessionId: string, changes: Partial<SideWindow>): void {
  useSidesStore.setState((s) => ({
    bySession: {
      ...s.bySession,
      [sessionId]: { ...(s.bySession[sessionId] ?? CLOSED), ...changes },
    },
  }))
}

/** Lets go of what it holds for a session that is archived or gone. */
export function clearSideWindow(sessionId: string): void {
  if (!(sessionId in useSidesStore.getState().bySession)) return
  useSidesStore.setState((s) => {
    const bySession = { ...s.bySession }
    delete bySession[sessionId]
    return { bySession }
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

/** The side chats of these sessions that show, which their hosts count as seen. */
export function shownSides(sessionIds: readonly string[]): string[] {
  const { byId } = useSessionsStore.getState()
  return sessionIds.flatMap((id) => {
    const { open, shown, openingFresh } = sideWindowOf(id)
    return open && !openingFresh && shown !== null && byId[shown]?.side ? [shown] : []
  })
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

/** What the side chats of a session have for the user while its window is closed. */
export type SideNews = 'needs' | 'running' | 'news' | null

export function sideNews(sides: readonly SessionSummary[]): SideNews {
  if (sides.some((side) => side.status === 'awaiting_permission')) return 'needs'
  if (sides.some((side) => side.status === 'running' || side.status === 'starting')) {
    return 'running'
  }
  return sides.some((side) => side.attention === 'unread') ? 'news' : null
}

// The place, which this computer remembers.

const PLACE_KEY = 'kettu.side-window.v1'

// Questions not sent from the side panel's side chat, with their images, which nothing reads now.
const OLD_DRAFT = 'side-draft:'

const isLength = (value: unknown, least: number): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= least

function readPlace(): SidePlace {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(OLD_DRAFT)) localStorage.removeItem(key)
    }
    const saved = JSON.parse(localStorage.getItem(PLACE_KEY) ?? 'null') as Partial<SidePlace> | null
    if (
      saved &&
      isLength(saved.right, 0) &&
      isLength(saved.bottom, 0) &&
      isLength(saved.width, SIDE_MIN.width) &&
      (saved.height === null || isLength(saved.height, SIDE_MIN.height))
    ) {
      const { right, bottom, width, height } = saved
      return { right, bottom, width, height }
    }
  } catch {
    // Without storage it stands where it does at first.
  }
  return SIDE_HOME
}

export function setSidePlace(place: SidePlace): void {
  useSidesStore.setState({ place })
  try {
    localStorage.setItem(PLACE_KEY, JSON.stringify(place))
  } catch {
    // It keeps the place until the window reloads.
  }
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
    Math.max(SIDE_MARGIN, Math.min(value, end - SIDE_MARGIN))
  return {
    width,
    height,
    right: between(place.right, area.width - width),
    bottom: between(place.bottom, area.height - tall),
  }
}
