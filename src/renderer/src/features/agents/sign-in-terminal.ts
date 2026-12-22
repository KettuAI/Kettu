import type { AgentStatus } from '@shared/agent-host'
import { newSession } from '@renderer/app/actions'
import { toast } from '@renderer/components/ui/toast'
import { signInFolder } from '@renderer/features/settings/agent-helpers'
import { focusedPane } from '@renderer/features/split/layout'
import { hostOfPath } from '@renderer/lib/host-paths'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { copySignInCommand, signInAtHome } from '@renderer/stores/sign-in-terminal'
import { createTerminal, useTerminalsStore } from '@renderer/stores/terminals'
import {
  closeSettings,
  newSessionPanel,
  paneProjectPath,
  panelOf,
  sessionsShown,
  toggleTerminal,
  useViewStore,
} from '@renderer/stores/view'

/**
 * Runs the agent's terminal sign-in in the built-in terminal of the side panel in view, when it
 * works in a folder of this computer, else of New session in one. Without such a folder, and for an
 * agent on another computer, it runs in the sign-in dialog, in that computer's home folder.
 */
export function signInTerminal(status: AgentStatus, command: string, hostId: string | null): void {
  if (hostId !== null) {
    void signInAtHome(hostId, status.id, command)
    return
  }
  const view = useViewStore.getState()
  const projects = useProjectsStore.getState().projects
  const focused = focusedPane(view.layout).view
  const focusedPath = paneProjectPath(focused, view.projectPath, projects)
  const here =
    sessionsShown(view.main) && focusedPath && hostOfPath(focusedPath) === null
      ? { projectPath: focusedPath, panel: panelOf(focused, view.projectPath, projects) }
      : null
  const projectPath =
    here?.projectPath ??
    signInFolder({
      selected: view.projectPath,
      projects: useProjectsStore.getState().projects,
      sessions: useSessionsStore.getState().byId,
    })
  if (!projectPath) {
    void signInAtHome(null, status.id, command)
    return
  }
  closeSettings()
  if (!here) newSession(projectPath)
  const panel = here?.panel ?? newSessionPanel(projectPath)
  toggleTerminal(panel, true)
  void createTerminal(projectPath, panel, undefined, {
    text: command,
    run: true,
    signInAgent: status.id,
  }).then(async (info) => {
    if (info) return
    const reason = useTerminalsStore.getState().errors[panel] ?? ''
    toast(await copySignInCommand(command, reason), undefined, { tone: 'warning' })
  })
}
