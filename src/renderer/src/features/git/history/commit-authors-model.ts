import type { TFunction } from 'i18next'
import type { CommitCoAuthor } from '@shared/git'

export interface CommitAuthorPerson {
  name: string
  email: string
  /** Optional source commit OID for multi-commit avatar stacks so each author resolves via their commit. */
  commitOid?: string
  /** Optional remote-reachability hint for the source commit. */
  onRemote?: boolean
}

/** Returns `[primaryAuthor, ...coAuthors]` for a commit, deduplicating e-mails case-insensitively. */
export function commitPeople(commit: {
  oid?: string
  onRemote?: boolean
  authorName: string
  authorEmail: string
  coAuthors?: readonly CommitCoAuthor[]
}): CommitAuthorPerson[] {
  const primary: CommitAuthorPerson = {
    name: commit.authorName,
    email: commit.authorEmail,
    ...(commit.oid !== undefined ? { commitOid: commit.oid } : {}),
    ...(commit.onRemote !== undefined ? { onRemote: commit.onRemote } : {}),
  }
  const coAuthors = commit.coAuthors
  if (!coAuthors || coAuthors.length === 0) return [primary]

  const seen = new Set<string>()
  const primaryKey = commit.authorEmail.trim().toLowerCase()
  if (primaryKey) seen.add(primaryKey)

  const people: CommitAuthorPerson[] = [primary]
  for (const coAuthor of coAuthors) {
    const key = coAuthor.email.trim().toLowerCase()
    if (key && seen.has(key)) continue
    if (key) seen.add(key)
    people.push({
      name: coAuthor.name,
      email: coAuthor.email,
      ...(commit.oid !== undefined ? { commitOid: commit.oid } : {}),
      ...(commit.onRemote !== undefined ? { onRemote: commit.onRemote } : {}),
    })
  }
  return people
}

/** Collects deduplicated authors and co-authors across a list of selected commits in order. */
export function commitsPeople(
  commits: ReadonlyArray<{
    oid?: string
    onRemote?: boolean
    authorName: string
    authorEmail: string
    coAuthors?: readonly CommitCoAuthor[]
  }>,
): CommitAuthorPerson[] {
  const seen = new Set<string>()
  const people: CommitAuthorPerson[] = []
  for (const commit of commits) {
    for (const person of commitPeople(commit)) {
      const key = person.email.trim().toLowerCase() || `name:${person.name.trim().toLowerCase()}`
      if (!key || seen.has(key)) continue
      seen.add(key)
      people.push(person)
    }
  }
  return people
}

/** Joins every author and co-author name with the locale separator for tooltips and row labels. */
export function formatCommitAuthorsList(
  people: readonly CommitAuthorPerson[],
  separator: string,
): string {
  return people.map((person) => person.name).join(separator)
}

/**
 * Formats the details author line:
 * - 1 person: `Lin Chen`
 * - 2 people: `Lin Chen 和 Mia Zhou` / `Lin Chen and Mia Zhou`
 * - 3+ people: `Lin Chen 等 3 人` / `Lin Chen and 2 others`
 */
export function formatCommitAuthorsSummary(
  people: readonly CommitAuthorPerson[],
  t: TFunction<'git'>,
): string {
  const first = people[0]?.name ?? ''
  if (people.length <= 1) return first
  if (people.length === 2) {
    return t('pane.history.authors.two', { first, second: people[1]!.name })
  }
  return t('pane.history.authors.many', {
    first,
    count: people.length,
    others: people.length - 1,
  })
}
