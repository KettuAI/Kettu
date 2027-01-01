import type { SessionPullRequest } from '@shared/agent-host'
import { githubReferenceOf } from '@shared/git'
import type { GitServiceApi } from '../git/api'
import type { SessionRecord } from '../storage'

export function githubReferenceKey(url: string): string | null {
  const ref = githubReferenceOf(url)
  if (!ref) return null
  const scope = ref.kind === 'stack' ? 'stack:' : ''
  return `${scope}${ref.owner}/${ref.repo}#${ref.number}`.toLowerCase()
}

export function dismissedReferenceKeys(
  record: Pick<SessionRecord, 'dismissedReferences'>,
): Set<string> {
  const keys = new Set<string>()
  for (const url of record.dismissedReferences ?? []) {
    const key = githubReferenceKey(url)
    if (key) keys.add(key)
  }
  return keys
}

/**
 * A row's pull requests: the ones linked to it, the latest link first, then the ones it opened,
 * newest first. Its branch's comes last, and only while none is linked: a branch several sessions
 * share names no session's work, which a link does.
 */
export function sessionPullRequests(
  record: SessionRecord,
  branchUrl: string | null,
  git: GitServiceApi | null,
): SessionPullRequest[] {
  const dismissed = dismissedReferenceKeys(record)
  const linked = (record.links ?? [])
    .map((link) => link.url)
    .filter((url) => githubReferenceOf(url)?.kind === 'pull')
    .reverse()
  const urls = [...linked, ...[...(record.pullRequests ?? [])].reverse()]
  if (branchUrl && linked.length === 0) urls.push(branchUrl)
  const seen = new Set<string>()
  return urls.flatMap((url) => {
    const ref = githubReferenceOf(url)
    if (ref?.kind !== 'pull') return []
    const key = githubReferenceKey(url)
    if (key && (dismissed.has(key) || seen.has(key))) return []
    if (key) seen.add(key)
    const known = git?.knownPullRequest(url) ?? null
    return [
      {
        url,
        owner: ref.owner,
        repo: ref.repo,
        number: ref.number,
        state: known?.state ?? null,
        failing: known?.failing ?? false,
      },
    ]
  })
}
