// Shared commit action model and availability planner used by the changes card, branch popover,
// Git pane commit box, and future commit surfaces.

import {
  gitlabHostKey,
  isSameRepoDefaultBranch,
  remoteHostOf,
  type GitLabRepository,
  type GitStatus,
  type GitTools,
  type PullRequest,
} from './git'

export const COMMIT_ACTIONS = ['commit', 'push', 'pr', 'amend'] as const
export type CommitAction = (typeof COMMIT_ACTIONS)[number]

export function isCommitAction(value: unknown): value is CommitAction {
  return typeof value === 'string' && (COMMIT_ACTIONS as readonly string[]).includes(value)
}

export type CommitActionReason =
  | 'noRepo'
  | 'operation'
  | 'noBranch'
  | 'noRemote'
  | 'unknownRemote'
  | 'localUpstream'
  | 'otherName'
  | 'diverged'
  | 'behind'
  | 'noPrHost'
  | 'prExists'
  | 'mrExists'
  | 'ghMissing'
  | 'ghSignedOut'
  | 'glabMissing'
  | 'glabSignedOut'
  | 'loadingTools'
  | 'defaultBranch'
  | 'noCommit'
  | 'mergeCommit'
  | 'pushed'

export interface CommitActionAvailability {
  enabled: boolean
  reason: CommitActionReason | null
}

export interface CommitActionPlan {
  /** Action shown and run by the split button's main half; falls back to `commit` when unavailable. */
  active: CommitAction
  /** Hosting terminology for the PR item: `mr` on GitLab remotes, `pr` otherwise. */
  prKind: 'pr' | 'mr'
  /** Per-action availability and disabled reason. */
  items: Record<CommitAction, CommitActionAvailability>
}

export interface PlanCommitActionsInput {
  status: GitStatus | null
  pr: PullRequest | null
  gh: GitTools['gh']['state'] | null
  glab: GitTools['gh']['state'] | null
  remembered: CommitAction
}

const ENABLED: CommitActionAvailability = { enabled: true, reason: null }

function disabled(reason: CommitActionReason): CommitActionAvailability {
  return { enabled: false, reason }
}

/**
 * Resolves the GitLab CLI (`glab`) state for a specific GitLab instance from `GitTools`.
 * Returns null while tools are loading or on older hosts that do not report `glab`.
 */
export function resolveGlabState(
  tools: GitTools | null,
  gitlab: GitLabRepository | null | undefined,
): GitTools['gh']['state'] | null {
  const glab = tools?.glab
  if (!glab) return null
  if (glab.state === 'not-installed') return 'not-installed'
  if (gitlab && glab.hosts) {
    const byGlabHost = glab.hosts[gitlabHostKey(gitlab)]
    if (byGlabHost) return byGlabHost.state
    const byHost = glab.hosts[gitlab.host.toLowerCase()]
    if (byHost) return byHost.state
  }
  return glab.state
}

/**
 * Whether HEAD is already reachable from a remote ref, preventing safe amend.
 * Prefers `head.pushed` reported directly by the host (which checks all `refs/remotes/*`),
 * falling back to upstream/commits metadata for older hosts.
 */
export function isHeadPushed(status: Pick<GitStatus, 'head' | 'upstream' | 'commits'>): boolean {
  if (status.head.oid === null) return false
  if (status.head.pushed !== undefined) return status.head.pushed
  if (status.upstream !== null && status.upstream.ahead === 0) return true
  const headCommit = status.commits.find((commit) => commit.oid === status.head.oid)
  return headCommit?.pushed ?? false
}

function pushAvailability(status: GitStatus): CommitActionAvailability {
  if (status.head.detached || status.head.branch === null) return disabled('noBranch')
  // Unborn branch: status.push is null until the first commit exists, so check remote directly.
  if (status.head.oid === null) {
    return status.remote === null ? disabled('noRemote') : ENABLED
  }
  const target = status.push
  if (!target || target.kind === 'noRemote') return disabled('noRemote')
  if (target.kind === 'unknownRemote') return disabled('unknownRemote')
  if (target.kind === 'localUpstream') return disabled('localUpstream')
  if (target.kind === 'otherName') return disabled('otherName')
  if (status.upstream && status.upstream.behind > 0) {
    return disabled(status.upstream.ahead > 0 ? 'diverged' : 'behind')
  }
  return ENABLED
}

function prAvailability(
  status: GitStatus,
  pr: PullRequest | null,
  gh: GitTools['gh']['state'] | null,
  glab: GitTools['gh']['state'] | null,
  prKind: 'pr' | 'mr',
): CommitActionAvailability {
  if (status.head.detached || status.head.branch === null) return disabled('noBranch')
  if (status.remote === null || status.push?.kind === 'noRemote') return disabled('noRemote')
  const remoteHost = remoteHostOf(status.remote)
  if (!remoteHost) return disabled('noPrHost')
  if (status.head.oid === null) return disabled('noCommit')
  const push = pushAvailability(status)
  if (!push.enabled) return push
  if (pr !== null) return disabled(prKind === 'mr' ? 'mrExists' : 'prExists')
  if (isSameRepoDefaultBranch(status)) return disabled('defaultBranch')
  if (remoteHost.provider === 'gitlab') {
    if (glab === null) return disabled('loadingTools')
    if (glab === 'not-installed') return disabled('glabMissing')
    if (glab === 'signed-out') return disabled('glabSignedOut')
    return ENABLED
  }
  if (gh === null) return disabled('loadingTools')
  if (gh === 'not-installed') return disabled('ghMissing')
  if (gh === 'signed-out') return disabled('ghSignedOut')
  return ENABLED
}

function amendAvailability(status: GitStatus): CommitActionAvailability {
  if (status.head.oid === null) return disabled('noCommit')
  if (status.head.merge === true) return disabled('mergeCommit')
  if (isHeadPushed(status)) return disabled('pushed')
  return ENABLED
}

/**
 * What a commit of `committed` leaves of the commit box: null to empty it, or, when it was written
 * in while the commit ran, what to reset around the text that stays. Even an emptied box counts as
 * edited, so Amend does not fill it again.
 */
export function keptCommitBox(
  committed: string,
  current: string | undefined,
): { amendHead: null; drafted: false; edited: true } | null {
  if (current === undefined || current === committed) return null
  return { amendHead: null, drafted: false, edited: true }
}

/**
 * Decides which commit actions are enabled right now, why any disabled action is unavailable,
 * and which action the main split button displays and triggers.
 */
export function planCommitActions({
  status,
  pr,
  gh,
  glab,
  remembered,
}: PlanCommitActionsInput): CommitActionPlan {
  const remoteHost = remoteHostOf(status?.remote)
  const prKind: 'pr' | 'mr' = remoteHost?.provider === 'gitlab' ? 'mr' : 'pr'

  if (!status || status.repo === null) {
    const blocked = disabled('noRepo')
    return {
      active: remembered,
      prKind,
      items: { commit: blocked, push: blocked, pr: blocked, amend: blocked },
    }
  }

  if (status.operation !== null || status.changes.conflicted > 0) {
    const blocked = disabled('operation')
    return {
      active: remembered,
      prKind,
      items: { commit: blocked, push: blocked, pr: blocked, amend: blocked },
    }
  }

  const items: Record<CommitAction, CommitActionAvailability> = {
    commit: ENABLED,
    push: pushAvailability(status),
    pr: prAvailability(status, pr, gh, glab, prKind),
    amend: amendAvailability(status),
  }
  const active: CommitAction = items[remembered].enabled ? remembered : 'commit'

  return { active, prKind, items }
}
