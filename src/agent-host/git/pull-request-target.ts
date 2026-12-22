// The one place that decides which repository gh and glab are asked about. Left to themselves they
// pick a remote on their own, which need not be the one the branch is pushed to.

import {
  mergeRequestTargetOf,
  pullRequestTargetOf,
  sameGithubRepository,
  type GitStatus,
  type MergeRequestTarget,
} from '@shared/git'
import { resolveGhBaseRepository, type GithubRepo } from './parse'

type ConfigEntries = readonly [string, string][]

/** One `gh pr view`: the pull request of `head` in `repository`. */
export interface PullRequestLookup {
  repository: GithubRepo
  /** `branch`, `owner:branch` for a head in another repository, or the number of a checked out one. */
  head: { kind: 'branch'; name: string } | { kind: 'number'; number: number }
}

/** One `gh pr list`; with `headOwner`, only the pull requests from that account count. */
export interface PullRequestListing {
  repository: GithubRepo
  headOwner: string | null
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
  const merge = entries.findLast(([key]) => key === `branch.${branch}.merge`)?.[1] ?? ''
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
  const headOwner = pullRequestTargetOf(status)?.headOwner ?? own.owner
  return [
    { repository: own, headOwner: null },
    ...(parent ? [{ repository: parent, headOwner }] : []),
  ]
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
