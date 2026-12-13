import { useMemo } from 'react'
import type { Project } from '@shared/agent-host'
import type { GitStatus } from '@shared/git'
import { useGitStore } from '@renderer/stores/git'
import {
  collectWorktreeRepoCandidates,
  findGitStatus,
  findWorktreeStatus,
  type WorktreeRepoCandidate,
} from './worktree-repos'

/** The project's raw repository status, including repositories with no commits yet. */
export function useGitStatus(projectPath: string): GitStatus | null {
  return useGitStore((s) => findGitStatus(s.status, projectPath))
}

/** The project's status when it can have a worktree: a repository with at least one commit. */
export function useWorktreeStatus(projectPath: string): GitStatus | null {
  return useGitStore((s) => findWorktreeStatus(s.status, projectPath))
}

/** Valid Git repositories in a multi-repo or plain-folder project eligible for a task-folder worktree. */
export function useWorktreeRepoCandidates(
  project: Pick<Project, 'path' | 'repositories'> | null | undefined,
  workingPath: string | null,
): WorktreeRepoCandidate[] {
  const projectPath = project?.path ?? null
  const summaries = useGitStore((s) => (projectPath ? s.repositories[projectPath] : undefined))
  const statusMap = useGitStore((s) => s.status)
  return useMemo(
    () => collectWorktreeRepoCandidates({ project, workingPath, summaries, statusMap }),
    [project, workingPath, summaries, statusMap],
  )
}

/** Where a new worktree is cut from when the user picked none: the branch, or a detached commit. */
export function currentBase(status: GitStatus): string | null {
  return status.head.branch ?? status.head.oid
}
