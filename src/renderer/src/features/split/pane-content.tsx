import { memo } from 'react'
import { NewSessionView } from '@renderer/features/session/new-session'
import { PendingSessionView } from '@renderer/features/session/pending-session'
import { ColumnScroller, HostAway, ThreadSkeleton } from '@renderer/features/session/session-states'
import { ClosePaneButton } from '@renderer/features/shell/header-tools'
import { BarGroup, BarRoom, TopBar } from '@renderer/features/shell/top-bar'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isWeb } from '@renderer/lib/platform'
import { isAway, useOtherHost } from '@renderer/stores/hosts'
import { pendingForPane, usePendingSession } from '@renderer/stores/pending-sessions'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useViewStore } from '@renderer/stores/view'
import { KeptSessions } from './kept-sessions'
import { keptSessionCap } from './kept-views'
import { allPanes, findPane, type PaneView } from './layout'
import { newSessionFolder, newSessionProject } from './new-session-project'
import { usePane } from './pane-context'

/** What a pane shows: a session, a session being created, or New session. */
export const PaneContent = memo(function PaneContent({
  paneId,
  view: passedView,
  panes: passedPanes,
}: {
  paneId: string
  /** Optional deferred pane view supplied by SplitView so PaneContext and PaneContent stay in lockstep. */
  view?: PaneView
  /** Optional total pane count matching `view`. */
  panes?: number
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
  if (!view) return null
  const waitsFor = view.kind === 'session' && !listed ? hostOfPath(view.projectPath) : null
  return (
    <>
      <KeptSessions
        paneId={paneId}
        sessionId={view.kind === 'session' && waitsFor === null ? view.sessionId : null}
        keep={keptSessionCap({ isWeb, panes })}
      />
      {waitsFor !== null && <WaitingForHost hostId={waitsFor} />}
      {view.kind === 'new' && <NewContent paneId={paneId} view={view} />}
    </>
  )
})

function NewContent({ paneId, view }: { paneId: string; view: PaneView & { kind: 'new' } }) {
  const pending = usePendingSession((s) => pendingForPane(s, paneId))
  const projects = useProjectsStore((s) => s.projects)
  const selected = useViewStore((s) => s.projectPath)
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
