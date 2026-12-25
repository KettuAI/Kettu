// One-time lossless migration of renderer `localStorage` session keys when upgrading to
// host-scoped remote session IDs (`kettu-host:<hostId>:<rawId>`, #11158).
//
// Runs synchronously before `view`, `browser`, `drafts`, `side-chat`, and `prompt-stash` read
// `localStorage`. Local sessions always keep bare keys so single-host state and local drafts are
// never altered or clobbered. Remote session IDs are migrated only when their owning host is
// unambiguous (or carried directly on a saved split pane's `projectPath`).

import { hostOfSessionKey, sessionKey } from '@shared/session-keys'
import { hostOfPath } from './host-paths'

export const SESSION_STORAGE_MIGRATION_KEY = 'session-keys-migrated:v1'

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

const migratedStorages = new WeakSet<Storage>()

interface OwnershipIndex {
  seenLocal: Set<string>
  remoteByBareId: Map<string, Set<string>>
}

function parseJson(raw: string | null): unknown {
  if (!raw) return null
  try {
    return JSON.parse(raw) as unknown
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

  if (viewObj?.layout && typeof viewObj.layout === 'object') {
    const layout = viewObj.layout as Record<string, unknown>
    if ('root' in layout) collectLayoutOwnership(layout.root, index)
    if ('columns' in layout) collectLayoutOwnership(layout, index)
  }

  return index
}

function unambiguousRemoteHost(index: OwnershipIndex, bareId: string): string | null {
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

function migrateKey(index: OwnershipIndex, id: string): string {
  if (!isPlainSessionKey(id)) return id
  const hostId = unambiguousRemoteHost(index, id)
  return hostId !== null ? sessionKey(hostId, id) : id
}

function migrateLayoutNode(node: unknown, index: OwnershipIndex): boolean {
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
        const paneHost =
          (typeof view.projectPath === 'string' ? hostOfPath(view.projectPath) : null) ??
          unambiguousRemoteHost(index, view.sessionId)
        if (paneHost !== null) {
          view.sessionId = sessionKey(paneHost, view.sessionId)
          changed = true
        }
      } else if (
        view.kind === 'new' &&
        typeof view.parentId === 'string' &&
        hostOfSessionKey(view.parentId) === null
      ) {
        const parentHost =
          (typeof view.hostId === 'string' && view.hostId ? view.hostId : null) ??
          (typeof view.projectPath === 'string' ? hostOfPath(view.projectPath) : null) ??
          unambiguousRemoteHost(index, view.parentId)
        if (parentHost !== null) {
          view.parentId = sessionKey(parentHost, view.parentId)
          changed = true
        }
      }
    }
  }
  if (Array.isArray(rec.children)) {
    for (const child of rec.children) {
      if (migrateLayoutNode(child, index)) changed = true
    }
  }
  if (Array.isArray(rec.columns)) {
    for (const column of rec.columns) {
      const panes = (column as { panes?: unknown } | null)?.panes
      if (Array.isArray(panes)) {
        for (const pane of panes) {
          if (migrateLayoutNode(pane, index)) changed = true
        }
      }
    }
  }
  return changed
}

function migrateStringArray(arr: unknown, index: OwnershipIndex): boolean {
  if (!Array.isArray(arr)) return false
  let changed = false
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i]
    if (typeof item !== 'string') continue
    const next = migrateKey(index, item)
    if (next !== item) {
      arr[i] = next
      changed = true
    }
  }
  return changed
}

function migrateRecordKeys(
  obj: unknown,
  index: OwnershipIndex,
  transformValue?: (value: unknown) => boolean,
): boolean {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return false
  const record = obj as Record<string, unknown>
  let changed = false
  for (const key of Object.keys(record)) {
    const value = record[key]
    if (transformValue && transformValue(value)) changed = true
    const nextKey = migrateKey(index, key)
    if (nextKey !== key) {
      if (!(nextKey in record)) record[nextKey] = value
      delete record[key]
      changed = true
    }
  }
  return changed
}

function migrateSideDocsEntry(tabs: unknown, index: OwnershipIndex): boolean {
  if (!Array.isArray(tabs)) return false
  let changed = false
  for (const tab of tabs) {
    const file = (tab as { file?: { kind?: unknown; sessionId?: unknown } } | null)?.file
    if (file?.kind === 'agent' && typeof file.sessionId === 'string') {
      const next = migrateKey(index, file.sessionId)
      if (next !== file.sessionId) {
        file.sessionId = next
        changed = true
      }
    }
  }
  return changed
}

function migrateViewStorage(
  storage: Storage,
  viewObj: Record<string, unknown>,
  index: OwnershipIndex,
): void {
  let changed = false
  if (viewObj.layout && typeof viewObj.layout === 'object') {
    const layout = viewObj.layout as Record<string, unknown>
    if ('root' in layout && migrateLayoutNode(layout.root, index)) changed = true
    if ('columns' in layout && migrateLayoutNode(layout, index)) changed = true
  }
  if (typeof viewObj.lastSessionId === 'string') {
    const next = migrateKey(index, viewObj.lastSessionId)
    if (next !== viewObj.lastSessionId) {
      viewObj.lastSessionId = next
      changed = true
    }
  }
  for (const field of ['expandedParents', 'familyFinishedExpanded', 'panelOrder']) {
    if (migrateStringArray(viewObj[field], index)) changed = true
  }
  for (const field of [
    'sidePanes',
    'sideLast',
    'sideTabs',
    'sideOrder',
    'sideDoc',
    'sideFile',
    'sideArtifact',
    'bottomTerminals',
    'floatingBoardOpen',
  ]) {
    if (migrateRecordKeys(viewObj[field], index)) changed = true
  }
  if (migrateRecordKeys(viewObj.sideDocs, index, (tabs) => migrateSideDocsEntry(tabs, index))) {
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

function migratePrefixedKeys(storage: Storage, index: OwnershipIndex): void {
  const keys: string[] = []
  try {
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i)
      if (key !== null) keys.push(key)
    }
  } catch {
    return
  }

  const move = (oldKey: string, newKey: string): void => {
    if (oldKey === newKey) return
    try {
      if (storage.getItem(newKey) !== null) return
      const value = storage.getItem(oldKey)
      if (value === null) return
      storage.setItem(newKey, value)
      storage.removeItem(oldKey)
    } catch {
      // Preserve old key if writing the migrated key fails (e.g. quota exceeded).
    }
  }

  for (const key of keys) {
    if (key.startsWith(DRAFT_SUB_PREFIX)) {
      const bareParent = key.slice(DRAFT_SUB_PREFIX.length)
      const hostId = unambiguousRemoteHost(index, bareParent)
      if (hostId !== null) move(key, `${DRAFT_SUB_PREFIX}${sessionKey(hostId, bareParent)}`)
      continue
    }
    if (key.startsWith(DRAFT_PREFIX)) {
      const bareId = key.slice(DRAFT_PREFIX.length)
      if (!isPlainSessionKey(bareId)) continue
      const hostId = unambiguousRemoteHost(index, bareId)
      if (hostId !== null) move(key, `${DRAFT_PREFIX}${sessionKey(hostId, bareId)}`)
      continue
    }
    if (key.startsWith(SIDE_DRAFT_PREFIX)) {
      const bareId = key.slice(SIDE_DRAFT_PREFIX.length)
      if (!isPlainSessionKey(bareId)) continue
      const hostId = unambiguousRemoteHost(index, bareId)
      if (hostId !== null) move(key, `${SIDE_DRAFT_PREFIX}${sessionKey(hostId, bareId)}`)
    }
  }
}

function migrateBrowserPages(storage: Storage, index: OwnershipIndex): void {
  const parsed = parseJson(storage.getItem(BROWSER_PAGES_KEY))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
  if (migrateRecordKeys(parsed, index)) {
    try {
      storage.setItem(BROWSER_PAGES_KEY, JSON.stringify(parsed))
    } catch {
      // Ignore quota errors.
    }
  }
}

function migratePromptStash(storage: Storage, index: OwnershipIndex): void {
  const parsed = parseJson(storage.getItem(PROMPT_STASH_KEY))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
  const items = (parsed as { items?: unknown }).items
  if (!Array.isArray(items)) return
  let changed = false
  for (const item of items) {
    const rec = item as { scopeKey?: unknown } | null
    if (typeof rec?.scopeKey !== 'string' || !rec.scopeKey) continue
    if (rec.scopeKey.startsWith(STASH_SUB_PREFIX)) {
      const bareParent = rec.scopeKey.slice(STASH_SUB_PREFIX.length)
      const hostId = unambiguousRemoteHost(index, bareParent)
      if (hostId !== null) {
        rec.scopeKey = `${STASH_SUB_PREFIX}${sessionKey(hostId, bareParent)}`
        changed = true
      }
      continue
    }
    const next = migrateKey(index, rec.scopeKey)
    if (next !== rec.scopeKey) {
      rec.scopeKey = next
      changed = true
    }
  }
  if (changed) {
    try {
      storage.setItem(PROMPT_STASH_KEY, JSON.stringify(parsed))
    } catch {
      // Ignore quota errors.
    }
  }
}

/**
 * Migrates legacy bare remote session IDs in `storage` (`view:v1`, `draft:*`, `side-draft:*`,
 * `browser-pages:v1`, `kettu.prompt-stash.v1`) to host-scoped `kettu-host:<hostId>:<rawId>` keys.
 * Idempotent and safe when no remote hosts exist (writes nothing on single-host setups).
 */
export function migrateSessionStorage(storage: Storage): boolean {
  try {
    if (storage.getItem(SESSION_STORAGE_MIGRATION_KEY) === '1') return false
  } catch {
    return false
  }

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
  if (!hasHostCache && !hasRemoteInView) return false

  const parsedView = parseJson(viewRaw)
  const viewObj =
    parsedView && typeof parsedView === 'object' && !Array.isArray(parsedView)
      ? (parsedView as Record<string, unknown>)
      : null

  const index = buildOwnershipIndex(storage, viewObj)
  if (viewObj) migrateViewStorage(storage, viewObj, index)
  migratePrefixedKeys(storage, index)
  migrateBrowserPages(storage, index)
  migratePromptStash(storage, index)

  try {
    storage.setItem(SESSION_STORAGE_MIGRATION_KEY, '1')
  } catch {
    // Ignore storage write failures.
  }
  return true
}

/** Ensures `localStorage` has been migrated once for the current `Storage` instance. */
export function ensureSessionStorageMigrated(): void {
  let storage: Storage | null
  try {
    storage = typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    storage = null
  }
  if (!storage || migratedStorages.has(storage)) return
  migratedStorages.add(storage)
  migrateSessionStorage(storage)
}
