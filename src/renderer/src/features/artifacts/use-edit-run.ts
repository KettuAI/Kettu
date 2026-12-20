import { useCallback, useEffect, useRef, useState } from 'react'
import { errorMessage, host } from '@renderer/lib/host'
import type { SaveState } from './tool-parts'
import { notifyArtifactUnsavedChanged } from './unsaved'

export interface EditRunInfo {
  base: number
  head: number
  edits: number
}

export interface EditRunRestoreResult {
  version: number
  superseded?: boolean
}

export type EditRunRestore = (run: EditRunInfo) => Promise<EditRunRestoreResult | null>

/**
 * A run of the user's own saves from one card: what the chip says, and Undo, which writes the
 * version before the run again as the newest one (or runs a caller-supplied scoped restore, such as
 * reverting one canvas frame's parameters), so nothing in between is lost.
 */
export function useEditRun(
  id: string,
  /** What the chip says from the start: a change kept from before that did not save. */
  initial: SaveState | null = null,
): {
  save: SaveState | null
  /** A change waits to be written, or is on its way. */
  pending: () => void
  /** A save wrote `version` over `base`. */
  wrote: (version: number, base: number) => void
  /** Records an undo completed by a background task started on a prior mount. */
  undone: (version: number) => void
  failed: (reason: unknown) => void
  /** Clears what the chip says, as nothing waits any more. */
  settle: () => void
  /** Clears a failure, as its change is no longer there to save. */
  dismiss: () => void
  /** Synchronous check for whether the run is currently in a failed state. */
  isFailed: () => boolean
  /** Undo, while the run has a save to take back. */
  undo: ((restore?: EditRunRestore) => Promise<number | null>) | null
} {
  const [save, setSave] = useState<SaveState | null>(initial)
  const failedRef = useRef(initial?.state === 'failed')
  const run = useRef<EditRunInfo | null>(null)
  const [undoable, setUndoable] = useState(false)
  const undoing = useRef(false)
  const activity = useRef(0)
  const wroteActivity = useRef(0)
  const live = useRef(true)
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])

  const setFailedFlag = (next: boolean) => {
    if (failedRef.current === next) return
    failedRef.current = next
    notifyArtifactUnsavedChanged()
  }

  const pending = useCallback(() => {
    activity.current += 1
    setSave({ state: 'pending' })
  }, [])
  const wrote = useCallback((version: number, base: number) => {
    activity.current += 1
    wroteActivity.current = activity.current
    setFailedFlag(false)
    const now = run.current
    run.current = now
      ? { ...now, head: version, edits: now.edits + 1 }
      : { base, head: version, edits: 1 }
    if (!live.current) return
    setUndoable(true)
    setSave({ state: 'saved', version, edits: run.current.edits })
  }, [])
  const undone = useCallback((version: number) => {
    activity.current += 1
    setFailedFlag(false)
    run.current = null
    if (!live.current) return
    setUndoable(false)
    setSave({ state: 'undone', version })
  }, [])
  const failed = useCallback((reason: unknown) => {
    setFailedFlag(true)
    if (live.current) setSave({ state: 'failed', error: errorMessage(reason) })
  }, [])
  const settle = useCallback(() => {
    setSave((was) => (was?.state === 'pending' ? null : was))
  }, [])
  const dismiss = useCallback(() => {
    setFailedFlag(false)
    setSave((was) => (was?.state === 'failed' ? null : was))
  }, [])
  const isFailed = useCallback(() => failedRef.current, [])
  const undo = useCallback(
    async (restore?: EditRunRestore): Promise<number | null> => {
      const now = run.current
      if (!now || undoing.current) return null
      undoing.current = true
      const seq = ++activity.current
      const wroteSeq = wroteActivity.current
      if (live.current) {
        setUndoable(false)
        setSave((was) => (was?.state === 'failed' ? { state: 'pending' } : was))
      }
      try {
        const result: EditRunRestoreResult | null = restore
          ? await restore(now)
          : await host('artifacts.restoreVersion', {
              id,
              version: now.base,
              baseVersion: now.head,
            })
        if (result === null) {
          if (live.current) {
            if (run.current) setUndoable(true)
            if (activity.current === seq) {
              setSave((was) =>
                was?.state === 'pending'
                  ? { state: 'saved', version: now.head, edits: now.edits }
                  : was,
              )
            }
          }
          return null
        }
        // Only clear the run if no newer save wrote after undo started.
        if (wroteActivity.current === wroteSeq) run.current = null
        if (result.superseded || activity.current !== seq) return null
        setFailedFlag(false)
        if (live.current) {
          setUndoable(false)
          setSave({ state: 'undone', version: result.version })
        }
        return result.version
      } catch (reason: unknown) {
        if (live.current && run.current) setUndoable(true)
        throw reason
      } finally {
        undoing.current = false
      }
    },
    [id],
  )

  return {
    save,
    pending,
    wrote,
    undone,
    failed,
    settle,
    dismiss,
    isFailed,
    undo: undoable ? undo : null,
  }
}
