import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CanvasState } from '@shared/artifact-canvas'
import {
  applyCanvasOps,
  type CanvasDoc,
  type CanvasObject,
  type CanvasOp,
} from '@shared/canvas-doc'
import { randomId } from '@shared/random-id'
import { toast } from '@renderer/components/ui/toast'
import { artifactHost, errorCode, errorMessage, host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { onArtifactEvent } from '@renderer/stores/artifacts'
import { useArtifactHostConnected } from './artifact-host'
import { setCanvasUnsaved, useCanvasUnsaved } from './canvas-unsaved'
import type { SaveState } from './tool-parts'
import { useViewerEdits } from './viewer-edits'

/** How many of this client's changes undo can step back through. */
const UNDO_DEPTH = 200
/** How long the "Saved as vN" chip stays visible after a save finishes. */
const SAVED_CLEAR_MS = 2_800

interface Sent {
  seq: number
  ops: CanvasOp[]
}

interface Step {
  /** Undoes the step. */
  undo: CanvasOp[]
  /** Does it again. */
  redo: CanvasOp[]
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
  const undoStack = useRef<Step[]>([])
  const redoStack = useRef<Step[]>([])
  const [history, setHistory] = useState({ undo: 0, redo: 0 })
  const [failed, setFailed] = useState(false)
  // Bumped to read the host's document again, after a version that has none replaced it.
  const [reads, setReads] = useState(0)
  const unsaved = useCanvasUnsaved(id)

  // Save state for the viewer dock's SaveChip: tracks local edits until the host writes a version.
  const [saveChip, setSaveChip] = useState<SaveState | null>(null)
  const pendingEdits = useRef(0)
  const lastAction = useRef<'edit' | 'undo'>('edit')
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearSavedTimer = useCallback(() => {
    if (savedTimer.current !== null) {
      clearTimeout(savedTimer.current)
      savedTimer.current = null
    }
  }, [])
  useEffect(() => clearSavedTimer, [clearSavedTimer])

  const markSaved = useCallback(
    (version: number) => {
      const edits = pendingEdits.current
      if (edits <= 0) return
      pendingEdits.current = 0
      clearSavedTimer()
      setSaveChip(
        lastAction.current === 'undo'
          ? { state: 'undone', version }
          : { state: 'saved', version, edits },
      )
      savedTimer.current = setTimeout(() => {
        savedTimer.current = null
        setSaveChip((was) =>
          was && (was.state === 'saved' || was.state === 'undone') ? null : was,
        )
      }, SAVED_CLEAR_MS)
    },
    [clearSavedTimer],
  )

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
      if (event.type === 'artifacts.version' && event.id === id) {
        if (pendingEdits.current > 0 && sent.current.length === 0) {
          markSaved(event.version)
        }
        return
      }
      if (event.type !== 'artifacts.canvas' || event.id !== id) return
      if (event.doc) {
        confirmed.current = event.doc
        const nextVersion = event.version ?? 0
        setState((s) => ({
          version: event.version ?? s?.version ?? 0,
          seq: event.seq,
          doc: event.doc!,
          legacy: false,
        }))
        // A cancelled-out edit cleared pending changes without creating a new version.
        if (
          event.unsaved === null &&
          pendingEdits.current > 0 &&
          sent.current.length === 0 &&
          nextVersion > 0
        ) {
          pendingEdits.current = 0
          clearSavedTimer()
          setSaveChip(null)
        }
      } else if (event.ops && confirmed.current) {
        confirmed.current = applyLoose(confirmed.current, event.ops)
        if (event.client === client) {
          sent.current = sent.current.filter((s) => s.seq !== event.clientSeq)
        }
      }
      recompute()
    })
    return () => {
      live = false
      off()
    }
  }, [id, enabled, connected, client, recompute, reads, artifactHostId, markSaved, clearSavedTimer])

  const send = useCallback(
    (ops: CanvasOp[], kind: 'edit' | 'undo', onRefused?: () => void) => {
      if (ops.length === 0) return
      const seq = nextSeq.current++
      sent.current = [...sent.current, { seq, ops }]
      pendingEdits.current += 1
      lastAction.current = kind
      clearSavedTimer()
      setSaveChip({ state: 'pending' })
      recompute()
      host('artifacts.canvasOps', { id, ops, client, clientSeq: seq }).catch((reason: unknown) => {
        console.error('A canvas change was refused', reason)
        sent.current = sent.current.filter((s) => s.seq !== seq)
        pendingEdits.current = Math.max(0, pendingEdits.current - 1)
        if (pendingEdits.current === 0) setSaveChip(null)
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
      })
    },
    [id, client, recompute, clearSavedTimer],
  )

  /** Applies a change of this client's, which undo can take back. */
  const apply = useCallback(
    (ops: CanvasOp[]) => {
      const doc = viewRef.current
      if (!doc || ops.length === 0) return
      const step: Step = { undo: inverseOps(doc, ops), redo: ops }
      undoStack.current = [...undoStack.current.slice(-UNDO_DEPTH + 1), step]
      redoStack.current = []
      setHistory({ undo: undoStack.current.length, redo: redoStack.current.length })
      send(ops, 'edit', () => {
        const next = undoStack.current.filter((entry) => entry !== step)
        if (next.length !== undoStack.current.length) {
          undoStack.current = next
          setHistory({ undo: undoStack.current.length, redo: redoStack.current.length })
        }
      })
    },
    [send],
  )

  /** Shows a change at once without sending it, such as a drag under way; `apply` sends the last. */
  const [preview, setPreview] = useState<CanvasOp[] | null>(null)

  const undo = useCallback(() => {
    const step = undoStack.current.at(-1)
    if (!step) return
    undoStack.current = undoStack.current.slice(0, -1)
    redoStack.current = [...redoStack.current, step]
    setHistory({ undo: undoStack.current.length, redo: redoStack.current.length })
    send(step.undo, 'undo', () => {
      if (redoStack.current.at(-1) !== step) return
      redoStack.current = redoStack.current.slice(0, -1)
      undoStack.current = [...undoStack.current, step]
      setHistory({ undo: undoStack.current.length, redo: redoStack.current.length })
    })
  }, [send])

  const redo = useCallback(() => {
    const step = redoStack.current.at(-1)
    if (!step) return
    redoStack.current = redoStack.current.slice(0, -1)
    undoStack.current = [...undoStack.current, step]
    setHistory({ undo: undoStack.current.length, redo: undoStack.current.length })
    send(step.redo, 'edit', () => {
      if (undoStack.current.at(-1) !== step) return
      undoStack.current = undoStack.current.slice(0, -1)
      redoStack.current = [...redoStack.current, step]
      setHistory({ undo: undoStack.current.length, redo: redoStack.current.length })
    })
  }, [send])

  const start = useCallback((ops: CanvasOp[]) => send(ops, 'edit'), [send])

  const saveNow = useCallback(async (): Promise<boolean> => {
    if (!enabled) return true
    try {
      const res = await host('artifacts.canvasSave', { id })
      setCanvasUnsaved(artifactHostId, id, res.unsaved ?? null)
      if (res.saved && res.version) markSaved(res.version)
      return res.saved
    } catch {
      return false
    }
  }, [enabled, id, artifactHostId, markSaved])

  useViewerEdits(id, {
    pending: () => enabled && (pendingEdits.current > 0 || sent.current.length > 0),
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
    apply: none,
    preview: none,
    undo: none,
    redo: none,
    canUndo: false,
    canRedo: false,
    start: none,
    reload: none,
  }
}
