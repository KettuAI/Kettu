import { create } from 'zustand'
import { isOutOfReach } from '@renderer/lib/covered'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useViewStore } from '@renderer/stores/view'
import { sessionContainerKeys } from './reveal-session'

// What stands for a Bot's work session in front while the sidebar does not show the session itself:
// the folded row that holds it, or else its Bot's row.

interface OpenWorkMark {
  /** The folded folder or project group that holds the session. */
  groupKey: string | null
  /** The Bot of a session that is in no folded folder or project group either. */
  botId: string | null
}

const NO_MARK: OpenWorkMark = { groupKey: null, botId: null }

export const useOpenWorkMark = create<OpenWorkMark>()(() => NO_MARK)

/** The Bot's work session in front, or null. */
export function shownWork(): { sessionId: string; botId: string } | null {
  const { settings, main } = useViewStore.getState()
  if (settings.open || main.kind !== 'session') return null
  const summary = useSessionsStore.getState().byId[main.sessionId]
  if (summary?.origin !== 'bot_work' || !summary.bot) return null
  return { sessionId: summary.id, botId: summary.bot.botId }
}

const inSight = (row: Element): boolean => !isOutOfReach(row)

/** The rows that mark themselves; a folder, a group and a Bot's row only stand for a session. */
const OWN_ROW = '[aria-current="page"]:not([data-sidebar-group], [data-bot-row])'

function resolveMark(list: HTMLElement): OpenWorkMark {
  const work = shownWork()
  if (!work || Array.from(list.querySelectorAll(OWN_ROW)).some(inSight)) return NO_MARK
  for (const key of sessionContainerKeys(work.sessionId)) {
    // A computer's heading is a title, not a row.
    const head = list.querySelector(
      `[data-sidebar-group="${CSS.escape(key)}"][aria-expanded="false"]:not(.ui-as-side__label)`,
    )
    if (head && inSight(head)) return { groupKey: key, botId: null }
  }
  return { groupKey: null, botId: work.botId }
}

/** Marks what stands for the work session in front, from the rows `list` shows now. */
export function syncOpenWorkMark(list: HTMLElement): void {
  const next = resolveMark(list)
  const last = useOpenWorkMark.getState()
  if (next.groupKey !== last.groupKey || next.botId !== last.botId) useOpenWorkMark.setState(next)
}

/** Runs `sync` once the list has drawn another view, or another state of the session in front. */
export function watchShownWork(sync: () => void): () => void {
  let frame = 0
  const later = () => {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(sync)
  }
  const stops = [
    useViewStore.subscribe((s, last) => {
      if (s.main !== last.main || s.settings.open !== last.settings.open) later()
    }),
    useSessionsStore.subscribe((s, last) => {
      const { main } = useViewStore.getState()
      if (main.kind === 'session' && s.byId[main.sessionId] !== last.byId[main.sessionId]) later()
    }),
  ]
  return () => {
    cancelAnimationFrame(frame)
    for (const stop of stops) stop()
  }
}
