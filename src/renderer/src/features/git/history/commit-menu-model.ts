// Pure availability rules for History commit actions (cherry-pick, revert, branch, tag, remote).

import { remoteCommitUrl, remoteHostOf, type BranchGraphCommit, type GitStatus } from '@shared/git'
import type { HistoryScope } from '@shared/git-history-graph'
import type { GitOperationKind } from '@renderer/stores/git'

export type CommitActionDisabledReason = 'merge' | 'onBranch' | 'detached' | 'operation' | 'busy'

export type RevertDisabledReason = 'merge' | 'operation' | 'busy'

export interface CommitActionAvailability {
  cherryPick: { enabled: boolean; reason: CommitActionDisabledReason | null }
  revert: { enabled: boolean; reason: RevertDisabledReason | null }
  createBranch: { enabled: boolean; reason: 'operation' | 'busy' | null }
  createTag: { enabled: boolean; reason: 'busy' | null }
  remoteUrl: string | null
  remoteProvider: 'github' | 'gitlab' | null
}

/**
 * Resolves which commit actions can run from History and why disabled ones are grayed out.
 * Mirrors the host's rules so merge commits and commits already on the current branch explain
 * themselves right inside the menu.
 */
export function resolveCommitActionAvailability(
  commit: BranchGraphCommit,
  status: GitStatus,
  context: {
    scope: HistoryScope
    headAncestors: ReadonlySet<string> | null
    running: GitOperationKind | null
  },
): CommitActionAvailability {
  const isMerge = commit.parents.length > 1
  const onCurrentBranch =
    context.scope === 'branch' ||
    (context.headAncestors !== null && context.headAncestors.has(commit.oid))
  const detached = status.head.detached || status.head.branch === null
  const blocked = status.operation !== null || status.changes.conflicted > 0
  const busy = context.running !== null

  const cherryPickReason: CommitActionDisabledReason | null = isMerge
    ? 'merge'
    : onCurrentBranch
      ? 'onBranch'
      : detached
        ? 'detached'
        : blocked
          ? 'operation'
          : busy
            ? 'busy'
            : null

  const revertReason: RevertDisabledReason | null = isMerge
    ? 'merge'
    : blocked
      ? 'operation'
      : busy
        ? 'busy'
        : null

  const createBranchReason: 'operation' | 'busy' | null = blocked
    ? 'operation'
    : busy
      ? 'busy'
      : null

  const remoteHost = remoteHostOf(status.remote)
  const remoteUrl =
    commit.onRemote === true && remoteHost ? remoteCommitUrl(status.remote, commit.oid) : null

  return {
    cherryPick: { enabled: cherryPickReason === null, reason: cherryPickReason },
    revert: { enabled: revertReason === null, reason: revertReason },
    createBranch: { enabled: createBranchReason === null, reason: createBranchReason },
    createTag: { enabled: !busy, reason: busy ? 'busy' : null },
    remoteUrl,
    remoteProvider: remoteUrl && remoteHost ? remoteHost.provider : null,
  }
}
