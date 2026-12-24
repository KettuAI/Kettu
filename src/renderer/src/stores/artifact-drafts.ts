// The disk copy of the changes in `artifact-unsaved.ts`, in the desktop app's IndexedDB, so that
// they outlive the window. A web client keeps them in memory alone: the browser may be shared, and
// its lock screen would not cover them.

import {
  createDrafts,
  type DraftRow,
  type Drafts,
  type DraftStorage,
} from '@shared/artifact-drafts'
import { randomId } from '@shared/random-id'
import { isWeb } from '@renderer/lib/platform'
import {
  keepPendingDeck,
  keepPendingDocument,
  keepPendingSheet,
  keepUnsaved,
  unsavedAt,
  useArtifactUnsavedStore,
  type UnsavedChange,
} from './artifact-unsaved'

const DATABASE = 'kettu-artifact-drafts'
/** The rows apart from the changes, so that counting them reads no change. */
const ROWS = 'rows'
const CHANGES = 'changes'
/** A window holds the lock of its name for as long as it is open. */
const LOCK = 'kettu-artifact-drafts:'

type Kept = { change: UnsavedChange; left: boolean }

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore(ROWS, { keyPath: 'key' })
      request.result.createObjectStore(CHANGES)
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function storageOn(db: IDBDatabase): DraftStorage {
  /** Asked for before this returns, and committed at once, so that a closing window's still lands. */
  const run = <T>(
    mode: IDBTransactionMode,
    work: (rows: IDBObjectStore, changes: IDBObjectStore) => () => T,
  ): Promise<T> =>
    new Promise((resolve, reject) => {
      const transaction = db.transaction([ROWS, CHANGES], mode)
      const result = work(transaction.objectStore(ROWS), transaction.objectStore(CHANGES))
      transaction.oncomplete = () => resolve(result())
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
  const done = (): void => {}
  return {
    rows: () =>
      run('readonly', (rows) => {
        const all = rows.getAll() as IDBRequest<DraftRow[]>
        return () => all.result
      }),
    put: (row, draft) =>
      run('readwrite', (rows, changes) => {
        changes.put(draft, row.key)
        rows.put(row)
        rows.transaction.commit()
        return done
      }),
    remove: (keys) =>
      run('readwrite', (rows, changes) => {
        for (const key of keys) {
          rows.delete(key)
          changes.delete(key)
        }
        rows.transaction.commit()
        return done
      }),
    move: (key, row) =>
      run('readwrite', (rows, changes) => {
        let draft: unknown = null
        const read = changes.get(key)
        read.onsuccess = () => {
          if (read.result === undefined) return
          draft = read.result
          rows.delete(key)
          changes.delete(key)
          changes.put(draft, row.key)
          rows.put(row)
        }
        return () => draft
      }),
    mark: (keys, staleAt) =>
      run('readwrite', (rows) => {
        for (const key of keys) {
          const read = rows.get(key) as IDBRequest<DraftRow | undefined>
          read.onsuccess = () => {
            if (!read.result) return
            const row = read.result
            if (staleAt === null) delete row.staleAt
            else row.staleAt = staleAt
            rows.put(row)
          }
        }
        return done
      }),
  }
}

let drafts: Drafts | null = null
let opening: Promise<Drafts | null> | null = null

function opened(): Promise<Drafts | null> {
  opening ??= (async () => {
    if (isWeb) return null
    const client = randomId()
    // Never let go, so the lock ends with the window.
    void navigator.locks.request(LOCK + client, () => new Promise(() => {})).catch(() => {})
    drafts = createDrafts({
      client,
      storage: storageOn(await open()),
      live: async () => {
        // One still asked for is of a window that is opening.
        const { held = [], pending = [] } = await navigator.locks.query()
        return new Set(
          [...held, ...pending].flatMap(({ name }) =>
            name?.startsWith(LOCK) ? [name.slice(LOCK.length)] : [],
          ),
        )
      },
    })
    void drafts.prune().catch(report)
    return drafts
  })().catch((error: unknown) => {
    report(error)
    return null
  })
  return opening
}

function report(error: unknown): void {
  console.error('An unsaved change could not be kept on disk', error)
}

/** With the store open, at once: the window may be closing. */
function withDrafts(work: (drafts: Drafts) => Promise<void>): void {
  if (drafts) void work(drafts).catch(report)
  else void opened().then((ready) => ready && work(ready).catch(report))
}

type State = ReturnType<typeof useArtifactUnsavedStore.getState>

/** Everything kept of an artifact, by slot; a change that failed goes before one just left. */
function keptOf(state: State, id: string): Map<string, Kept> {
  const kept = new Map<string, Kept>()
  const sheet = state.pendingSheets[id]
  const document = state.pendingDocuments[id]
  const deck = state.pendingDecks[id]
  if (sheet) kept.set('sheet', { change: { kind: 'sheet', kept: sheet }, left: true })
  if (document) {
    kept.set('document', { change: { kind: 'document', kept: document }, left: true })
  }
  if (deck) kept.set('slides', { change: { kind: 'slides', kept: deck }, left: true })
  for (const [slot, change] of Object.entries(state.byId[id] ?? {})) {
    kept.set(slot, { change, left: false })
  }
  return kept
}

const MAPS = ['byId', 'pendingSheets', 'pendingDocuments', 'pendingDecks'] as const

/** Keeps the disk copy as the changes come and go. */
export function watchDrafts(): void {
  if (isWeb) return
  void opened()
  useArtifactUnsavedStore.subscribe((now, was) => {
    const ids = new Set<string>()
    for (const map of MAPS) {
      if (now[map] === was[map]) continue
      for (const id of [...Object.keys(now[map]), ...Object.keys(was[map])]) {
        if (now[map][id] !== was[map][id]) ids.add(id)
      }
    }
    for (const id of ids) {
      const kept = keptOf(now, id)
      const before = keptOf(was, id)
      for (const [slot, draft] of kept) {
        if (before.get(slot)?.change === draft.change) continue
        withDrafts((ready) => ready.keep(id, slot, draft))
      }
      for (const slot of before.keys()) {
        if (!kept.has(slot)) withDrafts((ready) => ready.drop(id, slot))
      }
    }
  })
}

const claiming = new Map<string, Promise<boolean>>()

/**
 * Takes the changes of the artifact that windows gone since left; whether there were any. A viewer
 * that asks again while they are being taken hears of them too.
 */
export function claimDrafts(id: string): Promise<boolean> {
  let claim = claiming.get(id)
  if (!claim) {
    claim = takeDrafts(id).finally(() => claiming.delete(id))
    claiming.set(id, claim)
  }
  return claim
}

async function takeDrafts(id: string): Promise<boolean> {
  const ready = await opened()
  if (!ready) return false
  try {
    const held = [...keptOf(useArtifactUnsavedStore.getState(), id).keys()]
    const claimed = await ready.claim(id, held)
    for (const { slot, draft } of claimed) {
      // One made here meanwhile is newer.
      if (unsavedAt(id, slot)) continue
      const { change, left } = draft as Kept
      if (!left) keepUnsaved(id, change)
      else if (change.kind === 'sheet') keepPendingSheet(id, change.kept)
      else if (change.kind === 'document') keepPendingDocument(id, change.kept)
      else if (change.kind === 'slides') keepPendingDeck(id, change.kept)
    }
    return claimed.length > 0
  } catch (error) {
    report(error)
    return false
  }
}
