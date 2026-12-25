// Pure canvas edit history (undo/redo + targeted step undo for delete toasts) and exact user-save
// status tracking so an agent's version never falsely marks the user's pending edits as saved.

import type { CanvasEvent, CanvasSaved } from './artifact-canvas'
import type { CanvasOp } from './canvas-doc'

/** How many of this client's changes undo can step back through. */
export const CANVAS_UNDO_DEPTH = 200

export interface CanvasHistoryStep {
  id: number
  undo: CanvasOp[]
  redo: CanvasOp[]
}

export interface CanvasHistoryCounts {
  undo: number
  redo: number
}

/** Undo/redo stack for local canvas edits, with targeted undo of a specific earlier step. */
export class CanvasHistory {
  private undoStack: CanvasHistoryStep[] = []
  private redoStack: CanvasHistoryStep[] = []
  private nextId = 1

  constructor(private readonly maxDepth = CANVAS_UNDO_DEPTH) {}

  counts(): CanvasHistoryCounts {
    return { undo: this.undoStack.length, redo: this.redoStack.length }
  }

  has(stepId: number): boolean {
    return this.undoStack.some((step) => step.id === stepId)
  }

  push(undo: CanvasOp[], redo: CanvasOp[]): CanvasHistoryStep {
    const step: CanvasHistoryStep = { id: this.nextId++, undo, redo }
    this.undoStack = [...this.undoStack.slice(-this.maxDepth + 1), step]
    this.redoStack = []
    return step
  }

  /** Removes a pushed step when the host refused its operations. */
  revertPush(step: CanvasHistoryStep): void {
    this.undoStack = this.undoStack.filter((entry) => entry !== step)
  }

  undo(): CanvasHistoryStep | null {
    const step = this.undoStack.at(-1)
    if (!step) return null
    this.undoStack = this.undoStack.slice(0, -1)
    this.redoStack = [...this.redoStack, step]
    return step
  }

  revertUndo(step: CanvasHistoryStep): void {
    if (this.redoStack.at(-1) !== step) return
    this.redoStack = this.redoStack.slice(0, -1)
    this.undoStack = [...this.undoStack, step]
  }

  redo(): CanvasHistoryStep | null {
    const step = this.redoStack.at(-1)
    if (!step) return null
    this.redoStack = this.redoStack.slice(0, -1)
    this.undoStack = [...this.undoStack, step]
    return step
  }

  revertRedo(step: CanvasHistoryStep): void {
    if (this.undoStack.at(-1) !== step) return
    this.undoStack = this.undoStack.slice(0, -1)
    this.redoStack = [...this.redoStack, step]
  }

  /**
   * Undoes a specific step by id (such as a delete toast's Undo button clicked after later edits).
   * If the step is at the top of the stack it behaves like `undo()`; if deeper, it is spliced out
   * so later edits stay intact and remain undoable without duplicating or re-deleting.
   */
  undoStep(stepId: number): { step: CanvasHistoryStep; index: number; top: boolean } | null {
    const index = this.undoStack.findIndex((entry) => entry.id === stepId)
    if (index < 0) return null
    const top = index === this.undoStack.length - 1
    if (top) {
      const step = this.undo()!
      return { step, index, top: true }
    }
    const step = this.undoStack[index]!
    this.undoStack = [...this.undoStack.slice(0, index), ...this.undoStack.slice(index + 1)]
    return { step, index, top: false }
  }

  revertUndoStep(entry: { step: CanvasHistoryStep; index: number; top: boolean }): void {
    if (entry.top) {
      this.revertUndo(entry.step)
      return
    }
    if (this.undoStack.includes(entry.step)) return
    const at = Math.min(entry.index, this.undoStack.length)
    this.undoStack = [...this.undoStack.slice(0, at), entry.step, ...this.undoStack.slice(at)]
  }
}

export type CanvasSaveTransition =
  | { state: 'idle' }
  | { state: 'pending' }
  | { state: 'saved'; version: number; edits: number }
  | { state: 'undone'; version: number }

/**
 * Tracks whether this client's own canvas edits have been written to a version by the host.
 * Ignores versions produced by agents or other clients while this client's ops are still pending.
 */
export class CanvasSaveTracker {
  private readonly inFlight = new Set<number>()
  private dirtyThroughSeq: number | null = null
  private edits = 0
  private lastAction: 'edit' | 'undo' = 'edit'
  private knownVersion = 0

  setVersion(version: number): void {
    if (version > this.knownVersion) this.knownVersion = version
  }

  isPending(): boolean {
    return this.inFlight.size > 0 || this.dirtyThroughSeq !== null || this.edits > 0
  }

  onSend(clientSeq: number, kind: 'edit' | 'undo'): CanvasSaveTransition {
    this.inFlight.add(clientSeq)
    this.edits += 1
    this.lastAction = kind
    return { state: 'pending' }
  }

  onAck(clientSeq: number, hostSeq: number): void {
    this.inFlight.delete(clientSeq)
    this.dirtyThroughSeq =
      this.dirtyThroughSeq === null ? hostSeq : Math.max(this.dirtyThroughSeq, hostSeq)
  }

  onRefused(clientSeq: number): CanvasSaveTransition | null {
    this.inFlight.delete(clientSeq)
    this.edits = Math.max(0, this.edits - 1)
    if (this.edits === 0 && this.inFlight.size === 0) {
      this.dirtyThroughSeq = null
      return { state: 'idle' }
    }
    return null
  }

  /**
   * Processes a host `artifacts.canvas` event. Only transitions to saved/undone/idle when the host
   * explicitly reports `savedSeq` covering every local edit and no newer local op is in flight.
   */
  onHostEvent(
    event: Pick<CanvasEvent, 'savedSeq' | 'savedVersion' | 'version'>,
  ): CanvasSaveTransition | null {
    if (event.savedSeq === undefined) {
      // Another writer's version (e.g. an agent) arrived without flushing our pending ops.
      if (!this.isPending() && event.version !== undefined) this.setVersion(event.version)
      return null
    }
    if (this.inFlight.size > 0) return null
    if (this.dirtyThroughSeq === null || this.edits <= 0) {
      if (event.version !== undefined) this.setVersion(event.version)
      return null
    }
    if (event.savedSeq < this.dirtyThroughSeq) return null

    const savedEdits = this.edits
    const kind = this.lastAction
    this.dirtyThroughSeq = null
    this.edits = 0

    const version = event.savedVersion === undefined ? (event.version ?? null) : event.savedVersion
    if (version === null) return { state: 'idle' }
    this.setVersion(version)
    return kind === 'undo'
      ? { state: 'undone', version }
      : { state: 'saved', version, edits: Math.max(1, savedEdits) }
  }

  /** Processes the response of an explicit `artifacts.canvasSave` flush. */
  onManualSave(result: CanvasSaved): CanvasSaveTransition | null {
    if (!result.saved || this.inFlight.size > 0) return null
    if (!this.isPending()) {
      this.setVersion(result.version)
      return null
    }
    const savedEdits = this.edits
    const kind = this.lastAction
    const prev = this.knownVersion
    this.dirtyThroughSeq = null
    this.edits = 0
    this.setVersion(result.version)
    if (result.version <= prev) return { state: 'idle' }
    return kind === 'undo'
      ? { state: 'undone', version: result.version }
      : { state: 'saved', version: result.version, edits: Math.max(1, savedEdits) }
  }
}
