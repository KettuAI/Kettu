import {
  Activity,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react'
import { SessionView } from '@renderer/features/session/session-view'
import { onTextLayoutChange } from '@renderer/features/session/thread-item-height'
import { hasVisibleOverlay } from '@renderer/lib/overlay-layers'
import { isAway, otherHosts, useHostsStore } from '@renderer/stores/hosts'
import { isSessionInArchivedProject, useProjectsStore } from '@renderer/stores/projects'
import { inOwnWindow, useSessionWindows } from '@renderer/stores/session-windows'
import { hostOfSession, sessionArchived, useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { ONLINE_HOSTS, THIS_COMPUTER, useViewStore } from '@renderer/stores/view'
import { useWebHostStore } from '@renderer/stores/web-host'
import {
  dropViews,
  isHostExcludedByFilter,
  NO_VIEWS,
  pruneKeptStarts,
  showView,
} from './kept-views'
import { allPanes } from './layout'
import { PaneContext, usePane, VisitContext, type PaneContextValue } from './pane-context'

/**
 * A pane's session, with the ones it showed last kept drawn behind it, so going back to one shows
 * it at once instead of building its whole thread again.
 *
 * A kept session is at rest: `Activity` takes its effects down as closing it would, so it hears no
 * keys, takes no focus, follows no store and marks nothing as read, and puts them back up when the
 * session shows again.
 */
export function KeptSessions({
  paneId,
  sessionId,
  keep,
}: {
  paneId: string
  /** The session to show; null while the pane shows something else. */
  sessionId: string | null
  /** How many sessions stay besides the one shown. */
  keep: number
}) {
  const [state, setState] = useState(() => showView(NO_VIEWS, sessionId, keep))
  let kept = state
  if (kept.shown !== sessionId || kept.views.length > keep + 1) {
    kept = showView(kept, sessionId, keep)
    setState(kept)
  }

  const latest = useRef(kept)
  // The first entry each session at rest had loaded when it was left.
  const starts = useRef(new Map<string, string | undefined>())
  useLayoutEffect(() => {
    latest.current = kept
    pruneKeptStarts(starts.current, kept.views)
  }, [kept])
  const leave = useCallback((left: string, element: HTMLElement) => {
    starts.current.set(left, firstEntry(left))
    if (isBusy(element)) setState((now) => dropViews(now, (id) => id === left))
  }, [])
  useEffect(() => {
    // Asked first, since the stores change with every word that streams.
    const drop = (gone: (id: string) => boolean): void => {
      if (dropViews(latest.current, gone) !== latest.current) {
        setState((now) => dropViews(now, gone))
      }
    }
    const dropInactiveSessions = () => {
      const { byId } = useSessionsStore.getState()
      const { projects } = useProjectsStore.getState()
      drop((id) => {
        const summary = byId[id]
        if (!summary || inOwnWindow(id)) return true
        return sessionArchived(byId, id) || isSessionInArchivedProject(summary, projects)
      })
    }
    const dropUnavailableHostSessions = () => {
      const hostsState = useHostsStore.getState()
      if (!hostsState.status) return
      const activeIds = new Set(
        otherHosts(hostsState)
          .filter((item) => !isAway(item.connection))
          .map((item) => item.id),
      )
      const { byId } = useSessionsStore.getState()
      drop((id) => {
        const summary = byId[id]
        const hostId = summary ? hostOfSession(summary) : null
        return hostId !== null && !activeIds.has(hostId)
      })
    }
    let lastWebHostId = useWebHostStore.getState().host?.id ?? null
    const stops = [
      // Its thread was let go or cut to its latest pages, so the place it was read at is gone.
      useThreadsStore.subscribe(() => drop((id) => starts.current.get(id) !== firstEntry(id))),
      // Deleted or archived sessions must release their offscreen DOM immediately.
      useSessionsStore.subscribe(dropInactiveSessions),
      useProjectsStore.subscribe(dropInactiveSessions),
      // One that moved to a window of its own is drawn there alone.
      useSessionWindows.subscribe(dropInactiveSessions),
      // Remote hosts going away/removed or switching connected web host evicts hidden slots.
      useHostsStore.subscribe(dropUnavailableHostSessions),
      useWebHostStore.subscribe(({ host }) => {
        const nextId = host?.id ?? null
        if (nextId === lastWebHostId) return
        lastWebHostId = nextId
        drop(() => true)
      }),
      // Evict sessions drawn in another pane or excluded after switching host filter.
      useViewStore.subscribe((viewState, previous) => {
        if (viewState.layout !== previous.layout) {
          const others = allPanes(viewState.layout).filter((pane) => pane.id !== paneId)
          drop((id) => others.some(({ view }) => view.kind === 'session' && view.sessionId === id))
        }
        if (viewState.hostFilter !== previous.hostFilter) {
          const { byId } = useSessionsStore.getState()
          drop((id) => {
            const summary = byId[id]
            const hostId = summary ? hostOfSession(summary) : null
            return isHostExcludedByFilter(hostId, viewState.hostFilter, THIS_COMPUTER, ONLINE_HOSTS)
          })
        }
      }),
      // The heights its thread measured hold no more.
      onTextLayoutChange(() => drop(() => true)),
    ]
    return () => {
      for (const stop of stops) stop()
    }
  }, [paneId])

  return kept.views.map((view) => (
    <KeptSession
      key={view.key}
      sessionId={view.sessionId}
      shown={view.sessionId === sessionId}
      onLeave={leave}
    />
  ))
}

const firstEntry = (sessionId: string): string | undefined =>
  useThreadsStore.getState().replicas[sessionId]?.state?.order[0]

/** What closing a session ends: a page in a frame, an open menu or dialog, something playing. */
const BUSY = 'iframe, webview, [data-popup-open], [aria-haspopup][aria-expanded="true"]'
/** Search is no part of a session, and often what opens another. */
const DIALOG =
  ':is([role=dialog]:not([data-settings-dialog]), [role=alertdialog]):not([data-kettu-region="search"], [data-kettu-region="search"] *)'

function isBusy(element: HTMLElement): boolean {
  if (element.querySelector(BUSY) || hasVisibleOverlay(DIALOG)) return true
  return [...element.querySelectorAll<HTMLMediaElement>('video, audio')].some((el) => !el.paused)
}

const KeptSession = memo(function KeptSession({
  sessionId,
  shown,
  onLeave,
}: {
  sessionId: string
  shown: boolean
  onLeave: (sessionId: string, element: HTMLElement) => void
}) {
  const pane = useHeldPane(shown)
  const visit = useVisits(shown)
  // Kept as the session is hidden, when React has let go of the ref before the cleanup that reads it.
  const box = useRef<HTMLDivElement | null>(null)
  const attach = useCallback((element: HTMLDivElement | null) => {
    if (element) box.current = element
  }, [])
  const view = useMemo(() => <SessionView sessionId={sessionId} />, [sessionId])
  return (
    <Activity mode={shown ? 'visible' : 'hidden'}>
      <div
        ref={attach}
        data-kept-slot={shown ? 'active' : 'hidden'}
        inert={!shown || undefined}
        className="h-full min-h-0"
      >
        <VisitContext value={shown ? visit : null}>
          <PaneContext value={pane}>{view}</PaneContext>
        </VisitContext>
        {/* Placed after `{view}` so its `getAnimations` read runs once after child layout effects
            finish mutating DOM instead of forcing a premature full-subtree style recalc. */}
        <Settle visit={visit} box={box} />
        <Leave sessionId={sessionId} box={box} onLeave={onLeave} />
      </div>
    </Activity>
  )
})

/**
 * Before the session's own effects: hidden, it had no boxes, so every animation in it starts again
 * as it shows. Those that end, such as each entry's entrance, are over already.
 */
function Settle({ visit, box }: { visit: number; box: RefObject<HTMLElement | null> }) {
  useLayoutEffect(() => {
    if (visit === 0) return
    for (const animation of box.current?.getAnimations({ subtree: true }) ?? []) {
      if (animation.effect?.getComputedTiming().endTime !== Infinity) animation.finish()
    }
  }, [visit, box])
  return null
}

/** Before the session is hidden, while it can still be measured. */
function Leave({
  sessionId,
  box,
  onLeave,
}: {
  sessionId: string
  box: RefObject<HTMLElement | null>
  onLeave: (sessionId: string, element: HTMLElement) => void
}) {
  useLayoutEffect(
    () => () => {
      if (box.current) onLeave(sessionId, box.current)
    },
    [sessionId, box, onLeave],
  )
  return null
}

/** Counts up each time the session shows again. */
function useVisits(shown: boolean): number {
  const [state, setState] = useState({ shown, visit: 0 })
  if (state.shown === shown) return state.visit
  const visit = shown ? state.visit + 1 : state.visit
  setState({ shown, visit })
  return visit
}

/** The pane a session shows in, as it last was for one at rest, whose pane shows another. */
function useHeldPane(shown: boolean): PaneContextValue | null {
  const pane = usePane()
  const [held, setHeld] = useState(pane)
  if (shown && held !== pane && !samePane(held, pane)) {
    setHeld(pane)
    return pane
  }
  return held
}

function samePane(a: PaneContextValue | null, b: PaneContextValue | null): boolean {
  if (!a || !b) return a === b
  return (
    a.paneId === b.paneId &&
    a.focused === b.focused &&
    a.cornered === b.cornered &&
    a.split === b.split &&
    a.view.kind === 'session' &&
    b.view.kind === 'session' &&
    a.view.sessionId === b.view.sessionId &&
    a.view.projectPath === b.view.projectPath
  )
}
