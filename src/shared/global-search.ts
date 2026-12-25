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

/** Inverse map from a search entry kind to its dedicated scope tab, when one exists. */
export const GLOBAL_KIND_SCOPE: Partial<
  Record<GlobalSearchKind, Exclude<GlobalSearchScope, 'all'>>
> = {
  session: 'sessions',
  bot: 'bots',
  task: 'tasks',
  workflow: 'workflows',
  conversation: 'conversations',
  artifact: 'artifacts',
  routine: 'routines',
  project: 'projects',
  section: 'settings',
}

/** Rows of Recent, the empty All view. */
export const GLOBAL_RECENT_LIMIT = 6
/** Rows per group while All shows matches. */
export const GLOBAL_ALL_GROUP_LIMIT = 3
/** Default rows of a single scope while the field is empty, and while it holds a query. */
export const GLOBAL_SCOPE_EMPTY_LIMIT = 20
export const GLOBAL_SCOPE_LIMIT = 50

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

/** Scopes that include session, conversation, or project entries and expose the archived toggle. */
export function scopeSupportsArchivedFilter(scope: GlobalSearchScope): boolean {
  return (
    scope === 'all' || scope === 'sessions' || scope === 'conversations' || scope === 'projects'
  )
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

/** What a sub-session is found by beside its own text: its parent's title. */
export interface SearchParent {
  title: string
  /** The folded text of the session without its parent's title. */
  own: string
}

/**
 * The folded text a session is found by. An archived one is also found by its parent's title and
 * its Bot, as `sessions.listArchived` finds it on the host.
 */
export function buildSessionSearchText(params: {
  title: string
  project?: string | null
  host?: string | null
  branch?: string | null
  description?: string | null
  archived?: { parentTitle: string | null; bot?: SessionSummary['bot'] } | null
}): { haystack: string; parent?: SearchParent } {
  const { title, project, host, branch, description, archived } = params
  const bot = archived?.bot
  const own = haystackOf(
    title,
    project,
    host,
    branch,
    description,
    bot?.botName,
    botHandleTag(bot?.botHandle),
  )
  const parentTitle = archived?.parentTitle
  if (!parentTitle) return { haystack: own }
  return { haystack: `${own}\n${foldBulk(parentTitle)}`, parent: { title: parentTitle, own } }
}

/** The parent's title when a session that matches `words` does so only with it, else null. */
export function parentThatMatched(
  parent: SearchParent | undefined,
  words: readonly string[],
): string | null {
  return parent && !matchesSearchWords(parent.own, words) ? parent.title : null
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

/** Whether a project should appear in global search given the current `includeArchived` toggle. */
export function isProjectSearchable(params: {
  missing?: boolean
  archived: boolean
  includeArchived: boolean
}): boolean {
  return !params.missing && (!params.archived || params.includeArchived)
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

/** Expansion key for revealing every result inside a dedicated scope tab. */
export function scopeExpandKey(scope: Exclude<GlobalSearchScope, 'all'>): string {
  return `scope:${scope}`
}

/**
 * Slices a dedicated scope's matched entries to its default cap unless the user explicitly
 * expanded that scope (for example by clicking "Show all N" from All or from the scope footer).
 */
export function selectScopeEntries<T>(
  items: readonly T[],
  scope: Exclude<GlobalSearchScope, 'all'>,
  hasQuery: boolean,
  expanded: ReadonlySet<string>,
): T[] {
  if (expanded.has(scopeExpandKey(scope))) return [...items]
  const limit = hasQuery ? GLOBAL_SCOPE_LIMIT : GLOBAL_SCOPE_EMPTY_LIMIT
  return items.slice(0, limit)
}

export type GlobalGroupKey = GlobalSearchKind | 'recent' | `plugin:${string}`

export interface GlobalResultGroup<T, TPlugin = unknown> {
  key: GlobalGroupKey
  items: T[]
  total: number
  plugin?: TPlugin
}

export interface GlobalSearchResults<T, TPlugin = unknown> {
  groups: GlobalResultGroup<T, TPlugin>[]
  counts: Record<GlobalSearchScope, number>
  words: string[]
}

const NO_EXPANDED_GROUPS: ReadonlySet<string> = new Set()

function byEntryRecency(a: SearchableEntry, b: SearchableEntry): number {
  return b.at - a.at
}

/**
 * Pure filtering, ranking, counting, grouping and expansion engine for global search.
 */
export function runGlobalSearch<T extends SearchableEntry, TPlugin = unknown>(
  entries: readonly T[],
  query: string,
  scope: GlobalSearchScope,
  expanded: ReadonlySet<string> = NO_EXPANDED_GROUPS,
  pluginGroupOf?: (entry: T) => { key: `plugin:${string}`; plugin: TPlugin } | null,
): GlobalSearchResults<T, TPlugin> {
  const words = queryWords(query)
  const found = filterSearchEntries(entries, words)

  const byKind = new Map<GlobalSearchKind, T[]>()
  for (const entry of found) {
    const list = byKind.get(entry.kind)
    if (list) list.push(entry)
    else byKind.set(entry.kind, [entry])
  }
  for (const list of byKind.values()) sortSearchEntries(list, query, words)

  const counts: Record<GlobalSearchScope, number> = {
    all: found.length,
    sessions: byKind.get('session')?.length ?? 0,
    bots: byKind.get('bot')?.length ?? 0,
    tasks: byKind.get('task')?.length ?? 0,
    workflows: byKind.get('workflow')?.length ?? 0,
    conversations: byKind.get('conversation')?.length ?? 0,
    artifacts: byKind.get('artifact')?.length ?? 0,
    routines: byKind.get('routine')?.length ?? 0,
    projects: byKind.get('project')?.length ?? 0,
    settings: byKind.get('section')?.length ?? 0,
  }

  const groupsOfKind = (
    kind: GlobalSearchKind,
    items: readonly T[],
    limit: number,
  ): GlobalResultGroup<T, TPlugin>[] => {
    if (items.length === 0) return []
    if (kind !== 'pluginAction') {
      const shown = kind === 'action' && expanded.has(kind) ? [...items] : items.slice(0, limit)
      return [{ key: kind, items: shown, total: items.length }]
    }
    const byPlugin = new Map<`plugin:${string}`, { items: T[]; plugin?: TPlugin }>()
    for (const entry of items) {
      const info = pluginGroupOf?.(entry)
      if (!info) continue
      const existing = byPlugin.get(info.key)
      if (existing) existing.items.push(entry)
      else byPlugin.set(info.key, { items: [entry], plugin: info.plugin })
    }
    return [...byPlugin].map(([key, bucket]) => ({
      key,
      items: expanded.has(key) ? [...bucket.items] : bucket.items.slice(0, limit),
      total: bucket.items.length,
      ...(bucket.plugin !== undefined ? { plugin: bucket.plugin } : {}),
    }))
  }

  const groups: GlobalResultGroup<T, TPlugin>[] = []
  if (scope !== 'all') {
    const kind = GLOBAL_SCOPE_KIND[scope]
    const items = byKind.get(kind) ?? []
    if (items.length > 0) {
      groups.push({
        key: kind,
        items: selectScopeEntries(items, scope, words.length > 0, expanded),
        total: items.length,
      })
    }
  } else if (words.length === 0) {
    const recent = found.filter((entry) => GLOBAL_RECENT_KINDS.has(entry.kind)).sort(byEntryRecency)
    if (recent.length > 0) {
      const items = recent.slice(0, GLOBAL_RECENT_LIMIT)
      groups.push({ key: 'recent', items, total: items.length })
    }
    const actions = byKind.get('action') ?? []
    if (actions.length > 0) groups.push({ key: 'action', items: actions, total: actions.length })
    groups.push(
      ...groupsOfKind('pluginAction', byKind.get('pluginAction') ?? [], GLOBAL_ALL_GROUP_LIMIT),
    )
  } else {
    for (const kind of GLOBAL_GROUP_ORDER) {
      groups.push(...groupsOfKind(kind, byKind.get(kind) ?? [], GLOBAL_ALL_GROUP_LIMIT))
    }
  }
  return { groups, counts, words }
}

export type GroupMoreAction =
  | { kind: 'scope'; scope: Exclude<GlobalSearchScope, 'all'> }
  | { kind: 'expand'; expandKey: string }

/**
 * Decides what trailing "Show all N" action row a result group needs when `totalCount > shownCount`.
 * In `all`, groups with a dedicated scope switch into (and expand) that scope; plugin groups and
 * scope-less groups (such as actions) expand in place. In a dedicated scope tab, remaining results
 * past the initial cap always get an in-place expand row.
 */
export function resolveGroupMoreAction(params: {
  scope: GlobalSearchScope
  groupKey: string
  isPluginGroup: boolean
  shownCount: number
  totalCount: number
}): GroupMoreAction | null {
  if (params.totalCount <= params.shownCount) return null
  if (params.scope !== 'all') {
    return { kind: 'expand', expandKey: scopeExpandKey(params.scope) }
  }
  if (params.isPluginGroup) {
    return { kind: 'expand', expandKey: params.groupKey }
  }
  const targetScope = GLOBAL_KIND_SCOPE[params.groupKey as GlobalSearchKind]
  if (targetScope) {
    return { kind: 'scope', scope: targetScope }
  }
  return { kind: 'expand', expandKey: params.groupKey }
}

/** Stable map key for a host id (`''` represents this computer). */
export function searchHostKey(hostId: string | null): string {
  return hostId ?? ''
}

export interface HostSearchFailure {
  hostId: string | null
  message: string
}

export interface HostSearchPlan {
  /** Reachable hosts to query in display order (`null` = this computer). */
  hosts: readonly (string | null)[]
  /** Offline host display names skipped for this round. */
  away: readonly string[]
}

export interface HostSearchRequest<TResult, TMeta = undefined> {
  /** Whether this search source is active for the current inputs. */
  active: boolean
  /** Logical signature of the current inputs (query, includeArchived, host/version keys). */
  contextKey: string
  /** Debounce delay in milliseconds before dispatching when `contextKey` changes. */
  debounceMs: number
  /** Computes the reachable and offline hosts at dispatch/retry time. */
  planHosts: () => HostSearchPlan
  /** Executes the host RPC for a single host. */
  fetchHost: (hostId: string | null) => Promise<{ result: TResult; meta?: TMeta }>
  /** Formats thrown errors into concise user-visible strings. */
  formatError: (error: unknown) => string
}

export interface HostSearchSnapshot<TResult, TMeta = undefined> {
  active: boolean
  contextKey: string
  /**
   * The `contextKey` that produced `results`, or `null` when no round has settled results yet.
   * When `active` is true and `resultsContextKey !== contextKey`, `results` are retained from an
   * earlier context to avoid flicker and must not be activated as matches for the current query.
   */
  resultsContextKey: string | null
  searching: boolean
  slow: boolean
  waiting: (string | null)[]
  results: TResult[]
  failures: HostSearchFailure[]
  meta: TMeta[]
  away: string[]
}

interface HostSearchAnswers<TResult, TMeta> {
  roundId: number
  contextKey: string
  byHost: Record<string, TResult>
  failed: Record<string, string>
  meta: Record<string, TMeta>
}

function emptyAnswers<TResult, TMeta>(): HostSearchAnswers<TResult, TMeta> {
  return { roundId: 0, contextKey: '', byHost: {}, failed: {}, meta: {} }
}

function inactiveSnapshot<TResult, TMeta>(): HostSearchSnapshot<TResult, TMeta> {
  return {
    active: false,
    contextKey: '',
    resultsContextKey: null,
    searching: false,
    slow: false,
    waiting: [],
    results: [],
    failures: [],
    meta: [],
    away: [],
  }
}

export interface HostSearchControllerOptions {
  /** Delay before marking an in-flight round as slow (0 disables). */
  slowMs?: number
  /** Delay before naming awaited hosts on an in-flight round (0 disables). */
  waitingMs?: number
}

/**
 * Coordinates debounced multi-host search rounds with strictly monotonic round IDs so clearing and
 * re-entering the same query never reuses stale errors, each host settlement replaces that host's
 * prior hits/error/meta atomically, and retrying only re-queries failed/unanswered hosts while
 * keeping succeeded hosts' results intact.
 */
export class HostSearchController<TResult, TMeta = undefined> {
  private readonly slowMs: number
  private readonly waitingMs: number
  private readonly listeners = new Set<() => void>()

  private nextRoundId = 0
  private active = false
  private currentContextKey = ''
  private dispatchedRoundId = 0
  private dispatchedPlan: HostSearchPlan = { hosts: [], away: [] }
  private pendingDebounce = false
  private answers: HostSearchAnswers<TResult, TMeta> = emptyAnswers()
  private slowRoundId: number | null = null
  private waitingRoundId: number | null = null
  private debounceTimer: ReturnType<typeof setTimeout> | undefined
  private slowTimer: ReturnType<typeof setTimeout> | undefined
  private waitingTimer: ReturnType<typeof setTimeout> | undefined
  private latestRequest: HostSearchRequest<TResult, TMeta> | null = null
  private snapshot: HostSearchSnapshot<TResult, TMeta> = inactiveSnapshot()

  constructor(options: HostSearchControllerOptions = {}) {
    this.slowMs = options.slowMs ?? 0
    this.waitingMs = options.waitingMs ?? 0
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = (): HostSearchSnapshot<TResult, TMeta> => this.snapshot

  /** Synchronizes the controller with the latest query/filter inputs. */
  sync(request: HostSearchRequest<TResult, TMeta>): void {
    this.latestRequest = request
    if (!request.active) {
      this.resetInactive()
      return
    }
    if (this.active && this.currentContextKey === request.contextKey) {
      return
    }
    this.clearTimers()
    this.active = true
    this.currentContextKey = request.contextKey
    if (request.debounceMs <= 0) {
      this.pendingDebounce = false
      this.dispatch(false)
      return
    }
    // Invalidate any in-flight round from the previous context while keeping its results visible
    // (if the previous context was active) to avoid flicker while the user is still typing.
    this.nextRoundId++
    this.dispatchedRoundId = 0
    this.dispatchedPlan = { hosts: [], away: [] }
    this.pendingDebounce = true
    this.slowRoundId = null
    this.waitingRoundId = null
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined
      if (!this.active || !this.pendingDebounce) return
      this.pendingDebounce = false
      this.dispatch(false)
    }, request.debounceMs)
    this.emit()
  }

  /**
   * Retries immediately with a new monotonic round ID, preserving already-succeeded hosts for the
   * current `contextKey` and re-querying only hosts that failed or have not answered yet.
   */
  retry = (): void => {
    if (!this.active || !this.latestRequest) return
    this.clearTimers()
    this.pendingDebounce = false
    this.dispatch(true)
  }

  /** Cancels timers and drops in-flight callbacks without preventing future `sync` calls. */
  stop(): void {
    this.latestRequest = null
    this.resetInactive()
  }

  private resetInactive(): void {
    const hadState =
      this.active ||
      this.pendingDebounce ||
      this.dispatchedRoundId !== 0 ||
      this.answers.roundId !== 0 ||
      this.currentContextKey !== ''
    this.clearTimers()
    this.nextRoundId++
    this.active = false
    this.currentContextKey = ''
    this.dispatchedRoundId = 0
    this.dispatchedPlan = { hosts: [], away: [] }
    this.pendingDebounce = false
    this.answers = emptyAnswers()
    this.slowRoundId = null
    this.waitingRoundId = null
    if (hadState) this.emit()
  }

  private clearTimers(): void {
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = undefined
    }
    this.clearRoundTimers()
  }

  private clearRoundTimers(): void {
    if (this.slowTimer !== undefined) {
      clearTimeout(this.slowTimer)
      this.slowTimer = undefined
    }
    if (this.waitingTimer !== undefined) {
      clearTimeout(this.waitingTimer)
      this.waitingTimer = undefined
    }
  }

  private dispatch(retryOnlyFailed: boolean): void {
    const req = this.latestRequest
    if (!this.active || !req) return
    this.clearRoundTimers()

    const roundId = ++this.nextRoundId
    const contextKey = this.currentContextKey
    const plan = req.planHosts()
    const planHosts = [...plan.hosts]
    const planAway = [...plan.away]
    const planHostKeys = new Set(planHosts.map(searchHostKey))

    const preservedByHost: Record<string, TResult> = {}
    const preservedMeta: Record<string, TMeta> = {}
    if (retryOnlyFailed && this.answers.contextKey === contextKey && this.answers.roundId !== 0) {
      for (const [hostKey, value] of Object.entries(this.answers.byHost)) {
        if (planHostKeys.has(hostKey)) {
          preservedByHost[hostKey] = value
          if (hostKey in this.answers.meta) {
            preservedMeta[hostKey] = this.answers.meta[hostKey]!
          }
        }
      }
    }

    const seed: HostSearchAnswers<TResult, TMeta> = {
      roundId,
      contextKey,
      byHost: preservedByHost,
      failed: {},
      meta: preservedMeta,
    }
    const targetHosts = retryOnlyFailed
      ? planHosts.filter((hostId) => !(searchHostKey(hostId) in preservedByHost))
      : planHosts

    this.dispatchedRoundId = roundId
    this.dispatchedPlan = { hosts: planHosts, away: planAway }
    this.slowRoundId = null
    this.waitingRoundId = null

    // On retry or when no reachable hosts need querying, install the seed immediately so old
    // failures clear right away while preserved host results remain visible.
    if (retryOnlyFailed || targetHosts.length === 0) {
      this.answers = {
        roundId,
        contextKey,
        byHost: { ...preservedByHost },
        failed: {},
        meta: { ...preservedMeta },
      }
    }

    if (targetHosts.length > 0) {
      if (this.slowMs > 0) {
        this.slowTimer = setTimeout(() => {
          this.slowTimer = undefined
          if (this.active && this.dispatchedRoundId === roundId) {
            this.slowRoundId = roundId
            this.emit()
          }
        }, this.slowMs)
      }
      if (this.waitingMs > 0) {
        this.waitingTimer = setTimeout(() => {
          this.waitingTimer = undefined
          if (this.active && this.dispatchedRoundId === roundId) {
            this.waitingRoundId = roundId
            this.emit()
          }
        }, this.waitingMs)
      }

      for (const hostId of targetHosts) {
        const key = searchHostKey(hostId)
        let pending: Promise<{ result: TResult; meta?: TMeta }>
        try {
          pending = req.fetchHost(hostId)
        } catch (error) {
          pending = Promise.reject(error)
        }
        pending.then(
          ({ result, meta }) => {
            if (!this.active || this.dispatchedRoundId !== roundId) return
            const base =
              this.answers.roundId === roundId
                ? this.answers
                : {
                    roundId,
                    contextKey,
                    byHost: { ...seed.byHost },
                    failed: {},
                    meta: { ...seed.meta },
                  }
            const byHost = { ...base.byHost, [key]: result }
            const failed = { ...base.failed }
            delete failed[key]
            const nextMeta = { ...base.meta }
            if (meta !== undefined) nextMeta[key] = meta
            else delete nextMeta[key]
            this.answers = { roundId, contextKey, byHost, failed, meta: nextMeta }
            if (this.allHostsSettled()) this.clearRoundTimers()
            this.emit()
          },
          (error: unknown) => {
            if (!this.active || this.dispatchedRoundId !== roundId) return
            const base =
              this.answers.roundId === roundId
                ? this.answers
                : {
                    roundId,
                    contextKey,
                    byHost: { ...seed.byHost },
                    failed: {},
                    meta: { ...seed.meta },
                  }
            const byHost = { ...base.byHost }
            delete byHost[key]
            const nextMeta = { ...base.meta }
            delete nextMeta[key]
            const failed = { ...base.failed, [key]: req.formatError(error) }
            this.answers = { roundId, contextKey, byHost, failed, meta: nextMeta }
            if (this.allHostsSettled()) this.clearRoundTimers()
            this.emit()
          },
        )
      }
    }

    this.emit()
  }

  private allHostsSettled(): boolean {
    if (this.dispatchedRoundId === 0 || this.answers.roundId !== this.dispatchedRoundId) {
      return false
    }
    return this.dispatchedPlan.hosts.every((hostId) => {
      const key = searchHostKey(hostId)
      return key in this.answers.byHost || key in this.answers.failed
    })
  }

  private computeSnapshot(): HostSearchSnapshot<TResult, TMeta> {
    if (!this.active) return inactiveSnapshot()
    const hasCurrentRound = this.dispatchedRoundId !== 0 && !this.pendingDebounce
    const fresh =
      hasCurrentRound && this.answers.roundId === this.dispatchedRoundId ? this.answers : null
    const hosts = hasCurrentRound ? this.dispatchedPlan.hosts : []
    const pendingHosts = hasCurrentRound
      ? hosts.filter((hostId) => {
          const key = searchHostKey(hostId)
          return !(fresh && (key in fresh.byHost || key in fresh.failed))
        })
      : []
    const searching = !hasCurrentRound || pendingHosts.length > 0

    let results: TResult[]
    let resultsContextKey: string | null
    if (fresh) {
      results = []
      for (const hostId of hosts) {
        const key = searchHostKey(hostId)
        if (key in fresh.byHost) results.push(fresh.byHost[key]!)
      }
      resultsContextKey = fresh.contextKey
    } else if (searching) {
      results = Object.values(this.answers.byHost)
      resultsContextKey =
        this.answers.roundId !== 0 && results.length > 0 ? this.answers.contextKey : null
    } else {
      results = []
      resultsContextKey = null
    }

    const failures: HostSearchFailure[] = []
    const meta: TMeta[] = []
    if (fresh) {
      for (const hostId of hosts) {
        const key = searchHostKey(hostId)
        if (key in fresh.failed) {
          failures.push({ hostId, message: fresh.failed[key]! })
        }
        if (key in fresh.meta) {
          meta.push(fresh.meta[key]!)
        }
      }
    }

    return {
      active: true,
      contextKey: this.currentContextKey,
      resultsContextKey,
      searching,
      slow: searching && hasCurrentRound && this.slowRoundId === this.dispatchedRoundId,
      waiting:
        searching && hasCurrentRound && this.waitingRoundId === this.dispatchedRoundId
          ? pendingHosts
          : [],
      results,
      failures,
      meta,
      away: hasCurrentRound ? [...this.dispatchedPlan.away] : [],
    }
  }

  private emit(): void {
    this.snapshot = this.computeSnapshot()
    for (const listener of this.listeners) listener()
  }
}

/**
 * Projects a controller snapshot against the current render's `(active, contextKey)` so toggling a
 * filter or changing the query never flashes stale failures or premature empty states during the
 * single frame before `useEffect` calls `controller.sync(...)`.
 */
export function projectHostSearchSnapshot<TResult, TMeta>(
  snapshot: HostSearchSnapshot<TResult, TMeta>,
  params: { active: boolean; contextKey: string },
): HostSearchSnapshot<TResult, TMeta> {
  if (!params.active) return inactiveSnapshot()
  if (snapshot.active && snapshot.contextKey === params.contextKey) return snapshot
  return {
    active: true,
    contextKey: params.contextKey,
    resultsContextKey: snapshot.active ? snapshot.resultsContextKey : null,
    searching: true,
    slow: false,
    waiting: [],
    results: snapshot.active ? snapshot.results : [],
    failures: [],
    meta: [],
    away: [],
  }
}

/**
 * Whether `snapshot.results` do not yet belong to the active `snapshot.contextKey` (for example,
 * previous-query results retained during debounce or an in-flight search).
 */
export function isHostSearchResultsStale(
  snapshot: Pick<
    HostSearchSnapshot<unknown, unknown>,
    'active' | 'contextKey' | 'resultsContextKey'
  >,
): boolean {
  return snapshot.active && snapshot.resultsContextKey !== snapshot.contextKey
}

export interface SearchStaleness {
  /** Retained conversation hits belong to an earlier query or filter context. */
  conversations: boolean
}

/** Whether a rendered search entry is stale for the current query and must not be activated. */
export function isSearchEntryStale(
  entry: Pick<SearchableEntry, 'kind'>,
  stale: SearchStaleness,
): boolean {
  return entry.kind === 'conversation' && stale.conversations
}

/** Whether a result group's trailing "Show all N" action reflects stale async results. */
export function isSearchGroupStale(groupKey: GlobalGroupKey, stale: SearchStaleness): boolean {
  return groupKey === 'conversation' && stale.conversations
}

export type SearchEmptyMode =
  | 'none'
  | 'store-loading'
  | 'searching-conversations'
  | 'loading-archived'
  | 'error'
  | 'min-chars'
  | 'no-results'

export interface SearchFeedbackState {
  asksConversations: boolean
  asksArchivedSessions: boolean
  emptyMode: SearchEmptyMode
  conversationFailures: readonly HostSearchFailure[]
  archivedFailures: readonly HostSearchFailure[]
  showPartialAlerts: boolean
  showArchivedLoadingNote: boolean
}

/**
 * Computes the search dialog's empty/loading/error and partial-failure banner state across scopes.
 * Ensures:
 * - Neither conversation nor archived failures disappear when local/other results are present (#7162).
 * - Archived load failures and in-flight loads never fall through to "No results" (#7163).
 */
export function resolveSearchFeedbackState(params: {
  scope: GlobalSearchScope
  includeArchived: boolean
  trimmedQuery: string
  hasResults: boolean
  scopeLoading: boolean
  conversations: {
    short: boolean
    searching: boolean
    failures: readonly HostSearchFailure[]
  }
  archived: {
    loading: boolean
    slow: boolean
    failures: readonly HostSearchFailure[]
  }
}): SearchFeedbackState {
  const asksConversations = params.scope === 'all' || params.scope === 'conversations'
  const asksArchivedSessions =
    params.includeArchived && (params.scope === 'all' || params.scope === 'sessions')
  const conversationFailures = asksConversations ? params.conversations.failures : []
  const archivedFailures = asksArchivedSessions ? params.archived.failures : []
  const hasFailures = conversationFailures.length > 0 || archivedFailures.length > 0

  if (params.hasResults) {
    return {
      asksConversations,
      asksArchivedSessions,
      emptyMode: 'none',
      conversationFailures,
      archivedFailures,
      showPartialAlerts: hasFailures,
      showArchivedLoadingNote:
        asksArchivedSessions && params.archived.loading && params.archived.slow,
    }
  }

  let emptyMode: SearchEmptyMode
  if (params.scopeLoading) {
    emptyMode = 'store-loading'
  } else if (asksConversations && params.conversations.searching) {
    emptyMode = 'searching-conversations'
  } else if (asksArchivedSessions && params.archived.loading) {
    emptyMode = 'loading-archived'
  } else if (hasFailures) {
    emptyMode = 'error'
  } else if (
    params.scope === 'conversations' &&
    (!params.trimmedQuery || params.conversations.short)
  ) {
    emptyMode = 'min-chars'
  } else {
    emptyMode = 'no-results'
  }

  return {
    asksConversations,
    asksArchivedSessions,
    emptyMode,
    conversationFailures,
    archivedFailures,
    showPartialAlerts: false,
    showArchivedLoadingNote: false,
  }
}
