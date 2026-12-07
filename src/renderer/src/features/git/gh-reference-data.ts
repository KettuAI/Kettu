import { createContext, useContext } from 'react'
import type { TFunction } from 'i18next'
import type {
  GitHubReference,
  Issue,
  PullRequest,
  PullRequestStack,
  ReferenceErrorKind,
  StackUnavailableReason,
} from '@shared/git'
import { PreviewFileContext, ProjectPathContext } from '@renderer/features/files/file-refs'
import { SessionIdContext } from '@renderer/features/session/media/grants'
import { sessionHost } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import {
  issueOf,
  pullRequestOf,
  referenceErrorKindOf,
  referenceErrorOf,
  stackOf,
  stackUnavailableOf,
  useGitStore,
} from '@renderer/stores/git'
import { useHostScope } from '@renderer/stores/host-scope'

/**
 * Explicit host override for GitHub references rendered outside a `ProjectPathContext`
 * (for example, side chats or composer link chips without a selected project).
 */
export const GitHostContext = createContext<string | null | undefined>(undefined)

/**
 * The host whose `gh` CLI and GitHub reference cache apply here: an explicit override if given,
 * then `GitHostContext`, then the current project/preview/session's host, else the active
 * `HostScope`'s host.
 */
export function useGitHostId(explicit?: string | null): string | null {
  const fromGitHost = useContext(GitHostContext)
  const projectPath = useContext(ProjectPathContext)
  const preview = useContext(PreviewFileContext)
  const sessionId = useContext(SessionIdContext)
  const scope = useHostScope()
  if (explicit !== undefined) return explicit
  if (fromGitHost !== undefined) return fromGitHost
  if (projectPath) return hostOfPath(projectPath)
  if (preview?.projectPath) return hostOfPath(preview.projectPath)
  if (sessionId) return sessionHost(sessionId)
  return scope.hostId
}

/** What a reference names once gh has described it. */
export type ReferenceData =
  | { kind: 'pull'; pr: PullRequest }
  | { kind: 'issue'; issue: Issue }
  | { kind: 'stack'; stack: PullRequestStack }

/** The details of a reference, an issue address GitHub answered with a pull request included. */
export function useReferenceData(
  ref: GitHubReference,
  explicitHostId?: string | null,
): {
  data: ReferenceData | null
  error: string | null
  errorKind: ReferenceErrorKind | null
  stackUnavailable: StackUnavailableReason | null
} {
  const hostId = useGitHostId(explicitHostId)
  const pr = useGitStore((s) =>
    ref.kind !== 'stack' ? pullRequestOf(s, hostId, ref.url) : undefined,
  )
  const issue = useGitStore((s) => (ref.kind === 'issue' ? issueOf(s, hostId, ref.url) : undefined))
  const stack = useGitStore((s) => (ref.kind === 'stack' ? stackOf(s, hostId, ref.url) : undefined))
  const stackUnavailable = useGitStore((s) =>
    ref.kind === 'stack' ? stackUnavailableOf(s, hostId, ref.url) : null,
  )
  const error = useGitStore((s) => referenceErrorOf(s, hostId, ref.url))
  const errorKind = useGitStore((s) => referenceErrorKindOf(s, hostId, ref.url))
  if (pr)
    return { data: { kind: 'pull', pr }, error: null, errorKind: null, stackUnavailable: null }
  if (issue)
    return { data: { kind: 'issue', issue }, error: null, errorKind: null, stackUnavailable: null }
  if (stack)
    return { data: { kind: 'stack', stack }, error: null, errorKind: null, stackUnavailable: null }
  return { data: null, error, errorKind, stackUnavailable }
}

import {
  findProjectForRepoPath,
  isPathWithinRepo,
  isSingleRootRepoProject,
  normalizeRepoPathKey,
} from '@renderer/stores/project-repos'
import { useProjectsStore } from '@renderer/stores/projects'

/** The repository of the project a reply belongs to, which a bare `#12` and the short form name. */
export function useProjectRepository(): { owner: string; repo: string } | null {
  const projectPath = useContext(ProjectPathContext)
  const projects = useProjectsStore((s) => s.projects)
  return useGitStore((s) => {
    if (!projectPath) return null
    const direct = s.status[projectPath]?.remote?.github ?? null
    if (direct) return direct
    const owner = findProjectForRepoPath(projects, projectPath)
    if (!owner || isSingleRootRepoProject(owner)) return null
    const summaries = s.repositories[owner.path]
    if (!summaries || summaries.length === 0) return null
    let best: { owner: string; repo: string } | null = null
    let bestLen = -1
    for (const summary of summaries) {
      if (summary.failed || !summary.github) continue
      if (isPathWithinRepo(projectPath, summary.root)) {
        const len = normalizeRepoPathKey(summary.root).length
        if (len > bestLen) {
          best = summary.github
          bestLen = len
        }
      }
    }
    if (best) return best
    // Single discovered sub-repository under a plain project root acts as the project's repository.
    const valid = summaries.filter((summary) => !summary.failed)
    return valid.length === 1 ? (valid[0]!.github ?? null) : null
  })
}

function sameRepository(ref: GitHubReference, repo: { owner: string; repo: string } | null) {
  return (
    !!repo &&
    repo.owner.toLowerCase() === ref.owner.toLowerCase() &&
    repo.repo.toLowerCase() === ref.repo.toLowerCase()
  )
}

/**
 * `#12` (or `Stack #12` for a pull request stack, whose numbering is separate from issues/PRs)
 * in the project's own repository, else qualified with `owner/repo`.
 */
export function shortReference(
  ref: GitHubReference,
  repo: { owner: string; repo: string } | null,
): string {
  if (ref.kind === 'stack') {
    return sameRepository(ref, repo)
      ? `Stack #${ref.number}`
      : `${ref.owner}/${ref.repo} Stack #${ref.number}`
  }
  return sameRepository(ref, repo) ? `#${ref.number}` : `${ref.owner}/${ref.repo}#${ref.number}`
}

/** One-line title or summary shown next to a bare GitHub reference link or chip. */
export function referenceTitleOf(data: ReferenceData | null, t: TFunction<'git'>): string | null {
  if (!data) return null
  if (data.kind === 'pull') return data.pr.title || null
  if (data.kind === 'issue') return data.issue.title || null
  const { stack } = data
  if (stack.title) return stack.title
  if (stack.pullRequests.length > 0 && stack.base) {
    return t('ref.stackSummary', { count: stack.pullRequests.length, base: stack.base })
  }
  if (stack.pullRequests.length > 0) {
    return t('ref.stackPrCount', { count: stack.pullRequests.length })
  }
  return stack.base ? `→ ${stack.base}` : null
}
