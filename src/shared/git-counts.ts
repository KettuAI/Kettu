// Pure count helpers shared across the Git pane, dialogs, and popover so stash untracked
// counts and unpushed commit counts stay consistent with full git state even when UI lists
// are truncated or directory-collapsed.

import {
  GIT_CHANGES_LIMIT,
  GIT_STATUS_COMMIT_LIMIT,
  type ChangedFile,
  type CommitSummary,
  type GitStatus,
} from './git'

export interface StashUntrackedSummary {
  /** True when at least one untracked file or directory exists in the working tree. */
  hasUntracked: boolean
  /**
   * Exact individual untracked file count when known from a complete, non-truncated file
   * listing without directory entries; null when only directory-collapsed or truncated data
   * is available so the UI omits an exact number.
   */
  exactCount: number | null
}

/**
 * Resolves whether untracked changes exist and whether an exact individual file count can be
 * shown in Stash forms. Prefers a complete, non-truncated working-tree file list (`files`)
 * without directory entries; otherwise trusts `changes.untracked` only when the host confirmed
 * `changes.untrackedExact === true`.
 */
export function resolveStashUntracked(
  changes: Pick<GitStatus['changes'], 'untracked' | 'untrackedExact'>,
  files?: readonly Pick<ChangedFile, 'path' | 'status'>[] | null,
  filesError?: string | null,
  changesLimit = GIT_CHANGES_LIMIT,
): StashUntrackedSummary {
  const filesComplete = files != null && !filesError && files.length < changesLimit
  if (filesComplete) {
    let count = 0
    let hasDirectoryEntry = false
    for (let i = 0; i < files.length; i++) {
      const file = files[i]!
      if (file.status !== 'untracked') continue
      count += 1
      if (file.path.endsWith('/')) hasDirectoryEntry = true
    }
    if (count > 0) {
      return { hasUntracked: true, exactCount: hasDirectoryEntry ? null : count }
    }
    if (changes.untracked <= 0) {
      return { hasUntracked: false, exactCount: 0 }
    }
  }

  if (changes.untracked <= 0) {
    return { hasUntracked: false, exactCount: 0 }
  }
  return {
    hasUntracked: true,
    exactCount: changes.untrackedExact === true ? changes.untracked : null,
  }
}

export interface CommitListSummary {
  /** Unpushed commits present in the bounded `status.commits` list. */
  local: CommitSummary[]
  /** Pushed commits present in the bounded `status.commits` list. */
  pushed: CommitSummary[]
  /** Full unpushed commit count on the branch (never clipped to the recent-20 list length). */
  unpushedCount: number
  /**
   * Commit count sent by a plain push when the push target matches `status.upstream`; null when
   * pushing to a different remote or publishing so callers avoid showing an unrelated count.
   */
  pushCount: number | null
  /** Unpushed commits omitted from the bounded `status.commits` list. */
  hiddenLocalCount: number
  /** Pushed commits omitted from the bounded `status.commits` list when comparing against `base`. */
  hiddenPushedCount: number
  /** True when `status.commits` hit `GIT_STATUS_COMMIT_LIMIT` and older commits were omitted. */
  recentLimitReached: boolean
  /** Total commits represented on the branch (`>= status.commits.length`). */
  totalBranchCommits: number
}

/**
 * Splits `status.commits` into local/pushed groups while deriving full unpushed and push counts
 * from `status.upstream` / `status.base` so UI buttons and badges never truncate at 20 commits.
 */
export function resolveCommitListSummary(
  status: Pick<GitStatus, 'commits' | 'upstream' | 'base' | 'push'>,
  commitLimit = GIT_STATUS_COMMIT_LIMIT,
): CommitListSummary {
  const local: CommitSummary[] = []
  const pushed: CommitSummary[] = []
  for (let i = 0; i < status.commits.length; i++) {
    const commit = status.commits[i]!
    if (commit.pushed) pushed.push(commit)
    else local.push(commit)
  }

  const target = status.push?.kind === 'remote' ? status.push : null
  const sameUpstreamTarget =
    status.upstream !== null &&
    target !== null &&
    !target.setUpstream &&
    status.upstream.name === `${target.remote}/${target.branch}`

  const unpushedCount =
    status.upstream !== null
      ? Math.max(status.upstream.ahead, local.length)
      : status.base !== null
        ? Math.max(status.base.ahead, local.length)
        : local.length

  const pushCount =
    sameUpstreamTarget && status.upstream !== null && status.upstream.ahead > 0
      ? status.upstream.ahead
      : null

  const hiddenLocalCount = Math.max(0, unpushedCount - local.length)
  const capped = status.commits.length >= commitLimit
  const hiddenPushedCount =
    capped && status.base !== null
      ? Math.max(0, status.base.ahead - unpushedCount - pushed.length)
      : 0
  const recentLimitReached = capped && (hiddenLocalCount > 0 || hiddenPushedCount > 0)
  const totalBranchCommits = Math.max(
    status.commits.length,
    unpushedCount + pushed.length + hiddenPushedCount,
    status.base?.ahead ?? 0,
  )

  return {
    local,
    pushed,
    unpushedCount,
    pushCount,
    hiddenLocalCount,
    hiddenPushedCount,
    recentLimitReached,
    totalBranchCommits,
  }
}
