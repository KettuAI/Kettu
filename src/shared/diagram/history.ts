// Pure diagram edit history (step-by-step delta undo/redo + targeted undo for delete toasts) and
// exact user-save status tracking so interleaved agent versions never mark pending user edits as
// saved and undo/redo never overwrite concurrent agent edits.

import { diagramText, type Diagram } from './format'
import { mergeDiagrams, revertHeldNodes, type HeldNodeRef } from './merge'
import { placeDiagram } from './update'

export const DIAGRAM_UNDO_DEPTH = 200

export interface DiagramHistoryStep {
  id: number
  before: Diagram
  after: Diagram
  pageId: string
  kind: 'edit' | 'delete'
}

export interface DiagramHistoryCounts {
  undo: number
  redo: number
}

/** Undo/redo stack for local diagram edits, always applying deltas onto the current diagram. */
export class DiagramHistory {
  private undoStack: DiagramHistoryStep[] = []
  private redoStack: DiagramHistoryStep[] = []
  private nextId = 1

  constructor(private readonly maxDepth = DIAGRAM_UNDO_DEPTH) {}

  counts(): DiagramHistoryCounts {
    return { undo: this.undoStack.length, redo: this.redoStack.length }
  }

  topId(): number {
    return this.undoStack.at(-1)?.id ?? 0
  }

  has(stepId: number): boolean {
    return this.undoStack.some((step) => step.id === stepId)
  }

  push(
    before: Diagram,
    after: Diagram,
    pageId: string,
    kind: 'edit' | 'delete' = 'edit',
  ): DiagramHistoryStep {
    const step: DiagramHistoryStep = { id: this.nextId++, before, after, pageId, kind }
    this.undoStack = [...this.undoStack.slice(-this.maxDepth + 1), step]
    this.redoStack = []
    return step
  }

  /**
   * Pops the latest step and merges its inverse delta (`after -> before`) onto `current` so
   * intervening edits by an agent on other nodes survive undo.
   */
  undo(current: Diagram): { step: DiagramHistoryStep; next: Diagram } | null {
    const step = this.undoStack.at(-1)
    if (!step) return null
    this.undoStack = this.undoStack.slice(0, -1)
    this.redoStack = [...this.redoStack, step]
    const next = placeDiagram(mergeDiagrams(step.after, current, step.before, 'incoming'), current)
    return { step, next }
  }

  /**
   * Re-applies the latest undone step as a delta (`before -> after`) onto `current` so
   * intervening edits by an agent on other nodes survive redo.
   */
  redo(current: Diagram): { step: DiagramHistoryStep; next: Diagram } | null {
    const step = this.redoStack.at(-1)
    if (!step) return null
    this.redoStack = this.redoStack.slice(0, -1)
    this.undoStack = [...this.undoStack, step]
    const next = placeDiagram(mergeDiagrams(step.before, current, step.after, 'incoming'), current)
    return { step, next }
  }

  /**
   * Undoes one specific earlier step by id (such as a delete toast's Undo clicked after later
   * edits). Always merges its inverse delta (`after -> before`) onto `current` so later user or
   * agent edits on other nodes stay intact.
   */
  undoStep(
    stepId: number,
    current: Diagram,
  ): { step: DiagramHistoryStep; next: Diagram; top: boolean } | null {
    const index = this.undoStack.findIndex((entry) => entry.id === stepId)
    if (index < 0) return null
    const top = index === this.undoStack.length - 1
    if (top) {
      const undone = this.undo(current)!
      return { step: undone.step, next: undone.next, top: true }
    }
    const step = this.undoStack[index]!
    this.undoStack = [...this.undoStack.slice(0, index), ...this.undoStack.slice(index + 1)]
    const next = placeDiagram(mergeDiagrams(step.after, current, step.before, 'incoming'), current)
    return { step, next, top: false }
  }

  /**
   * Removes held-node changes from unsaved undo steps (those pushed after `afterStepId`) once a
   * held-node save conflict reverts only those nodes back to `base`, dropping steps that become
   * empty so subsequent undos stay aligned with the diagram on screen.
   */
  scrubHeld(base: Diagram, held: readonly HeldNodeRef[], afterStepId: number): void {
    if (held.length === 0) return
    const nextUndo: DiagramHistoryStep[] = []
    for (const step of this.undoStack) {
      if (step.id <= afterStepId) {
        nextUndo.push(step)
        continue
      }
      const before = revertHeldNodes(base, step.before, held)
      const after = revertHeldNodes(base, step.after, held)
      if (diagramText(before) !== diagramText(after)) {
        nextUndo.push({ ...step, before, after })
      }
    }
    this.undoStack = nextUndo
    this.redoStack = this.redoStack.filter((step) => step.id <= afterStepId)
  }

  clear(): void {
    this.undoStack = []
    this.redoStack = []
  }
}

export type DiagramSaveTransition =
  | { state: 'idle' }
  | { state: 'pending' }
  | { state: 'saved'; version: number; edits: number }
  | { state: 'undone'; version: number }

/**
 * Tracks whether this client's own diagram edits have been written to a version by the host.
 * Skips saving when edits are undone back to the last persisted text, and ignores versions written
 * by agents while this client's edits are still pending.
 */
export class DiagramSaveTracker {
  private savedText = ''
  private savedVersion = 0
  private pending = false
  private edits = 0
  private lastAction: 'edit' | 'undo' = 'edit'
  private inFlight = 0

  syncServer(version: number, diagram: Diagram): void {
    const text = diagramText(diagram)
    if (version >= this.savedVersion) {
      this.savedVersion = version
      this.savedText = text
    }
  }

  isPending(): boolean {
    return this.pending || this.inFlight > 0
  }

  /** Returns whether `current` differs from the last saved version on the host. */
  isDirty(current: Diagram): boolean {
    return diagramText(current) !== this.savedText
  }

  onEdit(current: Diagram, kind: 'edit' | 'undo'): DiagramSaveTransition {
    const dirty = this.isDirty(current)
    if (!dirty) {
      this.pending = false
      this.edits = 0
      return { state: 'idle' }
    }
    this.pending = true
    this.edits += 1
    this.lastAction = kind
    return { state: 'pending' }
  }

  onSaveStart(): void {
    this.inFlight += 1
  }

  /**
   * Records a completed `artifacts.writeDiagram` response. Emits `saved` / `undone` ONLY when the
   * host actually created a new version carrying this client's edits (never on a no-op or an
   * unrelated agent version).
   */
  onSaveResult(
    result: { version: number; text: string },
    latestLocal: Diagram,
  ): DiagramSaveTransition | null {
    this.inFlight = Math.max(0, this.inFlight - 1)
    const prevVersion = this.savedVersion
    this.savedVersion = Math.max(this.savedVersion, result.version)
    this.savedText = result.text

    const stillDirty = diagramText(latestLocal) !== this.savedText
    if (stillDirty || this.inFlight > 0) {
      this.pending = true
      return { state: 'pending' }
    }

    const savedEdits = this.edits
    const kind = this.lastAction
    this.pending = false
    this.edits = 0

    if (result.version <= prevVersion) return { state: 'idle' }
    return kind === 'undo'
      ? { state: 'undone', version: result.version }
      : { state: 'saved', version: result.version, edits: Math.max(1, savedEdits) }
  }

  onSaveFailed(): void {
    this.inFlight = Math.max(0, this.inFlight - 1)
  }
}
