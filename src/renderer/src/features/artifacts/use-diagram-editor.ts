// Live state of a diagram being edited in the viewer: optimistic local changes, step-by-step
// undo/redo with targeted delete-toast undo, 1s debounced saves via `artifacts.writeDiagram`,
// and three-way merging with incoming agent versions. Backed by an external session store so
// React Compiler stays happy with zero ref access during render or setState inside effects.

import { useEffect, useState, useSyncExternalStore } from 'react'
import { diagramText, parseDiagram, type Diagram } from '@shared/diagram/format'
import {
  DiagramHistory,
  DiagramSaveTracker,
  type DiagramSaveTransition,
} from '@shared/diagram/history'
import { mergeDiagrams } from '@shared/diagram/merge'
import { placeDiagram } from '@shared/diagram/update'
import { toast } from '@renderer/components/ui/toast'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import type { SaveState } from './tool-parts'
import { primeDiagram, type ReadDiagram } from './use-diagram'
import { CLIENT, trackEdits, useViewerEdits } from './viewer-edits'

/** How long edits pause before saving as one user version. */
const QUIET_SAVE_MS = 1_000
/** How long "Saved as vN" / "Undone" stays in the top bar before returning to the version label. */
const SAVED_CLEAR_MS = 2_800

const EMPTY_DIAGRAM: Diagram = { pages: [] }

function isHeldConflict(reason: unknown): boolean {
  if (errorCode(reason) !== 'conflict') return false
  if (typeof reason !== 'object' || reason === null) return false
  const data = (reason as { data?: { held?: unknown } }).data
  return Array.isArray(data?.held) && data.held.length > 0
}

export interface DiagramEditorState {
  /** The diagram currently shown (includes unsaved local edits when `enabled`). */
  diagram: Diagram
  version: number
  canUndo: boolean
  canRedo: boolean
  saveState: SaveState | null
  commit: (
    next: Diagram,
    options: { pageId: string; kind?: 'edit' | 'delete'; before?: Diagram },
  ) => number | null
  /** Replaces the local diagram without creating an undo step (used while coalescing live typing). */
  setTransient: (next: Diagram) => void
  undo: () => { pageId: string; stepId: number } | null
  redo: () => { pageId: string; stepId: number } | null
  undoStep: (stepId: number) => boolean
  onStepUndone: (listener: (stepId: number) => void) => () => void
  saveNow: () => Promise<boolean>
}

interface SessionSnapshot {
  diagram: Diagram
  version: number
  canUndo: boolean
  canRedo: boolean
  saveState: SaveState | null
}

class DiagramEditorSession {
  private artifactId: string
  private active = false
  private mounted = true
  private local: Diagram
  private baseVersion: number
  private baseDiagram: Diagram
  private lastIncomingVersion: number
  private lastIncomingDiagram: Diagram
  private history = new DiagramHistory()
  private tracker = new DiagramSaveTracker()
  private saveState: SaveState | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private savedClearTimer: ReturnType<typeof setTimeout> | null = null
  private savingPromise: Promise<boolean> | null = null
  private dirtyDuringSave = false
  private listeners = new Set<() => void>()
  private undoneListeners = new Set<(stepId: number) => void>()
  private snapshot: SessionSnapshot

  constructor(artifactId: string, read: ReadDiagram | null) {
    this.artifactId = artifactId
    const diagram = read?.diagram ?? EMPTY_DIAGRAM
    const version = read?.version ?? 0
    this.local = diagram
    this.baseVersion = version
    this.baseDiagram = diagram
    this.lastIncomingVersion = version
    this.lastIncomingDiagram = diagram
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

  sync(artifactId: string, read: ReadDiagram | null, enabled: boolean): void {
    const nextActive = enabled && read !== null
    const incomingDiagram = read?.diagram ?? EMPTY_DIAGRAM
    const incomingVersion = read?.version ?? 0

    if (this.artifactId !== artifactId) {
      this.clearTimer()
      this.clearSavedTimer()
      this.artifactId = artifactId
      this.active = nextActive
      this.history = new DiagramHistory()
      this.tracker = new DiagramSaveTracker()
      this.saveState = null
      this.local = incomingDiagram
      this.baseVersion = incomingVersion
      this.baseDiagram = incomingDiagram
      this.lastIncomingVersion = incomingVersion
      this.lastIncomingDiagram = incomingDiagram
      if (read) this.tracker.syncServer(incomingVersion, incomingDiagram)
      this.emit()
      return
    }

    let changed = false
    if (this.active !== nextActive) {
      this.active = nextActive
      changed = true
    }

    if (
      read !== null &&
      (incomingVersion !== this.lastIncomingVersion ||
        incomingDiagram !== this.lastIncomingDiagram ||
        this.baseVersion === 0)
    ) {
      this.lastIncomingVersion = incomingVersion
      this.lastIncomingDiagram = incomingDiagram
      if (!this.active || this.baseVersion === 0) {
        this.baseVersion = incomingVersion
        this.baseDiagram = incomingDiagram
        this.local = incomingDiagram
        this.tracker.syncServer(incomingVersion, incomingDiagram)
        changed = true
      } else if (incomingVersion !== this.baseVersion) {
        const wasDirty = this.baseDiagram.pages.length > 0 && this.tracker.isDirty(this.local)
        const oldBase = this.baseDiagram
        this.tracker.syncServer(incomingVersion, incomingDiagram)
        this.baseVersion = incomingVersion
        this.baseDiagram = incomingDiagram
        this.local = wasDirty
          ? placeDiagram(
              mergeDiagrams(oldBase, incomingDiagram, this.local, 'incoming'),
              incomingDiagram,
            )
          : incomingDiagram
        changed = true
      }
    }

    if (changed) this.emit()
  }

  hasPending(): boolean {
    return this.active && (this.tracker.isPending() || this.tracker.isDirty(this.local))
  }

  private scheduleSave(): void {
    this.clearTimer()
    this.timer = setTimeout(() => {
      this.timer = null
      void this.saveNow()
    }, QUIET_SAVE_MS)
  }

  saveNow = async (): Promise<boolean> => {
    if (!this.active) return true
    this.clearTimer()
    if (this.savingPromise) {
      this.dirtyDuringSave = true
      return this.savingPromise
    }
    const snapshot = this.local
    if (!this.tracker.isDirty(snapshot)) {
      if (this.saveState?.state === 'pending') {
        this.saveState = null
        this.emit()
      }
      return true
    }

    const artifactId = this.artifactId
    const baseVersion = this.baseVersion
    const baseSnapshot = this.baseDiagram
    const text = diagramText(snapshot)
    this.tracker.onSaveStart()

    const run = (async (): Promise<boolean> => {
      try {
        const res = await host('artifacts.writeDiagram', {
          id: artifactId,
          baseVersion,
          text,
          client: CLIENT,
        })
        const parsed = parseDiagram(res.text)
        const serverDiagram = 'diagram' in parsed ? parsed.diagram : snapshot
        primeDiagram(artifactId, res.version, serverDiagram)

        if (this.artifactId === artifactId) {
          this.baseVersion = res.version
          this.baseDiagram = serverDiagram
          if (this.mounted) {
            if (res.merged) {
              const latest = this.local
              this.local =
                diagramText(latest) === text
                  ? serverDiagram
                  : placeDiagram(
                      mergeDiagrams(snapshot, serverDiagram, latest, 'incoming'),
                      serverDiagram,
                    )
            }
            this.applyTransition(this.tracker.onSaveResult(res, this.local))
            this.emit()
          }
        }
        return true
      } catch (reason: unknown) {
        this.tracker.onSaveFailed()
        if (!this.mounted || this.artifactId !== artifactId) return false
        if (isHeldConflict(reason)) {
          this.local = baseSnapshot
          this.applyTransition({ state: 'idle' })
          this.emit()
          toast(i18n.t('artifacts:diagram.edit.heldRefused'), undefined, { tone: 'warning' })
          return false
        }
        this.saveState = {
          state: 'failed',
          error: errorMessage(reason),
          retry: true,
        }
        this.emit()
        return false
      } finally {
        this.savingPromise = null
        if (this.dirtyDuringSave && this.mounted && this.artifactId === artifactId) {
          this.dirtyDuringSave = false
          if (this.tracker.isDirty(this.local)) void this.saveNow()
        }
      }
    })()

    this.savingPromise = run
    return run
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
    const before = options.before ?? this.local
    if (diagramText(before) === diagramText(next)) {
      if (this.local !== next) {
        this.local = next
        this.emit()
      }
      return null
    }
    const step = this.history.push(before, next, options.pageId, options.kind ?? 'edit')
    this.applyLocal(next, 'edit')
    return step.id
  }

  setTransient = (next: Diagram): void => {
    this.local = next
    this.emit()
  }

  undo = (): { pageId: string; stepId: number } | null => {
    if (!this.active) return null
    const step = this.history.undo()
    if (!step) return null
    this.notifyUndone(step.id)
    this.applyLocal(step.before, 'undo')
    return { pageId: step.pageId, stepId: step.id }
  }

  redo = (): { pageId: string; stepId: number } | null => {
    if (!this.active) return null
    const step = this.history.redo()
    if (!step) return null
    this.applyLocal(step.after, 'edit')
    return { pageId: step.pageId, stepId: step.id }
  }

  undoStep = (stepId: number): boolean => {
    if (!this.active) return false
    const undone = this.history.undoStep(stepId, this.local)
    if (!undone) return false
    this.notifyUndone(undone.step.id)
    this.applyLocal(undone.next, 'undo')
    return true
  }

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
    this.mounted = false
    this.clearTimer()
    this.clearSavedTimer()
    if (this.active && this.tracker.isDirty(this.local)) {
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
  const diagram = active && snap.diagram.pages.length > 0 ? snap.diagram : read.diagram
  const version = active && snap.version > 0 ? snap.version : read.version

  return {
    diagram,
    version,
    canUndo: active && snap.canUndo,
    canRedo: active && snap.canRedo,
    saveState: active ? snap.saveState : null,
    commit: session.commit,
    setTransient: session.setTransient,
    undo: session.undo,
    redo: session.redo,
    undoStep: session.undoStep,
    onStepUndone: session.onStepUndone,
    saveNow: session.saveNow,
  }
}
