import type { SessionFindMatch } from '@shared/agent-host'

/** The active occurrence the find bar is positioned at: a matching entry and its 0-based index. */
export interface FindCursor {
  entryId: string
  occurrence: number
}

/** Resolved position of a cursor across all matching entries and their effective occurrence counts. */
export interface ResolvedCursor {
  match: SessionFindMatch
  matchIndex: number
  /** Clamped 0-based occurrence index inside `match`. */
  occurrence: number
  /** Effective occurrence count of `match`. */
  entryCount: number
  /** 0-based global occurrence index across all `matches`. */
  globalIndex: number
  /** Total occurrences across all `matches`. */
  total: number
}

/** Next target chosen by stepping forward or backward across occurrences. */
export interface StepResult {
  match: SessionFindMatch
  occurrence: number
  /**
   * True when stepping backward into a different entry so that if the entry mounts or expands
   * later with a different DOM occurrence count, reveal aligns to its last occurrence.
   */
  preferLast: boolean
}

/**
 * Effective occurrence count for one matching entry: uses the live DOM count when positive,
 * otherwise falls back to the host's reported occurrence count (at least 1).
 */
export function occurrenceCountOf(
  match: SessionFindMatch,
  domCounts: ReadonlyMap<string, number>,
): number {
  const measured = domCounts.get(match.entryId)
  if (measured !== undefined && measured > 0) return measured
  return Math.max(1, match.occurrences ?? 1)
}

/** Total occurrence count across all matching entries. */
export function totalOccurrencesOf(
  matches: readonly SessionFindMatch[],
  domCounts: ReadonlyMap<string, number>,
): number {
  let total = 0
  for (const match of matches) total += occurrenceCountOf(match, domCounts)
  return total
}

/**
 * Resolves `cursor` against `matches` and `domCounts`, clamping its in-entry occurrence index
 * into `[0, entryCount - 1]`. Returns null when `cursor` is null or its entry is missing.
 */
export function resolveCursor(
  matches: readonly SessionFindMatch[],
  cursor: FindCursor | null,
  domCounts: ReadonlyMap<string, number>,
): ResolvedCursor | null {
  if (!cursor || matches.length === 0) return null
  let offset = 0
  let found: {
    match: SessionFindMatch
    matchIndex: number
    offset: number
    entryCount: number
  } | null = null
  for (let i = 0; i < matches.length; i++) {
    const match = matches[i]!
    const entryCount = occurrenceCountOf(match, domCounts)
    if (!found && match.entryId === cursor.entryId) {
      found = { match, matchIndex: i, offset, entryCount }
    }
    offset += entryCount
  }
  if (!found) return null
  const occurrence = Math.max(0, Math.min(cursor.occurrence, found.entryCount - 1))
  return {
    match: found.match,
    matchIndex: found.matchIndex,
    occurrence,
    entryCount: found.entryCount,
    globalIndex: found.offset + occurrence,
    total: offset,
  }
}

/**
 * Steps one occurrence forward (`direction = 1`) or backward (`direction = -1`), moving through
 * every occurrence inside the current entry in document order before advancing to the next or
 * previous matching entry and wrapping at list boundaries.
 */
export function stepCursor(
  matches: readonly SessionFindMatch[],
  cursor: FindCursor | null,
  direction: 1 | -1,
  domCounts: ReadonlyMap<string, number>,
): StepResult | null {
  if (matches.length === 0) return null
  const resolved = resolveCursor(matches, cursor, domCounts)
  if (!resolved) {
    if (direction === 1) {
      return { match: matches[0]!, occurrence: 0, preferLast: false }
    }
    const last = matches.at(-1)!
    return {
      match: last,
      occurrence: occurrenceCountOf(last, domCounts) - 1,
      preferLast: true,
    }
  }
  const { match, matchIndex, occurrence, entryCount } = resolved
  if (direction === 1) {
    if (occurrence + 1 < entryCount) {
      return { match, occurrence: occurrence + 1, preferLast: false }
    }
    const nextMatch = matches[(matchIndex + 1) % matches.length]!
    return { match: nextMatch, occurrence: 0, preferLast: false }
  }
  if (occurrence > 0) {
    return { match, occurrence: occurrence - 1, preferLast: false }
  }
  const prevMatch = matches[(matchIndex - 1 + matches.length) % matches.length]!
  return {
    match: prevMatch,
    occurrence: occurrenceCountOf(prevMatch, domCounts) - 1,
    preferLast: prevMatch.entryId !== match.entryId,
  }
}

/**
 * Keeps DOM-reconciled counts for entries that remain in `nextMatches` with unchanged host
 * occurrence counts, dropping removed or updated entries so live DOM scans re-measure them.
 */
export function pruneDomCounts(
  prev: ReadonlyMap<string, number>,
  prevMatches: readonly SessionFindMatch[] | undefined,
  nextMatches: readonly SessionFindMatch[],
): Map<string, number> {
  if (prev.size === 0 || !prevMatches || prevMatches.length === 0) return new Map()
  const prevByEntry = new Map(prevMatches.map((m) => [m.entryId, m.occurrences]))
  const next = new Map<string, number>()
  for (const match of nextMatches) {
    const measured = prev.get(match.entryId)
    if (measured !== undefined && prevByEntry.get(match.entryId) === match.occurrences) {
      next.set(match.entryId, measured)
    }
  }
  return next
}

/** Whether a refresh found the same messages with the same counts, so nothing needs drawing. */
export function sameMatches(
  a: readonly SessionFindMatch[],
  b: readonly SessionFindMatch[],
): boolean {
  return (
    a.length === b.length &&
    a.every((match, i) => {
      const other = b[i]!
      return (
        match.entryId === other.entryId &&
        match.pos === other.pos &&
        match.occurrences === other.occurrences
      )
    })
  )
}
