import type { Project } from '@shared/agent-host'
import { hostSupportsWorktreeSettings } from '@shared/project-menu'
import { newSession } from '@renderer/app/actions'
import { focusedPane } from '@renderer/features/split/layout'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isWeb } from '@renderer/lib/platform'
import { useGitStore } from '@renderer/stores/git'
import { useHostsStore } from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import {
  createTerminal,
  isTerminalCreating,
  loadTerminals,
  terminalsOf,
  useTerminalsStore,
} from '@renderer/stores/terminals'
import {
  newSessionPanel,
  paneProjectPath,
  panelOf,
  sessionsShown,
  toggleTerminal,
  useViewStore,
} from '@renderer/stores/view'
import { useWebHostStore } from '@renderer/stores/web-host'

export {
  WORKTREE_SETTINGS_SINCE,
  hostChangesProjectFolder,
  hostImportsToNoProject,
  hostSupportsWorktreeSettings,
  isNoProjectMenuItemDisabled,
  isProjectMenuItemDisabled,
  noProjectMenuGroups,
  projectCopyPathText,
  projectMenuGroups,
  projectOpenWithItems,
  type NoProjectMenuContext,
  type NoProjectMenuItem,
  type ProjectMenuContext,
  type ProjectMenuItem,
  type ProjectOpenWithItem,
} from '@shared/project-menu'

/**
 * Opens the terminal pane in the project's folder: in the side panel in view when its session or
 * New session works in the project, else in the project's New session, which opens first.
 */
export async function openProjectTerminal(projectPath: string): Promise<void> {
  const s = useViewStore.getState()
  const projects = useProjectsStore.getState().projects
  const focused = focusedPane(s.layout).view
  const panel = panelOf(focused, s.projectPath, projects)
  const focusedPath = paneProjectPath(focused, s.projectPath, projects)
  if (!s.settings.open && sessionsShown(s.main) && focusedPath === projectPath && panel) {
    // The pane starts a terminal itself when it opens in a panel that has none.
    toggleTerminal(panel, true)
    return
  }
  newSession(projectPath)
  const draft = newSessionPanel(projectPath)
  toggleTerminal(draft, true)
  // Shown together with its New session, the pane leaves starting one to whoever switched.
  await loadTerminals(projectPath, draft)
  if (
    terminalsOf(useTerminalsStore.getState().byId, draft).length === 0 &&
    !isTerminalCreating(draft)
  ) {
    await createTerminal(projectPath, draft)
  }
}

/** The version reported by a remote host (or the web client's host); null on the local desktop host. */
export function useProjectHostVersion(hostId: string | null): string | null {
  const other = useHostsStore((s) =>
    hostId === null ? null : (s.status?.hosts?.find((h) => h.id === hostId)?.version ?? null),
  )
  const web = useWebHostStore((s) => s.host?.version ?? null)
  if (hostId !== null) return other
  return isWeb ? web : null
}

/**
 * Whether a project offers worktree settings: it holds a Git repository and its host implements
 * them.
 */
export function useProjectWorktreeSettings(project: Project): boolean {
  // Left out once the project is known not to contain any Git repository.
  const git = useGitStore((s) => {
    if (project.repositories) {
      return project.repositories.some((repo) => repo.git && !repo.missing)
    }
    return s.status[project.path]?.repo !== null
  })
  const hostVersion = useProjectHostVersion(hostOfPath(project.path))
  return git && hostSupportsWorktreeSettings(hostVersion)
}
