// Two-phase lossless migration of renderer `localStorage` session keys when upgrading to
// host-scoped remote session IDs (`kettu-host:<hostId>:<rawId>`, #11158).
//
// Phase 1 (`migrateSessionStorage`, synchronous before stores read `localStorage`):
//   - Directly rewrites ONLY saved layout panes whose own `projectPath` or `hostId` explicitly
//     names a remote host.
//   - For bare session IDs inferred from the cached remote session list (`hosts.sessions:*` /
//     `hosts.sessions`), copies data (`draft:*`, `draft:new:sub:*`, `side-draft:*`,
//     `browser-pages:v1`, `kettu.prompt-stash.v1`, and `view:v1` panel state) to host-scoped keys
//     while KEEPING every original bare key and bare `lastSessionId` intact so an unopened local
//     session with the same bare UUID never loses its saved data.
//   - Persists pending bare IDs under `session-keys-migration-pending:v1` without setting
//     `session-keys-migrated:v1 = '1'` yet, and is idempotent if the app exits before Phase 2.
//
// Phase 2 (`finalizeSessionStorageMigration`, after the local `sessions.list` finishes loading):
//   - Checks each pending bare ID against the local session list (plus optional archived probe).
//   - If this computer owns the bare ID, keeps every bare local key and bare `lastSessionId` intact.
//   - If this computer does NOT own the bare ID, cleans up the obsolete bare keys and rewrites a
//     matching bare `lastSessionId` to its host-scoped key, then writes `session-keys-migrated:v1`.

import { hostOfSessionKey, sessionKey } from '@shared/session-keys'
import { hostOfPath } from './host-paths'

export const SESSION_STORAGE_MIGRATION_KEY = 'session-keys-migrated:v1'
export const SESSION_STORAGE_MIGRATION_PENDING_KEY = 'session-keys-migration-pending:v1'

const VIEW_KEY = 'view:v1'
const BROWSER_PAGES_KEY = 'browser-pages:v1'
const PROMPT_STASH_KEY = 'kettu.prompt-stash.v1'
const LEGACY_HOSTS_KEY = 'hosts.sessions'
const HOSTS_INDEX_KEY = 'hosts.sessions.hosts'
const HOSTS_PREFIX = 'hosts.sessions:'
const DRAFT_PREFIX = 'draft:'
const DRAFT_SUB_PREFIX = 'draft:new:sub:'
const SIDE_DRAFT_PREFIX = 'side-draft:'
const STASH_SUB_PREFIX = 'new:sub:'

const VIEW_ARRAY_FIELDS = ['expandedParents', 'familyFinishedExpanded', 'panelOrder'] as const
const VIEW_MAP_FIELDS = [
  'sidePanes',
  'sideLast',
  'sideTabs',
  'sideOrder',
  'sideDoc',
  'sideFile',
  'sideArtifact',
  'bottomTerminals',
  'floatingBoardOpen',
] as const

const migratedStorages = new WeakSet<Storage>()

interface OwnershipIndex {
  seenLocal: Set<string>
  remoteByBareId: Map<string, Set<string>>
}

interface PendingSessionKeyMigration {
  inferred: Record<string, string>
}

export interface FinalizeSessionStorageMigrationResult {
  finalized: boolean
  changedPromptStash: boolean
  migratedLastSessionId: { from: string; to: string } | null
}

function parseJson(raw: string | null): unknown {
  if (!raw) return null
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return null
  }
}

function readPending(storage: Storage): PendingSessionKeyMigration | null {
  try {
    const parsed = parseJson(storage.getItem(SESSION_STORAGE_MIGRATION_PENDING_KEY))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const rawInferred = (parsed as { inferred?: unknown }).inferred
    if (!rawInferred || typeof rawInferred !== 'object' || Array.isArray(rawInferred)) return null
    const inferred: Record<string, string> = {}
    for (const [bareId, hostId] of Object.entries(rawInferred as Record<string, unknown>)) {
      if (
        bareId &&
        hostOfSessionKey(bareId) === null &&
        typeof hostId === 'string' &&
        hostId.length > 0
      ) {
        inferred[bareId] = hostId
      }
    }
    return { inferred }
  } catch {
    return null
  }
}

function recordRemote(index: OwnershipIndex, hostId: string, id: unknown): void {
  if (typeof id !== 'string' || !id || hostOfSessionKey(id) !== null) return
  let hosts = index.remoteByBareId.get(id)
  if (!hosts) {
    hosts = new Set()
    index.remoteByBareId.set(id, hosts)
  }
  hosts.add(hostId)
}

function collectLayoutOwnership(node: unknown, index: OwnershipIndex): void {
  if (typeof node !== 'object' || node === null) return
  const rec = node as Record<string, unknown>
  if (rec.kind === 'pane' || 'view' in rec) {
    const view = rec.view as Record<string, unknown> | null | undefined
    if (view && typeof view === 'object') {
      if (view.kind === 'session' && typeof view.sessionId === 'string') {
        const pathHost = typeof view.projectPath === 'string' ? hostOfPath(view.projectPath) : null
        if (pathHost !== null) recordRemote(index, pathHost, view.sessionId)
        else if (hostOfSessionKey(view.sessionId) === null) index.seenLocal.add(view.sessionId)
      } else if (view.kind === 'new' && typeof view.parentId === 'string') {
        const explicitHost =
          typeof view.hostId === 'string' && view.hostId
            ? view.hostId
            : typeof view.projectPath === 'string'
              ? hostOfPath(view.projectPath)
              : null
        if (explicitHost !== null) recordRemote(index, explicitHost, view.parentId)
        else if (hostOfSessionKey(view.parentId) === null) index.seenLocal.add(view.parentId)
      }
    }
  }
  if (Array.isArray(rec.children)) {
    for (const child of rec.children) collectLayoutOwnership(child, index)
  }
  if (Array.isArray(rec.columns)) {
    for (const column of rec.columns) {
      const panes = (column as { panes?: unknown } | null)?.panes
      if (Array.isArray(panes)) {
        for (const pane of panes) collectLayoutOwnership(pane, index)
      }
    }
  }
}

function buildOwnershipIndex(
  storage: Storage,
  viewObj: Record<string, unknown> | null,
  priorPending: PendingSessionKeyMigration | null,
): OwnershipIndex {
  const index: OwnershipIndex = {
    seenLocal: new Set(),
    remoteByBareId: new Map(),
  }

  const recordHostSessions = (hostId: string, entry: unknown): void => {
    const sessions = (entry as { sessions?: unknown } | null)?.sessions
    if (!Array.isArray(sessions)) return
    for (const item of sessions) {
      const s = item as { id?: unknown; parentId?: unknown } | null
      if (!s) continue
      recordRemote(index, hostId, s.id)
      recordRemote(index, hostId, s.parentId)
    }
  }

  const indexList = parseJson(storage.getItem(HOSTS_INDEX_KEY))
  if (Array.isArray(indexList)) {
    for (const hostId of indexList) {
      if (typeof hostId !== 'string' || !hostId) continue
      recordHostSessions(hostId, parseJson(storage.getItem(`${HOSTS_PREFIX}${hostId}`)))
    }
  } else {
    const legacy = parseJson(storage.getItem(LEGACY_HOSTS_KEY))
    if (legacy && typeof legacy === 'object' && !Array.isArray(legacy)) {
      for (const [hostId, entry] of Object.entries(legacy as Record<string, unknown>)) {
        if (hostId) recordHostSessions(hostId, entry)
      }
    }
  }

  if (priorPending) {
    for (const [bareId, hostId] of Object.entries(priorPending.inferred)) {
      recordRemote(index, hostId, bareId)
    }
  }

  if (viewObj?.layout && typeof viewObj.layout === 'object') {
    const layout = viewObj.layout as Record<string, unknown>
    if ('root' in layout) collectLayoutOwnership(layout.root, index)
    if ('columns' in layout) collectLayoutOwnership(layout, index)
  }

  return index
}

function inferredRemoteHost(index: OwnershipIndex, bareId: string): string | null {
  if (!bareId || hostOfSessionKey(bareId) !== null) return null
  if (index.seenLocal.has(bareId)) return null
  const hosts = index.remoteByBareId.get(bareId)
  if (!hosts || hosts.size !== 1) return null
  return hosts.values().next().value ?? null
}

function isPlainSessionKey(key: string): boolean {
  return (
    key.length > 0 &&
    key !== 'new' &&
    !key.startsWith('new:') &&
    !key.startsWith('bot:') &&
    !key.startsWith('task:')
  )
}

function migratedStashCopyId(hostId: string, originalId: string): string {
  return `mig_${hostId.slice(0, 8)}_${originalId}`
}

/**
 * Rewrites ONLY panes whose own `projectPath` or `hostId` explicitly names a remote host.
 * Never rewrites a pane based on cached session lists alone.
 */
function migrateExplicitLayoutNode(node: unknown): boolean {
  if (typeof node !== 'object' || node === null) return false
  const rec = node as Record<string, unknown>
  let changed = false
  if (rec.kind === 'pane' || 'view' in rec) {
    const view = rec.view as Record<string, unknown> | null | undefined
    if (view && typeof view === 'object') {
      if (
        view.kind === 'session' &&
        typeof view.sessionId === 'string' &&
        hostOfSessionKey(view.sessionId) === null
      ) {
        const pathHost = typeof view.projectPath === 'string' ? hostOfPath(view.projectPath) : null
        if (pathHost !== null) {
          view.sessionId = sessionKey(pathHost, view.sessionId)
          changed = true
        }
      } else if (
        view.kind === 'new' &&
        typeof view.parentId === 'string' &&
        hostOfSessionKey(view.parentId) === null
      ) {
        const explicitHost =
          (typeof view.hostId === 'string' && view.hostId ? view.hostId : null) ??
          (typeof view.projectPath === 'string' ? hostOfPath(view.projectPath) : null)
        if (explicitHost !== null) {
          view.parentId = sessionKey(explicitHost, view.parentId)
          changed = true
        }
      }
    }
  }
  if (Array.isArray(rec.children)) {
    for (const child of rec.children) {
      if (migrateExplicitLayoutNode(child)) changed = true
    }
  }
  if (Array.isArray(rec.columns)) {
    for (const column of rec.columns) {
      const panes = (column as { panes?: unknown } | null)?.panes
      if (Array.isArray(panes)) {
        for (const pane of panes) {
          if (migrateExplicitLayoutNode(pane)) changed = true
        }
      }
    }
  }
  return changed
}

function copyStringArrayEntries(
  arr: unknown,
  index: OwnershipIndex,
  pending: Record<string, string>,
): boolean {
  if (!Array.isArray(arr)) return false
  const existing = new Set(arr.filter((item): item is string => typeof item === 'string'))
  const additions: string[] = []
  for (const item of arr) {
    if (typeof item !== 'string' || !isPlainSessionKey(item)) continue
    const hostId = inferredRemoteHost(index, item)
    if (hostId === null) continue
    pending[item] = hostId
    const scoped = sessionKey(hostId, item)
    if (!existing.has(scoped)) {
      existing.add(scoped)
      additions.push(scoped)
    }
  }
  if (additions.length === 0) return false
  arr.push(...additions)
  return true
}

function copyRecordKeys(
  obj: unknown,
  index: OwnershipIndex,
  pending: Record<string, string>,
  cloneValue?: (value: unknown) => unknown,
): boolean {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return false
  const record = obj as Record<string, unknown>
  let changed = false
  for (const key of Object.keys(record)) {
    if (!isPlainSessionKey(key)) continue
    const hostId = inferredRemoteHost(index, key)
    if (hostId === null) continue
    pending[key] = hostId
    const scoped = sessionKey(hostId, key)
    if (!(scoped in record)) {
      record[scoped] = cloneValue ? cloneValue(record[key]) : record[key]
      changed = true
    }
  }
  return changed
}

function cloneSideDocsWithScopedAgents(
  tabs: unknown,
  index: OwnershipIndex,
  pending: Record<string, string>,
): unknown {
  if (!Array.isArray(tabs)) return tabs
  return tabs.map((tab) => {
    if (typeof tab !== 'object' || tab === null) return tab
    const rec = tab as { file?: { kind?: unknown; sessionId?: unknown } }
    const file = rec.file
    if (
      file?.kind === 'agent' &&
      typeof file.sessionId === 'string' &&
      isPlainSessionKey(file.sessionId)
    ) {
      const hostId = inferredRemoteHost(index, file.sessionId)
      if (hostId !== null) {
        pending[file.sessionId] = hostId
        return { ...rec, file: { ...file, sessionId: sessionKey(hostId, file.sessionId) } }
      }
    }
    return tab
  })
}

function migrateViewStoragePhase1(
  storage: Storage,
  viewObj: Record<string, unknown>,
  index: OwnershipIndex,
  pending: Record<string, string>,
): void {
  let changed = false
  if (viewObj.layout && typeof viewObj.layout === 'object') {
    const layout = viewObj.layout as Record<string, unknown>
    if ('root' in layout && migrateExplicitLayoutNode(layout.root)) changed = true
    if ('columns' in layout && migrateExplicitLayoutNode(layout)) changed = true
  }
  // Keep bare `lastSessionId` until Phase 2 confirms this computer does not own it.
  if (typeof viewObj.lastSessionId === 'string' && isPlainSessionKey(viewObj.lastSessionId)) {
    const hostId = inferredRemoteHost(index, viewObj.lastSessionId)
    if (hostId !== null) pending[viewObj.lastSessionId] = hostId
  }
  for (const field of VIEW_ARRAY_FIELDS) {
    if (copyStringArrayEntries(viewObj[field], index, pending)) changed = true
  }
  for (const field of VIEW_MAP_FIELDS) {
    if (copyRecordKeys(viewObj[field], index, pending)) changed = true
  }
  if (
    copyRecordKeys(viewObj.sideDocs, index, pending, (tabs) =>
      cloneSideDocsWithScopedAgents(tabs, index, pending),
    )
  ) {
    changed = true
  }
  if (changed) {
    try {
      storage.setItem(VIEW_KEY, JSON.stringify(viewObj))
    } catch {
      // Ignore quota errors so startup still proceeds with in-memory defaults.
    }
  }
}

function copyPrefixedKeysPhase1(
  storage: Storage,
  index: OwnershipIndex,
  pending: Record<string, string>,
): void {
  const keys: string[] = []
  try {
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i)
      if (key !== null) keys.push(key)
    }
  } catch {
    return
  }

  const copy = (oldKey: string, newKey: string): void => {
    if (oldKey === newKey) return
    try {
      if (storage.getItem(newKey) !== null) return
      const value = storage.getItem(oldKey)
      if (value === null) return
      storage.setItem(newKey, value)
    } catch {
      // Preserve old key if writing the migrated copy fails (e.g. quota exceeded).
    }
  }

  for (const key of keys) {
    if (key.startsWith(DRAFT_SUB_PREFIX)) {
      const bareParent = key.slice(DRAFT_SUB_PREFIX.length)
      const hostId = inferredRemoteHost(index, bareParent)
      if (hostId !== null) {
        pending[bareParent] = hostId
        copy(key, `${DRAFT_SUB_PREFIX}${sessionKey(hostId, bareParent)}`)
      }
      continue
    }
    if (key.startsWith(DRAFT_PREFIX)) {
      const bareId = key.slice(DRAFT_PREFIX.length)
      if (!isPlainSessionKey(bareId)) continue
      const hostId = inferredRemoteHost(index, bareId)
      if (hostId !== null) {
        pending[bareId] = hostId
        copy(key, `${DRAFT_PREFIX}${sessionKey(hostId, bareId)}`)
      }
      continue
    }
    if (key.startsWith(SIDE_DRAFT_PREFIX)) {
      const bareId = key.slice(SIDE_DRAFT_PREFIX.length)
      if (!isPlainSessionKey(bareId)) continue
      const hostId = inferredRemoteHost(index, bareId)
      if (hostId !== null) {
        pending[bareId] = hostId
        copy(key, `${SIDE_DRAFT_PREFIX}${sessionKey(hostId, bareId)}`)
      }
    }
  }
}

function copyBrowserPagesPhase1(
  storage: Storage,
  index: OwnershipIndex,
  pending: Record<string, string>,
): void {
  const parsed = parseJson(storage.getItem(BROWSER_PAGES_KEY))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
  if (copyRecordKeys(parsed, index, pending)) {
    try {
      storage.setItem(BROWSER_PAGES_KEY, JSON.stringify(parsed))
    } catch {
      // Ignore quota errors.
    }
  }
}

function copyPromptStashPhase1(
  storage: Storage,
  index: OwnershipIndex,
  pending: Record<string, string>,
): void {
  const parsed = parseJson(storage.getItem(PROMPT_STASH_KEY))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
  const items = (parsed as { items?: unknown }).items
  if (!Array.isArray(items)) return

  const existingIds = new Set<string>()
  const existingScopedScopes = new Set<string>()
  for (const item of items) {
    const rec = item as { id?: unknown; scopeKey?: unknown } | null
    if (typeof rec?.id === 'string') existingIds.add(rec.id)
    if (typeof rec?.scopeKey === 'string' && rec.scopeKey.includes('kettu-host:')) {
      existingScopedScopes.add(rec.scopeKey)
    }
  }

  const additions: unknown[] = []
  for (const item of items) {
    const rec = item as { id?: unknown; scopeKey?: unknown } | null
    if (typeof rec?.id !== 'string' || typeof rec.scopeKey !== 'string' || !rec.scopeKey) continue
    let bareId: string
    let isSub = false
    if (rec.scopeKey.startsWith(STASH_SUB_PREFIX)) {
      bareId = rec.scopeKey.slice(STASH_SUB_PREFIX.length)
      isSub = true
    } else if (isPlainSessionKey(rec.scopeKey)) {
      bareId = rec.scopeKey
    } else {
      continue
    }
    const hostId = inferredRemoteHost(index, bareId)
    if (hostId === null) continue
    pending[bareId] = hostId
    const scopedId = sessionKey(hostId, bareId)
    const scopedScopeKey = isSub ? `${STASH_SUB_PREFIX}${scopedId}` : scopedId
    const copyId = migratedStashCopyId(hostId, rec.id)
    if (existingIds.has(copyId) || existingScopedScopes.has(scopedScopeKey)) continue
    existingIds.add(copyId)
    additions.push({ ...rec, id: copyId, scopeKey: scopedScopeKey })
  }

  if (additions.length === 0) return
  items.push(...additions)
  try {
    storage.setItem(PROMPT_STASH_KEY, JSON.stringify(parsed))
  } catch {
    // Ignore quota errors so original items stay intact.
  }
}

/**
 * Phase 1: runs synchronously before stores read `localStorage`.
 * Directly rewrites ONLY explicit remote-path panes; copies cache-inferred remote session state to
 * host-scoped keys while keeping every bare key and bare `lastSessionId` intact until Phase 2.
 * Idempotent on crash/restart and writes nothing on single-host setups.
 */
export function migrateSessionStorage(storage: Storage): boolean {
  try {
    if (storage.getItem(SESSION_STORAGE_MIGRATION_KEY) === '1') return false
  } catch {
    return false
  }

  const priorPending = readPending(storage)
  let viewRaw: string | null
  let hasHostCache: boolean
  try {
    viewRaw = storage.getItem(VIEW_KEY)
    hasHostCache =
      storage.getItem(HOSTS_INDEX_KEY) !== null || storage.getItem(LEGACY_HOSTS_KEY) !== null
  } catch {
    return false
  }

  const hasRemoteInView = Boolean(viewRaw && viewRaw.includes('kettu-host:'))
  if (!hasHostCache && !hasRemoteInView && !priorPending) return false

  const parsedView = parseJson(viewRaw)
  const viewObj =
    parsedView && typeof parsedView === 'object' && !Array.isArray(parsedView)
      ? (parsedView as Record<string, unknown>)
      : null

  const index = buildOwnershipIndex(storage, viewObj, priorPending)
  const pending: Record<string, string> = priorPending ? { ...priorPending.inferred } : {}
  // Drop any ID proven local in the layout.
  for (const localId of index.seenLocal) delete pending[localId]

  if (viewObj) migrateViewStoragePhase1(storage, viewObj, index, pending)
  copyPrefixedKeysPhase1(storage, index, pending)
  copyBrowserPagesPhase1(storage, index, pending)
  copyPromptStashPhase1(storage, index, pending)

  try {
    if (Object.keys(pending).length > 0) {
      storage.setItem(
        SESSION_STORAGE_MIGRATION_PENDING_KEY,
        JSON.stringify({ inferred: pending } satisfies PendingSessionKeyMigration),
      )
    } else {
      storage.removeItem(SESSION_STORAGE_MIGRATION_PENDING_KEY)
      storage.setItem(SESSION_STORAGE_MIGRATION_KEY, '1')
    }
  } catch {
    // Ignore storage write failures.
  }
  return true
}

/** Whether Phase 2 cleanup is still pending for `storage` (defaults to `localStorage`). */
export function hasPendingSessionStorageMigration(storage?: Storage): boolean {
  const target = storage ?? defaultLocalStorage()
  if (!target) return false
  try {
    if (target.getItem(SESSION_STORAGE_MIGRATION_KEY) === '1') return false
    return target.getItem(SESSION_STORAGE_MIGRATION_PENDING_KEY) !== null
  } catch {
    return false
  }
}

function cleanupPrefixedKeysPhase2(
  storage: Storage,
  remoteOnly: ReadonlyMap<string, string>,
): void {
  const removeIfCopied = (bareKey: string, scopedKey: string): void => {
    try {
      if (storage.getItem(bareKey) === null) return
      if (storage.getItem(scopedKey) === null) return
      storage.removeItem(bareKey)
    } catch {
      // Ignore storage errors.
    }
  }
  for (const [bareId, hostId] of remoteOnly) {
    const scopedId = sessionKey(hostId, bareId)
    removeIfCopied(`${DRAFT_PREFIX}${bareId}`, `${DRAFT_PREFIX}${scopedId}`)
    removeIfCopied(`${DRAFT_SUB_PREFIX}${bareId}`, `${DRAFT_SUB_PREFIX}${scopedId}`)
    removeIfCopied(`${SIDE_DRAFT_PREFIX}${bareId}`, `${SIDE_DRAFT_PREFIX}${scopedId}`)
  }
}

function cleanupBrowserPagesPhase2(
  storage: Storage,
  remoteOnly: ReadonlyMap<string, string>,
): void {
  const parsed = parseJson(storage.getItem(BROWSER_PAGES_KEY))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
  const record = parsed as Record<string, unknown>
  let changed = false
  for (const [bareId, hostId] of remoteOnly) {
    const scopedId = sessionKey(hostId, bareId)
    if (bareId in record && scopedId in record) {
      delete record[bareId]
      changed = true
    }
  }
  if (changed) {
    try {
      storage.setItem(BROWSER_PAGES_KEY, JSON.stringify(record))
    } catch {
      // Ignore quota errors.
    }
  }
}

function cleanupPromptStashPhase2(
  storage: Storage,
  remoteOnly: ReadonlyMap<string, string>,
): boolean {
  const parsed = parseJson(storage.getItem(PROMPT_STASH_KEY))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  const items = (parsed as { items?: unknown }).items
  if (!Array.isArray(items)) return false

  const existingScopes = new Set<string>()
  for (const item of items) {
    const scope = (item as { scopeKey?: unknown } | null)?.scopeKey
    if (typeof scope === 'string') existingScopes.add(scope)
  }

  const nextItems = items.filter((item) => {
    const scope = (item as { scopeKey?: unknown } | null)?.scopeKey
    if (typeof scope !== 'string' || !scope) return true
    if (scope.startsWith(STASH_SUB_PREFIX)) {
      const bareParent = scope.slice(STASH_SUB_PREFIX.length)
      const hostId = remoteOnly.get(bareParent)
      if (!hostId) return true
      return !existingScopes.has(`${STASH_SUB_PREFIX}${sessionKey(hostId, bareParent)}`)
    }
    const hostId = remoteOnly.get(scope)
    if (!hostId) return true
    return !existingScopes.has(sessionKey(hostId, scope))
  })

  if (nextItems.length === items.length) return false
  ;(parsed as { items: unknown[] }).items = nextItems
  try {
    storage.setItem(PROMPT_STASH_KEY, JSON.stringify(parsed))
    return true
  } catch {
    return false
  }
}

function cleanupViewStoragePhase2(
  storage: Storage,
  remoteOnly: ReadonlyMap<string, string>,
): { from: string; to: string } | null {
  const parsed = parseJson(storage.getItem(VIEW_KEY))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const viewObj = parsed as Record<string, unknown>
  let changed = false
  let migratedLastSessionId: { from: string; to: string } | null = null

  if (typeof viewObj.lastSessionId === 'string') {
    const hostId = remoteOnly.get(viewObj.lastSessionId)
    if (hostId !== undefined) {
      const to = sessionKey(hostId, viewObj.lastSessionId)
      migratedLastSessionId = { from: viewObj.lastSessionId, to }
      viewObj.lastSessionId = to
      changed = true
    }
  }

  for (const field of VIEW_ARRAY_FIELDS) {
    const arr = viewObj[field]
    if (!Array.isArray(arr)) continue
    const set = new Set(arr.filter((item): item is string => typeof item === 'string'))
    const next = arr.filter((item) => {
      if (typeof item !== 'string') return true
      const hostId = remoteOnly.get(item)
      if (!hostId) return true
      return !set.has(sessionKey(hostId, item))
    })
    if (next.length !== arr.length) {
      viewObj[field] = next
      changed = true
    }
  }

  for (const field of [...VIEW_MAP_FIELDS, 'sideDocs'] as const) {
    const obj = viewObj[field]
    if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) continue
    const record = obj as Record<string, unknown>
    for (const [bareId, hostId] of remoteOnly) {
      const scopedId = sessionKey(hostId, bareId)
      if (bareId in record && scopedId in record) {
        delete record[bareId]
        changed = true
      }
    }
  }

  if (changed) {
    try {
      storage.setItem(VIEW_KEY, JSON.stringify(viewObj))
    } catch {
      return null
    }
  }
  return migratedLastSessionId
}

/**
 * Phase 2: runs after this computer's session list finishes loading.
 * - Bare IDs owned by this computer (active in `localSessionIds`, or confirmed via
 *   `checkLocalSession`) keep all of their bare local data untouched.
 * - Bare IDs confirmed absent from this computer have their obsolete bare keys removed and any
 *   matching bare `lastSessionId` updated to its host-scoped key.
 * - Writes `session-keys-migrated:v1 = '1'` only once every pending bare ID is resolved.
 */
export async function finalizeSessionStorageMigration(
  storage: Storage,
  localSessionIds: ReadonlySet<string>,
  checkLocalSession?: (bareId: string) => Promise<boolean | null>,
): Promise<FinalizeSessionStorageMigrationResult> {
  const noop: FinalizeSessionStorageMigrationResult = {
    finalized: false,
    changedPromptStash: false,
    migratedLastSessionId: null,
  }
  try {
    if (storage.getItem(SESSION_STORAGE_MIGRATION_KEY) === '1') return noop
  } catch {
    return noop
  }
  const pending = readPending(storage)
  if (!pending) return noop

  const entries = Object.entries(pending.inferred)
  const remoteOnly = new Map<string, string>()
  const deferred: Record<string, string> = {}

  for (const [bareId, hostId] of entries) {
    if (localSessionIds.has(bareId)) continue
    if (checkLocalSession) {
      let existsLocally: boolean | null
      try {
        existsLocally = await checkLocalSession(bareId)
      } catch {
        existsLocally = null
      }
      if (existsLocally === true) continue
      if (existsLocally === null) {
        deferred[bareId] = hostId
        continue
      }
    }
    remoteOnly.set(bareId, hostId)
  }

  let changedPromptStash = false
  let migratedLastSessionId: { from: string; to: string } | null = null
  if (remoteOnly.size > 0) {
    cleanupPrefixedKeysPhase2(storage, remoteOnly)
    cleanupBrowserPagesPhase2(storage, remoteOnly)
    changedPromptStash = cleanupPromptStashPhase2(storage, remoteOnly)
    migratedLastSessionId = cleanupViewStoragePhase2(storage, remoteOnly)
  }

  const allResolved = Object.keys(deferred).length === 0
  try {
    if (allResolved) {
      storage.removeItem(SESSION_STORAGE_MIGRATION_PENDING_KEY)
      storage.setItem(SESSION_STORAGE_MIGRATION_KEY, '1')
    } else {
      storage.setItem(
        SESSION_STORAGE_MIGRATION_PENDING_KEY,
        JSON.stringify({ inferred: deferred } satisfies PendingSessionKeyMigration),
      )
    }
  } catch {
    // Ignore storage write errors.
  }
  return { finalized: allResolved, changedPromptStash, migratedLastSessionId }
}

function defaultLocalStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

/** Ensures `localStorage` has run Phase 1 migration once for the current `Storage` instance. */
export function ensureSessionStorageMigrated(): void {
  const storage = defaultLocalStorage()
  if (!storage || migratedStorages.has(storage)) return
  migratedStorages.add(storage)
  migrateSessionStorage(storage)
}
