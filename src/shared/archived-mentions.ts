// Finds archived sessions by keyword for the composer's `@` menu. The host matches the query
// against all it has archived, so a session is found however long ago it was archived.

import type {
  ArchivedSessionsPage,
  HostParams,
  SessionSummary,
  SessionSummaryResult,
} from './agent-host'

/** As many matches as a search collects before it stops asking for more pages. */
export const ARCHIVED_MENTION_MATCHES = 100
/** The host's largest page, for the pages after the first. */
const NEXT_PAGE_SIZE = 200

export interface ArchivedMentionSearch {
  query: string
  /** The project of the composer when it is on this host, whose sessions are listed first. */
  projectPath?: string | null
  fetchPage: (params: HostParams<'sessions.listArchived'>) => Promise<ArchivedSessionsPage>
  fetchSummary: (sessionId: string) => Promise<SessionSummaryResult>
  /** A session the window already has. */
  known: (sessionId: string) => SessionSummary | undefined
  /** Whether the menu can list a session; `lookup` finds its parents. */
  mentionable: (
    summary: SessionSummary,
    lookup: (sessionId: string) => SessionSummary | undefined,
  ) => boolean
  cancelled: () => boolean
  enough?: number
}

export interface ArchivedMentionMatches {
  /** The sessions the host found that the menu can list. */
  matches: SessionSummary[]
  /** Parents of the matches the window does not have, which tell what a match belongs to. */
  parents: SessionSummary[]
}

/**
 * Searches one host. Most of what a host archives may be Bots' own work, which the menu leaves
 * out, so it reads on until it has `enough` sessions to list. When that leaves some out, the
 * composer's project is searched on its own too, since the menu can be narrowed to it.
 */
export async function searchArchivedMentions(
  search: ArchivedMentionSearch,
): Promise<ArchivedMentionMatches> {
  const { query, projectPath, fetchPage, fetchSummary, known, mentionable, cancelled } = search
  const enough = search.enough ?? ARCHIVED_MENTION_MATCHES
  const matches = new Map<string, SessionSummary>()
  const parents = new Map<string, SessionSummary>()
  const asked = new Set<string>()
  const lookup = (id: string) => known(id) ?? matches.get(id) ?? parents.get(id)

  const loadParents = async (found: readonly SessionSummary[]): Promise<void> => {
    const missing = new Set<string>()
    for (const { parentId } of found) {
      if (parentId !== null && !asked.has(parentId) && !lookup(parentId)) missing.add(parentId)
    }
    await Promise.all(
      [...missing].map(async (id) => {
        asked.add(id)
        // A parent that cannot be read counts as private, which only leaves its session out.
        const answer = await fetchSummary(id).catch(() => null)
        for (const summary of [...(answer?.related ?? []), answer?.summary]) {
          if (summary) parents.set(summary.id, summary)
        }
      }),
    )
  }

  /** Whether every match was read. */
  const read = async (scope: { projectPath?: string }): Promise<boolean> => {
    let cursor: string | null = null
    let listed = 0
    do {
      const page: ArchivedSessionsPage = await fetchPage({
        query,
        includeDescendants: true,
        limit: cursor === null ? ARCHIVED_MENTION_MATCHES : NEXT_PAGE_SIZE,
        ...scope,
        ...(cursor === null ? {} : { cursor }),
      })
      if (cancelled()) return true
      const found = page.items.map((item) => item.summary)
      await loadParents(found)
      if (cancelled()) return true
      for (const summary of found) {
        if (!mentionable(summary, lookup)) continue
        matches.set(summary.id, summary)
        listed++
      }
      cursor = page.nextCursor === cursor ? null : page.nextCursor
    } while (cursor !== null && listed < enough)
    return cursor === null
  }

  const complete = await read({})
  if (!complete && projectPath) await read({ projectPath })
  return { matches: [...matches.values()], parents: [...parents.values()] }
}
