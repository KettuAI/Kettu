import { create } from 'zustand'
import type { Project, SessionSummary } from '@shared/agent-host'
import { sessionMoveBlock, type SessionMoveBlock } from '@shared/session-move'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage, host } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { activeProjects, findProjectForSession } from '@renderer/stores/projects'
import {
  childSummaries,
  hostOfSession,
  sideChatsOf,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { closeFileTabsBatch } from '@renderer/stores/files'
import { fileDocsOf, useViewStore } from '@renderer/stores/view'

/**
 * What the Move to project dialog is open for. `droppedOn`: the project a drag let go of it on,
 * listed first so Enter moves it there; null for No project, absent when opened from a menu.
 */
export interface MoveSessionRequest {
  sessionId: string
  droppedOn?: string | null
}

export const useMoveSessionStore = create<{ request: MoveSessionRequest | null }>()(() => ({
  request: null,
}))

export function askMoveSession(sessionId: string, droppedOn?: string | null): void {
  useMoveSessionStore.setState({
    request: droppedOn === undefined ? { sessionId } : { sessionId, droppedOn },
  })
}

export function closeMoveSession(request: MoveSessionRequest): void {
  // A late close of one request leaves a newer one open.
  if (useMoveSessionStore.getState().request === request) {
    useMoveSessionStore.setState({ request: null })
  }
}

/** Whether the menu offers the move at all: to the sessions the user started at the top level. */
export function offersMove(
  summary: Pick<SessionSummary, 'origin' | 'parentId' | 'side' | 'prepared' | 'botMoved'>,
): boolean {
  return (
    summary.origin === 'user' &&
    summary.parentId === null &&
    !summary.side &&
    !summary.prepared &&
    !summary.botMoved
  )
}

/** Why the session cannot move now, as the menu and a drop show it, or null when it can. */
export function moveBlockOf(summary: SessionSummary): SessionMoveBlock | null {
  const { byId } = useSessionsStore.getState()
  const hasSubSessions =
    childSummaries(byId, summary.id).length > 0 || sideChatsOf(byId, summary.id).length > 0
  return sessionMoveBlock(summary, hasSubSessions)
}

export function moveBlockReason(block: SessionMoveBlock): string {
  return i18n.t(`sidebar:move.blocked.${block}`)
}

/** The projects the session can move to: its own computer's, open, other than the one it is in. */
export function moveTargets(summary: SessionSummary, projects: readonly Project[]): Project[] {
  const hostId = hostOfSession(summary)
  const own = currentProjectOf(summary, projects)
  return activeProjects(projects).filter(
    (project) => hostOfPath(project.path) === hostId && project.path !== own?.path,
  )
}

/** Moves the session, telling how it went; resolves to whether it moved. */
export async function moveSession(sessionId: string, project: Project | null): Promise<boolean> {
  const summary = useSessionsStore.getState().byId[sessionId]
  if (!summary) return false
  if (project && hostOfPath(project.path) !== hostOfSession(summary)) return false
  // Its file tabs name files of the folder it leaves, and one left open would read the new one's:
  // they close first, saving what was edited, and one that cannot close keeps it where it is.
  const files = fileDocsOf(useViewStore.getState(), sessionId).map((tab) => tab.id)
  if (files.length > 0) {
    const { blocked } = await closeFileTabsBatch(sessionId, summary.projectPath, files)
    if (blocked.length > 0) {
      toast(i18n.t('sidebar:move.filesOpen'))
      return false
    }
  }
  let receipt: { moved: boolean; projectName: string | null }
  try {
    receipt = await host('sessions.moveToProject', {
      sessionId,
      projectPath: project?.path ?? null,
      expectedProjectPath: summary.projectPath,
    })
  } catch (error) {
    toast(errorMessage(error))
    return false
  }
  if (!receipt.moved) return true
  // The conversation on screen says it itself with its marker, which a toast over its first
  // message would only repeat.
  const view = useViewStore.getState()
  if (!view.settings.open && view.main.kind === 'session' && view.main.sessionId === sessionId) {
    return true
  }
  // The name the host moved it under, which the marker in the conversation shows too.
  const name = receipt.projectName ?? i18n.t('sidebar:project.noProject')
  toast(i18n.t('sidebar:move.done', { project: name }))
  return true
}

/** The project a session is in, as the dialog names it; null under No project. */
export function currentProjectOf(
  summary: SessionSummary,
  projects: readonly Project[],
): Project | null {
  if (summary.scratch) return null
  return findProjectForSession(projects, summary) ?? null
}
