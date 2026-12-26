import { useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { sideChatsOf, useSessionsStore } from '@renderer/stores/sessions'
import {
  askedAmong,
  hasSideChats,
  sideNews,
  useSidesStore,
  useSideWindow,
} from '@renderer/stores/sides'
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
  const open = useSideWindow(sessionId ?? '', (window) => window.open)
  const news = open ? null : sideNews(sides)
  if (!has) return null
  const said =
    news === 'needs'
      ? t('side.waiting')
      : news === 'running'
        ? t('side.replying')
        : news === 'news'
          ? t('side.answered', { name: sideName(sides.find((one) => one.attention === 'unread')) })
          : null
  return {
    label: [t('side.title'), said].filter(Boolean).join(' \u00b7 '),
    open,
    running: news === 'running',
    ...(news === 'needs' || news === 'news' ? { dot: news } : {}),
  }
}
