// Coordinates artifact unsaved edits with the shared UnsavedPrompt guard so leaving or closing
// an artifact with failed saves offers Don't save / Cancel / Save without native dialogs.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { createArtifactUnsavedCoordinator } from '@shared/artifact-unsaved-guard'
import { createFrameEdits } from '@shared/artifact-viewer-edits'
import { i18n } from '@renderer/lib/i18n'
import { dropUnsaved, useArtifactUnsavedStore } from '@renderer/stores/artifact-unsaved'
import { useArtifactsStore } from '@renderer/stores/artifacts'
import { unsavedGuardController } from '@renderer/stores/unsaved-guard'
import { editsChanged, frameLanded, leftEdits, trackEdits, useViewerEdits } from './viewer-edits'

const RETRY_SAVE_TIMEOUT_MS = 15_000

export function resolveArtifactTitle(id: string): string {
  const store = useArtifactsStore.getState()
  const fromLive = store.list?.find((item) => item.id === id)?.title?.trim()
  if (fromLive) return fromLive
  const fromDeleted = store.deleted?.find((item) => item.id === id)?.title?.trim()
  if (fromDeleted) return fromDeleted
  for (const list of Object.values(store.awayLists)) {
    const found = list.find((item) => item.id === id)?.title?.trim()
    if (found) return found
  }
  return i18n.t('shell:surfaces.list.artifact')
}

const coordinator = createArtifactUnsavedCoordinator({
  guard: unsavedGuardController,
  getStoredSlots: (id) => Object.keys(useArtifactUnsavedStore.getState().byId[id] ?? {}),
  dropStored: (id) => dropUnsaved(id),
  resolveTitle: resolveArtifactTitle,
})

// Keep any active unsaved prompt synchronized when stored unsaved changes are added or cleared.
useArtifactUnsavedStore.subscribe(() => {
  coordinator.notifyDirtyChange()
})

export interface UseUnsavedOptions {
  /** Stored unsaved slot owned by this mounted editor (e.g. 'document', 'slides', 'sheet'). */
  slot?: string
  /** Optional synchronous dirty check reflecting save completion before React re-renders. */
  isDirty?: () => boolean
  /** Saves the editor's unsaved changes; resolves true iff saved cleanly. */
  save: () => Promise<boolean> | boolean
  /** Discards the editor's unsaved failed state when the user chooses "Don't save". */
  discard?: () => void
}

/** Registers a mounted artifact editor with the shared unsaved-changes guard. */
export function useUnsaved(id: string, failed: boolean, options: UseUnsavedOptions): void {
  const { slot, isDirty, save, discard } = options
  const stateRef = useRef({ failed, slot, isDirty, save, discard })

  useLayoutEffect(() => {
    stateRef.current = { failed, slot, isDirty, save, discard }
    coordinator.notifyDirtyChange()
  }, [failed, slot, isDirty, save, discard])

  useEffect(() => {
    return coordinator.registerSource({
      artifactId: id,
      slot,
      isDirty: () =>
        stateRef.current.isDirty ? stateRef.current.isDirty() : stateRef.current.failed,
      save: () => stateRef.current.save(),
      discard: () => stateRef.current.discard?.(),
    })
  }, [id, slot])
}

/** Registers the display title shown in the shared UnsavedPrompt for a mounted artifact viewer. */
export function useArtifactTitle(id: string, title: string): void {
  useEffect(() => {
    const trimmed = title.trim()
    if (!trimmed) return
    return coordinator.registerTitle(id, trimmed)
  }, [id, title])
}

export type SheetSaveReportState =
  'editing' | 'saving' | 'saved' | 'failed' | 'conflict' | 'refused'

function isSheetSaveFailed(state: SheetSaveReportState | null | undefined): boolean {
  return state === 'failed' || state === 'conflict' || state === 'refused'
}

/**
 * Wires an iframe-backed artifact editor (Document, Deck, Workbook) to the shared unsaved guard:
 * tracks live failure state synchronously on iframe reports and awaits retry settlement on Save.
 */
export function useSheetUnsaved({
  id,
  slot,
  version,
  failed,
  onRetry,
  onDiscard,
}: {
  id: string
  slot: 'document' | 'slides' | 'sheet'
  /** The version shown, or the last one the frame saved. */
  version: number
  failed: boolean
  onRetry: () => void
  onDiscard: () => void
}): {
  /** `held` false when the frame says it holds nothing to save. */
  reportSaveState: (state: SheetSaveReportState, hasPendingKept?: boolean, held?: boolean) => void
  resetUnsaved: () => void
} {
  const dirtyRef = useRef(failed)
  const retryRef = useRef(onRetry)
  const discardRef = useRef(onDiscard)
  const versionRef = useRef(version)
  const edits = useMemo(() => createFrameEdits(() => leftEdits(id, slot)), [id, slot])
  useViewerEdits(id, edits)
  const waiterRef = useRef<{
    resolve: (saved: boolean) => void
    timer: ReturnType<typeof setTimeout>
  } | null>(null)

  useLayoutEffect(() => {
    retryRef.current = onRetry
    discardRef.current = onDiscard
    versionRef.current = version
    edits.retryWith(onRetry)
  }, [edits, onRetry, onDiscard, version])

  const settleWaiter = useCallback((saved: boolean) => {
    const active = waiterRef.current
    if (!active) return
    waiterRef.current = null
    clearTimeout(active.timer)
    active.resolve(saved)
  }, [])

  const resetUnsaved = useCallback(() => {
    dirtyRef.current = false
    edits.reset()
    settleWaiter(false)
    coordinator.notifyDirtyChange()
  }, [edits, settleWaiter])

  useEffect(() => {
    return () => {
      // The frame saves as it goes; whether that landed is looked for once what it left is kept.
      if (edits.pending() && leftEdits(id, slot) !== 'failed') {
        const from = versionRef.current
        trackEdits(
          id,
          Promise.resolve().then(() => frameLanded(id, from)),
        )
      }
      edits.reset()
      dirtyRef.current = false
      settleWaiter(false)
    }
  }, [id, slot, edits, settleWaiter])

  const reportSaveState = useCallback(
    (state: SheetSaveReportState, hasPendingKept = false, held?: boolean) => {
      edits.report(state, hasPendingKept || held)
      editsChanged(id)
      const nextFailed = isSheetSaveFailed(state)
      const prevFailed = dirtyRef.current
      dirtyRef.current = nextFailed
      if (state === 'saved' && !hasPendingKept) {
        settleWaiter(true)
      } else if (nextFailed) {
        settleWaiter(false)
      }
      if (prevFailed !== nextFailed) coordinator.notifyDirtyChange()
    },
    [id, edits, settleWaiter],
  )

  const save = useCallback((): Promise<boolean> => {
    if (!dirtyRef.current) return Promise.resolve(true)
    settleWaiter(false)
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (waiterRef.current?.resolve === resolve) {
          waiterRef.current = null
          resolve(false)
        }
      }, RETRY_SAVE_TIMEOUT_MS)
      waiterRef.current = { resolve, timer }
      retryRef.current()
    })
  }, [settleWaiter])

  const discard = useCallback(() => {
    dirtyRef.current = false
    edits.reset()
    settleWaiter(false)
    discardRef.current()
  }, [edits, settleWaiter])

  const isDirty = useCallback(() => dirtyRef.current, [])

  useUnsaved(id, failed, { slot, isDirty, save, discard })

  return { reportSaveState, resetUnsaved }
}

/** Notifies the shared unsaved guard that artifact unsaved state changed. */
export function notifyArtifactUnsavedChanged(): void {
  coordinator.notifyDirtyChange()
}

/**
 * Guards leaving or closing one or more artifacts using the shared `UnsavedPrompt`.
 * Runs `proceed` synchronously when clean; otherwise prompts Save / Don't save / Cancel.
 */
export function guardArtifactLeave(
  ids: string | readonly string[],
  proceed: () => void,
  options?: { onAbort?: () => void },
): boolean {
  return coordinator.guardLeave(ids, proceed, options)
}

/** Async promise helper around `guardArtifactLeave`, resolving true iff leaving proceeds. */
export function confirmArtifactLeave(ids: string | readonly string[]): Promise<boolean> {
  return coordinator.confirmLeave(ids)
}
