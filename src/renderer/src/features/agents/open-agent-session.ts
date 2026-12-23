import type { AgentId } from '@shared/agents'
import { createSession, newSession } from '@renderer/app/actions'
import { hostOfPath } from '@renderer/lib/host-paths'
import { useProjectsStore } from '@renderer/stores/projects'
import { newSessionAt, paneProjectPath, paneViewOf, useViewStore } from '@renderer/stores/view'

/**
 * Opens a session of the agent, without a message, where New session would start one: in the
 * selected project when it is on the agent's host, else in no project.
 */
export function openAgentSession(agentId: AgentId, hostId: string | null): void {
  if (newSessionAt() === null) {
    const { projectPath } = useViewStore.getState()
    if (projectPath !== null && hostOfPath(projectPath) === hostId) newSession()
    else newSession(null, true, hostId)
  }
  const paneId = newSessionAt()
  const view = paneId !== null ? paneViewOf(paneId) : undefined
  if (paneId === null || !view) return
  const folder = paneProjectPath(
    view,
    useViewStore.getState().projectPath,
    useProjectsStore.getState().projects,
  )
  const projectPath = folder !== null && hostOfPath(folder) === hostId ? folder : null
  void createSession(agentId, projectPath, null, null, null, null, paneId, null, null, hostId)
}
