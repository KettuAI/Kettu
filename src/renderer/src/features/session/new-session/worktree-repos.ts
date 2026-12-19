// Pure helpers for selecting repositories when starting a multi-repository worktree session.

import type { Project } from '@shared/agent-host'
import {
  WORKTREE_DEFAULT_REPO_LIMIT,
  type BranchList,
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

    // Exclude repositories confirmed to have no commits yet or that failed git probing,
    // without letting an older stale live probe hide a fresh healthy repository summary.
    const liveValid = Boolean(live?.repo && live.head.oid)
    const liveConfirmedIneligible = Boolean(
      live && !live.stale && (!live.repo || live.head.oid === null),
    )
    const liveProbeFailed = Boolean(live && live.stale && (!live.repo || live.head.oid === null))
    if (liveConfirmedIneligible) continue
    if (!liveValid && (summary?.failed || summary?.unborn || (liveProbeFailed && !summary))) {
      continue
    }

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

/**
 * Looks up the raw `GitStatus` entry for `repoPath` from the Git store map (including `repo: null`
 * and `stale: true` entries), tolerating path normalization differences.
 */
export function findRawGitStatus(
  statusMap: Readonly<Record<string, GitStatus>> | undefined,
  repoPath: string | null | undefined,
): GitStatus | undefined {
  if (!statusMap || !repoPath) return undefined
  const direct = statusMap[repoPath]
  if (direct) return direct
  for (const [key, status] of Object.entries(statusMap)) {
    if (sameRepoPath(key, repoPath)) return status
  }
  return undefined
}

/**
 * Looks up a live `GitStatus` for `repoPath` from the Git store map, tolerating path
 * normalization differences (such as trailing slashes or Windows drive casing).
 */
export function findGitStatus(
  statusMap: Readonly<Record<string, GitStatus>> | undefined,
  repoPath: string | null | undefined,
): GitStatus | null {
  const status = findRawGitStatus(statusMap, repoPath)
  return status?.repo ? status : null
}

/**
 * Looks up a live, non-unborn `GitStatus` for `repoPath` from the Git store map, tolerating path
 * normalization differences (such as trailing slashes or Windows drive casing).
 */
export function findWorktreeStatus(
  statusMap: Readonly<Record<string, GitStatus>> | undefined,
  repoPath: string | null | undefined,
): GitStatus | null {
  const status = findGitStatus(statusMap, repoPath)
  return status?.head.oid ? status : null
}

/**
 * Resolves which repository supplies the worktree base-branch list and default base:
 * - Classic single-repository projects use `projectPath`.
 * - Multi-repository projects resolve strictly from `selectedRepos` (never an unchecked
 *   primary/root repository): `null` when none are checked, the sole checked repository when one
 *   is checked, or the deepest checked repository containing `projectPath` (falling back to the
 *   first checked repository) when multiple are checked.
 */
export function resolveWorktreeBaseRepo({
  projectPath,
  multiRepo,
  selectedRepos,
}: {
  projectPath: string | null | undefined
  multiRepo: boolean
  selectedRepos: readonly string[]
}): string | null {
  if (!multiRepo) return projectPath || null
  if (selectedRepos.length === 0) return null
  if (selectedRepos.length === 1) return selectedRepos[0]!
  if (projectPath) {
    let best: string | null = null
    let bestLen = -1
    for (const repo of selectedRepos) {
      if (isPathWithinRepo(projectPath, repo)) {
        const len = normalizeRepoPathKey(repo).length
        if (len > bestLen) {
          best = repo
          bestLen = len
        }
      }
    }
    if (best) return best
  }
  return selectedRepos[0]!
}

export interface WorktreeBaseInfo {
  /** Default base branch name, detached commit oid, or `'HEAD'` when detached without a live oid. */
  current: string | null
  /** True when the default base is a detached HEAD commit rather than a named branch. */
  detached: boolean
}

/**
 * Resolves the default base ref for `repoPath` from live status, loaded `git.branches` data, or
 * candidate summary metadata. Returns `{ current: null, detached: false }` when no target
 * repository is active.
 */
export function resolveWorktreeBaseInfo({
  repoPath,
  status,
  candidates,
  list,
}: {
  repoPath: string | null
  status: GitStatus | null
  candidates?: readonly WorktreeRepoCandidate[]
  list?: BranchList | null
}): WorktreeBaseInfo {
  if (!repoPath) return { current: null, detached: false }
  if (status?.repo && status.head.oid) {
    return {
      current: status.head.branch ?? status.head.oid,
      detached: !status.head.branch,
    }
  }
  if (list) {
    const currentBranch = list.branches.find((b) => b.current)
    if (currentBranch) return { current: currentBranch.name, detached: false }
    return { current: 'HEAD', detached: true }
  }
  const candidate = candidates?.find((item) => sameRepoPath(item.path, repoPath))
  if (candidate?.branch) return { current: candidate.branch, detached: false }
  return { current: 'HEAD', detached: true }
}

export interface WorktreeBaseGroup {
  value: 'local' | 'remote'
  items: string[]
}

/**
 * Builds the local and remote branch groups shown in the worktree base picker, placing `current`
 * first among local branches and keeping any custom picked `base` visible.
 */
export function buildWorktreeBaseGroups(
  list: BranchList,
  current: string | null,
  base: string | null,
): WorktreeBaseGroup[] {
  const known = new Set<string>()
  for (const b of list.branches) known.add(b.name)
  for (const b of list.remoteBranches) known.add(b.name)
  // The current branch or commit first, then the others by their last commit.
  const local = list.branches.map((b) => b.name).filter((name) => name !== current)
  if (current) local.unshift(current)
  if (base && base !== current && !known.has(base)) local.push(base)
  const remote = list.remoteBranches.map((b) => b.name).filter((name) => !local.includes(name))
  return [
    { value: 'local', items: local },
    { value: 'remote', items: remote },
  ]
}
