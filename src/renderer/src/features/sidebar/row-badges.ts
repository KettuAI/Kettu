import type { SessionSummary } from '@shared/agent-host'
import { githubReferenceOf, type GitHubReference } from '@shared/git'
import { sessionLinkKey } from '@shared/session-links'

const BADGE_IN_USE =
  ':is([data-subagent-badge], [data-worktree-mark], [data-pr-badge], [data-issue-badge], [data-reminder-clock]):is(:hover, [data-popup-open])'

/** A row's card stays shut while the pointer is on one of its badges or a badge's own card shows. */
export function badgeInUse(row: HTMLElement | null): boolean {
  return !!row?.querySelector(BADGE_IN_USE)
}

/**
 * The issues linked to a session on purpose, the latest link first. A number the session also
 * has as a pull request shows as that, on the pull request badge, and not here too.
 */
export function linkedIssues(summary: Pick<SessionSummary, 'links' | 'prs'>): GitHubReference[] {
  const pulls = new Set((summary.prs ?? []).map((pr) => sessionLinkKey(pr)))
  return [...(summary.links ?? [])].reverse().flatMap((link) => {
    const ref = githubReferenceOf(link.url)
    return ref?.kind === 'issue' && !pulls.has(sessionLinkKey(ref)) ? [ref] : []
  })
}
