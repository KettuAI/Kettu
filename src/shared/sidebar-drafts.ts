// Pure sidebar draft tracking, row prioritization, and row-limit visibility helpers.

import type { PinnedSessionSortMode, SessionSummary } from './agent-host'
import { isProjectPinned } from './session-pin'
import { SIDEBAR_MIN_HIDDEN_ROWS, SIDEBAR_ROWS_SHOWN } from './sidebar-reveal'
import type { TaskSummary } from './workflow'
import { allTaskStepSessionIds } from './workflow-step-rows'

/** The legacy/fallback New session draft key when no project, scratch host, or parent is chosen. */
export const NEW_SESSION_DRAFT = 'new'

/** Prefix for scoped New session drafts (per project, per host No-project, or per sub-session). */
export const NEW_SESSION_DRAFT_PREFIX = 'new:'

/** Prefix for a Bot's initial empty main-conversation draft before its first turn starts. */
export const BOT_DRAFT_PREFIX = 'bot:'

const BOT_HOST_PREFIX = 'kettu-host:'

/**
 * Extracts the full renderer-scoped Bot ID from a Bot empty-composer draft key without truncating
 * remote `kettu-host:<hostId>:<rawBotId>` keys:
 * - `"bot:<rawBotId>"` / `"bot:<rawBotId>:<chatId>"` -> `"<rawBotId>"`
 * - `"bot:kettu-host:<hostId>:<rawBotId>"` / `"bot:kettu-host:<hostId>:<rawBotId>:<chatId>"`
 *   -> `"kettu-host:<hostId>:<rawBotId>"`
 * Returns `null` for non-Bot draft keys or malformed `bot:` / `bot:kettu-host:` keys.
 */
export function parseBotDraftBotId(draft: string): string | null {
  if (!draft.startsWith(BOT_DRAFT_PREFIX)) return null
  const rest = draft.slice(BOT_DRAFT_PREFIX.length)
  if (!rest) return null
  if (rest.startsWith(BOT_HOST_PREFIX)) {
    const hostEnd = rest.indexOf(':', BOT_HOST_PREFIX.length)
    if (hostEnd <= BOT_HOST_PREFIX.length || hostEnd + 1 >= rest.length) return null
    const botEnd = rest.indexOf(':', hostEnd + 1)
    if (botEnd === hostEnd + 1) return null
    return botEnd >= 0 ? rest.slice(0, botEnd) : rest
  }
  const colon = rest.indexOf(':')
  return (colon >= 0 ? rest.slice(0, colon) : rest) || null
}

/**
 * Resolves the active renderer-scoped Bot ID for a composer from its explicit `botId` prop,
 * owning `bot_main` session Bot ID, or fallback `bot:*` draft key.
 */
export function resolvePromptBoxBotId(input: {
  botId?: string | null
  sessionBotId?: string | null
  draft: string
}): string | null {
  const explicit = input.botId?.trim() || null
  if (explicit) return explicit
  const session = input.sessionBotId?.trim() || null
  if (session) return session
  return parseBotDraftBotId(input.draft)
}

/** Resolved identity and routing target for an empty Bot chat composer before its first turn. */
export interface BotEmptyComposerTarget {
  /** Renderer-scoped Bot ID passed explicitly to `<PromptBox botId={...}>`. */
  botId: string
  /** Target host ID for slash commands, attachments, and host-scoped composer hooks (`null` = local). */
  hostId: string | null
  /** Start-override cache key matching `botEmptyStartKey(botId, chatId)`. */
  chatKey: string
  /** Composer draft key (`bot:<botId>` for main chat, `bot:<botId>:<chatId>` for sub-chats). */
  draft: string
}

/**
 * Builds the host, Bot ID, start-config key, and draft key for `BotEmptyComposer`.
 * When `hostId` is omitted or null for a remote `kettu-host:<hostId>:<rawBotId>` key, recovers
 * the remote host ID from `botId` so slash commands and host-scoped requests stay routed to the
 * Bot's home host.
 */
export function resolveBotEmptyComposerTarget(input: {
  botId: string
  chatId: string
  isMain: boolean
  hostId?: string | null
}): BotEmptyComposerTarget {
  const chatKey = `${input.botId}:${input.chatId}`
  const draft = input.isMain ? `${BOT_DRAFT_PREFIX}${input.botId}` : `${BOT_DRAFT_PREFIX}${chatKey}`
  const explicitHostId = input.hostId?.trim() || null
  let embeddedHostId: string | null = null
  if (input.botId.startsWith(BOT_HOST_PREFIX)) {
    const sep = input.botId.indexOf(':', BOT_HOST_PREFIX.length)
    if (sep > BOT_HOST_PREFIX.length && sep + 1 < input.botId.length) {
      embeddedHostId = input.botId.slice(BOT_HOST_PREFIX.length, sep)
    }
  }
  return {
    botId: input.botId,
    hostId: explicitHostId ?? embeddedHostId,
    chatKey,
    draft,
  }
}

/** Whether `id` is any New session draft key (scoped or fallback). */
export function isNewSessionDraft(id: string): boolean {
  return id === NEW_SESSION_DRAFT || id.startsWith(NEW_SESSION_DRAFT_PREFIX)
}

const NEW_SESSION_PROJECT_PREFIX = `${NEW_SESSION_DRAFT_PREFIX}project:`
const NEW_SESSION_SCRATCH_PREFIX = `${NEW_SESSION_DRAFT_PREFIX}scratch:`
const NEW_SESSION_SUB_PREFIX = `${NEW_SESSION_DRAFT_PREFIX}sub:`
const NEW_SESSION_BOT_PREFIX = `${NEW_SESSION_DRAFT_PREFIX}bot:`

/**
 * Whether `id` is a trackable New session draft key (`new`, `new:project:<path>`,
 * `new:scratch:<host|local>[:<folder>]`, `new:sub:<parentId>`, or `new:bot:<botId>`).
 */
export function isTrackableNewSessionDraftId(id: string): boolean {
  if (id === NEW_SESSION_DRAFT) return true
  if (id.startsWith(NEW_SESSION_PROJECT_PREFIX)) {
    return id.length > NEW_SESSION_PROJECT_PREFIX.length
  }
  if (id.startsWith(NEW_SESSION_SCRATCH_PREFIX)) {
    return id.length > NEW_SESSION_SCRATCH_PREFIX.length
  }
  if (id.startsWith(NEW_SESSION_SUB_PREFIX)) {
    return id.length > NEW_SESSION_SUB_PREFIX.length
  }
  if (id.startsWith(NEW_SESSION_BOT_PREFIX)) {
    return id.length > NEW_SESSION_BOT_PREFIX.length
  }
  return false
}

/** Whether `id` refers to a real session draft tracked by the sidebar (excluding `new` and `bot:`). */
export function isTrackableSessionDraftId(id: string): boolean {
  return id.length > 0 && !isNewSessionDraft(id) && !id.startsWith(BOT_DRAFT_PREFIX)
}

/**
 * Whether `id` is tracked in the live reactive sidebar draft set: real sessions, scoped or
 * fallback New session drafts (`new`, `new:project:<path>`, `new:scratch:<host|local>[:<folder>]`,
 * `new:sub:<parentId>`) and those of a Bot's chats without a session yet (`bot:<botId>[:<chatId>]`),
 * excluding empty or malformed keys.
 */
export function isTrackableDraftId(id: string): boolean {
  return (
    isTrackableSessionDraftId(id) ||
    isTrackableNewSessionDraftId(id) ||
    parseBotDraftBotId(id) !== null
  )
}

/** The key of a Bot chat's draft: its session's, or its empty composer's before it has one. */
export function botChatDraftId(
  botId: string,
  chat: { id: string; kind: string; sessionId: string | null },
): string {
  return (
    chat.sessionId ??
    resolveBotEmptyComposerTarget({ botId, chatId: chat.id, isMain: chat.kind === 'main' }).draft
  )
}

/** Minimal composer draft fields checked to determine whether a session holds an unsent draft. */
export interface DraftContentSummary {
  text: string
  attachments: readonly unknown[]
  comments: readonly unknown[]
  artifacts: readonly unknown[]
  browserAnnotations: readonly unknown[]
}

/**
 * Whether a draft holds visible unsent user content: non-whitespace text, an attachment, a
 * passage/file comment, an artifact reference, or a browser element annotation.
 */
export function hasDraftContent(draft: DraftContentSummary): boolean {
  return (
    draft.text.trim() !== '' ||
    draft.attachments.length > 0 ||
    draft.comments.length > 0 ||
    draft.artifacts.length > 0 ||
    draft.browserAnnotations.length > 0
  )
}

/** Synchronous subscription tracker holding an immutable set of session IDs with unsent drafts. */
export interface DraftedSessionTracker {
  /** Current immutable set of drafted session IDs (reference stays stable when unchanged). */
  getSnapshot(): ReadonlySet<string>
  /** Subscribes to membership changes; returns an unsubscribe callback. */
  subscribe(listener: () => void): () => void
  /** Synchronously updates whether `sessionId` has an unsent draft; returns true when membership changed. */
  setDrafted(sessionId: string, drafted: boolean): boolean
  /** Re-scans the backing source and notifies listeners only when membership changed. */
  rehydrate(): boolean
  /** Current count of active subscribers. */
  listenerCount(): number
}

function sameIdSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false
  for (const id of a) {
    if (!b.has(id)) return false
  }
  return true
}

/**
 * Creates a lightweight reactive set of drafted session IDs suitable for `useSyncExternalStore`.
 * Membership updates synchronously without waiting for storage debouncing, and non-transition
 * writes preserve the exact `ReadonlySet` reference without notifying listeners.
 */
export function createDraftedSessionTracker(options?: {
  hydrate?: () => Iterable<string>
}): DraftedSessionTracker {
  let hydrated = false
  let current: ReadonlySet<string> = new Set()
  const listeners = new Set<() => void>()

  const buildHydrated = (): Set<string> => {
    const next = new Set<string>()
    if (!options?.hydrate) return next
    for (const id of options.hydrate()) {
      if (isTrackableDraftId(id)) next.add(id)
    }
    return next
  }

  const ensureHydrated = (): void => {
    if (hydrated) return
    hydrated = true
    current = buildHydrated()
  }

  const notify = (): void => {
    for (const listener of [...listeners]) listener()
  }

  return {
    getSnapshot() {
      ensureHydrated()
      return current
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    setDrafted(sessionId, drafted) {
      if (!isTrackableDraftId(sessionId)) return false
      ensureHydrated()
      if (current.has(sessionId) === drafted) return false
      const next = new Set(current)
      if (drafted) next.add(sessionId)
      else next.delete(sessionId)
      current = next
      notify()
      return true
    },
    rehydrate() {
      hydrated = true
      const next = buildHydrated()
      if (sameIdSet(current, next)) return false
      current = next
      notify()
      return true
    },
    listenerCount() {
      return listeners.size
    },
  }
}

/** Minimal Storage-like contract compatible with browser `localStorage` and in-memory test fakes. */
export interface DraftKeyValueStorage {
  readonly length: number
  key(index: number): string | null
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export interface DebouncedDraftStoreOptions<TDraft extends DraftContentSummary> {
  empty: TDraft
  parse: (raw: string) => TDraft
  isEmptyForPersistence: (draft: TDraft) => boolean
  prepareForPersistence?: (draft: TDraft) => TDraft
  prefix?: string
  writeDelayMs?: number
  maxDraftBytes?: number
  getStorage: () => DraftKeyValueStorage | null
  onWarn?: (message: string, error?: unknown) => void
}

export interface DebouncedDraftStore<TDraft extends DraftContentSummary> {
  fitsSizeLimit(draft: TDraft): boolean
  read(sessionId: string): TDraft
  write(sessionId: string, draft: TDraft): void
  flush(sessionId: string): void
  clear(sessionId: string): void
  draftIds(): string[]
  draftedSessions(): string[]
  draftedIds(): ReadonlySet<string>
  subscribeDraftedIds(listener: () => void): () => void
  /**
   * Treats a cross-window storage notification as invalidation for `eventKey` (or all clean
   * entries when `null`) and reconciles cached content and `draftedIds()` from current storage.
   */
  handleStorageChange(eventKey: string | null): void
  listenerCount(): number
}

const DEFAULT_DRAFT_PREFIX = 'draft:'
const DEFAULT_WRITE_DELAY_MS = 300
const DEFAULT_MAX_DRAFT_BYTES = 1024 * 1024

/**
 * Manages debounced composer draft persistence alongside a synchronous reactive `draftedIds`
 * subscription so typing, clearing, and flushing update sidebar state immediately while keeping
 * `localStorage` writes debounced.
 */
export function createDebouncedDraftStore<TDraft extends DraftContentSummary>(
  options: DebouncedDraftStoreOptions<TDraft>,
): DebouncedDraftStore<TDraft> {
  const prefix = options.prefix ?? DEFAULT_DRAFT_PREFIX
  const writeDelayMs = options.writeDelayMs ?? DEFAULT_WRITE_DELAY_MS
  const maxDraftBytes = options.maxDraftBytes ?? DEFAULT_MAX_DRAFT_BYTES
  const key = (sessionId: string) => `${prefix}${sessionId}`

  const memory = new Map<string, TDraft>()
  // Tracks drafts with unpersisted edits or failed/oversized writes so clean flushed drafts can
  // stay cached in `memory` without blocking cross-window storage synchronization.
  const dirty = new Set<string>()
  const timers = new Map<string, ReturnType<typeof setTimeout>>()

  const safeStorage = (): DraftKeyValueStorage | null => {
    try {
      return options.getStorage()
    } catch {
      return null
    }
  }

  const removeStored = (storageKey: string): void => {
    try {
      safeStorage()?.removeItem(storageKey)
    } catch {
      // Nothing to clean up when storage is unavailable.
    }
  }

  const read = (sessionId: string): TDraft => {
    const kept = memory.get(sessionId)
    if (kept) return kept
    try {
      const raw = safeStorage()?.getItem(key(sessionId)) ?? null
      return raw === null ? options.empty : options.parse(raw)
    } catch {
      return options.empty
    }
  }

  const draftIds = (): string[] => {
    const ids = new Set(memory.keys())
    try {
      const storage = safeStorage()
      if (storage) {
        for (let i = 0; i < storage.length; i++) {
          const name = storage.key(i)
          if (name?.startsWith(prefix)) ids.add(name.slice(prefix.length))
        }
      }
    } catch {
      // Without storage only drafts in memory count.
    }
    return [...ids].sort()
  }

  const draftedSessions = (): string[] =>
    draftIds().filter((id) => isTrackableSessionDraftId(id) && hasDraftContent(read(id)))

  const trackedDrafts = (): string[] =>
    draftIds().filter((id) => isTrackableDraftId(id) && hasDraftContent(read(id)))

  const tracker = createDraftedSessionTracker({ hydrate: trackedDrafts })

  const serialize = (draft: TDraft) => {
    const persisted = options.prepareForPersistence ? options.prepareForPersistence(draft) : draft
    const value = JSON.stringify(persisted)
    return { persisted, value: value.length * 2 > maxDraftBytes ? null : value }
  }

  const flush = (sessionId: string): void => {
    const timer = timers.get(sessionId)
    if (timer) clearTimeout(timer)
    timers.delete(sessionId)
    if (!dirty.has(sessionId)) return
    const draft = memory.get(sessionId)
    if (draft === undefined) {
      dirty.delete(sessionId)
      return
    }
    if (options.isEmptyForPersistence(draft)) {
      removeStored(key(sessionId))
      memory.delete(sessionId)
      dirty.delete(sessionId)
      tracker.setDrafted(sessionId, false)
      return
    }
    const { persisted, value } = serialize(draft)
    if (value === null) {
      options.onWarn?.(`Draft for ${sessionId} is over 1 MB; keeping it in memory only`)
      tracker.setDrafted(sessionId, hasDraftContent(persisted))
      return
    }
    try {
      const storage = safeStorage()
      if (storage) {
        storage.setItem(key(sessionId), value)
        // Keep the full in-memory draft across flushes so undoing a deleted inline chip can
        // re-persist its metadata on the next save while storage only holds active tokens.
        dirty.delete(sessionId)
      }
    } catch (error) {
      options.onWarn?.(`Could not save the draft for ${sessionId}; keeping it in memory`, error)
    }
    tracker.setDrafted(sessionId, hasDraftContent(persisted))
  }

  const write = (sessionId: string, draft: TDraft): void => {
    memory.set(sessionId, draft)
    dirty.add(sessionId)
    tracker.setDrafted(sessionId, hasDraftContent(draft))
    const timer = timers.get(sessionId)
    if (timer) clearTimeout(timer)
    timers.set(
      sessionId,
      setTimeout(() => flush(sessionId), writeDelayMs),
    )
  }

  const clear = (sessionId: string): void => {
    const timer = timers.get(sessionId)
    if (timer) clearTimeout(timer)
    timers.delete(sessionId)
    memory.delete(sessionId)
    dirty.delete(sessionId)
    removeStored(key(sessionId))
    tracker.setDrafted(sessionId, false)
  }

  const handleStorageChange = (eventKey: string | null): void => {
    if (eventKey === null) {
      for (const sessionId of [...memory.keys()]) {
        if (!dirty.has(sessionId)) memory.delete(sessionId)
      }
      tracker.rehydrate()
      return
    }
    if (!eventKey.startsWith(prefix)) return
    const sessionId = eventKey.slice(prefix.length)
    if (dirty.has(sessionId)) return
    // Treat the storage event as invalidation only: its snapshot may predate a newer local flush
    // or clear that does not emit a storage event back to this window.
    memory.delete(sessionId)
    if (!isTrackableDraftId(sessionId)) return
    tracker.setDrafted(sessionId, hasDraftContent(read(sessionId)))
  }

  return {
    fitsSizeLimit: (draft) => serialize(draft).value !== null,
    read,
    write,
    flush,
    clear,
    draftIds,
    draftedSessions,
    draftedIds: () => tracker.getSnapshot(),
    subscribeDraftedIds: (listener) => tracker.subscribe(listener),
    handleStorageChange,
    listenerCount: () => tracker.listenerCount(),
  }
}

/** Minimal session summary fields needed for draft prioritization and visibility checks. */
export type DraftableSessionSummary = Pick<
  SessionSummary,
  'id' | 'archivedAt' | 'pinnedAt' | 'pinScope' | 'scratch'
>

/** Structural session tree node shape compatible with `SessionNode` in the renderer store. */
export interface DraftableSessionNode<
  TSummary extends DraftableSessionSummary = DraftableSessionSummary,
> {
  summary: TSummary
  children: readonly DraftableSessionNode<TSummary>[]
}

/** Structural sidebar row shape compatible with `SidebarRow` in the renderer store. */
export type DraftableSidebarRow<TNode extends DraftableSessionNode = DraftableSessionNode> =
  | { kind: 'session'; id: string; node: TNode }
  | { kind: 'task'; id: string; task: TaskSummary; origin?: TNode }
  | { kind: 'bot-work'; id: string; nodes: readonly TNode[] }

/** Extended session node shape carrying running/permission fields for `keepInSight` / `rowInSight`. */
export interface SightSessionNode<
  TSummary extends DraftableSessionSummary = DraftableSessionSummary,
> extends DraftableSessionNode<TSummary> {
  permissionCount: number
  running: boolean
  children: readonly SightSessionNode<TSummary>[]
}

/** Extended sidebar row shape for `rowInSight`. */
export type SightSidebarRow<TNode extends SightSessionNode = SightSessionNode> =
  | { kind: 'session'; id: string; node: TNode }
  | { kind: 'task'; id: string; task: TaskSummary; origin?: TNode }
  | { kind: 'bot-work'; id: string; nodes: readonly TNode[] }

/** Whether a non-archived session node or any of its non-archived sub-sessions holds an unsent draft. */
export function nodeHasDraft(
  node: DraftableSessionNode,
  draftedIds?: ReadonlySet<string>,
): boolean {
  if (!draftedIds || draftedIds.size === 0 || node.summary.archivedAt != null) return false
  if (draftedIds.has(node.summary.id)) return true
  return node.children.some((child) => nodeHasDraft(child, draftedIds))
}

/**
 * Whether a sidebar row (session tree, a Bot's folded work sessions, or workflow task with
 * origin/steps) holds an unsent draft.
 */
export function rowHasDraft(row: DraftableSidebarRow, draftedIds?: ReadonlySet<string>): boolean {
  if (!draftedIds || draftedIds.size === 0) return false
  if (row.kind === 'session') return nodeHasDraft(row.node, draftedIds)
  if (row.kind === 'bot-work') return row.nodes.some((node) => nodeHasDraft(node, draftedIds))
  if (row.task.archivedAt != null) return false
  if (row.origin !== undefined && nodeHasDraft(row.origin, draftedIds)) return true
  return allTaskStepSessionIds(row.task).some((id) => draftedIds.has(id))
}

/** Counts how many rows in `rows` hold at least one unsent draft. */
export function countDraftedRows(
  rows: readonly DraftableSidebarRow[],
  draftedIds?: ReadonlySet<string>,
): number {
  if (!draftedIds || draftedIds.size === 0) return 0
  let count = 0
  for (const row of rows) {
    if (rowHasDraft(row, draftedIds)) count++
  }
  return count
}

function collectDraftedIdsInNode(
  node: DraftableSessionNode,
  draftedIds: ReadonlySet<string>,
  out: Set<string>,
): void {
  if (node.summary.archivedAt != null) return
  if (draftedIds.has(node.summary.id)) out.add(node.summary.id)
  for (const child of node.children) collectDraftedIdsInNode(child, draftedIds, out)
}

/**
 * Produces a stable primitive key of the drafted session IDs belonging to `rows`, so a project
 * group can subscribe narrowly without re-rendering when drafts change in unrelated projects.
 */
export function draftedIdsKeyForRows(
  rows: readonly DraftableSidebarRow[],
  draftedIds: ReadonlySet<string>,
): string {
  if (draftedIds.size === 0 || rows.length === 0) return ''
  const matched = new Set<string>()
  for (const row of rows) {
    if (row.kind === 'session') {
      collectDraftedIdsInNode(row.node, draftedIds, matched)
    } else if (row.kind === 'bot-work') {
      for (const node of row.nodes) collectDraftedIdsInNode(node, draftedIds, matched)
    } else if (row.task.archivedAt == null) {
      if (row.origin !== undefined) collectDraftedIdsInNode(row.origin, draftedIds, matched)
      for (const id of allTaskStepSessionIds(row.task)) {
        if (draftedIds.has(id)) matched.add(id)
      }
    }
  }
  if (matched.size === 0) return ''
  return [...matched].sort().join('\0')
}

/**
 * Places rows holding unsent composer drafts immediately below project-pinned rows while
 * preserving the relative order within each bucket. Skipped in `custom` sort mode so user-defined
 * drag-sort ordering is never overridden.
 */
export function prioritizeDraftRows<
  TNode extends DraftableSessionNode,
  TRow extends DraftableSidebarRow<TNode>,
>(
  rows: readonly TRow[],
  draftedIds?: ReadonlySet<string>,
  options?: { sortMode?: PinnedSessionSortMode },
): TRow[] {
  if (options?.sortMode === 'custom' || !draftedIds || draftedIds.size === 0 || rows.length < 2) {
    return [...rows]
  }
  const pinned: TRow[] = []
  const drafted: TRow[] = []
  const rest: TRow[] = []
  for (const row of rows) {
    if (row.kind === 'session' && isProjectPinned(row.node.summary)) {
      pinned.push(row)
    } else if (rowHasDraft(row, draftedIds)) {
      drafted.push(row)
    } else {
      rest.push(row)
    }
  }
  if (drafted.length === 0) return [...rows]
  return [...pinned, ...drafted, ...rest]
}

/**
 * A group's rows: the first `rowsShown`, and past them any that must stay in sight (pinned,
 * waiting, running, active, or holding an unsent draft); every row once the group shows them all
 * or when fewer than `minHidden` rows would actually be hidden.
 */
export function limitSidebarRows<T>(
  tree: readonly T[],
  all: boolean,
  keep: (row: T) => boolean,
  rowsShown: number = SIDEBAR_ROWS_SHOWN,
  minHidden: number = SIDEBAR_MIN_HIDDEN_ROWS,
): { rows: T[]; hidden: number } {
  if (all || tree.length < rowsShown + minHidden) return { rows: [...tree], hidden: 0 }
  const rows = tree.filter((node, i) => i < rowsShown || keep(node))
  const hidden = tree.length - rows.length
  if (hidden < minHidden) return { rows: [...tree], hidden: 0 }
  return { rows, hidden }
}

/**
 * Computes the visible rows and whether the group's "Show N more" / "Show less" toggle should
 * appear. When `allShown` is true, collapsibility checks persistent keep-in-sight rows only
 * (ignoring `shownId`) so selecting a tail row never hides "Show less"; once the user explicitly
 * collapses while `shownId` is in the tail, pass `shownId: null` so the group actually collapses.
 */
export function resolveSidebarGroupRows<T extends SightSidebarRow>(
  rows: readonly T[],
  options: {
    allShown: boolean
    shownId: string | null
    draftedIds?: ReadonlySet<string>
    rowsShown?: number
    minHidden?: number
  },
): { rows: T[]; hidden: number; collapsible: boolean } {
  const {
    allShown,
    shownId,
    draftedIds,
    rowsShown = SIDEBAR_ROWS_SHOWN,
    minHidden = SIDEBAR_MIN_HIDDEN_ROWS,
  } = options
  const keepRow = (row: T) => rowInSight(row, shownId, draftedIds)
  const limited = limitSidebarRows(rows, allShown, keepRow, rowsShown, minHidden)
  if (!allShown) {
    return { ...limited, collapsible: limited.hidden > 0 }
  }
  const keepPersistent = (row: T) => rowInSight(row, null, draftedIds)
  const collapsible = limitSidebarRows(rows, false, keepPersistent, rowsShown, minHidden).hidden > 0
  return { ...limited, collapsible }
}

/**
 * Whether a session node stays in sight past the first few rows: pinned in project, waiting,
 * running, currently open (itself or a sub-session), or holding an unsent draft.
 */
export function keepInSight(
  node: SightSessionNode,
  shownId: string | null,
  draftedIds?: ReadonlySet<string>,
): boolean {
  return (
    isProjectPinned(node.summary) ||
    node.permissionCount > 0 ||
    node.running ||
    node.summary.id === shownId ||
    node.children.some((child) => child.summary.id === shownId) ||
    nodeHasDraft(node, draftedIds)
  )
}

/**
 * Whether a session's, a Bot's or a workflow task's row stays in sight past the first few rows:
 * pinned in project, waiting, running, currently open, or holding an unsent draft. A Bot's row
 * stays for any of its sessions.
 */
export function rowInSight(
  row: SightSidebarRow,
  shownId: string | null,
  draftedIds?: ReadonlySet<string>,
): boolean {
  if (row.kind === 'session') return keepInSight(row.node, shownId, draftedIds)
  if (row.kind === 'bot-work') {
    return row.nodes.some((node) => keepInSight(node, shownId, draftedIds))
  }
  const { task, origin } = row
  return (
    task.id === shownId ||
    (origin !== undefined && keepInSight(origin, shownId, draftedIds)) ||
    (task.status === 'running' && (task.needsYou || task.running)) ||
    allTaskStepSessionIds(task).some((id) => id === shownId) ||
    rowHasDraft(row, draftedIds)
  )
}
