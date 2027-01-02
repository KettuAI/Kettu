import type { Project, SessionSummary } from '@shared/agent-host'
import type { RepositorySummary } from '@shared/git'
import {
  findProjectForRepoPath,
  isPathWithinRepo,
  isProjectRepository,
  isSingleRootRepoProject,
  resolveActiveRepository,
  sameRepoPath,
} from './project-repos'

// Which repositories are in view, whose status the host keeps live.

/** The repository of a session's worktree that shows: the one chosen, or where the session works. */
export function worktreeRepository(
  worktree: SessionSummary['worktree'],
  selectedRepo: Record<string, string>,
): string | null {
  if (!worktree?.path) return null
  const { path, cwd = path, repositories = [] } = worktree
  const [first] = repositories
  if (!first) return path
  const picked = selectedRepo[path]
  const matched =
    (picked && repositories.find((entry) => sameRepoPath(entry.path, picked))) ||
    repositories.find((entry) => isPathWithinRepo(cwd, entry.path))
  return (matched || first).path
}

/** The repository that shows for a folder: of a project with several, the active one. */
export function folderRepository(
  {
    folder,
    owner,
    sessionFolder,
  }: {
    folder: string
    owner: string | undefined
    sessionFolder: string | null
  },
  projects: readonly Project[],
  repositories: Record<string, RepositorySummary[]>,
  selectedRepo: Record<string, string>,
): string | null {
  const project = findProjectForRepoPath(projects, folder, owner)
  if (!project || isSingleRootRepoProject(project) || !isProjectRepository(project)) return folder
  return resolveActiveRepository({
    project,
    summaries: repositories[project.path],
    sessionFolder: sameRepoPath(folder, project.path) ? sessionFolder : folder,
    selectedRepo: selectedRepo[project.path],
  })
}
