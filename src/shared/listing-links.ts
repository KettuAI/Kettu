// The addresses a Marketplace item's author filled in: which of them a page may link to, and the
// new-issue page of a repository on GitHub. An address is untrusted text, so one that could pass
// for another site is not a link at all.

import { skillRepositoryId } from './marketplace'

/** Longer than any real homepage or repository, and still short enough to read whole. */
const MAX_LINK_CHARS = 512

/**
 * The address to link to, as the URL parser writes it, so what is shown is what opens; null for
 * one that is not https, carries a user name or a password, has a host outside ASCII, which could
 * be a look-alike of another, holds spaces, control or invisible characters, or is too long.
 */
export function authorLink(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text.length > MAX_LINK_CHARS || /[\p{C}\p{Z}\\]/u.test(text)) return null
  const authority = /^https:\/\/([^/?#]+)/i.exec(text)?.[1]
  // The parser turns letters such as full-width ones into ASCII, so the written host is checked.
  if (!authority || !/^[a-z0-9.:[\]-]+$/i.test(authority)) return null
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (url.hostname.split('.').some((label) => label.startsWith('xn--'))) return null
  // Characters outside ASCII are longer once escaped.
  return url.href.length <= MAX_LINK_CHARS ? url.href : null
}

/** `owner/repo` of an address that is exactly a repository's page on GitHub; null for any other. */
function githubRepository(link: string): string | null {
  const path = /^https:\/\/github\.com\/([^/?#]+\/[^/?#]+)\/?$/.exec(link)?.[1]
  const id = path ? skillRepositoryId(path.replace(/\.git$/, '')) : null
  return id ? `${id.owner}/${id.repo}` : null
}

/** Whether two links open the same page: the same address, or the same repository on GitHub. */
export function sameLink(a: string, b: string): boolean {
  const key = (link: string) => githubRepository(link)?.toLowerCase() ?? link.replace(/\/$/, '')
  return key(a) === key(b)
}

/** The links an item's page shows for its author; null for what they left out or cannot be one. */
export interface AuthorLinks {
  homepage: string | null
  repository: string | null
  /** The page for a new issue, only for a repository on GitHub. */
  feedback: string | null
}

/** An item's links from what its author filled in; a homepage that is the repository goes. */
export function authorLinks(filled: { homepage?: unknown; repository?: unknown }): AuthorLinks {
  const homepage = authorLink(filled.homepage)
  const repository = authorLink(filled.repository)
  const github = repository ? githubRepository(repository) : null
  return {
    homepage: homepage && repository && sameLink(homepage, repository) ? null : homepage,
    repository,
    feedback: github ? `https://github.com/${github}/issues/new` : null,
  }
}

/** A link's text: its whole address but the scheme, which is always https. */
export function linkText(link: string): string {
  return link.replace(/^https:\/\//, '').replace(/\/$/, '')
}
