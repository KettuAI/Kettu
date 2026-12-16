// Debounced, serialized state persistence and remote-echo reconciliation controller for inline
// GenUI cards. Flushes pending edits on unmount / pagehide, preserves pending and in-flight state
// across immediate remounts (including React StrictMode), prevents stale local save echoes from
// clobbering newer edits while merging genuine agent `patchState` updates cleanly, and suppresses
// trailing saves after `submit` / `dismiss`.

import type { GenUiState, GenUiStatus, GenUiValue } from './genui'

/** Default debounce window before persisting local GenUI card state to the host. */
export const GENUI_STATE_SAVE_DEBOUNCE_MS = 400

const MAX_TRACKED_CARDS = 64
const MAX_UNACKED_SAVES = 32

export type GenUiSaveHandler = (state: GenUiState) => Promise<void> | void

export interface GenUiStateSessionOptions {
  /** Stable per-card identity (for example `${sessionId}:${entryId}`). */
  key: string
  /** Latest known remote `entry.state` from the thread store at open time. */
  initialState: Readonly<GenUiState>
  /** Latest known remote `entry.status` from the thread store at open time. */
  status: GenUiStatus
  /** Debounce delay in milliseconds; defaults to `GENUI_STATE_SAVE_DEBOUNCE_MS`. */
  delayMs?: number
  /** Host persistence callback bound to the card's original session/entry ID. */
  save?: GenUiSaveHandler
}

export interface GenUiStateSession {
  /** Returns a defensive copy of the card's current local/in-flight draft state. */
  currentDraft(): GenUiState
  /** Updates the host save callback for this session instance. */
  setSave(save?: GenUiSaveHandler): void
  /** Applies a single-field user edit and schedules a debounced save; returns null on no-op or terminal card. */
  editField(key: string, value: GenUiValue): GenUiState | null
  /** Replaces the full draft state (for example from an HTML card or Reset) and schedules a debounced save. */
  replaceState(nextState: Readonly<GenUiState>): GenUiState | null
  /**
   * Reconciles a remote `entry.state` / `entry.status` update from the thread store.
   * Returns the new draft state to apply when the UI should update, or `null` when a local save
   * echo was absorbed or the draft is already up to date.
   */
  syncRemote(remoteState: Readonly<GenUiState>, status: GenUiStatus): GenUiState | null
  /** Flushes any pending debounced edit immediately and awaits in-flight saves (idempotent). */
  flushIfScheduled(): Promise<void>
  /**
   * Runs an action that carries and persists the latest draft state (such as `genui.promote`),
   * serialized after any in-flight save, suppressing redundant debounced saves and absorbing its
   * echo without clobbering newer edits.
   */
  commitState<T>(action: (state: GenUiState) => Promise<T> | T): Promise<T>
  /** Cancels pending saves and suppresses trailing flushes while `submit` or `dismiss` runs. */
  beginTerminalAction(): void
  /** Finalizes a `submit` or `dismiss` attempt; locks out trailing saves permanently on success. */
  endTerminalAction(succeeded: boolean): void
  /** Attaches this mounted card instance (safe across React StrictMode double-effects). */
  attach(): void
  /** Detaches this card instance and flushes any scheduled edit when the last instance unmounts. */
  dispose(): void
}

export interface GenUiStateCoordinator {
  /** Opens or reconnects a state session bound to `options.key`. */
  open(options: GenUiStateSessionOptions): GenUiStateSession
  /** Whether a card currently has pending or in-flight local saves waiting to settle. */
  hasPendingOrInFlight(key: string): boolean
}

interface InFlightSave {
  id: number
  generation: number
  state: GenUiState
  json: string
}

interface UnackedSave {
  generation: number
  state: GenUiState
  json: string
}

interface CardRecord {
  draftState: GenUiState
  draftJson: string
  lastRemoteState: GenUiState
  lastRemoteJson: string
  status: GenUiStatus
  localGeneration: number
  dirtyKeys: Set<string>
  pendingSave: { state: GenUiState; generation: number } | null
  timer: ReturnType<typeof setTimeout> | undefined
  queue: Promise<void>
  inFlightSaves: InFlightSave[]
  unackedSaves: UnackedSave[]
  inTerminalAction: boolean
  terminalSettled: boolean
  epoch: number
  attachedCount: number
}

function isTerminalStatus(status: GenUiStatus): boolean {
  return status !== 'active' && status !== 'waiting'
}

function cloneGenUiValue(value: GenUiValue): GenUiValue {
  return Array.isArray(value) ? [...value] : value
}

function cloneGenUiState(state: Readonly<GenUiState>): GenUiState {
  const out: GenUiState = {}
  for (const key of Object.keys(state)) {
    const value = state[key]
    if (value !== undefined) out[key] = cloneGenUiValue(value)
  }
  return out
}

function stableValueJson(value: GenUiValue | undefined): string {
  return value === undefined ? '__undefined__' : JSON.stringify(value)
}

function stableStateJson(state: Readonly<GenUiState>): string {
  const keys = Object.keys(state).sort()
  const pairs: Array<[string, GenUiValue]> = []
  for (const key of keys) {
    const value = state[key]
    if (value !== undefined) pairs.push([key, value])
  }
  return JSON.stringify(pairs)
}

function diffDirtyKeys(
  prev: Readonly<GenUiState>,
  next: Readonly<GenUiState>,
  target: Set<string>,
): void {
  for (const key of Object.keys(prev)) {
    if (stableValueJson(prev[key]) !== stableValueJson(next[key])) {
      target.add(key)
    }
  }
  for (const key of Object.keys(next)) {
    if (stableValueJson(prev[key]) !== stableValueJson(next[key])) {
      target.add(key)
    }
  }
}

export function createGenUiStateCoordinator(): GenUiStateCoordinator {
  const cards = new Map<string, CardRecord>()
  let nextTaskId = 0

  function evictIdleCards(): void {
    if (cards.size < MAX_TRACKED_CARDS) return
    for (const [id, record] of cards) {
      if (
        record.attachedCount === 0 &&
        record.pendingSave === null &&
        record.inFlightSaves.length === 0
      ) {
        cards.delete(id)
        if (cards.size < MAX_TRACKED_CARDS) break
      }
    }
  }

  function clearTimer(card: CardRecord): void {
    if (card.timer !== undefined) {
      clearTimeout(card.timer)
      card.timer = undefined
    }
  }

  function removeInFlight(card: CardRecord, taskId: number): void {
    const idx = card.inFlightSaves.findIndex((item) => item.id === taskId)
    if (idx >= 0) card.inFlightSaves.splice(idx, 1)
  }

  function removeUnackedByGeneration(card: CardRecord, generation: number): void {
    const idx = card.unackedSaves.findIndex((item) => item.generation === generation)
    if (idx >= 0) card.unackedSaves.splice(idx, 1)
  }

  function hasPendingOrInFlight(key: string): boolean {
    const card = cards.get(key)
    if (!card) return false
    return card.pendingSave !== null || card.inFlightSaves.length > 0
  }

  function open(options: GenUiStateSessionOptions): GenUiStateSession {
    const delayMs = options.delayMs ?? GENUI_STATE_SAVE_DEBOUNCE_MS
    let saveFn: GenUiSaveHandler | undefined = options.save
    let attached = false

    let card = cards.get(options.key)
    const isExisting = card !== undefined
    if (!card) {
      evictIdleCards()
      const cloned = cloneGenUiState(options.initialState)
      const json = stableStateJson(cloned)
      const terminal = isTerminalStatus(options.status)
      card = {
        draftState: cloned,
        draftJson: json,
        lastRemoteState: cloneGenUiState(cloned),
        lastRemoteJson: json,
        status: options.status,
        localGeneration: 0,
        dirtyKeys: new Set(),
        pendingSave: null,
        timer: undefined,
        queue: Promise.resolve(),
        inFlightSaves: [],
        unackedSaves: [],
        inTerminalAction: false,
        terminalSettled: terminal,
        epoch: 0,
        attachedCount: 0,
      }
      cards.set(options.key, card)
    }

    const record = card

    function armTimer(): void {
      clearTimer(record)
      record.timer = setTimeout(() => {
        record.timer = undefined
        void flushIfScheduled()
      }, delayMs)
    }

    function flushIfScheduled(): Promise<void> {
      clearTimer(record)
      const pending = record.pendingSave
      if (record.inTerminalAction || record.terminalSettled || isTerminalStatus(record.status)) {
        return Promise.resolve()
      }
      if (!pending) {
        return record.inFlightSaves.length > 0 ? record.queue : Promise.resolve()
      }
      const handler = saveFn
      record.pendingSave = null
      if (!handler) return record.inFlightSaves.length > 0 ? record.queue : Promise.resolve()

      const sendState = cloneGenUiState(pending.state)
      const sendGen = pending.generation
      const sendJson = stableStateJson(sendState)
      const taskEpoch = record.epoch
      const taskId = ++nextTaskId

      // Record synchronously so an immediate remount before the microtask runs sees this save.
      record.inFlightSaves.push({
        id: taskId,
        generation: sendGen,
        state: sendState,
        json: sendJson,
      })
      record.unackedSaves.push({ generation: sendGen, state: sendState, json: sendJson })
      if (record.unackedSaves.length > MAX_UNACKED_SAVES) {
        record.unackedSaves.splice(0, record.unackedSaves.length - MAX_UNACKED_SAVES)
      }

      const run = record.queue.then(async () => {
        if (
          taskEpoch !== record.epoch ||
          record.inTerminalAction ||
          record.terminalSettled ||
          isTerminalStatus(record.status)
        ) {
          removeInFlight(record, taskId)
          removeUnackedByGeneration(record, sendGen)
          return
        }
        try {
          await Promise.resolve(handler(cloneGenUiState(sendState)))
        } catch {
          // Local state remains responsive; drop the failed entry so no phantom echo is expected.
          removeUnackedByGeneration(record, sendGen)
        } finally {
          removeInFlight(record, taskId)
        }
      })

      record.queue = run.catch(() => {})
      return run
    }

    function commitState<T>(action: (state: GenUiState) => Promise<T> | T): Promise<T> {
      clearTimer(record)
      const hadPendingBefore = record.pendingSave !== null
      record.pendingSave = null
      record.epoch++

      const taskId = ++nextTaskId
      const initialSnapshot = cloneGenUiState(record.draftState)
      const inFlightEntry: InFlightSave = {
        id: taskId,
        generation: record.localGeneration,
        state: initialSnapshot,
        json: stableStateJson(initialSnapshot),
      }
      // Record synchronously so immediate remounts or remote updates see this serialized commit.
      record.inFlightSaves.push(inFlightEntry)

      const run = record.queue.then(async () => {
        clearTimer(record)
        const hadPendingDuring = record.pendingSave !== null
        record.pendingSave = null
        const commitGeneration = record.localGeneration
        const snapshot = cloneGenUiState(record.draftState)
        const snapshotJson = stableStateJson(snapshot)
        inFlightEntry.generation = commitGeneration
        inFlightEntry.state = snapshot
        inFlightEntry.json = snapshotJson

        const needsSync =
          !record.inTerminalAction &&
          !record.terminalSettled &&
          !isTerminalStatus(record.status) &&
          (hadPendingBefore || hadPendingDuring || snapshotJson !== record.lastRemoteJson)

        if (needsSync) {
          record.unackedSaves.push({
            generation: commitGeneration,
            state: snapshot,
            json: snapshotJson,
          })
          if (record.unackedSaves.length > MAX_UNACKED_SAVES) {
            record.unackedSaves.splice(0, record.unackedSaves.length - MAX_UNACKED_SAVES)
          }
        }
        try {
          return await action(cloneGenUiState(snapshot))
        } catch (error) {
          if (needsSync) {
            removeUnackedByGeneration(record, commitGeneration)
            if (
              record.localGeneration === commitGeneration &&
              record.pendingSave === null &&
              !record.inTerminalAction &&
              !record.terminalSettled &&
              !isTerminalStatus(record.status) &&
              saveFn
            ) {
              record.pendingSave = {
                state: cloneGenUiState(snapshot),
                generation: commitGeneration,
              }
              armTimer()
            }
          }
          throw error
        } finally {
          removeInFlight(record, taskId)
        }
      })

      record.queue = run.then(
        () => undefined,
        () => undefined,
      )
      return run
    }

    function commitLocalEdit(
      nextState: GenUiState,
      changedKeys: readonly string[] | null,
    ): GenUiState | null {
      if (record.inTerminalAction || record.terminalSettled || isTerminalStatus(record.status)) {
        return null
      }
      const nextJson = stableStateJson(nextState)
      if (nextJson === record.draftJson) return null

      if (changedKeys !== null) {
        for (const key of changedKeys) record.dirtyKeys.add(key)
      } else {
        diffDirtyKeys(record.draftState, nextState, record.dirtyKeys)
      }

      record.localGeneration++
      record.draftState = nextState
      record.draftJson = nextJson
      if (saveFn) {
        record.pendingSave = {
          state: cloneGenUiState(nextState),
          generation: record.localGeneration,
        }
        armTimer()
      }
      return cloneGenUiState(nextState)
    }

    function editField(key: string, value: GenUiValue): GenUiState | null {
      const next = cloneGenUiState(record.draftState)
      next[key] = cloneGenUiValue(value)
      return commitLocalEdit(next, [key])
    }

    function replaceState(nextState: Readonly<GenUiState>): GenUiState | null {
      return commitLocalEdit(cloneGenUiState(nextState), null)
    }

    function syncRemote(remoteState: Readonly<GenUiState>, status: GenUiStatus): GenUiState | null {
      const prevStatus = record.status
      record.status = status
      if (isTerminalStatus(status)) {
        record.terminalSettled = true
        record.epoch++
        clearTimer(record)
        record.pendingSave = null
        record.dirtyKeys.clear()
        record.unackedSaves.length = 0
      } else if (isTerminalStatus(prevStatus)) {
        record.terminalSettled = false
      }

      const remoteJson = stableStateJson(remoteState)
      if (remoteJson === record.lastRemoteJson) {
        return null
      }

      const prevRemoteState = record.lastRemoteState
      const prevDraftJson = record.draftJson
      const nextRemoteState = cloneGenUiState(remoteState)
      record.lastRemoteState = nextRemoteState
      record.lastRemoteJson = remoteJson

      if (record.terminalSettled) {
        if (remoteJson === prevDraftJson) return null
        record.draftState = cloneGenUiState(nextRemoteState)
        record.draftJson = remoteJson
        return cloneGenUiState(record.draftState)
      }

      // 1. Absorb FIFO echoes of our own earlier local saves without clobbering newer edits.
      const echoIndex = record.unackedSaves.findIndex((item) => item.json === remoteJson)
      if (echoIndex >= 0) {
        const matched = record.unackedSaves[echoIndex]!
        record.unackedSaves.splice(0, echoIndex + 1)
        if (matched.generation >= record.localGeneration && record.pendingSave === null) {
          record.dirtyKeys.clear()
        }
        return null
      }

      // 2. Genuine external agent update (e.g. render_ui(id, patchState)).
      const hasUnsyncedLocal =
        record.pendingSave !== null ||
        record.inFlightSaves.length > 0 ||
        (record.dirtyKeys.size > 0 && record.unackedSaves.length > 0)

      if (!hasUnsyncedLocal) {
        record.dirtyKeys.clear()
        record.unackedSaves.length = 0
        record.draftState = cloneGenUiState(nextRemoteState)
        record.draftJson = remoteJson
        return remoteJson === prevDraftJson ? null : cloneGenUiState(record.draftState)
      }

      // Merge agent patch with active local edits: preserve locally edited keys whose remote value
      // still reflects our previous baseline or an earlier local save, while accepting genuinely new
      // values produced by the agent.
      const merged = cloneGenUiState(nextRemoteState)
      let preservedLocalKey = false
      for (const key of [...record.dirtyKeys]) {
        const remoteValJson = stableValueJson(nextRemoteState[key])
        const sameAsPrevRemote = remoteValJson === stableValueJson(prevRemoteState[key])
        const sameAsOwnSave = record.unackedSaves.some(
          (saved) => stableValueJson(saved.state[key]) === remoteValJson,
        )
        if (sameAsPrevRemote || sameAsOwnSave) {
          if (Object.prototype.hasOwnProperty.call(record.draftState, key)) {
            merged[key] = cloneGenUiValue(record.draftState[key]!)
          } else {
            delete merged[key]
          }
          if (stableValueJson(merged[key]) !== remoteValJson) {
            preservedLocalKey = true
          } else {
            record.dirtyKeys.delete(key)
          }
        } else {
          record.dirtyKeys.delete(key)
        }
      }

      const mergedJson = stableStateJson(merged)
      record.draftState = merged
      record.draftJson = mergedJson

      if (record.pendingSave !== null) {
        record.pendingSave = {
          state: cloneGenUiState(merged),
          generation: record.pendingSave.generation,
        }
      } else if (preservedLocalKey && saveFn) {
        record.localGeneration++
        record.pendingSave = {
          state: cloneGenUiState(merged),
          generation: record.localGeneration,
        }
        armTimer()
      } else if (record.inFlightSaves.length === 0 && record.dirtyKeys.size === 0) {
        record.unackedSaves.length = 0
      }

      return mergedJson === prevDraftJson ? null : cloneGenUiState(merged)
    }

    if (isExisting) {
      syncRemote(options.initialState, options.status)
    }

    function beginTerminalAction(): void {
      record.epoch++
      clearTimer(record)
      record.pendingSave = null
      record.inTerminalAction = true
    }

    function endTerminalAction(succeeded: boolean): void {
      record.inTerminalAction = false
      if (succeeded) {
        record.terminalSettled = true
        record.epoch++
        clearTimer(record)
        record.pendingSave = null
        record.dirtyKeys.clear()
        record.unackedSaves.length = 0
      }
    }

    function attach(): void {
      if (attached) return
      attached = true
      record.attachedCount++
    }

    function dispose(): void {
      if (attached) {
        attached = false
        record.attachedCount = Math.max(0, record.attachedCount - 1)
      }
      if (record.attachedCount === 0) {
        void flushIfScheduled()
      }
    }

    return {
      currentDraft: () => cloneGenUiState(record.draftState),
      setSave: (nextSave) => {
        saveFn = nextSave
      },
      editField,
      replaceState,
      syncRemote,
      flushIfScheduled,
      commitState,
      beginTerminalAction,
      endTerminalAction,
      attach,
      dispose,
    }
  }

  return { open, hasPendingOrInFlight }
}
