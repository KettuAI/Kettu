// Debounced, serialized persistence controller for canvas Tweak parameters.
// Flushes pending changes on page switch, panel collapse, unmount, or pagehide so edits inside
// the debounce window are never dropped, while preserving resting failed drafts without auto-retry
// and scoping Undo writes to the current frame's file so other frames are never reverted.

import type { ParamValue } from './artifact-params'

export type ParamValues = Record<string, ParamValue>

/** A tweak is written once the user stops changing it this long. */
export const TWEAK_PARAMS_SAVE_MS = 1000

const MAX_TRACKED_ARTIFACTS = 64
const MAX_UNDO_CONFLICT_RETRIES = 2

export interface TweakSaveRequest {
  id: string
  baseVersion: number
  path: string
  values: ParamValues
}

export interface TweakUndoResult {
  version: number
  /** True when the undo write landed on the host after a newer user edit superseded it locally. */
  superseded?: boolean
}

export interface TweakFrameListener {
  onWrote: (made: number, base: number) => void
  onUndone?: (made: number, values: ParamValues) => void
  onFailed: (reason: unknown, failedValues: ParamValues | null, failedBase: number | null) => void
  isIdle?: () => boolean
}

export interface TweakSessionOptions {
  artifactId: string
  frameKey: string
  path: string
  version: number
  keptValues?: Readonly<ParamValues> | null
  keptBaseVersion?: number | null
  delayMs?: number
  save: (input: TweakSaveRequest) => Promise<{ version: number }>
  isConflict?: (reason: unknown) => boolean
  onPending: () => void
  onWrote: (made: number, base: number) => void
  onUndone?: (made: number, values: ParamValues) => void
  onFailed: (reason: unknown) => void
  onKeepUnsaved: (values: ParamValues, baseVersion: number, reason: unknown) => void
  onDropUnsaved: () => void
}

export interface TweakSession {
  /** Updates the latest viewer version observed by this card. */
  setVersion(version: number): void
  /** Updates the handler invoked when a background undo for this frame completes. */
  setOnUndone(handler: ((made: number, values: ParamValues) => void) | null): void
  /** Records parameter changes and resets the save debounce timer. */
  change(next: Readonly<ParamValues>): void
  /** Flushes any pending changes immediately (cancelling the debounce timer). */
  flush(): Promise<boolean>
  /** Flushes only when the user has scheduled edits waiting in the debounce window. */
  flushIfScheduled(): Promise<boolean>
  /** Retries writing pending/kept failed values immediately. */
  retry(): Promise<boolean>
  /** Whether changes are not in a version yet: waiting, on their way, or kept after a failure. */
  hasPending(): boolean
  /** Cancels pending timers and clears unsent values (used by Undo). */
  cancel(): void
  /**
   * Cancels pending edits for this frame and writes `baseline` back via `save` (`setParams`) on
   * this frame's `path` against the latest known version, without reverting other frames.
   */
  undo(baseline: Readonly<ParamValues>): Promise<TweakUndoResult | null>
  /** Records a successful Undo restore version so follow-up saves use the new head version. */
  noteRestored(made: number, baseline: Readonly<ParamValues>): void
  /** Attaches frame-level listeners for in-flight writes (safe under React StrictMode re-runs). */
  attach(): void
  /** Flushes scheduled debounced edits and detaches listeners on unmount. */
  dispose(): void
}

function retryableUndoConflictVersion(
  reason: unknown,
  attemptedBase: number,
  path: string,
  isConflict?: (reason: unknown) => boolean,
): number | null {
  if (!isConflict?.(reason)) return null
  if (typeof reason !== 'object' || reason === null || !('data' in reason)) return null
  const data = (reason as { data?: unknown }).data
  if (typeof data !== 'object' || data === null) return null
  const state = data as {
    version?: unknown
    deleted?: unknown
    changed?: unknown
    held?: unknown
  }
  if (state.deleted === true) return null
  if (Array.isArray(state.held) && state.held.length > 0) return null
  if (
    typeof state.version !== 'number' ||
    !Number.isSafeInteger(state.version) ||
    state.version <= attemptedBase
  ) {
    return null
  }
  // Never silently overwrite concurrent edits made to this frame's own file.
  if (Array.isArray(state.changed) && state.changed.includes(path)) return null
  return state.version
}

interface ArtifactState {
  queue: Promise<void>
  lastWroteVersion: number
  inFlightTasks: Map<number, { frameKey: string; values: ParamValues }>
  committed: Map<string, { version: number; values: ParamValues }>
  listeners: Map<string, Set<TweakFrameListener>>
}

export interface ArtifactTweakCoordinator {
  /** Returns recently committed values still at or ahead of `version` (for async param refetch gaps). */
  committedValues(artifactId: string, frameKey: string, version: number): ParamValues
  /** Returns values currently being persisted for `(artifactId, frameKey)`, or null if idle. */
  inFlightValues(artifactId: string, frameKey: string): ParamValues | null
  /** Opens a debounced save session bound to one artifact frame card. */
  open(options: TweakSessionOptions): TweakSession
}

export function createArtifactTweakCoordinator(): ArtifactTweakCoordinator {
  const artifacts = new Map<string, ArtifactState>()
  let nextTaskId = 0

  function stateOf(artifactId: string): ArtifactState {
    let state = artifacts.get(artifactId)
    if (!state) {
      if (artifacts.size >= MAX_TRACKED_ARTIFACTS) {
        for (const [id, entry] of artifacts) {
          if (entry.inFlightTasks.size === 0 && entry.listeners.size === 0) {
            artifacts.delete(id)
            if (artifacts.size < MAX_TRACKED_ARTIFACTS) break
          }
        }
      }
      state = {
        queue: Promise.resolve(),
        lastWroteVersion: 0,
        inFlightTasks: new Map(),
        committed: new Map(),
        listeners: new Map(),
      }
      artifacts.set(artifactId, state)
    }
    return state
  }

  function committedValues(artifactId: string, frameKey: string, version: number): ParamValues {
    const state = artifacts.get(artifactId)
    const entry = state?.committed.get(frameKey)
    if (!entry) return {}
    if (version > entry.version) {
      state!.committed.delete(frameKey)
      return {}
    }
    return { ...entry.values }
  }

  function inFlightValues(artifactId: string, frameKey: string): ParamValues | null {
    const state = artifacts.get(artifactId)
    if (!state || state.inFlightTasks.size === 0) return null
    let merged: ParamValues | null = null
    for (const task of state.inFlightTasks.values()) {
      if (task.frameKey !== frameKey) continue
      if (merged === null) merged = { ...task.values }
      else Object.assign(merged, task.values)
    }
    return merged
  }

  function open(options: TweakSessionOptions): TweakSession {
    const {
      artifactId,
      frameKey,
      path,
      delayMs = TWEAK_PARAMS_SAVE_MS,
      save,
      isConflict,
      onPending,
      onWrote,
      onUndone,
      onFailed,
      onKeepUnsaved,
      onDropUnsaved,
    } = options

    const artifact = stateOf(artifactId)
    let currentVersion = options.version
    let onUndoneHandler = onUndone ?? null
    let pending: ParamValues = options.keptValues ? { ...options.keptValues } : {}
    let keptBase: number | null = options.keptBaseVersion ?? null
    let timer: ReturnType<typeof setTimeout> | undefined
    // True only after `change()` schedules a debounced save; false for untouched resting kept drafts.
    let scheduled = false
    let epoch = 0
    // Incremented on any local edit, cancel, or undo so in-flight undos detect superseding changes.
    let editSeq = 0
    let attached = false

    const listener: TweakFrameListener = {
      onWrote: (made, base) => onWrote(made, base),
      onUndone: (made, values) => onUndoneHandler?.(made, values),
      onFailed: (reason, failedValues, failedBase) => {
        if (failedValues) {
          pending = { ...failedValues, ...pending }
        }
        if (failedBase !== null && keptBase === null) {
          keptBase = failedBase
        }
        onFailed(reason)
      },
      isIdle: () => editSeq === 0 && !scheduled && Object.keys(pending).length === 0,
    }

    function attach(): void {
      if (attached) return
      attached = true
      let set = artifact.listeners.get(frameKey)
      if (!set) {
        set = new Set()
        artifact.listeners.set(frameKey, set)
      }
      set.add(listener)
    }

    function detach(): void {
      if (!attached) return
      attached = false
      const set = artifact.listeners.get(frameKey)
      if (!set) return
      set.delete(listener)
      if (set.size === 0) artifact.listeners.delete(frameKey)
    }

    function notifyWrote(made: number, base: number): void {
      const set = artifact.listeners.get(frameKey)
      if (set && set.size > 0) {
        for (const l of set) l.onWrote(made, base)
        return
      }
      onWrote(made, base)
    }

    function notifyFailed(
      reason: unknown,
      failedValues: ParamValues,
      failedBase: number | null,
    ): void {
      const set = artifact.listeners.get(frameKey)
      if (set && set.size > 0) {
        for (const l of set) {
          l.onFailed(
            reason,
            l === listener ? null : failedValues,
            l === listener ? null : failedBase,
          )
        }
        return
      }
      onFailed(reason)
    }

    function notifyOtherUndone(made: number, values: ParamValues): void {
      const set = artifact.listeners.get(frameKey)
      if (!set || set.size === 0) return
      for (const l of set) {
        if (l !== listener && l.isIdle?.() !== false) l.onUndone?.(made, { ...values })
      }
    }

    function notifyOtherUndoFailed(reason: unknown): void {
      const set = artifact.listeners.get(frameKey)
      if (!set || set.size === 0) return
      for (const l of set) {
        if (l !== listener && l.isIdle?.() !== false) l.onFailed(reason, null, null)
      }
    }

    function clearTimer(): void {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
    }

    function setVersion(version: number): void {
      currentVersion = version
      const entry = artifact.committed.get(frameKey)
      if (entry && version > entry.version) {
        artifact.committed.delete(frameKey)
      }
    }

    function setOnUndone(handler: ((made: number, values: ParamValues) => void) | null): void {
      onUndoneHandler = handler
    }

    function flush(): Promise<boolean> {
      clearTimer()
      scheduled = false
      if (Object.keys(pending).length === 0) return Promise.resolve(true)

      const taskId = ++nextTaskId
      const taskEpoch = epoch
      // Record synchronously so an immediate remount sees the flushed values before the microtask runs.
      artifact.inFlightTasks.set(taskId, { frameKey, values: { ...pending } })

      const run = artifact.queue.then(async (): Promise<boolean> => {
        if (taskEpoch !== epoch) {
          artifact.inFlightTasks.delete(taskId)
          return false
        }
        const send = { ...pending }
        if (Object.keys(send).length === 0) {
          artifact.inFlightTasks.delete(taskId)
          return true
        }
        artifact.inFlightTasks.set(taskId, { frameKey, values: send })
        const base = keptBase ?? Math.max(currentVersion, artifact.lastWroteVersion)
        try {
          const { version: made } = await save({
            id: artifactId,
            baseVersion: base,
            path,
            values: send,
          })
          artifact.lastWroteVersion = Math.max(artifact.lastWroteVersion, made)
          const prevCommitted = artifact.committed.get(frameKey)
          artifact.committed.set(frameKey, {
            version: made,
            values: { ...(prevCommitted?.values ?? {}), ...send },
          })
          if (taskEpoch === epoch) {
            keptBase = null
            // Only what was sent is written; a change made since waits for its own turn.
            for (const name of Object.keys(send)) {
              if (pending[name] === send[name]) delete pending[name]
            }
            onDropUnsaved()
            notifyWrote(made, base)
            return Object.keys(pending).length === 0
          }
          return false
        } catch (reason: unknown) {
          if (taskEpoch === epoch) {
            const conflict = Boolean(isConflict?.(reason))
            // The next try is made on the version shown by then.
            if (conflict) keptBase = null
            const snapshot = { ...pending }
            // Kept beyond this card, which may be gone by now, until it saves or is discarded.
            onKeepUnsaved(snapshot, base, reason)
            notifyFailed(reason, snapshot, conflict ? null : base)
          }
          return false
        } finally {
          artifact.inFlightTasks.delete(taskId)
        }
      })

      artifact.queue = run.then(
        () => {},
        () => {},
      )
      return run
    }

    function flushIfScheduled(): Promise<boolean> {
      if (!scheduled) {
        clearTimer()
        return Promise.resolve(true)
      }
      return flush()
    }

    function change(next: Readonly<ParamValues>): void {
      editSeq++
      pending = { ...pending, ...next }
      scheduled = true
      onPending()
      clearTimer()
      timer = setTimeout(() => {
        timer = undefined
        void flush()
      }, delayMs)
    }

    function retry(): Promise<boolean> {
      return flush()
    }

    function cancel(): void {
      epoch++
      editSeq++
      clearTimer()
      scheduled = false
      pending = {}
      keptBase = null
      onDropUnsaved()
    }

    function undo(baseline: Readonly<ParamValues>): Promise<TweakUndoResult | null> {
      const target: ParamValues = { ...baseline }
      if (Object.keys(target).length === 0) return Promise.resolve(null)

      epoch++
      const mySeq = ++editSeq
      clearTimer()
      scheduled = false
      pending = {}
      keptBase = null
      onDropUnsaved()

      const taskId = ++nextTaskId
      // Record synchronously so an immediate remount sees the restoring values before the microtask runs.
      artifact.inFlightTasks.set(taskId, { frameKey, values: { ...target } })

      const run = artifact.queue.then(async (): Promise<TweakUndoResult | null> => {
        if (mySeq !== editSeq) {
          artifact.inFlightTasks.delete(taskId)
          return null
        }
        let base = Math.max(currentVersion, artifact.lastWroteVersion)
        try {
          let made: number
          for (let attempt = 0; ; attempt++) {
            try {
              const res = await save({
                id: artifactId,
                baseVersion: base,
                path,
                values: { ...target },
              })
              made = res.version
              break
            } catch (reason: unknown) {
              if (mySeq !== editSeq) return null
              const retryBase =
                attempt < MAX_UNDO_CONFLICT_RETRIES
                  ? retryableUndoConflictVersion(reason, base, path, isConflict)
                  : null
              if (retryBase === null) throw reason
              base = retryBase
            }
          }
          artifact.lastWroteVersion = Math.max(artifact.lastWroteVersion, made)
          const prevCommitted = artifact.committed.get(frameKey)
          if (!prevCommitted || made >= prevCommitted.version) {
            artifact.committed.set(frameKey, { version: made, values: { ...target } })
          }
          notifyOtherUndone(made, target)
          return mySeq === editSeq ? { version: made } : { version: made, superseded: true }
        } catch (reason: unknown) {
          if (mySeq !== editSeq) return null
          notifyOtherUndoFailed(reason)
          throw reason
        } finally {
          artifact.inFlightTasks.delete(taskId)
        }
      })

      artifact.queue = run.then(
        () => {},
        () => {},
      )
      return run
    }

    function noteRestored(made: number, baseline: Readonly<ParamValues>): void {
      artifact.lastWroteVersion = Math.max(artifact.lastWroteVersion, made)
      artifact.committed.set(frameKey, { version: made, values: { ...baseline } })
    }

    function dispose(): void {
      detach()
      void flushIfScheduled()
    }

    return {
      setVersion,
      setOnUndone,
      change,
      flush,
      flushIfScheduled,
      retry,
      hasPending: () => Object.keys(pending).length > 0,
      cancel,
      undo,
      noteRestored,
      attach,
      dispose,
    }
  }

  return { committedValues, inFlightValues, open }
}
