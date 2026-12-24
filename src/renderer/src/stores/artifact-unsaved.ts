import { create } from 'zustand'
import type { ParamValue } from '@shared/artifact-params'
import type { DeckKept } from '@shared/artifact-runtime/deck-sheet'
import type { DocKept } from '@shared/artifact-runtime/document-sheet'
import type { BookKept } from '@shared/artifact-runtime/workbook-sheet'

/**
 * A change the user made in an artifact's viewer that did not save, as its editor needs it to show
 * the change again and try once more.
 */
export type UnsavedChange =
  | {
      kind: 'element'
      /** The canvas page the element is on, or null for a single page. */
      page: number | null
      path: string
      /** Where the element's start tag lies in its file. */
      src: number
      /** The fields that differ from what the version holds, as typed. */
      fields: Readonly<Record<string, string | null>>
      /** The version the change was made on. */
      version: number
      error: string
    }
  | {
      kind: 'params'
      /** The frame's id. */
      frame: string
      /** The settings changed and not written. */
      values: Readonly<Record<string, ParamValue>>
      version: number
      error: string
    }
  /** `from` is the frame that still shows the change, which needs it back from nobody. */
  | { kind: 'document'; kept: DocKept; from?: string }
  | { kind: 'slides'; kept: readonly DeckKept[] }
  | { kind: 'sheet'; kept: BookKept; from?: string }

/** Where a change lies in its artifact; one change is kept for each. */
export function unsavedSlot(
  change:
    | Pick<Extract<UnsavedChange, { kind: 'element' }>, 'kind' | 'page' | 'path' | 'src'>
    | Pick<Extract<UnsavedChange, { kind: 'params' }>, 'kind' | 'frame'>
    | { kind: 'document' | 'slides' | 'sheet' },
): string {
  switch (change.kind) {
    case 'element':
      return `element:${change.page}:${change.path}:${change.src}`
    case 'params':
      return `params:${change.frame}`
    default:
      return change.kind
  }
}

interface ArtifactUnsavedStore {
  /** By artifact, then by slot; the desktop app keeps them on disk too, in `artifact-drafts.ts`. */
  byId: Record<string, Record<string, UnsavedChange>>
  /**
   * Unmount-flushed diffs held as a safety net while a background flush may still be in flight;
   * kept separate from `byId` so clean switches do not trigger failed-save prompts.
   */
  pendingSheets: Record<string, BookKept>
  pendingDocuments: Record<string, DocKept>
  pendingDecks: Record<string, readonly DeckKept[]>
}

const MAX_PENDING_ENTRIES = 64

function putPending<T>(map: Record<string, T>, id: string, value: T): Record<string, T> {
  const next = { ...map, [id]: value }
  const keys = Object.keys(next)
  if (keys.length > MAX_PENDING_ENTRIES) {
    for (const stale of keys.slice(0, keys.length - MAX_PENDING_ENTRIES)) delete next[stale]
  }
  return next
}

export const useArtifactUnsavedStore = create<ArtifactUnsavedStore>()(() => ({
  byId: {},
  pendingSheets: {},
  pendingDocuments: {},
  pendingDecks: {},
}))

export function keepUnsaved(id: string, change: UnsavedChange): void {
  useArtifactUnsavedStore.setState((s) => ({
    byId: { ...s.byId, [id]: { ...s.byId[id], [unsavedSlot(change)]: change } },
  }))
}

/** Forgets the change at `slot`, saved or discarded; without one, every change of the artifact. */
export function dropUnsaved(id: string, slot?: string): void {
  useArtifactUnsavedStore.setState((s) => {
    const was = s.byId[id]
    const dropPendingSheetEntry = (slot === undefined || slot === 'sheet') && id in s.pendingSheets
    const dropPendingDocEntry =
      (slot === undefined || slot === 'document') && id in s.pendingDocuments
    const dropPendingDeckEntry = (slot === undefined || slot === 'slides') && id in s.pendingDecks
    if (
      (!was || (slot !== undefined && !(slot in was))) &&
      !dropPendingSheetEntry &&
      !dropPendingDocEntry &&
      !dropPendingDeckEntry
    ) {
      return s
    }
    let byId = s.byId
    if (was && (slot === undefined || slot in was)) {
      byId = { ...s.byId }
      const left = { ...was }
      if (slot !== undefined) delete left[slot]
      if (slot === undefined || Object.keys(left).length === 0) delete byId[id]
      else byId[id] = left
    }
    let pendingSheets = s.pendingSheets
    if (dropPendingSheetEntry) {
      pendingSheets = { ...s.pendingSheets }
      delete pendingSheets[id]
    }
    let pendingDocuments = s.pendingDocuments
    if (dropPendingDocEntry) {
      pendingDocuments = { ...s.pendingDocuments }
      delete pendingDocuments[id]
    }
    let pendingDecks = s.pendingDecks
    if (dropPendingDeckEntry) {
      pendingDecks = { ...s.pendingDecks }
      delete pendingDecks[id]
    }
    return { byId, pendingSheets, pendingDocuments, pendingDecks }
  })
}

export function keepPendingSheet(id: string, kept: BookKept): void {
  useArtifactUnsavedStore.setState((s) => ({
    pendingSheets: putPending(s.pendingSheets, id, kept),
  }))
}

export function dropPendingSheet(id: string): void {
  useArtifactUnsavedStore.setState((s) => {
    if (!(id in s.pendingSheets)) return s
    const pendingSheets = { ...s.pendingSheets }
    delete pendingSheets[id]
    return { pendingSheets }
  })
}

export function pendingSheetOf(id: string): BookKept | null {
  return useArtifactUnsavedStore.getState().pendingSheets[id] ?? null
}

export function keepPendingDocument(id: string, kept: DocKept): void {
  useArtifactUnsavedStore.setState((s) => ({
    pendingDocuments: putPending(s.pendingDocuments, id, kept),
  }))
}

export function dropPendingDocument(id: string): void {
  useArtifactUnsavedStore.setState((s) => {
    if (!(id in s.pendingDocuments)) return s
    const pendingDocuments = { ...s.pendingDocuments }
    delete pendingDocuments[id]
    return { pendingDocuments }
  })
}

export function keepPendingDeck(id: string, kept: readonly DeckKept[]): void {
  if (kept.length === 0) return
  useArtifactUnsavedStore.setState((s) => ({
    pendingDecks: putPending(s.pendingDecks, id, kept),
  }))
}

export function dropPendingDeck(id: string): void {
  useArtifactUnsavedStore.setState((s) => {
    if (!(id in s.pendingDecks)) return s
    const pendingDecks = { ...s.pendingDecks }
    delete pendingDecks[id]
    return { pendingDecks }
  })
}

export function unsavedAt(id: string, slot: string): UnsavedChange | null {
  return useArtifactUnsavedStore.getState().byId[id]?.[slot] ?? null
}

export function unsavedOf(id: string): UnsavedChange[] {
  return Object.values(useArtifactUnsavedStore.getState().byId[id] ?? {})
}
