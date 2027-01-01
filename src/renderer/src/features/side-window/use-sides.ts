import { useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { useProjectsStore } from '@renderer/stores/projects'
import { sideChatsOf, useSessionsStore } from '@renderer/stores/sessions'
import {
  askedAmong,
  hasSideChats,
  panelSideIdsOf,
  sideNews,
  useSideNarrow,
  useSidesStore,
  useSideWindow,
  visibleSideIdsOf,
} from '@renderer/stores/sides'
import { useAwayTabs } from '@renderer/stores/tab-windows'
import { useViewStore } from '@renderer/stores/view'
import { loadSides, sideName } from './side-actions'

/** The side chats of a session that were asked something, the one asked last first. */
export function useAskedSides(sessionId: string): SessionSummary[] {
  const sides = useSessionsStore((s) => sideChatsOf(s.byId, sessionId))
  const leaving = useSidesStore((s) => s.leaving)
  return useMemo(() => askedAmong(sides, leaving), [sides, leaving])
}

/** Reads the side chats of a session on screen, and again once its host is back. */
export function useLoadedSides(sessionId: string, connected: boolean): void {
  useEffect(() => {
    // Asked for again as the window opens, which then says why it failed.
    if (connected) loadSides(sessionId).catch(() => {})
  }, [sessionId, connected])
}

/** The side chats' button in the header of a session; null for one that has none. */
export function useSideTool(sessionId: string | null) {
  const { t } = useTranslation('session')
  const has = useSessionsStore((s) => sessionId !== null && hasSideChats(s.byId[sessionId]))
  const sides = useAskedSides(sessionId ?? '')
  const floats = useSideWindow(sessionId ?? '', (window) => window.floats)
  const pendingCount = useSideWindow(sessionId ?? '', (window) => window.pending.length)
  const cannotAskOpen = useSideWindow(sessionId ?? '', (window) => window.cannotAskHome === 'float')
  const freeCount = useSideWindow(sessionId ?? '', (window) => Object.keys(window.free).length)
  const narrow = useSideNarrow()
  const projects = useProjectsStore((s) => s.projects)
  const viewState = useViewStore((s) => s)
  const panelSideIds = useMemo(
    () => (sessionId ? panelSideIdsOf(sessionId, viewState) : []),
    [sessionId, viewState],
  )
  const away = useAwayTabs('side')
  const visible = useMemo(() => {
    void narrow
    void floats
    return new Set(sessionId ? visibleSideIdsOf(sessionId, viewState, projects) : [])
  }, [sessionId, viewState, projects, floats, narrow])

  if (!has || !sessionId) return null

  const inWindow = sides.filter((one) => away.has(one.id))
  // What a side chat in a window of its own says shows there, unless it waits for the user.
  const unseenSides = sides.filter(
    (one) =>
      !visible.has(one.id) && (one.status === 'awaiting_permission' || !inWindow.includes(one)),
  )
  const news = sideNews(unseenSides)
  const rawFloatCount = floats.length + pendingCount
  const floatCount = narrow ? Math.min(1, rawFloatCount) : rawFloatCount
  const openFloat = rawFloatCount > 0 || cannotAskOpen
  const hasAny = openFloat || panelSideIds.length > 0 || sides.length > 0
  const said =
    news === 'needs'
      ? t('side.waiting')
      : news === 'running'
        ? t('side.replying')
        : news === 'news'
          ? t('side.answered', {
              name: sideName(unseenSides.find((one) => one.attention === 'unread')),
            })
          : null

  return {
    label: [t('side.title'), said].filter(Boolean).join(' \u00b7 '),
    open: openFloat,
    away: !openFloat && inWindow.length > 0,
    floatCount,
    hasAny,
    canTidy: floatCount > 1 || freeCount > 0,
    running: news === 'running',
    ...(news === 'needs' || news === 'news' ? { dot: news } : {}),
  }
}
