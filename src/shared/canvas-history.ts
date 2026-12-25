// Pure canvas edit history (undo/redo + targeted step undo for delete toasts) and exact user-save
// status tracking so an agent's version never falsely marks the user's pending edits as saved.

import type { CanvasEvent, CanvasSaved } from './artifact-canvas'
import { applyCanvasOps, type CanvasDoc, type CanvasObject, type CanvasOp } from './canvas-doc'

/** How many of this client's changes undo can step back through. */
export const CANVAS_UNDO_DEPTH = 200
/** Maximum unreferenced tombstones retained in memory for collaborative order resolution. */
const MAX_UNREFERENCED_TOMBSTONES = 2000

export interface CanvasHistoryStep {
  id: number
  undo: CanvasOp[]
  redo: CanvasOp[]
}

export interface CanvasHistoryCounts {
  undo: number
  redo: number
}

export interface CanvasUndoStepEntry {
  step: CanvasHistoryStep
  index: number
  top: boolean
  /** Original snapshots of later steps adjusted by a doc-less targeted undo, for rollback. */
  adjusted?: ReadonlyMap<number, CanvasHistoryStep>
}

type OrderedKind = 'page' | 'note'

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

/** Indices into `values` forming a longest strictly increasing subsequence. */
function longestIncreasingSubsequenceIndices(values: readonly number[]): Set<number> {
  const n = values.length
  if (n === 0) return new Set()
  const tails: number[] = []
  const prev = new Array<number>(n).fill(-1)

  for (let i = 0; i < n; i++) {
    const v = values[i]!
    let lo = 0
    let hi = tails.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (values[tails[mid]!]! < v) lo = mid + 1
      else hi = mid
    }
    if (lo > 0) prev[i] = tails[lo - 1]!
    tails[lo] = i
  }

  const result = new Set<number>()
  let cursor = tails[tails.length - 1]!
  while (cursor >= 0) {
    result.add(cursor)
    cursor = prev[cursor]!
  }
  return result
}

/**
 * Reconciles an in-memory tombstone-preserving order sequence with the document's live id list.
 * Guarantees that filtering the returned order to `liveIds` reproduces `liveIds` exactly while
 * keeping deleted ids anchored between their surviving neighbors across local and remote edits.
 */
function syncOrder(prevOrder: readonly string[], liveIds: readonly string[]): string[] {
  if (prevOrder.length === 0) return [...liveIds]
  if (liveIds.length === 0) return [...prevOrder]

  const livePos = new Map<string, number>()
  for (let i = 0; i < liveIds.length; i++) livePos.set(liveIds[i]!, i)

  const prevLive: string[] = []
  const prevLivePositions: number[] = []
  for (const id of prevOrder) {
    const pos = livePos.get(id)
    if (pos !== undefined) {
      prevLive.push(id)
      prevLivePositions.push(pos)
    }
  }

  if (prevLive.length === liveIds.length) {
    let increasing = true
    for (let i = 1; i < prevLivePositions.length; i++) {
      if (prevLivePositions[i]! < prevLivePositions[i - 1]!) {
        increasing = false
        break
      }
    }
    if (increasing) return prevOrder as string[]
  }

  const lisIndices = longestIncreasingSubsequenceIndices(prevLivePositions)
  const stationary = new Set<string>()
  for (const i of lisIndices) stationary.add(prevLive[i]!)
  const stationaryList = prevLive.filter((id) => stationary.has(id))
  const k = stationaryList.length

  const tombstones: string[][] = Array.from({ length: k + 1 }, () => [])
  let gap = 0
  for (const id of prevOrder) {
    if (stationary.has(id)) gap += 1
    else if (!livePos.has(id)) tombstones[gap]!.push(id)
  }

  const inserted: string[][] = Array.from({ length: k + 1 }, () => [])
  gap = 0
  for (const id of liveIds) {
    if (stationary.has(id)) gap += 1
    else inserted[gap]!.push(id)
  }

  const next: string[] = []
  for (let g = 0; g <= k; g++) {
    if (g === k && k > 0) {
      // Keep trailing tombstones ahead of newly appended items so undoing a delete restores its slot.
      next.push(...tombstones[g]!, ...inserted[g]!)
    } else {
      // Keep newly prepended or moved items ahead of leading/interior tombstones.
      next.push(...inserted[g]!, ...tombstones[g]!)
    }
    if (g < k) next.push(stationaryList[g]!)
  }
  return next
}

function moveId(ids: string[], id: string, index: number): void {
  const from = ids.indexOf(id)
  if (from < 0) return
  ids.splice(from, 1)
  ids.splice(Math.min(Math.max(0, index), ids.length), 0, id)
}

function resolveRestoreIndex(
  order: readonly string[],
  currentIds: readonly string[],
  id: string,
  fallback: number,
): number {
  const pos = order.indexOf(id)
  if (pos < 0) return Math.min(Math.max(0, fallback), currentIds.length)
  const live = new Set(currentIds)
  live.delete(id)
  let index = 0
  for (let i = 0; i < pos; i++) {
    if (live.has(order[i]!)) index += 1
  }
  return index
}

function resolveRestoreOps(
  ops: readonly CanvasOp[],
  doc: CanvasDoc,
  pageOrder: readonly string[],
  noteOrder: readonly string[],
): CanvasOp[] {
  let changed = false
  const workingPages = doc.pages.map((p) => p.id)
  const workingNotes = doc.notes.map((n) => n.id)
  const canvasIds = new Set(doc.canvases.map((c) => c.id))
  const pageCanvas = new Map(doc.pages.map((p) => [p.id, p.canvas]))
  const noteCanvas = new Map(doc.notes.map((n) => [n.id, n.canvas]))
  const addedPages = new Set<string>()
  const addedNotes = new Set<string>()

  const out: CanvasOp[] = ops.map((op) => {
    switch (op.op) {
      case 'add':
        if (op.object.type === 'page') {
          addedPages.add(op.object.id)
          pageCanvas.set(op.object.id, op.object.canvas)
          if (!workingPages.includes(op.object.id)) workingPages.push(op.object.id)
        } else if (op.object.type === 'note') {
          addedNotes.add(op.object.id)
          noteCanvas.set(op.object.id, op.object.canvas)
          if (!workingNotes.includes(op.object.id)) workingNotes.push(op.object.id)
        } else {
          canvasIds.add(op.object.id)
        }
        return op
      case 'order':
        if (addedPages.has(op.id)) {
          const index = resolveRestoreIndex(pageOrder, workingPages, op.id, op.index)
          moveId(workingPages, op.id, index)
          if (index === op.index) return op
          changed = true
          return { ...op, index }
        }
        if (addedNotes.has(op.id)) {
          const index = resolveRestoreIndex(noteOrder, workingNotes, op.id, op.index)
          moveId(workingNotes, op.id, index)
          if (index === op.index) return op
          changed = true
          return { ...op, index }
        }
        if (workingPages.includes(op.id)) moveId(workingPages, op.id, op.index)
        else if (workingNotes.includes(op.id)) moveId(workingNotes, op.id, op.index)
        return op
      case 'remove':
        if (canvasIds.has(op.id)) {
          canvasIds.delete(op.id)
          for (let i = workingPages.length - 1; i >= 0; i--) {
            if (pageCanvas.get(workingPages[i]!) === op.id) workingPages.splice(i, 1)
          }
          for (let i = workingNotes.length - 1; i >= 0; i--) {
            if (noteCanvas.get(workingNotes[i]!) === op.id) workingNotes.splice(i, 1)
          }
        } else {
          const pi = workingPages.indexOf(op.id)
          if (pi >= 0) workingPages.splice(pi, 1)
          const ni = workingNotes.indexOf(op.id)
          if (ni >= 0) workingNotes.splice(ni, 1)
        }
        return op
      default:
        return op
    }
  })

  return changed ? out : (ops as CanvasOp[])
}

interface RestoreOrderRef {
  kind: OrderedKind
  id: string
  opIndex: number
}

function restoreRefsOf(ops: readonly CanvasOp[]): RestoreOrderRef[] {
  const addedKinds = new Map<string, OrderedKind>()
  const refs: RestoreOrderRef[] = []
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!
    if (op.op === 'add' && (op.object.type === 'page' || op.object.type === 'note')) {
      addedKinds.set(op.object.id, op.object.type)
    } else if (op.op === 'order') {
      const kind = addedKinds.get(op.id)
      if (kind) refs.push({ kind, id: op.id, opIndex: i })
    }
  }
  return refs
}

/**
 * Fallback index transform when `undoStep` is called without a live document snapshot.
 * Translates each restored item's index forward across later deletions on the stack and shifts
 * those later steps' saved restore indices whenever an earlier item returns ahead of them.
 */
function transformTargetedUndoWithoutDoc(
  step: CanvasHistoryStep,
  laterSteps: readonly CanvasHistoryStep[],
): {
  step: CanvasHistoryStep
  laterSteps: CanvasHistoryStep[]
  adjusted: Map<number, CanvasHistoryStep>
} {
  const refs = restoreRefsOf(step.undo)
  if (refs.length === 0 || laterSteps.length === 0) {
    return { step, laterSteps: [...laterSteps], adjusted: new Map() }
  }

  let stepUndoChanged = false
  const nextUndo = [...step.undo]
  const nextLater = [...laterSteps]
  const adjusted = new Map<number, CanvasHistoryStep>()

  for (const ref of refs) {
    const restoreOp = nextUndo[ref.opIndex] as Extract<CanvasOp, { op: 'order' }>
    let slot = restoreOp.index

    for (let j = 0; j < nextLater.length; j++) {
      const later = nextLater[j]!
      const laterRefs = restoreRefsOf(later.undo).filter((entry) => entry.kind === ref.kind)
      if (laterRefs.length === 0) continue

      const laterById = new Map(laterRefs.map((entry) => [entry.id, entry]))
      let laterUndo: CanvasOp[] | null = null

      // Walk removals in the forward order `later.redo` originally executed.
      for (const redoOp of later.redo) {
        if (redoOp.op !== 'remove') continue
        const target = laterById.get(redoOp.id)
        if (!target) continue
        const currentOp = (laterUndo ?? later.undo)[target.opIndex] as Extract<
          CanvasOp,
          { op: 'order' }
        >
        if (currentOp.index < slot) {
          slot -= 1
        } else {
          if (!laterUndo) {
            if (!adjusted.has(later.id)) adjusted.set(later.id, later)
            laterUndo = [...later.undo]
          }
          laterUndo[target.opIndex] = { ...currentOp, index: currentOp.index + 1 }
        }
      }

      if (laterUndo) {
        nextLater[j] = { ...later, undo: laterUndo }
      }
    }

    if (slot !== restoreOp.index) {
      stepUndoChanged = true
      nextUndo[ref.opIndex] = { ...restoreOp, index: Math.max(0, slot) }
    }
  }

  return {
    step: stepUndoChanged ? { ...step, undo: nextUndo } : step,
    laterSteps: nextLater,
    adjusted,
  }
}

/** Undo/redo stack for local canvas edits, with targeted undo of a specific earlier step. */
export class CanvasHistory {
  private undoStack: CanvasHistoryStep[] = []
  private redoStack: CanvasHistoryStep[] = []
  private pageOrder: string[] = []
  private noteOrder: string[] = []
  private nextId = 1

  constructor(private readonly maxDepth = CANVAS_UNDO_DEPTH) {}

  counts(): CanvasHistoryCounts {
    return { undo: this.undoStack.length, redo: this.redoStack.length }
  }

  has(stepId: number): boolean {
    return this.undoStack.some((step) => step.id === stepId)
  }

  /** Updates the shadow tombstone order from a live document snapshot (local or collaborative). */
  syncDoc(doc: CanvasDoc): void {
    const livePages = doc.pages.map((p) => p.id)
    const liveNotes = doc.notes.map((n) => n.id)
    this.pageOrder = this.pruneOrder(syncOrder(this.pageOrder, livePages), livePages)
    this.noteOrder = this.pruneOrder(syncOrder(this.noteOrder, liveNotes), liveNotes)
  }

  private referencedIds(): Set<string> {
    const ids = new Set<string>()
    for (const stack of [this.undoStack, this.redoStack]) {
      for (const step of stack) {
        for (const list of [step.undo, step.redo]) {
          for (const op of list) {
            if (op.op === 'add') ids.add((op.object as { id: string }).id)
            else ids.add(op.id)
          }
        }
      }
    }
    return ids
  }

  private pruneOrder(order: string[], liveIds: readonly string[]): string[] {
    if (order.length - liveIds.length <= MAX_UNREFERENCED_TOMBSTONES) return order
    const keep = new Set(liveIds)
    for (const id of this.referencedIds()) keep.add(id)
    let unreferenced = 0
    for (const id of order) {
      if (!keep.has(id)) unreferenced += 1
    }
    let drop = unreferenced - MAX_UNREFERENCED_TOMBSTONES
    if (drop <= 0) return order
    return order.filter((id) => {
      if (drop > 0 && !keep.has(id)) {
        drop -= 1
        return false
      }
      return true
    })
  }

  push(undo: CanvasOp[], redo: CanvasOp[], doc?: CanvasDoc): CanvasHistoryStep {
    if (doc) this.syncDoc(doc)
    const step: CanvasHistoryStep = { id: this.nextId++, undo, redo }
    this.undoStack = [...this.undoStack.slice(-this.maxDepth + 1), step]
    this.redoStack = []
    return step
  }

  /** Removes a pushed step when the host refused its operations. */
  revertPush(step: CanvasHistoryStep): void {
    this.undoStack = this.undoStack.filter((entry) => entry !== step)
  }

  undo(doc?: CanvasDoc): CanvasHistoryStep | null {
    const step = this.undoStack.at(-1)
    if (!step) return null
    let resolved = step
    if (doc) {
      this.syncDoc(doc)
      const undo = resolveRestoreOps(step.undo, doc, this.pageOrder, this.noteOrder)
      if (undo !== step.undo) resolved = { ...step, undo }
    }
    this.undoStack = this.undoStack.slice(0, -1)
    this.redoStack = [...this.redoStack, resolved]
    return resolved
  }

  revertUndo(step: CanvasHistoryStep): void {
    if (this.redoStack.at(-1) !== step) return
    this.redoStack = this.redoStack.slice(0, -1)
    this.undoStack = [...this.undoStack, step]
  }

  redo(doc?: CanvasDoc): CanvasHistoryStep | null {
    const step = this.redoStack.at(-1)
    if (!step) return null
    let resolved = step
    if (doc) {
      this.syncDoc(doc)
      const redo = resolveRestoreOps(step.redo, doc, this.pageOrder, this.noteOrder)
      if (redo !== step.redo) resolved = { ...step, redo }
    }
    this.redoStack = this.redoStack.slice(0, -1)
    this.undoStack = [...this.undoStack, resolved]
    return resolved
  }

  revertRedo(step: CanvasHistoryStep): void {
    if (this.undoStack.at(-1) !== step) return
    this.undoStack = this.undoStack.slice(0, -1)
    this.redoStack = [...this.redoStack, step]
  }

  /**
   * Undoes a specific step by id (such as a delete toast's Undo button clicked after later edits).
   * If the step is at the top of the stack it behaves like `undo()`; if deeper, it is spliced out
   * so later edits stay intact while restored items return to their original order.
   */
  undoStep(stepId: number, doc?: CanvasDoc): CanvasUndoStepEntry | null {
    const index = this.undoStack.findIndex((entry) => entry.id === stepId)
    if (index < 0) return null
    const top = index === this.undoStack.length - 1
    if (top) {
      const step = this.undo(doc)!
      return { step, index, top: true }
    }
    const step = this.undoStack[index]!
    const before = this.undoStack.slice(0, index)
    const after = this.undoStack.slice(index + 1)
    if (doc) {
      this.syncDoc(doc)
      const undo = resolveRestoreOps(step.undo, doc, this.pageOrder, this.noteOrder)
      const resolved = undo === step.undo ? step : { ...step, undo }
      this.undoStack = [...before, ...after]
      return { step: resolved, index, top: false }
    }
    const transformed = transformTargetedUndoWithoutDoc(step, after)
    this.undoStack = [...before, ...transformed.laterSteps]
    return {
      step: transformed.step,
      index,
      top: false,
      ...(transformed.adjusted.size > 0 && { adjusted: transformed.adjusted }),
    }
  }

  revertUndoStep(entry: CanvasUndoStepEntry): void {
    if (entry.top) {
      this.revertUndo(entry.step)
      return
    }
    if (this.undoStack.some((step) => step.id === entry.step.id)) return
    const restored = entry.adjusted
      ? this.undoStack.map((step) => entry.adjusted!.get(step.id) ?? step)
      : this.undoStack
    const at = Math.min(entry.index, restored.length)
    this.undoStack = [...restored.slice(0, at), entry.step, ...restored.slice(at)]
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
