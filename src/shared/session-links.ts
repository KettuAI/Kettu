// Issues and pull requests linked to a session on purpose, by its user or its agent, as against the
// references Kettu only finds in what was said or on the session's branch.

import { githubReferenceFromLink, githubReferenceOf, type GitHubReference } from './git'

/** How many links a session keeps; one more is refused rather than dropping an older one. */
export const MAX_SESSION_LINKS = 64

export type SessionLinkKind = 'issue' | 'pull'

/** Who linked it: the user in the app, or the session's agent through its tools. */
export type SessionLinkSource = 'user' | 'agent'

/** What a session's summary says of its links. */
export interface SessionLinkFields {
  /** Issues and pull requests linked to it on purpose; absent from older hosts. */
  links?: SessionLink[]
}

/** The host methods that change which references a session shows. */
export interface SessionLinksContract {
  // Detaches a GitHub PR, issue or stack URL from the session's board and sidebar references.
  'sessions.dismissReference': { params: { sessionId: string; url: string }; result: void }
  // Links an issue or pull request to the session, or unlinks it, by its canonical github.com URL.
  'sessions.linkReference': {
    params: { sessionId: string; url: string; linked: boolean }
    result: void
  }
}

/** A link of a session, oldest first in its list. */
export interface SessionLink {
  /** The canonical github.com URL of the issue or pull request. */
  url: string
  at: number
  by: SessionLinkSource
}

/**
 * What names an issue or pull request across casing and across its `/issues/` and `/pull/` URLs,
 * which GitHub numbers alike: `owner/repo#12`, in lower case.
 */
export function sessionLinkKey(ref: Pick<GitHubReference, 'owner' | 'repo' | 'number'>): string {
  return `${ref.owner}/${ref.repo}#${ref.number}`.toLowerCase()
}

const SHORTHAND = /^([\w.-]+)\/([\w.-]+)#(\d+)$/

/** Whether `text` is `owner/repo#12`, which names no kind: an issue and a pull request alike. */
export function isSessionLinkShorthand(text: string): boolean {
  return SHORTHAND.test(text.trim())
}

/**
 * The issue or pull request a link names, by its canonical URL, from a github.com link to it or
 * to a part of it, or from `owner/repo#12`, which takes `kind`. Null for anything else, a stack
 * included.
 */
export function sessionLinkReferenceOf(
  input: string,
  kind: SessionLinkKind = 'issue',
): (GitHubReference & { kind: SessionLinkKind }) | null {
  const text = input.trim()
  const short = SHORTHAND.exec(text)
  const ref = short
    ? githubReferenceOf(
        `https://github.com/${short[1]}/${short[2]}/${kind === 'pull' ? 'pull' : 'issues'}/${Number(short[3])}`,
      )
    : githubReferenceFromLink(/^(?:www\.)?github\.com\//i.test(text) ? `https://${text}` : text)
  if (!ref || ref.kind === 'stack') return null
  return { ...ref, kind: ref.kind }
}
