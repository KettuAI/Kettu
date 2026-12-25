import type { Project } from '@shared/agent-host'
import { newSessionDraftId } from '@renderer/features/session/composer/drafts'
import { hostOfPath } from '@renderer/lib/host-paths'
import { activeProjects, findProjectForSession, projectFolders } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import type { PaneView } from './layout'

/**
 * The project a New session pane starts in: its own, else the one selected, else the first on the
 * host chosen; none for No project. A host chosen before a project limits it to that host's.
 * Archived projects are excluded so new sessions default to active projects.
 * Matches both primary paths and additional source folders, one several projects have being the
 * project's it was chosen in.
 */
export function newSessionProject(
  view: Extract<PaneView, { kind: 'new' }>,
  selected: string | null,
  projects: readonly Project[],
): Project | null {
  if (view.noProject) return null
  const listed = activeProjects(projects)
  const onHost = (path: string) => view.hostId === undefined || hostOfPath(path) === view.hostId
  const path = [view.projectPath, selected].find((p) => p && onHost(p)) ?? null
  const first = listed.find((p) => onHost(p.path)) ?? null
  if (!path) return first
  const chosenIn = path === view.projectPath ? view.projectOwner : undefined
  const place = { projectPath: path, ...(chosenIn && { projectOwner: chosenIn }) }
  return findProjectForSession(listed, place) ?? first
}

/**
 * The working directory chosen for a New session pane within `project`: the selected source folder
 * when it belongs to `project`, otherwise the project's primary path.
 */
export function newSessionFolder(
  view: Extract<PaneView, { kind: 'new' }>,
  selected: string | null,
  project: Project | null,
): string | null {
  if (view.noProject || !project) return null
  const folders = projectFolders(project)
  for (const candidate of [view.projectPath, selected]) {
    if (candidate && folders.includes(candidate)) return candidate
  }
  return project.path
}

/** The project to name with a folder a session starts in, when it is an extra folder of it. */
export function chosenProjectOwner(project: Project | null, folder: string | null): string | null {
  return project && folder && folder !== project.path ? project.path : null
}

/** The project of a folder New session takes over from its draft, or else the session on show. */
export function keptProjectOwner(
  draft: { projectPath: string | null; projectOwner?: string } | null,
  main: { kind: string; sessionId?: string },
  folder: string | null,
): string | undefined {
  const from = draft ?? useSessionsStore.getState().byId[main.sessionId ?? '']
  return from?.projectPath === folder ? from?.projectOwner : undefined
}

/** Draft key matching what `NewSessionView` uses for a New session pane. */
export function newSessionPaneDraft(
  view: Extract<PaneView, { kind: 'new' }>,
  selected: string | null,
  projects: readonly Project[],
): string {
  if (view.parentId) return newSessionDraftId({ parentId: view.parentId })
  if (view.botId) return newSessionDraftId({ botId: view.botId })
  if (view.noProject) {
    return newSessionDraftId({
      noProject: true,
      scratchFolder: view.scratchFolder,
      hostId: view.hostId ?? null,
    })
  }
  const project = newSessionProject(view, selected, projects)
  const folder = newSessionFolder(view, selected, project)
  // 若目标主机上尚无项目，避免回退到其他主机的 `selected` 路径，保持与 NewSessionView 一致。
  const onHost = (path: string | null | undefined): string | null =>
    path && (view.hostId === undefined || hostOfPath(path) === view.hostId) ? path : null
  const fallback = projects.length === 0 ? (onHost(view.projectPath) ?? onHost(selected)) : null
  return newSessionDraftId({
    projectPath: folder ?? project?.path ?? fallback,
    noProject: false,
    hostId: view.hostId ?? null,
  })
}
