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
  | { kind: 'document'; kept: DocKept }
  | { kind: 'slides'; kept: readonly DeckKept[] }
  | { kind: 'sheet'; kept: BookKept }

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
  /** By artifact, then by slot. Kept in memory only: it is gone when the window closes. */
  byId: Record<string, Record<string, UnsavedChange>>
  /**
   * Unmount-flushed sheet diffs held as a safety net while a background flush may still be in
   * flight; kept separate from `byId` so clean switches do not trigger failed-save prompts.
   */
  pendingSheets: Record<string, BookKept>
}

const MAX_PENDING_SHEETS = 64

export const useArtifactUnsavedStore = create<ArtifactUnsavedStore>()(() => ({
  byId: {},
  pendingSheets: {},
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
    const dropPending = (slot === undefined || slot === 'sheet') && id in s.pendingSheets
    if ((!was || (slot !== undefined && !(slot in was))) && !dropPending) return s
    let byId = s.byId
    if (was && (slot === undefined || slot in was)) {
      byId = { ...s.byId }
      const left = { ...was }
      if (slot !== undefined) delete left[slot]
      if (slot === undefined || Object.keys(left).length === 0) delete byId[id]
      else byId[id] = left
    }
    let pendingSheets = s.pendingSheets
    if (dropPending) {
      pendingSheets = { ...s.pendingSheets }
      delete pendingSheets[id]
    }
    return { byId, pendingSheets }
  })
}

export function keepPendingSheet(id: string, kept: BookKept): void {
  useArtifactUnsavedStore.setState((s) => {
    const next = { ...s.pendingSheets, [id]: kept }
    const keys = Object.keys(next)
    if (keys.length > MAX_PENDING_SHEETS) {
      for (const stale of keys.slice(0, keys.length - MAX_PENDING_SHEETS)) delete next[stale]
    }
    return { pendingSheets: next }
  })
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

export function unsavedAt(id: string, slot: string): UnsavedChange | null {
  return useArtifactUnsavedStore.getState().byId[id]?.[slot] ?? null
}

export function unsavedOf(id: string): UnsavedChange[] {
  return Object.values(useArtifactUnsavedStore.getState().byId[id] ?? {})
}
