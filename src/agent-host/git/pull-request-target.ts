// The one place that decides which repository gh and glab are asked about. Left to themselves they
// pick a remote on their own, which need not be the one the branch is pushed to.

import {
  mergeRequestTargetOf,
  pullRequestTargetOf,
  sameGithubRepository,
  type GitStatus,
  type MergeRequestTarget,
} from '@shared/git'
import type { BranchPullRequest } from './api'
import type { PullRequestHead } from './github'
import {
  lastValue,
  parseGithubRemote,
  resolveGhBaseRepository,
  resolvePushTarget,
  type GithubRepo,
} from './parse'

type ConfigEntries = readonly [string, string][]

/** One `gh pr view`: the pull request of `head` in `repository`. */
export interface PullRequestLookup {
  repository: GithubRepo
  /** `branch`, `owner:branch` for a head in another repository, or the number of a checked out one. */
  head: { kind: 'branch'; name: string } | { kind: 'number'; number: number }
}

/** One `gh pr list`; a branch from the account `headOwner` counts for the local one of its name. */
export interface PullRequestListing {
  repository: GithubRepo
  headOwner: string
}

/**
 * The value of gh's `--repo`, with its host: without one gh takes the host from `GH_HOST`, which
 * may name a GitHub Enterprise server.
 */
export function ghRepository(repository: GithubRepo): string {
  return `github.com/${repository.owner}/${repository.repo}`
}

// gh pr checkout and glab mr checkout track the request's own ref when its branch is out of reach.
function trackedRequest(entries: ConfigEntries, branch: string | null): RegExpExecArray | null {
  if (branch === null) return null
  const merge = lastValue(entries, `branch.${branch}.merge`) ?? ''
  return /^refs\/(pull|merge-requests)\/(\d+)\/head$/.exec(merge)
}

/** The repository gh itself would take, when it is another one than new pull requests go to. */
function parentRepository(status: GitStatus, entries: ConfigEntries): GithubRepo | null {
  const own = status.remote?.github
  const parent = resolveGhBaseRepository(entries)
  return own && parent && !sameGithubRepository(own, parent) ? parent : null
}

/**
 * Where the pull request of the checked out branch is looked for, in order: the repository Kettu
 * would create it in, then, from a fork, the repository it was forked from. Empty when the branch
 * is pushed to no known remote, so only gh can tell, as after `gh pr checkout` of a fork's branch.
 */
export function pullRequestLookups(status: GitStatus, entries: ConfigEntries): PullRequestLookup[] {
  const own = status.remote?.github
  if (!own) return []
  const checkedOut = trackedRequest(entries, status.head.branch)
  if (checkedOut) {
    return [{ repository: own, head: { kind: 'number', number: Number(checkedOut[2]) } }]
  }
  const parent = parentRepository(status, entries)
  return [own, ...(parent ? [parent] : [])].flatMap((repository) => {
    const target = pullRequestTargetOf(status, repository)
    return target ? [{ repository, head: { kind: 'branch' as const, name: target.head } }] : []
  })
}

/** The repositories whose pull requests the local branches are matched with, the first one winning. */
export function pullRequestListings(
  status: GitStatus,
  entries: ConfigEntries,
): PullRequestListing[] {
  const own = status.remote?.github
  if (!own) return []
  const parent = parentRepository(status, entries)
  // Not the checked out branch's: it may track a fork the other branches have nothing to do with.
  const push = resolvePushTarget(entries, '')
  const headOwner = (push.kind === 'remote' && push.github?.owner) || own.owner
  return [
    { repository: own, headOwner: own.owner },
    ...(parent ? [{ repository: parent, headOwner }] : []),
  ]
}

type Head = Pick<PullRequestHead, 'owner' | 'branch'>

/** The repository `branch` tracks. gh pr checkout writes a fork's address instead of a remote. */
function trackedRepository(entries: ConfigEntries, branch: string): GithubRepo | null {
  const remote = lastValue(entries, `branch.${branch}.remote`)
  if (remote === undefined) return null
  const url = entries.find(([key]) => key === `remote.${remote}.url`)?.[1]
  return parseGithubRemote(url ?? remote)
}

/** The heads the pull request of the local `branch` may have, the first one winning. */
function headsOf(listing: PullRequestListing, entries: ConfigEntries, branch: string): Head[] {
  const heads: Head[] = []
  const push = resolvePushTarget(entries, branch)
  if (push.kind === 'remote' && push.github) {
    heads.push({ owner: push.github.owner, branch: push.branch })
  }
  const tracked = trackedRepository(entries, branch)
  const merge = lastValue(entries, `branch.${branch}.merge`)
  if (
    tracked &&
    merge?.startsWith('refs/heads/') &&
    !sameGithubRepository(tracked, listing.repository)
  ) {
    heads.push({ owner: tracked.owner, branch: merge.slice('refs/heads/'.length) })
  }
  // A branch of another name was only started there, except for the name gh pr checkout gives a
  // fork's branch when it is called like the default one.
  const named = heads.filter(
    (head) => head.branch === branch || `${head.owner}/${head.branch}` === branch,
  )
  return [...named, { owner: listing.headOwner, branch }]
}

/**
 * The pull requests of one listing by the local branch each belongs to. A name alone does not
 * tell: every fork has a `main`. So a head counts when it is of the listing's `headOwner`, or
 * where the local branch is pushed to, tracks, or was checked out from. Of several pull requests
 * of one head an open one wins over a closed one, then the newest.
 */
export function matchBranchPullRequests(
  listing: PullRequestListing,
  listed: readonly PullRequestHead[],
  entries: ConfigEntries,
): Map<string, BranchPullRequest> {
  const byHead = new Map<string, BranchPullRequest>()
  const names = new Set<string>()
  const keyOf = ({ owner, branch }: Head): string => `${owner.toLowerCase()}:${branch}`
  const live = ({ state }: BranchPullRequest): boolean => state === 'open' || state === 'draft'
  for (const head of listed) {
    names.add(head.branch).add(`${head.owner}/${head.branch}`)
    const existing = byHead.get(keyOf(head))
    if (!existing || (!live(existing) && live(head.pullRequest))) {
      byHead.set(keyOf(head), head.pullRequest)
    }
  }
  for (const [key, value] of entries) {
    const branch = value.startsWith('refs/pull/') && /^branch\.(.+)\.merge$/.exec(key)?.[1]
    if (branch) names.add(branch)
  }

  const matched = new Map<string, BranchPullRequest>()
  for (const name of names) {
    const checkedOut = trackedRequest(entries, name)
    let found: BranchPullRequest | undefined
    if (checkedOut) {
      const base = trackedRepository(entries, name)
      const number = Number(checkedOut[2])
      if (base && sameGithubRepository(base, listing.repository)) {
        found = listed.find(({ pullRequest }) => pullRequest.number === number)?.pullRequest
      }
    } else {
      for (const head of headsOf(listing, entries, name)) found ??= byHead.get(keyOf(head))
    }
    if (found) matched.set(name, found)
  }
  return matched
}

/** The project and source branch of the checked out branch's merge request. */
export function mergeRequestLookup(
  status: GitStatus,
  entries: ConfigEntries,
): MergeRequestTarget | null {
  const target = mergeRequestTargetOf(status)
  return target && trackedRequest(entries, status.head.branch)
    ? { ...target, crossProject: null }
    : target
}
