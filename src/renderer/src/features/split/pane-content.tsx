import { memo } from 'react'
import { NewSessionView } from '@renderer/features/session/new-session'
import { PendingSessionView } from '@renderer/features/session/pending-session'
import { ColumnScroller, HostAway, ThreadSkeleton } from '@renderer/features/session/session-states'
import { SessionView } from '@renderer/features/session/session-view'
import { ClosePaneButton } from '@renderer/features/shell/header-tools'
import { NoDrag, TopBar } from '@renderer/features/shell/top-bar'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isAway, useOtherHost } from '@renderer/stores/hosts'
import { pendingForPane, usePendingSession } from '@renderer/stores/pending-sessions'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useViewStore } from '@renderer/stores/view'
import { findPane } from './layout'
import { newSessionFolder, newSessionProject } from './new-session-project'
import { usePane } from './pane-context'

/** What a pane shows: a session, a session being created, or New session. */
export const PaneContent = memo(function PaneContent({ paneId }: { paneId: string }) {
  const view = useViewStore((s) => findPane(s.layout, paneId)?.view)
  const isNew = view?.kind === 'new'
  const pending = usePendingSession((s) => (isNew ? pendingForPane(s, paneId) : undefined))
  const projects = useProjectsStore((s) => (isNew ? s.projects : null))
  const selected = useViewStore((s) => (isNew ? s.projectPath : null))
  const listed = useSessionsStore((s) => view?.kind === 'session' && !!s.byId[view.sessionId])
  if (!view) return null
  if (pending && view.kind === 'new') {
    return <PendingSessionView key={`${paneId}:pending:${pending.id}`} pending={pending} />
  }
  if (view.kind === 'session') {
    const hostId = hostOfPath(view.projectPath)
    if (!listed && hostId !== null) return <WaitingForHost hostId={hostId} />
    return <SessionView key={`${paneId}:${view.sessionId}`} sessionId={view.sessionId} />
  }
  const project = newSessionProject(view, selected, projects ?? [])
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
})

/** A pane kept from the last run for a session its host has not listed since: it waits for it. */
function WaitingForHost({ hostId }: { hostId: string }) {
  const host = useOtherHost(hostId)
  return (
    <div className="ks-session flex h-full min-h-0 flex-col">
      <TopBar cornered={usePane()?.cornered}>
        <span className="flex-1" />
        <NoDrag className="kp-bar-tools">
          <ClosePaneButton />
        </NoDrag>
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
