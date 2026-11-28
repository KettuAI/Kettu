// Pure helpers for selecting repositories when starting a multi-repository worktree session.

import type { Project } from '@shared/agent-host'
import {
  WORKTREE_DEFAULT_REPO_LIMIT,
  type GitStatus,
  type ProjectRepositorySource,
  type RepositorySummary,
} from '@shared/git'
import {
  isPathWithinRepo,
  isSingleRootRepoProject,
  normalizeRepoPathKey,
  repoPathBasename,
  sameRepoPath,
} from '@renderer/stores/project-repos'

export interface WorktreeRepoCandidate {
  path: string
  name: string
  source: ProjectRepositorySource
  /** Current branch or short commit oid when known, null while unread or detached without oid. */
  branch: string | null
  /** True when this repository contains the chosen working directory (`cwd`). */
  isCwd: boolean
}

/**
 * Whether `project` uses the multi-repository task-folder worktree flow (either multiple Git
 * repositories, or a plain project folder containing discovered/added repositories).
 */
export function shouldUseMultiRepoWorktree(
  project: Pick<Project, 'path' | 'repositories'> | null | undefined,
): boolean {
  if (!project?.repositories) return false
  return !isSingleRootRepoProject(project)
}

/**
 * Builds the list of valid (existing, non-unborn, non-failed) Git repositories eligible for a
 * worktree in `project`. Repositories known to have no commits (unborn) are excluded.
 */
export function collectWorktreeRepoCandidates({
  project,
  workingPath,
  summaries,
  statusMap,
}: {
  project: Pick<Project, 'path' | 'repositories'> | null | undefined
  workingPath?: string | null
  summaries?: readonly RepositorySummary[]
  statusMap?: Readonly<Record<string, GitStatus>>
}): WorktreeRepoCandidate[] {
  if (!project?.repositories) return []

  const summaryByKey = new Map<string, RepositorySummary>()
  if (summaries) {
    for (const summary of summaries) {
      summaryByKey.set(normalizeRepoPathKey(summary.root), summary)
    }
  }
  const statusByKey = new Map<string, GitStatus>()
  if (statusMap) {
    for (const [repoPath, status] of Object.entries(statusMap)) {
      statusByKey.set(normalizeRepoPathKey(repoPath), status)
    }
  }

  const candidates: WorktreeRepoCandidate[] = []
  const seen = new Set<string>()
  for (const repo of project.repositories) {
    if (!repo.git || repo.missing) continue
    const key = normalizeRepoPathKey(repo.path)
    if (seen.has(key)) continue
    seen.add(key)

    const live = statusByKey.get(key)
    const summary = summaryByKey.get(key)

    // Exclude repositories known to have no commits yet or that failed git probing.
    if (live && (!live.repo || live.head.oid === null)) continue
    if (!live && (summary?.failed || summary?.unborn)) continue

    const branch = live?.repo
      ? (live.head.branch ?? live.head.oid?.slice(0, 7) ?? null)
      : (summary?.branch ?? null)
    const isCwd = !!workingPath && isPathWithinRepo(workingPath, repo.path)

    candidates.push({
      path: repo.path,
      name: repo.name || repoPathBasename(repo.path),
      source: repo.source,
      branch,
      isCwd,
    })
  }
  return candidates
}

/**
 * Computes the default selected repository paths for a multi-repo worktree:
 * - Follows explicit project setting (`'all'` or a path list) when configured;
 * - Otherwise selects all valid repositories when count <= 8, and none when count > 8.
 */
export function defaultSelectedWorktreeRepos(
  candidates: readonly WorktreeRepoCandidate[],
  projectSetting?: 'all' | readonly string[],
  limit = WORKTREE_DEFAULT_REPO_LIMIT,
): string[] {
  if (candidates.length === 0) return []
  if (projectSetting === 'all') return candidates.map((item) => item.path)
  if (Array.isArray(projectSetting)) {
    return candidates
      .filter((item) => projectSetting.some((saved) => sameRepoPath(saved, item.path)))
      .map((item) => item.path)
  }
  return candidates.length <= limit ? candidates.map((item) => item.path) : []
}

/**
 * Resolves the active selected repository paths: preserves the user's explicit selection (filtered
 * to currently eligible candidates), or falls back to the default selection rule.
 */
export function resolveSelectedWorktreeRepos(
  candidates: readonly WorktreeRepoCandidate[],
  userPicked: readonly string[] | undefined,
  projectSetting?: 'all' | readonly string[],
  limit = WORKTREE_DEFAULT_REPO_LIMIT,
): string[] {
  if (userPicked === undefined) {
    return defaultSelectedWorktreeRepos(candidates, projectSetting, limit)
  }
  return candidates
    .filter((item) => userPicked.some((picked) => sameRepoPath(picked, item.path)))
    .map((item) => item.path)
}
