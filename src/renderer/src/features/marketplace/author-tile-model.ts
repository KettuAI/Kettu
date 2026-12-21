// Who made a listing, as its tile needs to know, for listings without an icon of their own: the
// publisher on the Marketplace, the organization behind a catalog server, or the owner of the
// GitHub repository it came from.

/** Who made a listing, as far as its tile needs to know. */
export interface TileAuthor {
  /** The name or handle shown, whose first letters stand in for a missing avatar. */
  name: string
  /** A person's avatar is round; an organization's, and a repository owner's, a rounded square. */
  kind: 'person' | 'org'
  /** The avatar as a data URL, when the directory provides one. */
  avatar?: string | null
  /** What fixes the color of the initials, such as the account's handle; `name` when absent. */
  key?: string
}

/** The author of a Marketplace listing by its publisher handle; Kettu's own publisher is an org. */
export function publisherAuthor(
  handle: string | null | undefined,
  options: { official?: boolean; avatar?: string | null } = {},
): TileAuthor | null {
  const name = handle?.replace(/^@/, '').trim()
  if (!name) return null
  return {
    name,
    kind: options.official ? 'org' : 'person',
    key: name.toLowerCase(),
    ...(options.avatar ? { avatar: options.avatar } : {}),
  }
}

/** The author of a catalog server: the organization that publishes it. */
export function organizationAuthor(name: string | null | undefined): TileAuthor | null {
  const trimmed = name?.trim()
  if (!trimmed) return null
  return { name: trimmed, kind: 'org', key: trimmed.toLowerCase() }
}

/**
 * The owner of the GitHub repository a listing was added from (`owner/repo` or a github.com
 * address), drawn as a rounded square since an owner may be a person or an organization.
 */
export function githubOwnerAuthor(source: string | null | undefined): TileAuthor | null {
  if (!source) return null
  const match =
    /github\.com[/:]([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\b/i.exec(source) ??
    /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/[A-Za-z0-9._-]+/.exec(source.trim())
  const owner = match?.[1]
  if (!owner) return null
  return { name: owner, kind: 'org', key: `github:${owner.toLowerCase()}` }
}

/** One or two letters for a name: the first letters of its first two words, else its first. */
export function authorInitials(name: string): string {
  const words = name
    .trim()
    .split(/[\s._-]+/u)
    .filter(Boolean)
  const first = Array.from(words[0] ?? name.trim())[0] ?? '?'
  if (words.length < 2 || /\p{Script=Han}/u.test(first)) return first
  const second = Array.from(words[1]!)[0] ?? ''
  return `${first}${second}`.toUpperCase()
}
