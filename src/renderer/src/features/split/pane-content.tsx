import { memo, useContext, useState } from 'react'
import { NewSessionView } from '@renderer/features/session/new-session'
import { PendingSessionView } from '@renderer/features/session/pending-session'
import { ColumnScroller, HostAway, ThreadSkeleton } from '@renderer/features/session/session-states'
import { ClosePaneButton } from '@renderer/features/shell/header-tools'
import { BarGroup, BarRoom, TopBar } from '@renderer/features/shell/top-bar'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isWeb } from '@renderer/lib/platform'
import { isAway, useOtherHost } from '@renderer/stores/hosts'
import {
  pendingForPane,
  usePendingSession,
  type PendingSession,
} from '@renderer/stores/pending-sessions'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useViewStore } from '@renderer/stores/view'
import { KeptSessions } from './kept-sessions'
import { keptSessionCap } from './kept-views'
import { allPanes, findPane, type PaneView } from './layout'
import { newSessionFolder, newSessionProject } from './new-session-project'
import { SplitRestingContext, usePane } from './pane-context'

/** What a pane shows: a session, a session being created, or New session. */
export const PaneContent = memo(function PaneContent({
  paneId,
  view: passedView,
  panes: passedPanes,
  selected: passedSelected,
}: {
  paneId: string
  /** Optional deferred pane view supplied by SplitView so PaneContext and PaneContent stay in lockstep. */
  view?: PaneView
  /** Optional total pane count matching `view`. */
  panes?: number
  /** Optional deferred project path matching `view`. */
  selected?: string | null
}) {
  const storeView = useViewStore((s) =>
    passedView === undefined ? findPane(s.layout, paneId)?.view : undefined,
  )
  const storePanes = useViewStore((s) =>
    passedPanes === undefined ? allPanes(s.layout).length : 0,
  )
  const view = passedView ?? storeView
  const panes = passedPanes ?? storePanes
  const listed = useSessionsStore((s) => view?.kind === 'session' && !!s.byId[view.sessionId])
  const resting = useContext(SplitRestingContext)
  if (!view) return null
  const waitsFor = view.kind === 'session' && !listed ? hostOfPath(view.projectPath) : null
  return (
    <>
      <KeptSessions
        paneId={paneId}
        sessionId={view.kind === 'session' && waitsFor === null && !resting ? view.sessionId : null}
        keep={keptSessionCap({ isWeb, panes })}
      />
      {waitsFor !== null && !resting && <WaitingForHost hostId={waitsFor} />}
      {view.kind === 'new' && !resting && (
        <NewContent paneId={paneId} view={view} selected={passedSelected} />
      )}
    </>
  )
})

function NewContent({
  paneId,
  view,
  selected: passedSelected,
}: {
  paneId: string
  view: PaneView & { kind: 'new' }
  selected?: string | null
}) {
  const livePending = usePendingSession((s) => pendingForPane(s, paneId))
  const liveView = useViewStore((s) => findPane(s.layout, paneId)?.view)
  const storeSelected = useViewStore((s) =>
    passedSelected === undefined ? s.projectPath : undefined,
  )
  const selected = passedSelected === undefined ? storeSelected! : passedSelected
  const projects = useProjectsStore((s) => s.projects)

  // Keep showing the last PendingSessionView while a deferred layout update is leaving this New
  // session view (e.g. clicking another session or another New session target while starting),
  // preventing a single-frame flash of NewSessionView before MainArea commits the new layout.
  const [heldPending, setHeldPending] = useState<PendingSession | null>(livePending)
  const deferredLeaving = liveView !== view
  let pending = livePending
  if (livePending !== null) {
    if (heldPending !== livePending) setHeldPending(livePending)
  } else if (deferredLeaving && heldPending !== null) {
    pending = heldPending
  } else if (heldPending !== null) {
    setHeldPending(null)
  }

  if (pending) {
    return <PendingSessionView key={`${paneId}:pending:${pending.id}`} pending={pending} />
  }
  const project = newSessionProject(view, selected, projects)
  const folder = newSessionFolder(view, selected, project)
  return (
    <NewSessionView
      key={`${paneId}:new`}
      paneId={paneId}
      project={project}
      folder={folder}
      noProject={view.noProject}
      scratchFolder={view.scratchFolder ?? null}
      hostId={view.hostId ?? null}
      parentId={view.parentId ?? null}
      botId={view.botId ?? null}
    />
  )
}

/** A pane kept from the last run for a session its host has not listed since: it waits for it. */
function WaitingForHost({ hostId }: { hostId: string }) {
  const host = useOtherHost(hostId)
  return (
    <div className="ks-session flex h-full min-h-0 flex-col">
      <TopBar cornered={usePane()?.cornered}>
        <BarRoom />
        <BarGroup className="kp-bar-tools">
          <ClosePaneButton />
        </BarGroup>
      </TopBar>
      {host && isAway(host.connection) ? (
        <ColumnScroller className="flex items-center justify-center px-6 pb-16">
          <HostAway host={host} />
        </ColumnScroller>
      ) : (
        <ColumnScroller>
          <ThreadSkeleton />
        </ColumnScroller>
      )}
    </div>
  )
}
