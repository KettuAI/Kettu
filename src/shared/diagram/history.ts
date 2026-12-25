// Pure diagram edit history (step-by-step delta undo/redo + targeted undo for delete toasts) and
// exact user-save status tracking so interleaved agent versions never mark pending user edits as
// saved and undo/redo never overwrite concurrent agent edits.

import { diagramText, type Diagram, type DiagramPage } from './format'
import { mergeDiagrams, revertHeldNodes, type HeldNodeRef } from './merge'
import { placeDiagram } from './update'

const EMPTY_REMAP: ReadonlyMap<string, string> = new Map()

function remapPageNodeIds(page: DiagramPage, remap: ReadonlyMap<string, string>): DiagramPage {
  if (remap.size === 0) return page
  return {
    ...page,
    nodes: page.nodes.map((node) => {
      const nextId = remap.get(node.id) ?? node.id
      const nextLane = node.lane !== undefined ? (remap.get(node.lane) ?? node.lane) : undefined
      if (nextId === node.id && nextLane === node.lane) return node
      return {
        ...node,
        id: nextId,
        ...(nextLane !== undefined && { lane: nextLane }),
      }
    }),
    edges: page.edges.map((edge) => {
      const from = remap.get(edge.from) ?? edge.from
      const to = remap.get(edge.to) ?? edge.to
      if (from === edge.from && to === edge.to) return edge
      return { ...edge, from, to }
    }),
  }
}

function remapDiagramPage(
  diagram: Diagram,
  pageId: string,
  remap: ReadonlyMap<string, string>,
): Diagram {
  if (remap.size === 0) return diagram
  let changed = false
  const pages = diagram.pages.map((page) => {
    if (page.id !== pageId) return page
    const next = remapPageNodeIds(page, remap)
    if (next !== page) changed = true
    return next
  })
  return changed ? { ...diagram, pages } : diagram
}

function resolveNodeIdCollisions(
  base: Diagram,
  current: Diagram,
  target: Diagram,
  reservedForPage: (pageId: string) => ReadonlySet<string>,
): { target: Diagram; remappedByPage: Map<string, Map<string, string>> } {
  const basePages = new Map(base.pages.map((p) => [p.id, p]))
  const currentPages = new Map(current.pages.map((p) => [p.id, p]))
  const remappedByPage = new Map<string, Map<string, string>>()
  let changed = false

  const pages = target.pages.map((tPage) => {
    const bPage = basePages.get(tPage.id)
    const cPage = currentPages.get(tPage.id)
    if (!bPage || !cPage) return tPage

    const baseIds = new Set(bPage.nodes.map((n) => n.id))
    const currentIds = new Set(cPage.nodes.map((n) => n.id))
    const colliding = tPage.nodes.filter((n) => !baseIds.has(n.id) && currentIds.has(n.id))
    if (colliding.length === 0) return tPage

    const taken = new Set<string>([
      ...baseIds,
      ...currentIds,
      ...tPage.nodes.map((n) => n.id),
      ...reservedForPage(tPage.id),
    ])
    const remap = new Map<string, string>()
    for (const node of colliding) {
      const prefix = node.shape === 'lane' ? 'lane' : 'n'
      let n = cPage.nodes.length + 1
      while (taken.has(`${prefix}${n}`)) n++
      const freshId = `${prefix}${n}`
      taken.add(freshId)
      remap.set(node.id, freshId)
    }
    remappedByPage.set(tPage.id, remap)
    changed = true
    return remapPageNodeIds(tPage, remap)
  })

  return { target: changed ? { ...target, pages } : target, remappedByPage }
}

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

  /** All node ids referenced by `pageId` across undo and redo history so new nodes avoid reuse. */
  knownNodeIds(pageId: string): Set<string> {
    const ids = new Set<string>()
    for (const stack of [this.undoStack, this.redoStack]) {
      for (const step of stack) {
        for (const diagram of [step.before, step.after]) {
          const page = diagram.pages.find((p) => p.id === pageId)
          if (!page) continue
          for (const node of page.nodes) ids.add(node.id)
        }
      }
    }
    return ids
  }

  /** Remaps a restored node's id through earlier undo steps that still refer to that node instance. */
  private remapEarlierUndoSteps(
    limitIndex: number,
    remappedByPage: ReadonlyMap<string, ReadonlyMap<string, string>>,
  ): void {
    if (remappedByPage.size === 0 || limitIndex <= 0) return
    const nextUndo = [...this.undoStack]
    for (const [pageId, initialRemap] of remappedByPage) {
      const active = new Map(initialRemap)
      for (let i = limitIndex - 1; i >= 0 && active.size > 0; i--) {
        const step = nextUndo[i]!
        const afterPage = step.after.pages.find((p) => p.id === pageId)
        const beforePage = step.before.pages.find((p) => p.id === pageId)
        const afterIds = new Set(afterPage?.nodes.map((n) => n.id) ?? [])
        const beforeIds = new Set(beforePage?.nodes.map((n) => n.id) ?? [])
        const stepRemap = new Map<string, string>()
        for (const [oldId, newId] of active) {
          if (afterIds.has(oldId)) {
            stepRemap.set(oldId, newId)
            // Stop once we pass the step that originally created this node instance.
            if (!beforeIds.has(oldId)) active.delete(oldId)
          } else if (beforeIds.has(oldId)) {
            // An earlier delete of a previous instance with the same id; stop propagating.
            active.delete(oldId)
          }
        }
        if (stepRemap.size > 0) {
          nextUndo[i] = {
            ...step,
            before: remapDiagramPage(step.before, pageId, stepRemap),
            after: remapDiagramPage(step.after, pageId, stepRemap),
          }
        }
      }
    }
    this.undoStack = nextUndo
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
  undo(
    current: Diagram,
  ): { step: DiagramHistoryStep; next: Diagram; remapped: ReadonlyMap<string, string> } | null {
    const step = this.undoStack.at(-1)
    if (!step) return null
    const { target, remappedByPage } = resolveNodeIdCollisions(
      step.after,
      current,
      step.before,
      (pageId) => this.knownNodeIds(pageId),
    )
    this.undoStack = this.undoStack.slice(0, -1)
    const nextStep = target === step.before ? step : { ...step, before: target }
    this.redoStack = [...this.redoStack, nextStep]
    this.remapEarlierUndoSteps(this.undoStack.length, remappedByPage)
    const next = placeDiagram(mergeDiagrams(step.after, current, target, 'incoming'), current)
    return { step: nextStep, next, remapped: remappedByPage.get(step.pageId) ?? EMPTY_REMAP }
  }

  /**
   * Re-applies the latest undone step as a delta (`before -> after`) onto `current` so
   * intervening edits by an agent on other nodes survive redo.
   */
  redo(
    current: Diagram,
  ): { step: DiagramHistoryStep; next: Diagram; remapped: ReadonlyMap<string, string> } | null {
    const step = this.redoStack.at(-1)
    if (!step) return null
    const { target, remappedByPage } = resolveNodeIdCollisions(
      step.before,
      current,
      step.after,
      (pageId) => this.knownNodeIds(pageId),
    )
    this.redoStack = this.redoStack.slice(0, -1)
    const nextStep = target === step.after ? step : { ...step, after: target }
    this.undoStack = [...this.undoStack, nextStep]
    const next = placeDiagram(mergeDiagrams(step.before, current, target, 'incoming'), current)
    return { step: nextStep, next, remapped: remappedByPage.get(step.pageId) ?? EMPTY_REMAP }
  }

  /**
   * Undoes one specific earlier step by id (such as a delete toast's Undo clicked after later
   * edits). Always merges its inverse delta (`after -> before`) onto `current` so later user or
   * agent edits on other nodes stay intact, giving restored nodes fresh ids if a later node reused
   * their old id.
   */
  undoStep(
    stepId: number,
    current: Diagram,
  ): {
    step: DiagramHistoryStep
    next: Diagram
    top: boolean
    remapped: ReadonlyMap<string, string>
  } | null {
    const index = this.undoStack.findIndex((entry) => entry.id === stepId)
    if (index < 0) return null
    const top = index === this.undoStack.length - 1
    if (top) {
      const undone = this.undo(current)!
      return { step: undone.step, next: undone.next, top: true, remapped: undone.remapped }
    }
    const step = this.undoStack[index]!
    const { target, remappedByPage } = resolveNodeIdCollisions(
      step.after,
      current,
      step.before,
      (pageId) => this.knownNodeIds(pageId),
    )
    this.undoStack = [...this.undoStack.slice(0, index), ...this.undoStack.slice(index + 1)]
    this.remapEarlierUndoSteps(index, remappedByPage)
    const next = placeDiagram(mergeDiagrams(step.after, current, target, 'incoming'), current)
    return {
      step: target === step.before ? step : { ...step, before: target },
      next,
      top: false,
      remapped: remappedByPage.get(step.pageId) ?? EMPTY_REMAP,
    }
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
