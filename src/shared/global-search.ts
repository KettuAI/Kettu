// Pure matching, filtering, ranking and grouping helpers for global Cmd/Ctrl+K search.
// Shared across runtimes (no DOM or Node globals) so matching logic is directly unit-tested.

import type { SessionSummary } from './agent-host'
import { botWorkVisibility, type BotView } from './bots'
import { fold, foldBulk, foldText, queryWords } from './search-fold'

export type GlobalSearchKind =
  | 'session'
  | 'bot'
  | 'task'
  | 'workflow'
  | 'conversation'
  | 'artifact'
  | 'routine'
  | 'project'
  | 'section'
  | 'action'
  | 'pluginAction'

export type GlobalSearchScope =
  | 'all'
  | 'sessions'
  | 'bots'
  | 'tasks'
  | 'workflows'
  | 'conversations'
  | 'artifacts'
  | 'routines'
  | 'projects'
  | 'settings'

export const GLOBAL_SEARCH_SCOPES: readonly GlobalSearchScope[] = [
  'all',
  'sessions',
  'bots',
  'tasks',
  'workflows',
  'conversations',
  'artifacts',
  'routines',
  'projects',
  'settings',
]

export const GLOBAL_SCOPE_KIND: Record<Exclude<GlobalSearchScope, 'all'>, GlobalSearchKind> = {
  sessions: 'session',
  bots: 'bot',
  tasks: 'task',
  workflows: 'workflow',
  conversations: 'conversation',
  artifacts: 'artifact',
  routines: 'routine',
  projects: 'project',
  settings: 'section',
}

/** The order of the groups while All shows matches. */
export const GLOBAL_GROUP_ORDER: readonly GlobalSearchKind[] = [
  'session',
  'bot',
  'task',
  'workflow',
  'conversation',
  'artifact',
  'routine',
  'project',
  'action',
  'pluginAction',
  'section',
]

/** The kinds the empty All view lists as Recent; the rest have no recency worth ranking. */
export const GLOBAL_RECENT_KINDS: ReadonlySet<GlobalSearchKind> = new Set([
  'session',
  'bot',
  'task',
  'artifact',
  'routine',
])

/** Scopes that include session or conversation entries and therefore expose the archived toggle. */
export function scopeSupportsArchivedFilter(scope: GlobalSearchScope): boolean {
  return scope === 'all' || scope === 'sessions' || scope === 'conversations'
}

/** Collapses multi-line whitespace into a compact single-line snippet for search rows and indexing. */
export function normalizeSearchSnippet(text: string | null | undefined): string {
  if (!text) return ''
  return text.replace(/\s+/g, ' ').trim()
}

/** Formats a Bot handle as `@handle`, returning null when blank. */
export function botHandleTag(handle: string | null | undefined): string | null {
  if (!handle) return null
  const clean = handle.trim().replace(/^@+/, '')
  return clean ? `@${clean}` : null
}

/** The text that matching reads for an entry: its title, meta and anything else it is found by. */
export function haystackOf(...parts: readonly (string | null | undefined)[]): string {
  return foldBulk(parts.filter(Boolean).join('\n'))
}

/** Builds the folded search haystack for a created Bot (name, @handle, handle, bio, and host). */
export function buildBotSearchHaystack(params: {
  name: string
  handle: string
  description?: string | null
  host?: string | null
}): string {
  const handleTag = botHandleTag(params.handle)
  const rawHandle = handleTag ? handleTag.slice(1) : null
  const bio = normalizeSearchSnippet(params.description)
  return haystackOf(params.name, handleTag, rawHandle, bio, params.host)
}

/** Builds the folded search haystack for a launched workflow task instance. */
export function buildTaskSearchHaystack(params: {
  title: string
  workflowName: string
  project?: string | null
  host?: string | null
  branch?: string | null
}): string {
  return haystackOf(params.title, params.workflowName, params.project, params.host, params.branch)
}

/** Whether a launched workflow task instance should be indexed in global search. */
export function isTaskSearchable(
  task: { archivedAt: number | null; projectPath: string },
  isProjectArchived: (projectPath: string) => boolean,
): boolean {
  return !task.archivedAt && !isProjectArchived(task.projectPath)
}

/**
 * Whether a session summary is eligible for global search given the current `includeArchived`
 * toggle. Subagents, prepared drafts, missing sessions and empty archived Bot main chats stay
 * excluded; archived sessions and sessions in archived projects are included only when requested.
 */
export function isSessionSearchable(params: {
  origin: SessionSummary['origin']
  bot?: SessionSummary['bot']
  botConfig?: Pick<BotView, 'showWorkInProjects'> | null
  botWorkVisible?: boolean
  prepared?: unknown
  missing?: boolean
  empty?: boolean
  archived: boolean
  includeArchived: boolean
}): boolean {
  if (params.origin === 'subagent' || Boolean(params.prepared) || Boolean(params.missing)) {
    return false
  }
  if (params.origin === 'bot_work') {
    const visible =
      params.botWorkVisible !== undefined
        ? params.botWorkVisible
        : botWorkVisibility({ origin: 'bot_work', bot: params.bot }, params.botConfig) === 'project'
    if (!visible) return false
  }
  if (params.archived) {
    if (!params.includeArchived) return false
    if (params.origin === 'bot_main' && params.empty === true) return false
  }
  return true
}

/** Whether every folded word of a query appears inside `haystack`. */
export function matchesSearchWords(haystack: string, words: readonly string[]): boolean {
  return words.every((word) => haystack.includes(word))
}

/** The text cut around the words, each run flagged as a match or not. */
export function markParts(
  text: string,
  words: readonly string[],
): { text: string; match: boolean }[] {
  if (words.length === 0) return [{ text, match: false }]
  const folded = fold(text)
  const marked = new Array<boolean>(text.length).fill(false)
  for (const word of words) {
    for (let at = folded.text.indexOf(word); at >= 0; at = folded.text.indexOf(word, at + 1)) {
      marked.fill(true, folded.from[at]!, folded.from[at + word.length]!)
    }
  }
  const parts: { text: string; match: boolean }[] = []
  for (let i = 0; i < text.length; i++) {
    const last = parts.at(-1)
    if (last && last.match === marked[i]) last.text += text[i]
    else parts.push({ text: text[i]!, match: marked[i]! })
  }
  return parts
}

export interface SearchableEntry {
  kind: GlobalSearchKind
  title: string
  haystack: string
  /** Optional folded primary text (e.g. title and @handle) boosted above secondary metadata hits. */
  primary?: string
  /** Optional folded exact-match keys (e.g. `@handle`, `handle`, title) ranked highest. */
  exactTerms?: readonly string[]
  at: number
}

/**
 * Computes a deterministic match tier for a non-empty query:
 * 3 = exact title or handle match, 2 = all query words appear in primary text, 1 = haystack hit.
 */
export function searchMatchScore(
  entry: SearchableEntry,
  foldedQuery: string,
  words: readonly string[],
): number {
  if (words.length === 0 || entry.kind === 'conversation') return 0
  const primary = entry.primary ?? foldText(entry.title)
  if (foldedQuery) {
    if (primary === foldedQuery) return 3
    if (entry.exactTerms?.some((term) => term === foldedQuery)) return 3
    if (
      entry.primary !== undefined &&
      !entry.exactTerms &&
      primary.includes('\n') &&
      foldText(entry.title) === foldedQuery
    ) {
      return 3
    }
  }
  if (words.every((word) => primary.includes(word))) return 2
  return 1
}

/** Filters entries for a query; conversation entries are already matched on the host. */
export function filterSearchEntries<T extends SearchableEntry>(
  entries: readonly T[],
  words: readonly string[],
): T[] {
  if (words.length === 0) return [...entries]
  return entries.filter(
    (entry) => entry.kind === 'conversation' || matchesSearchWords(entry.haystack, words),
  )
}

/** Sorts entries by match relevance tier first (when a query is active), then recency descending. */
export function sortSearchEntries<T extends SearchableEntry>(
  entries: T[],
  query: string,
  words: readonly string[],
): T[] {
  if (words.length === 0) {
    return entries.sort((a, b) => b.at - a.at)
  }
  const foldedQuery = queryWords(query).join(' ')
  const scored = entries.map((entry, index) => ({
    entry,
    score: searchMatchScore(entry, foldedQuery, words),
    index,
  }))
  scored.sort((a, b) => {
    const scoreDiff = b.score - a.score
    if (scoreDiff !== 0) return scoreDiff
    const atDiff = b.entry.at - a.entry.at
    if (atDiff !== 0) return atDiff
    return a.index - b.index
  })
  for (let i = 0; i < scored.length; i++) {
    entries[i] = scored[i]!.entry
  }
  return entries
}
