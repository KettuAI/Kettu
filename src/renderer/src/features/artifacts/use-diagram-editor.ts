// Live state of a diagram being edited in the viewer: optimistic local changes, step-by-step
// delta undo/redo with targeted delete-toast undo, 1s debounced saves via `artifacts.writeDiagram`,
// partial held-node conflict recovery, and three-way merging with incoming agent versions. Backed
// by an external session store so React Compiler stays happy with zero ref access during render or
// setState inside effects.

import { useEffect, useState, useSyncExternalStore } from 'react'
import { diagramText, parseDiagram, type Diagram, type DiagramPage } from '@shared/diagram/format'
import {
  DiagramHistory,
  DiagramSaveTracker,
  type DiagramSaveTransition,
} from '@shared/diagram/history'
import { mergeDiagrams, revertHeldNodes, type HeldNodeRef } from '@shared/diagram/merge'
import { replacePage } from '@shared/diagram/ops'
import { placeDiagram } from '@shared/diagram/update'
import { toast } from '@renderer/components/ui/toast'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import type { SaveState } from './tool-parts'
import { pageIndexOf, primeDiagram, type ReadDiagram } from './use-diagram'
import { CLIENT, trackEdits, useViewerEdits } from './viewer-edits'

/** How long edits pause before saving as one user version. */
const QUIET_SAVE_MS = 1_000
/** How long "Saved as vN" / "Undone" stays in the top bar before returning to the version label. */
const SAVED_CLEAR_MS = 2_800

const EMPTY_DIAGRAM: Diagram = { pages: [] }

interface HeldConflictInfo {
  whole: boolean
  nodes: HeldNodeRef[]
}

function extractHeldConflict(reason: unknown): HeldConflictInfo | null {
  if (errorCode(reason) !== 'conflict') return null
  if (typeof reason !== 'object' || reason === null) return null
  const data = (reason as { data?: { held?: unknown } }).data
  if (!Array.isArray(data?.held) || data.held.length === 0) return null
  let whole = false
  const nodes: HeldNodeRef[] = []
  for (const entry of data.held) {
    const pieces = (entry as { pieces?: unknown })?.pieces
    if (!Array.isArray(pieces)) continue
    for (const piece of pieces) {
      if (typeof piece !== 'object' || piece === null) continue
      const kind = (piece as { kind?: unknown }).kind
      if (kind === 'whole') {
        whole = true
      } else if (kind === 'node') {
        const page = (piece as { page?: unknown }).page
        const id = (piece as { id?: unknown }).id
        if (typeof page === 'string' && typeof id === 'string') {
          nodes.push({ page, id })
        }
      }
    }
  }
  return { whole, nodes }
}

export interface DiagramEditorState {
  /** The diagram currently shown (includes unsaved local edits when `enabled`). */
  diagram: Diagram
  version: number
  canUndo: boolean
  canRedo: boolean
  saveState: SaveState | null
  /** Synchronously returns the latest local diagram (never a stale render closure). */
  getLatest: () => Diagram
  commit: (
    next: Diagram,
    options: { pageId: string; kind?: 'edit' | 'delete'; before?: Diagram },
  ) => number | null
  /** Applies a page transform against the latest diagram and commits the resulting delta. */
  mutatePage: (
    pageId: string,
    transform: (page: DiagramPage, diagram: Diagram) => DiagramPage | null,
    kind?: 'edit' | 'delete',
  ) => number | null
  /** Patches the latest local diagram without creating an undo step (used while live typing). */
  patchTransient: (patch: (current: Diagram) => Diagram) => void
  undo: () => { pageId: string; stepId: number } | null
  redo: () => { pageId: string; stepId: number } | null
  undoStep: (stepId: number) => ReadonlyMap<string, string> | null
  reservedNodeIds: (pageId: string) => ReadonlySet<string>
  onStepUndone: (listener: (stepId: number) => void) => () => void
  /** Registers a synchronous flush callback invoked before saving or closing (e.g. Mermaid card). */
  registerFlush: (entry: { flush: () => void; pending: () => boolean }) => () => void
  saveNow: () => Promise<boolean>
}

interface SessionSnapshot {
  diagram: Diagram
  version: number
  canUndo: boolean
  canRedo: boolean
  saveState: SaveState | null
}

interface SaveJob {
  artifactId: string
  promise: Promise<boolean>
  dirtyDuringSave: boolean
  detachedLocal: Diagram | null
}

class DiagramEditorSession {
  private artifactId: string
  private active = false
  private mounted = true
  private local: Diagram
  private baseVersion: number
  private baseDiagram: Diagram
  private history = new DiagramHistory()
  private savedStepId = 0
  private tracker = new DiagramSaveTracker()
  private saveState: SaveState | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private savedClearTimer: ReturnType<typeof setTimeout> | null = null
  private saving: SaveJob | null = null
  private listeners = new Set<() => void>()
  private undoneListeners = new Set<(stepId: number) => void>()
  private flushEntries = new Set<{ flush: () => void; pending: () => boolean }>()
  private snapshot: SessionSnapshot

  constructor(artifactId: string, read: ReadDiagram | null) {
    this.artifactId = artifactId
    const diagram = read?.diagram ?? EMPTY_DIAGRAM
    const version = read?.version ?? 0
    this.local = diagram
    this.baseVersion = version
    this.baseDiagram = diagram
    if (read) this.tracker.syncServer(version, diagram)
    this.snapshot = this.buildSnapshot()
  }

  private buildSnapshot(): SessionSnapshot {
    const counts = this.history.counts()
    return {
      diagram: this.local,
      version: this.baseVersion,
      canUndo: this.active && counts.undo > 0,
      canRedo: this.active && counts.redo > 0,
      saveState: this.active ? this.saveState : null,
    }
  }

  private emit(): void {
    this.snapshot = this.buildSnapshot()
    for (const listener of this.listeners) listener()
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = (): SessionSnapshot => this.snapshot

  getLatest = (): Diagram => this.local

  registerFlush = (entry: { flush: () => void; pending: () => boolean }): (() => void) => {
    this.flushEntries.add(entry)
    return () => {
      this.flushEntries.delete(entry)
    }
  }

  private runFlushes(): void {
    for (const entry of [...this.flushEntries]) entry.flush()
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private clearSavedTimer(): void {
    if (this.savedClearTimer !== null) {
      clearTimeout(this.savedClearTimer)
      this.savedClearTimer = null
    }
  }

  private applyTransition(transition: DiagramSaveTransition | null): void {
    if (!transition) return
    this.clearSavedTimer()
    if (transition.state === 'idle') {
      this.saveState = null
      return
    }
    if (transition.state === 'pending') {
      this.saveState = { state: 'pending' }
      return
    }
    this.saveState = transition
    this.savedClearTimer = setTimeout(() => {
      this.savedClearTimer = null
      if (
        this.saveState &&
        (this.saveState.state === 'saved' || this.saveState.state === 'undone')
      ) {
        this.saveState = null
        this.emit()
      }
    }, SAVED_CLEAR_MS)
  }

  /** Whether it holds an edit no version has. Before the first version is read nothing is one. */
  private dirty(): boolean {
    return this.baseVersion > 0 && this.tracker.isDirty(this.local)
  }

  /**
   * Takes what the viewer shows. The session holds the latest version and the edits on it: while an
   * earlier version shows, or the computer is away, it keeps both as they are and takes nothing.
   */
  sync(artifactId: string, read: ReadDiagram | null, enabled: boolean): void {
    const nextActive = enabled && read !== null

    if (this.artifactId !== artifactId) {
      if (this.active) this.runFlushes()
      if (this.saving) {
        this.saving.detachedLocal = this.local
        this.saving.dirtyDuringSave = true
        trackEdits(this.artifactId, this.saving.promise)
        this.saving = null
      } else if (this.dirty()) {
        const job = this.startSave()
        job.detachedLocal = this.local
        if (this.saving === job) this.saving = null
        trackEdits(this.artifactId, job.promise)
      }
      this.clearTimer()
      this.clearSavedTimer()
      this.artifactId = artifactId
      this.active = nextActive
      this.history = new DiagramHistory()
      this.savedStepId = 0
      this.tracker = new DiagramSaveTracker()
      this.saveState = null
      this.local = read?.diagram ?? EMPTY_DIAGRAM
      this.baseVersion = read?.version ?? 0
      this.baseDiagram = this.local
      if (read) this.tracker.syncServer(read.version, read.diagram)
      this.emit()
      return
    }

    let changed = false
    if (this.active !== nextActive) {
      // What waits for its save goes now, with what is still being typed.
      if (this.active && this.hasPending()) void this.saveNow()
      this.active = nextActive
      changed = true
      if (nextActive && this.dirty()) this.scheduleSave()
    }

    if (read !== null && this.baseVersion === 0) {
      this.baseVersion = read.version
      this.baseDiagram = read.diagram
      this.local = read.diagram
      this.tracker.syncServer(read.version, read.diagram)
      changed = true
    } else if (read !== null && this.active && read.version > this.baseVersion) {
      const wasDirty = this.dirty()
      const oldBase = this.baseDiagram
      this.tracker.syncServer(read.version, read.diagram)
      this.baseVersion = read.version
      this.baseDiagram = read.diagram
      this.local = wasDirty
        ? placeDiagram(mergeDiagrams(oldBase, read.diagram, this.local, 'incoming'), read.diagram)
        : read.diagram
      if (!wasDirty) this.savedStepId = this.history.topId()
      changed = true
    }

    if (changed) this.emit()
  }

  hasPending(): boolean {
    if (this.tracker.isPending() || this.dirty()) return true
    if (!this.active) return false
    for (const entry of this.flushEntries) {
      if (entry.pending()) return true
    }
    return false
  }

  private scheduleSave(): void {
    this.clearTimer()
    this.timer = setTimeout(() => {
      this.timer = null
      void this.saveNow()
    }, QUIET_SAVE_MS)
  }

  private startSave(): SaveJob {
    const artifactId = this.artifactId
    let baseVersion = this.baseVersion
    let baseSnapshot = this.baseDiagram
    let savedText = ''

    const job: SaveJob = {
      artifactId,
      dirtyDuringSave: false,
      detachedLocal: null,
      promise: Promise.resolve(true),
    }
    this.saving = job

    job.promise = (async (): Promise<boolean> => {
      try {
        while (true) {
          job.dirtyDuringSave = false
          const attached = this.saving === job
          const snapshot = attached ? this.local : job.detachedLocal
          if (attached) {
            if (!this.dirty()) {
              if (this.mounted && this.saveState?.state === 'pending') {
                this.saveState = null
                this.emit()
              }
              return true
            }
            baseVersion = this.baseVersion
            baseSnapshot = this.baseDiagram
          } else if (!snapshot || baseVersion <= 0 || diagramText(snapshot) === savedText) {
            return true
          }

          const text = diagramText(snapshot!)
          if (attached) this.tracker.onSaveStart()

          try {
            const res = await host('artifacts.writeDiagram', {
              id: artifactId,
              baseVersion,
              text,
              client: CLIENT,
            })
            const parsed = parseDiagram(res.text)
            const serverDiagram = 'diagram' in parsed ? parsed.diagram : snapshot!
            const serverText = diagramText(serverDiagram)
            primeDiagram(artifactId, res.version, serverDiagram)

            baseVersion = res.version
            baseSnapshot = serverDiagram
            savedText = serverText

            const stillAttached = this.saving === job
            const latest = stillAttached ? this.local : job.detachedLocal
            const shouldReconcile = res.merged || serverText !== text
            const reconciled =
              shouldReconcile && latest
                ? diagramText(latest) === text
                  ? serverDiagram
                  : placeDiagram(
                      mergeDiagrams(snapshot!, serverDiagram, latest, 'incoming'),
                      serverDiagram,
                    )
                : latest

            if (stillAttached) {
              this.baseVersion = res.version
              this.baseDiagram = serverDiagram
              if (shouldReconcile && reconciled) this.local = reconciled
              const transition = this.tracker.onSaveResult(
                { version: res.version, text: serverText },
                this.local,
              )
              if (!this.tracker.isDirty(this.local)) this.savedStepId = this.history.topId()
              if (this.mounted) {
                this.applyTransition(transition)
                this.emit()
              }
            } else if (shouldReconcile && reconciled) {
              job.detachedLocal = reconciled
            }

            if (!job.dirtyDuringSave) return true
          } catch (reason: unknown) {
            if (this.saving !== job) return false
            this.tracker.onSaveFailed()
            if (!this.mounted) return false
            const held = extractHeldConflict(reason)
            if (held) {
              toast(i18n.t('artifacts:diagram.edit.heldRefused'), undefined, { tone: 'warning' })
              if (!held.whole && held.nodes.length > 0) {
                const reverted = revertHeldNodes(baseSnapshot, this.local, held.nodes)
                const revertedText = diagramText(reverted)
                this.history.scrubHeld(baseSnapshot, held.nodes, this.savedStepId)
                this.local = reverted
                const transition = this.tracker.onEdit(reverted, 'edit')
                this.applyTransition(transition)
                this.emit()
                if (revertedText !== text && this.tracker.isDirty(reverted)) {
                  // Retry immediately with only the remaining non-held edits.
                  continue
                }
                return false
              }
              this.local = baseSnapshot
              this.history.clear()
              this.savedStepId = 0
              this.applyTransition({ state: 'idle' })
              this.emit()
              return false
            }
            this.saveState = {
              state: 'failed',
              error: errorMessage(reason),
              retry: true,
            }
            this.emit()
            return false
          }
        }
      } finally {
        if (this.saving === job) this.saving = null
      }
    })()

    return job
  }

  saveNow = async (): Promise<boolean> => {
    if (this.mounted && this.active) this.runFlushes()
    this.clearTimer()
    if (this.saving) {
      this.saving.dirtyDuringSave = true
      return this.saving.promise
    }
    if (!this.dirty()) {
      if (this.mounted && this.saveState?.state === 'pending') {
        this.saveState = null
        this.emit()
      }
      return true
    }
    return this.startSave().promise
  }

  private applyLocal(next: Diagram, action: 'edit' | 'undo'): void {
    this.local = next
    const transition = this.tracker.onEdit(next, action)
    this.applyTransition(transition)
    if (transition.state === 'pending') this.scheduleSave()
    else this.clearTimer()
    this.emit()
  }

  private notifyUndone(stepId: number): void {
    for (const listener of this.undoneListeners) listener(stepId)
  }

  commit = (
    next: Diagram,
    options: { pageId: string; kind?: 'edit' | 'delete'; before?: Diagram },
  ): number | null => {
    if (!this.active) return null
    const current = this.local
    const before = options.before ?? current
    const currentText = diagramText(current)
    const beforeText = diagramText(before)
    const target =
      beforeText !== currentText
        ? placeDiagram(mergeDiagrams(before, current, next, 'incoming'), current)
        : next
    if (diagramText(target) === currentText) {
      if (this.local !== target) {
        this.local = target
        this.emit()
      }
      return null
    }
    const step = this.history.push(current, target, options.pageId, options.kind ?? 'edit')
    this.applyLocal(target, 'edit')
    return step.id
  }

  mutatePage = (
    pageId: string,
    transform: (page: DiagramPage, diagram: Diagram) => DiagramPage | null,
    kind: 'edit' | 'delete' = 'edit',
  ): number | null => {
    if (!this.active) return null
    const current = this.local
    const index = pageIndexOf(current, pageId)
    const page = current.pages[index]
    if (!page) return null
    const nextPage = transform(page, current)
    if (!nextPage) return null
    return this.commit(replacePage(current, nextPage), { pageId: page.id, kind, before: current })
  }

  patchTransient = (patch: (current: Diagram) => Diagram): void => {
    const next = patch(this.local)
    if (next === this.local) return
    this.local = next
    this.emit()
  }

  undo = (): { pageId: string; stepId: number } | null => {
    if (!this.active) return null
    const undone = this.history.undo(this.local)
    if (!undone) return null
    this.notifyUndone(undone.step.id)
    this.applyLocal(undone.next, 'undo')
    return { pageId: undone.step.pageId, stepId: undone.step.id }
  }

  redo = (): { pageId: string; stepId: number } | null => {
    if (!this.active) return null
    const redone = this.history.redo(this.local)
    if (!redone) return null
    this.applyLocal(redone.next, 'edit')
    return { pageId: redone.step.pageId, stepId: redone.step.id }
  }

  undoStep = (stepId: number): ReadonlyMap<string, string> | null => {
    if (!this.active) return null
    const undone = this.history.undoStep(stepId, this.local)
    if (!undone) return null
    this.notifyUndone(undone.step.id)
    this.applyLocal(undone.next, 'undo')
    return undone.remapped
  }

  reservedNodeIds = (pageId: string): ReadonlySet<string> => this.history.knownNodeIds(pageId)

  onStepUndone = (listener: (stepId: number) => void): (() => void) => {
    this.undoneListeners.add(listener)
    return () => {
      this.undoneListeners.delete(listener)
    }
  }

  mount(): void {
    this.mounted = true
  }

  dispose(): void {
    this.runFlushes()
    this.mounted = false
    this.clearTimer()
    this.clearSavedTimer()
    if (this.dirty() || this.saving !== null) {
      trackEdits(this.artifactId, this.saveNow())
    }
  }
}

export function useDiagramEditor(
  id: string,
  read: ReadDiagram | null,
  enabled: boolean,
): DiagramEditorState | null {
  const [session] = useState(() => new DiagramEditorSession(id, read))
  const snap = useSyncExternalStore(session.subscribe, session.getSnapshot)

  useEffect(() => {
    session.sync(id, read, enabled)
  }, [session, id, read, enabled])

  useEffect(() => {
    session.mount()
    const onPageHide = () => {
      if (session.hasPending()) void session.saveNow()
    }
    window.addEventListener('pagehide', onPageHide)
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      session.dispose()
    }
  }, [session])

  useViewerEdits(id, {
    pending: () => session.hasPending(),
    save: session.saveNow,
  })

  if (!read) return null
  const active = enabled
  // Away from its computer it still shows what the user drew on the version on screen.
  const held = snap.version > 0 && (active || snap.version === read.version)
  const diagram = held ? snap.diagram : read.diagram
  const version = held ? snap.version : read.version

  return {
    diagram,
    version,
    canUndo: active && snap.canUndo,
    canRedo: active && snap.canRedo,
    saveState: active ? snap.saveState : null,
    getLatest: session.getLatest,
    commit: session.commit,
    mutatePage: session.mutatePage,
    patchTransient: session.patchTransient,
    undo: session.undo,
    redo: session.redo,
    undoStep: session.undoStep,
    reservedNodeIds: session.reservedNodeIds,
    onStepUndone: session.onStepUndone,
    registerFlush: session.registerFlush,
    saveNow: session.saveNow,
  }
}
