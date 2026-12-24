// The edits this window's artifact editors hold that are in no version yet, told to each artifact's
// host, which asks for them to be saved before anyone takes the latest version, on any device.

import { useEffect, useLayoutEffect, useRef } from 'react'
import { hashWorkbookText } from '@shared/artifact-sheet-saver'
import { EDITS_SAVE_MS, type EditsState, type EditsUnsaved } from '@shared/artifact-edits'
import { applyDocKept } from '@shared/artifact-runtime/document-sheet'
import { resolveDeckKept } from '@shared/artifact-runtime/deck-sheet'
import { CONTENT_ENTRIES } from '@shared/artifact-types'
import { createViewerEdits } from '@shared/artifact-viewer-edits'
import { randomId } from '@shared/random-id'
import { artifactHost, host, hostAt } from '@renderer/lib/host'
import {
  dropPendingDeck,
  dropPendingDocument,
  dropPendingSheet,
  useArtifactUnsavedStore,
} from '@renderer/stores/artifact-unsaved'
import { onArtifactEvent } from '@renderer/stores/artifacts'
import { useConnectionStore } from '@renderer/stores/connection'
import { useHostsStore } from '@renderer/stores/hosts'

/** This window, as the hosts tell it from the others on its connection. */
export const CLIENT = `w${randomId().replace(/-/g, '')}`
/** How often a frame's last save is looked for after the frame is gone. */
const LANDED_EVERY_MS = 400
/** The most versions after the one edited that are searched for it. */
const LANDED_VERSIONS = 5

function say(id: string, state: EditsState, ask?: number): void {
  // A host from before 0.1.100 does not know of edits, and one away hears of them once it is back.
  void hostAt(artifactHost(id), 'artifacts.edits', {
    id,
    client: CLIENT,
    state,
    ...(ask === undefined ? {} : { ask }),
  }).catch(() => {})
}

const PENDING_STORES = ['pendingDocuments', 'pendingDecks', 'pendingSheets'] as const

/** What an editor that is gone left in this window: a save on its way, or one that failed. */
export function leftEdits(id: string, slot?: string): 'saving' | 'failed' | null {
  const store = useArtifactUnsavedStore.getState()
  const failed = store.byId[id]
  if (failed && (slot === undefined || slot in failed)) return 'failed'
  const slots = { pendingDocuments: 'document', pendingDecks: 'slides', pendingSheets: 'sheet' }
  return PENDING_STORES.some(
    (key) => (slot === undefined || slots[key] === slot) && id in store[key],
  )
    ? 'saving'
    : null
}

const tracker = createViewerEdits({
  kept: (id) => leftEdits(id) !== null,
  tell: (id, pending) => say(id, pending ? 'pending' : 'saved'),
  waitMs: EDITS_SAVE_MS,
})

/** Counts a save that outlives its editor. */
export const trackEdits = tracker.track
/** Looks again whether the artifact holds edits. */
export const editsChanged = tracker.changed
/** Has this window's editors of the artifact save now; null once every edit is in a version. */
export const saveEditsHere = tracker.save

/** Registers a mounted editor's edits; looked at again after each render. */
export function useViewerEdits(
  id: string,
  edits: { pending: () => boolean; save: () => Promise<boolean> },
): void {
  const ref = useRef(edits)
  useLayoutEffect(() => {
    ref.current = edits
  })
  useEffect(
    () =>
      tracker.register({
        artifactId: id,
        pending: () => ref.current.pending(),
        save: () => ref.current.save(),
      }),
    [id],
  )
  useEffect(() => tracker.changed(id))
}

/** Forgets what a gone frame left, where a version since holds it. */
async function confirmLeft(id: string, head: number): Promise<void> {
  const { pendingDocuments, pendingDecks, pendingSheets } = useArtifactUnsavedStore.getState()
  const document = pendingDocuments[id]
  const deck = pendingDecks[id]
  const sheet = pendingSheets[id]
  const textOf = async (version: number, path: string): Promise<string> =>
    new TextDecoder().decode((await host('artifacts.file', { id, version, path })).bytes)
  const from = Math.max(1, head - LANDED_VERSIONS + 1)
  for (let version = head; version >= from; version--) {
    if (document) {
      const text = await textOf(version, CONTENT_ENTRIES.document)
      if (applyDocKept({ version, text }, document).kind === 'already-saved') {
        return dropPendingDocument(id)
      }
    } else if (deck) {
      const read = JSON.parse(await textOf(version, CONTENT_ENTRIES.slides)) as unknown
      const at = (path: readonly (string | number)[]) => {
        let value: unknown = read
        for (const key of path) value = (value as Record<string | number, unknown> | null)?.[key]
        return { exists: true, text: typeof value === 'string' ? value : '' }
      }
      if (resolveDeckKept(version, at, deck).kind === 'already-saved') return dropPendingDeck(id)
    } else if (sheet) {
      const text = await textOf(version, CONTENT_ENTRIES.sheet)
      if (hashWorkbookText(text) === sheet.hash) return dropPendingSheet(id)
    } else return
  }
}

/**
 * Whether the save a frame made as it went landed, looked for a few seconds: what it left is in a
 * version, or, where it left nothing to compare, there is a version after `version`.
 */
export async function frameLanded(id: string, version: number): Promise<boolean> {
  const until = Date.now() + EDITS_SAVE_MS
  const compared = leftEdits(id) === 'saving'
  let checked = 0
  while (Date.now() < until) {
    try {
      const { version: head } = await host('artifacts.read', { id })
      if (!compared) {
        if (head > version) return true
      } else if (head !== checked) {
        checked = head
        await confirmLeft(id, head)
      }
    } catch {
      // The host is away for now.
    }
    if (compared && leftEdits(id) !== 'saving') return leftEdits(id) === null
    await new Promise((resolve) => setTimeout(resolve, LANDED_EVERY_MS))
  }
  return false
}

async function answer(id: string, ask: number): Promise<void> {
  const unsaved: EditsUnsaved | null = await tracker.save(id)
  // The host stops waiting by itself for an editor that does not answer.
  if (unsaved === 'no_answer') return
  say(id, unsaved ? 'pending' : 'saved', ask)
  if (!unsaved && tracker.isPending(id)) say(id, 'pending')
}

/** Answers the hosts that ask for edits, and tells them again after a connection was lost. */
export function watchViewerEdits(): void {
  onArtifactEvent((event) => {
    if (event.type === 'artifacts.saveEdits' && event.client === CLIENT) {
      void answer(event.id, event.ask)
    }
  })
  useArtifactUnsavedStore.subscribe((now, was) => {
    for (const key of ['byId', ...PENDING_STORES] as const) {
      if (now[key] === was[key]) continue
      const ids = new Set([...Object.keys(now[key]), ...Object.keys(was[key])])
      for (const id of ids) if (now[key][id] !== was[key][id]) tracker.changed(id)
    }
  })
  const again = (hostId: string | null): void => {
    for (const id of tracker.told()) if (artifactHost(id) === hostId) say(id, 'pending')
  }
  useConnectionStore.subscribe((now, was) => {
    if (now.agentHost === 'connected' && was.agentHost !== 'connected') again(null)
  })
  const online = (hosts: ReturnType<typeof useHostsStore.getState>['status']): Set<string> =>
    new Set(hosts?.hosts?.filter((h) => h.connection.state === 'online').map((h) => h.id))
  useHostsStore.subscribe((now, was) => {
    if (now.status === was.status) return
    const before = online(was.status)
    for (const id of online(now.status)) if (!before.has(id)) again(id)
  })
  window.addEventListener('pagehide', () => {
    for (const id of tracker.told()) say(id, 'left')
  })
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) for (const id of tracker.told()) say(id, 'pending')
  })
}
