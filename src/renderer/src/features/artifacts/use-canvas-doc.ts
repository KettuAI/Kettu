import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CanvasState } from '@shared/artifact-canvas'
import {
  applyCanvasOps,
  type CanvasDoc,
  type CanvasObject,
  type CanvasOp,
} from '@shared/canvas-doc'
import { CanvasHistory, CanvasSaveTracker, type CanvasSaveTransition } from '@shared/canvas-history'
import { randomId } from '@shared/random-id'
import { toast } from '@renderer/components/ui/toast'
import { artifactHost, errorCode, errorMessage, host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { onArtifactEvent } from '@renderer/stores/artifacts'
import { useArtifactHostConnected } from './artifact-host'
import { setCanvasUnsaved, useCanvasUnsaved } from './canvas-unsaved'
import type { SaveState } from './tool-parts'
import { useViewerEdits } from './viewer-edits'

/** How long the "Saved as vN" status stays visible in the top bar before returning to vN. */
const SAVED_CLEAR_MS = 2_800

interface Sent {
  seq: number
  ops: CanvasOp[]
}

/** Applies what still applies, skipping an operation the document no longer allows. */
function applyLoose(doc: CanvasDoc, ops: readonly CanvasOp[]): CanvasDoc {
  try {
    return applyCanvasOps(doc, ops)
  } catch {
    let next = doc
    for (const op of ops) {
      try {
        next = applyCanvasOps(next, [op])
      } catch {
        // Another client's change made it impossible.
      }
    }
    return next
  }
}

function objectOf(doc: CanvasDoc, id: string): CanvasObject | null {
  const canvas = doc.canvases.find((c) => c.id === id)
  if (canvas) return { type: 'canvas', ...canvas }
  const page = doc.pages.find((p) => p.id === id)
  if (page) return { type: 'page', ...page }
  const note = doc.notes.find((n) => n.id === id)
  return note ? ({ type: 'note', ...note } as CanvasObject) : null
}

/** What undoes `ops` on `doc`, in the order to apply it. */
export function inverseOps(doc: CanvasDoc, ops: readonly CanvasOp[]): CanvasOp[] {
  const out: CanvasOp[] = []
  let at = doc
  for (const op of ops) {
    switch (op.op) {
      case 'add':
        out.unshift({ op: 'remove', id: (op.object as { id: string }).id })
        break
      case 'set': {
        const found = objectOf(at, op.id) as Record<string, unknown> | null
        if (found) out.unshift({ op: 'set', id: op.id, key: op.key, value: found[op.key] ?? null })
        break
      }
      case 'remove': {
        const found = objectOf(at, op.id)
        if (!found) break
        const back: CanvasOp[] = [{ op: 'add', object: found }]
        const list = found.type === 'page' ? at.pages : found.type === 'note' ? at.notes : null
        const index = list?.findIndex((o) => o.id === op.id) ?? -1
        if (index >= 0) back.push({ op: 'order', id: op.id, index })
        // A page takes the arrows joined to it along.
        if (found.type === 'page') {
          for (const n of at.notes) {
            if ('from' in n && (n.from === op.id || n.to === op.id)) {
              if (n.from === op.id) back.push({ op: 'set', id: n.id, key: 'from', value: op.id })
              if (n.to === op.id) back.push({ op: 'set', id: n.id, key: 'to', value: op.id })
            }
          }
        }
        out.unshift(...back)
        break
      }
      case 'order': {
        const list = at.pages.some((p) => p.id === op.id) ? at.pages : at.notes
        const index = list.findIndex((o) => o.id === op.id)
        if (index >= 0) out.unshift({ op: 'order', id: op.id, index })
        break
      }
    }
    at = applyLoose(at, [op])
  }
  return out
}

function isHeldConflict(reason: unknown): boolean {
  if (errorCode(reason) !== 'conflict') return false
  if (typeof reason !== 'object' || reason === null) return false
  const data = (reason as { data?: { held?: unknown } }).data
  return Array.isArray(data?.held) && data.held.length > 0
}

/**
 * The live canvas document of an artifact, while `enabled`: the host's, with this client's
 * changes on top until the host has applied them. Changes show at once; undo and redo step through
 * this client's own.
 */
export function useCanvasDoc(id: string, enabled: boolean) {
  const connected = useArtifactHostConnected(id)
  const client = useMemo(() => `c${randomId().replace(/-/g, '').slice(0, 20)}`, [])
  const [state, setState] = useState<CanvasState | null>(null)
  const confirmed = useRef<CanvasDoc | null>(null)
  const sent = useRef<Sent[]>([])
  const nextSeq = useRef(1)
  const [view, setView] = useState<CanvasDoc | null>(null)
  const viewRef = useRef<CanvasDoc | null>(null)
  const historyRef = useRef(new CanvasHistory())
  const [history, setHistory] = useState({ undo: 0, redo: 0 })
  const undoneListeners = useRef(new Set<(stepId: number) => void>())
  const [failed, setFailed] = useState(false)
  // Bumped to read the host's document again, after a version that has none replaced it.
  const [reads, setReads] = useState(0)
  const unsaved = useCanvasUnsaved(id)

  // Save state for the top bar's version slot and properties card: only transitions to "Saved"
  // when the host explicitly confirms this client's seq landed in a version.
  const saveTracker = useRef(new CanvasSaveTracker())
  const [saveChip, setSaveChip] = useState<SaveState | null>(null)
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearSavedTimer = useCallback(() => {
    if (savedTimer.current !== null) {
      clearTimeout(savedTimer.current)
      savedTimer.current = null
    }
  }, [])
  useEffect(() => clearSavedTimer, [clearSavedTimer])

  const applySaveTransition = useCallback(
    (transition: CanvasSaveTransition | null) => {
      if (!transition) return
      clearSavedTimer()
      if (transition.state === 'idle') {
        setSaveChip(null)
        return
      }
      if (transition.state === 'pending') {
        setSaveChip({ state: 'pending' })
        return
      }
      setSaveChip(transition)
      savedTimer.current = setTimeout(() => {
        savedTimer.current = null
        setSaveChip((was) =>
          was && (was.state === 'saved' || was.state === 'undone') ? null : was,
        )
      }, SAVED_CLEAR_MS)
    },
    [clearSavedTimer],
  )

  const notifyUndone = useCallback((stepId: number) => {
    for (const listener of undoneListeners.current) listener(stepId)
  }, [])

  const onStepUndone = useCallback((listener: (stepId: number) => void) => {
    undoneListeners.current.add(listener)
    return () => {
      undoneListeners.current.delete(listener)
    }
  }, [])

  const recompute = useCallback(() => {
    const base = confirmed.current
    const next = base ? sent.current.reduce((doc, s) => applyLoose(doc, s.ops), base) : null
    viewRef.current = next
    setView(next)
  }, [])

  const artifactHostId = artifactHost(id)
  useEffect(() => {
    if (!enabled || !connected) return
    let live = true
    host('artifacts.canvas', { id }).then(
      (next) => {
        if (!live) return
        confirmed.current = next.doc
        sent.current = []
        saveTracker.current.setVersion(next.version)
        setState(next)
        setFailed(false)
        setCanvasUnsaved(artifactHostId, id, next.unsaved ?? null)
        recompute()
      },
      () => {
        if (live) setFailed(true)
      },
    )
    const off = onArtifactEvent((event, hostId) => {
      if (hostId !== artifactHost(id)) return
      if (event.type !== 'artifacts.canvas' || event.id !== id) return
      if (event.doc) {
        confirmed.current = event.doc
        setState((s) => ({
          version: event.version ?? s?.version ?? 0,
          seq: event.seq,
          doc: event.doc!,
          legacy: false,
        }))
      } else if (event.ops && confirmed.current) {
        confirmed.current = applyLoose(confirmed.current, event.ops)
        if (event.client === client && event.clientSeq !== undefined) {
          sent.current = sent.current.filter((s) => s.seq !== event.clientSeq)
          saveTracker.current.onAck(event.clientSeq, event.seq)
        }
      }
      applySaveTransition(saveTracker.current.onHostEvent(event))
      recompute()
    })
    return () => {
      live = false
      off()
    }
  }, [id, enabled, connected, client, recompute, reads, artifactHostId, applySaveTransition])

  const send = useCallback(
    (ops: CanvasOp[], kind: 'edit' | 'undo', onRefused?: () => void) => {
      if (ops.length === 0) return
      const seq = nextSeq.current++
      sent.current = [...sent.current, { seq, ops }]
      applySaveTransition(saveTracker.current.onSend(seq, kind))
      recompute()
      host('artifacts.canvasOps', { id, ops, client, clientSeq: seq }).then(
        (res) => {
          saveTracker.current.onAck(seq, res.seq)
        },
        (reason: unknown) => {
          console.error('A canvas change was refused', reason)
          sent.current = sent.current.filter((s) => s.seq !== seq)
          applySaveTransition(saveTracker.current.onRefused(seq))
          onRefused?.()
          recompute()
          const tooLarge =
            typeof reason === 'object' &&
            reason !== null &&
            (reason as { data?: { reason?: unknown } }).data?.reason === 'too_large'
          const text = tooLarge
            ? i18n.t('artifacts:canvas.tooLarge')
            : isHeldConflict(reason)
              ? i18n.t('artifacts:canvas.arrange.cannotDeleteWritingGeneric')
              : errorMessage(reason)
          toast(text, undefined, { tone: 'warning' })
        },
      )
    },
    [id, client, recompute, applySaveTransition],
  )

  /** Applies a change of this client's, returning its history step id so callers can target undo. */
  const apply = useCallback(
    (ops: CanvasOp[]): number | null => {
      const doc = viewRef.current
      if (!doc || ops.length === 0) return null
      const step = historyRef.current.push(inverseOps(doc, ops), ops)
      setHistory(historyRef.current.counts())
      send(ops, 'edit', () => {
        historyRef.current.revertPush(step)
        setHistory(historyRef.current.counts())
      })
      return step.id
    },
    [send],
  )

  /** Shows a change at once without sending it, such as a drag under way; `apply` sends the last. */
  const [preview, setPreview] = useState<CanvasOp[] | null>(null)

  const undo = useCallback((): number | null => {
    const step = historyRef.current.undo()
    if (!step) return null
    setHistory(historyRef.current.counts())
    notifyUndone(step.id)
    send(step.undo, 'undo', () => {
      historyRef.current.revertUndo(step)
      setHistory(historyRef.current.counts())
    })
    return step.id
  }, [send, notifyUndone])

  /** Undoes one specific earlier step by id (e.g. a delete toast clicked after later moves). */
  const undoStep = useCallback(
    (stepId: number): boolean => {
      const entry = historyRef.current.undoStep(stepId)
      if (!entry) return false
      setHistory(historyRef.current.counts())
      notifyUndone(entry.step.id)
      send(entry.step.undo, 'undo', () => {
        historyRef.current.revertUndoStep(entry)
        setHistory(historyRef.current.counts())
      })
      return true
    },
    [send, notifyUndone],
  )

  const redo = useCallback(() => {
    const step = historyRef.current.redo()
    if (!step) return
    setHistory(historyRef.current.counts())
    send(step.redo, 'edit', () => {
      historyRef.current.revertRedo(step)
      setHistory(historyRef.current.counts())
    })
  }, [send])

  const start = useCallback((ops: CanvasOp[]) => send(ops, 'edit'), [send])

  const saveNow = useCallback(async (): Promise<boolean> => {
    if (!enabled) return true
    try {
      const res = await host('artifacts.canvasSave', { id })
      setCanvasUnsaved(artifactHostId, id, res.unsaved ?? null)
      applySaveTransition(saveTracker.current.onManualSave(res))
      return res.saved
    } catch {
      return false
    }
  }, [enabled, id, artifactHostId, applySaveTransition])

  useViewerEdits(id, {
    pending: () => enabled && (saveTracker.current.isPending() || sent.current.length > 0),
    save: saveNow,
  })

  const saveState: SaveState | null = useMemo(() => {
    if (unsaved) {
      return {
        state: 'failed',
        error: i18n.t(`artifacts:canvas.unsaved.kept.${unsaved}`),
        text: i18n.t('artifacts:canvas.unsaved.lead'),
        retry: unsaved === 'retrying',
      }
    }
    return saveChip
  }, [unsaved, saveChip])

  const shown = useMemo(() => (view && preview ? applyLoose(view, preview) : view), [view, preview])

  return {
    doc: shown,
    /** The document without a preview under way, which changes start from. */
    base: view,
    legacy: state?.legacy ?? false,
    version: state?.version ?? null,
    failed,
    saveState,
    saveNow,
    apply,
    preview: setPreview,
    undo,
    undoStep,
    onStepUndone,
    redo,
    canUndo: history.undo > 0,
    canRedo: history.redo > 0,
    /** Splits an old canvas into the canvas format, with a first change. */
    start,
    /** Reads the document again, as after an earlier version without one was restored. */
    reload: () => setReads((n) => n + 1),
  }
}

export type CanvasDocState = ReturnType<typeof useCanvasDoc>

/** An earlier version's document, shown as it is: nothing changes it. */
export function staticCanvas(doc: CanvasDoc): CanvasDocState {
  const none = (): void => {}
  return {
    doc,
    base: doc,
    legacy: false,
    version: null,
    failed: false,
    saveState: null,
    saveNow: async () => true,
    apply: () => null,
    preview: none,
    undo: () => null,
    undoStep: () => false,
    onStepUndone: () => none,
    redo: none,
    canUndo: false,
    canRedo: false,
    start: none,
    reload: none,
  }
}
