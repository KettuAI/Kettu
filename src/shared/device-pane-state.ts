// Pure state controllers and capability helpers for the Devices pane and screenshot fallback mode.
// Kept runtime-agnostic (no DOM or Node globals) so renderer components, stores, and unit tests
// share the exact same race-prevention logic.

import type { DeviceAppearance, DeviceInfo } from './device-host'

export type DeviceStreamMode = 'video' | 'screenshot'

export type DeviceStreamState = 'starting' | 'live' | 'ready' | 'stopped' | 'error'

export interface DeviceStreamSnapshot {
  state: DeviceStreamState
  error: string | null
  /** A picture was drawn, which stays under a stream that ended. */
  drawn: boolean
  /** Live video when WebCodecs decodes frames, or periodic screenshots otherwise. */
  mode?: DeviceStreamMode
}

/** Consecutive generic screenshot failures before entering the error state in fallback mode. */
export const STILL_ERROR_THRESHOLD = 3

/**
 * Whether the Screenshot button should be enabled for the selected device:
 * live video streams, or screenshot fallback mode once a frame has drawn without error.
 */
export function canTakeDeviceScreenshot(
  running: boolean,
  stream: Pick<DeviceStreamSnapshot, 'state' | 'drawn' | 'mode'> | undefined,
): boolean {
  if (!running || !stream) return false
  if (stream.state === 'live') return true
  return stream.mode === 'screenshot' && stream.state === 'ready' && stream.drawn
}

/**
 * Whether the Record button should be enabled for the selected device.
 * Recording remains gated on live video capability and MediaRecorder support, never 1fps fallback.
 */
export function canRecordDeviceVideo(
  running: boolean,
  stream: Pick<DeviceStreamSnapshot, 'state' | 'mode'> | undefined,
  recorderSupported: boolean,
): boolean {
  return running && recorderSupported && stream?.state === 'live' && stream.mode !== 'screenshot'
}

// ---------------------------------------------------------------------------
// #7186: Device selection & boot focus guard
// ---------------------------------------------------------------------------

export interface DeviceSelectionState {
  devices: DeviceInfo[]
  selected: Record<string, string>
  selectionVersion: Record<string, number>
  opening: Record<string, string>
  openingToken: Record<string, number>
}

export interface BeginOpenResult {
  patch: Pick<DeviceSelectionState, 'opening' | 'openingToken' | 'selectionVersion'>
  startVersion: number
  token: number
}

export interface BeginSelectionResult {
  patch: Pick<DeviceSelectionState, 'selectionVersion'>
  startVersion: number
}

/** Upserts an opened/booted device into the cached device list while preserving tab order. */
export function upsertDeviceInfo(
  devices: readonly DeviceInfo[],
  requestedDeviceId: string,
  info: DeviceInfo,
): DeviceInfo[] {
  const byOpenedId = devices.findIndex((device) => device.id === info.id)
  if (byOpenedId >= 0) {
    const next = devices.slice()
    next[byOpenedId] = info
    if (requestedDeviceId !== info.id) {
      return next.filter((device) => device.id !== requestedDeviceId)
    }
    return next
  }
  if (requestedDeviceId !== info.id) {
    const byRequestedId = devices.findIndex((device) => device.id === requestedDeviceId)
    if (byRequestedId >= 0) {
      const next = devices.slice()
      next[byRequestedId] = info
      return next
    }
  }
  return [...devices, info]
}

/** Records a manual (or agent-opened) device selection and bumps the session's selection version. */
export function selectSessionDevice(
  state: Pick<DeviceSelectionState, 'selected' | 'selectionVersion'>,
  sessionId: string,
  deviceId: string,
): Pick<DeviceSelectionState, 'selected' | 'selectionVersion'> {
  const nextVersion = (state.selectionVersion[sessionId] ?? 0) + 1
  return {
    selected: { ...state.selected, [sessionId]: deviceId },
    selectionVersion: { ...state.selectionVersion, [sessionId]: nextVersion },
  }
}

/**
 * Starts an async device boot/open operation for a session, capturing a fresh selection version
 * and opening token so a later manual switch prevents completion from stealing focus.
 */
export function beginSessionDeviceOpen(
  state: Pick<DeviceSelectionState, 'opening' | 'openingToken' | 'selectionVersion'>,
  sessionId: string,
  deviceId: string,
): BeginOpenResult {
  const startVersion = (state.selectionVersion[sessionId] ?? 0) + 1
  const token = (state.openingToken[sessionId] ?? 0) + 1
  return {
    patch: {
      opening: { ...state.opening, [sessionId]: deviceId },
      openingToken: { ...state.openingToken, [sessionId]: token },
      selectionVersion: { ...state.selectionVersion, [sessionId]: startVersion },
    },
    startVersion,
    token,
  }
}

/** Captures a fresh selection version for an async move operation without setting `opening`. */
export function beginSessionDeviceMove(
  state: Pick<DeviceSelectionState, 'selectionVersion'>,
  sessionId: string,
): BeginSelectionResult {
  const startVersion = (state.selectionVersion[sessionId] ?? 0) + 1
  return {
    patch: {
      selectionVersion: { ...state.selectionVersion, [sessionId]: startVersion },
    },
    startVersion,
  }
}

/**
 * Applies a completed open/boot (or move) result: always updates the device's info/booted state,
 * and only selects `openedInfo.id` when the user has not switched to another device since the
 * operation began (or is still viewing `requestedDeviceId`, e.g. an AVD whose ID changed on boot).
 */
export function completeSessionDeviceOpen(
  state: Pick<DeviceSelectionState, 'devices' | 'selected' | 'selectionVersion'>,
  sessionId: string,
  requestedDeviceId: string,
  openedInfo: DeviceInfo,
  startVersion: number,
): Pick<DeviceSelectionState, 'devices' | 'selected'> {
  const devices = upsertDeviceInfo(state.devices, requestedDeviceId, openedInfo)
  const versionUnchanged = (state.selectionVersion[sessionId] ?? 0) === startVersion
  const stillViewingRequested = state.selected[sessionId] === requestedDeviceId
  if (!versionUnchanged && !stillViewingRequested) {
    return { devices, selected: state.selected }
  }
  if (state.selected[sessionId] === openedInfo.id) {
    return { devices, selected: state.selected }
  }
  return {
    devices,
    selected: { ...state.selected, [sessionId]: openedInfo.id },
  }
}

/** Clears the session's `opening` entry only if this token still owns it. */
export function finishSessionDeviceOpen(
  state: Pick<DeviceSelectionState, 'opening' | 'openingToken'>,
  sessionId: string,
  token: number,
): Pick<DeviceSelectionState, 'opening' | 'openingToken'> | null {
  if (state.openingToken[sessionId] !== token) return null
  const opening = { ...state.opening }
  const openingToken = { ...state.openingToken }
  delete opening[sessionId]
  delete openingToken[sessionId]
  return { opening, openingToken }
}

// ---------------------------------------------------------------------------
// #7187: Per-(device, epoch) appearance menu controller
// ---------------------------------------------------------------------------

export interface DeviceAppearanceTarget {
  deviceId: string | null
  sessionId: string | null
  running: boolean
}

export interface DeviceAppearanceQueryToken {
  readonly deviceId: string
  readonly sessionId: string
  readonly epoch: number
}

export interface DeviceAppearanceUpdateToken {
  readonly deviceId: string
  readonly sessionId: string
  readonly epoch: number
  readonly previous: DeviceAppearance
}

/**
 * Guards `devices.appearance` reads and `devices.setAppearance` rollbacks by `(deviceId, sessionId, epoch)`
 * so late responses or failures from a previous device or menu session cannot overwrite the current
 * device's appearance checkmark.
 */
export class DeviceAppearanceController {
  private target: DeviceAppearanceTarget
  private epoch = 0
  private appearance: DeviceAppearance | null | undefined
  private disposed = false

  constructor(initialTarget: DeviceAppearanceTarget) {
    this.target = { ...initialTarget }
    this.appearance = this.initialAppearance(initialTarget)
  }

  private initialAppearance(target: DeviceAppearanceTarget): DeviceAppearance | null | undefined {
    return target.deviceId && target.sessionId && target.running ? undefined : null
  }

  private matches(deviceId: string, sessionId: string, epoch: number): boolean {
    return (
      !this.disposed &&
      epoch === this.epoch &&
      deviceId === this.target.deviceId &&
      sessionId === this.target.sessionId
    )
  }

  current(): DeviceAppearance | null | undefined {
    return this.appearance
  }

  /** Re-activates the controller (safe across React StrictMode double-effects). */
  activate(): void {
    this.disposed = false
    this.epoch += 1
  }

  /** Marks the controller disposed and invalidates all pending async operations. */
  dispose(): void {
    this.disposed = true
    this.epoch += 1
  }

  /**
   * Synchronizes the active device/session/running target. Any change invalidates older queries
   * and rollbacks and resets local appearance state for the new target.
   */
  syncTarget(next: DeviceAppearanceTarget): boolean {
    if (
      next.deviceId === this.target.deviceId &&
      next.sessionId === this.target.sessionId &&
      next.running === this.target.running
    ) {
      return false
    }
    this.target = { ...next }
    this.epoch += 1
    this.appearance = this.initialAppearance(next)
    return true
  }

  /**
   * Handles dropdown open/close transitions.
   * Closing invalidates in-flight queries; opening starts a fresh epoch and returns a query token
   * when the device is running and queryable.
   */
  onMenuOpenChange(open: boolean): { changed: boolean; token: DeviceAppearanceQueryToken | null } {
    if (this.disposed) return { changed: false, token: null }
    this.epoch += 1
    if (!open) return { changed: false, token: null }
    if (!this.target.deviceId || !this.target.sessionId || !this.target.running) {
      const changed = this.appearance !== null
      this.appearance = null
      return { changed, token: null }
    }
    const changed = this.appearance !== undefined
    this.appearance = undefined
    return {
      changed,
      token: {
        deviceId: this.target.deviceId,
        sessionId: this.target.sessionId,
        epoch: this.epoch,
      },
    }
  }

  resolveQuery(token: DeviceAppearanceQueryToken, appearance: DeviceAppearance | null): boolean {
    if (!this.matches(token.deviceId, token.sessionId, token.epoch)) return false
    this.appearance = appearance
    return true
  }

  rejectQuery(token: DeviceAppearanceQueryToken): boolean {
    if (!this.matches(token.deviceId, token.sessionId, token.epoch)) return false
    this.appearance = null
    return true
  }

  beginSet(next: DeviceAppearance): DeviceAppearanceUpdateToken | null {
    if (
      this.disposed ||
      !this.target.deviceId ||
      !this.target.sessionId ||
      !this.target.running ||
      !this.appearance
    ) {
      return null
    }
    const previous = this.appearance
    this.epoch += 1
    this.appearance = next
    return {
      deviceId: this.target.deviceId,
      sessionId: this.target.sessionId,
      epoch: this.epoch,
      previous,
    }
  }

  rollbackSet(token: DeviceAppearanceUpdateToken): boolean {
    if (!this.matches(token.deviceId, token.sessionId, token.epoch)) return false
    this.appearance = token.previous
    return true
  }
}

// ---------------------------------------------------------------------------
// #7188 & #7189: Web 1fps screenshot fallback ordering & state controller
// ---------------------------------------------------------------------------

export interface StillRequestToken {
  readonly deviceId: string
  readonly sessionId: string
  readonly generation: number
  readonly seq: number
}

export interface StillDrawOutcome {
  readonly accepted: boolean
  readonly snapshot: DeviceStreamSnapshot
  /** True when a newer in-flight frame recovered the screen after polling had paused on error. */
  readonly resumePolling: boolean
}

export interface StillFailureOutcome {
  readonly accepted: boolean
  readonly snapshot: DeviceStreamSnapshot
  readonly stopPolling: boolean
}

export interface StillScreenOptions {
  deviceId: string
  sessionId: string
  initialDrawn?: boolean
  errorThreshold?: number
}

/**
 * Coordinates 1fps screenshot fallback polling:
 * - Guards fetch and async decode with monotonic `requestSeq` and `lastDrawnSeq` plus device/session
 *   generation so an older slow screenshot can never overwrite a newer drawn frame (#7188).
 * - Tracks waiting, ready-drawn, and consecutive-error states explicitly so repeated generic
 *   failures surface an error with retry instead of sticking on "Waiting for screen...", and clears
 *   the error once a newer frame draws (#7189).
 */
export class StillScreenController {
  private deviceId: string
  private sessionId: string
  private readonly errorThreshold: number
  private generation = 1
  private requestSeq = 0
  private lastDrawnSeq = 0
  private lastErrorSeq = 0
  private consecutiveErrors = 0
  private lastFailureMessage: string | null = null
  private terminalError = false
  private pollingStopped = false
  private state: 'starting' | 'ready' | 'error' = 'starting'
  private error: string | null = null
  private drawn: boolean
  private disposed = false

  constructor(options: StillScreenOptions) {
    this.deviceId = options.deviceId
    this.sessionId = options.sessionId
    this.drawn = options.initialDrawn ?? false
    this.errorThreshold = Math.max(1, options.errorThreshold ?? STILL_ERROR_THRESHOLD)
  }

  snapshot(): DeviceStreamSnapshot {
    return {
      state: this.state,
      error: this.error,
      drawn: this.drawn,
      mode: 'screenshot',
    }
  }

  private isCurrent(token: StillRequestToken): boolean {
    return (
      !this.disposed &&
      token.generation === this.generation &&
      token.deviceId === this.deviceId &&
      token.sessionId === this.sessionId
    )
  }

  /** Issues a monotonically increasing sequence token for a new screenshot request. */
  beginRequest(): StillRequestToken | null {
    if (this.disposed) return null
    const seq = ++this.requestSeq
    return {
      deviceId: this.deviceId,
      sessionId: this.sessionId,
      generation: this.generation,
      seq,
    }
  }

  /**
   * Checks whether `token` is still current and newer than the last drawn frame.
   * Call both before decoding (to skip stale payloads) and after decoding before drawing
   * (always closing any decoded bitmap in a `finally` block).
   */
  canApplyFrame(token: StillRequestToken): boolean {
    return this.isCurrent(token) && token.seq > this.lastDrawnSeq
  }

  /** Records that `token`'s frame was drawn to the canvas, clearing any prior failure state. */
  commitDrawn(token: StillRequestToken): StillDrawOutcome {
    if (!this.canApplyFrame(token)) {
      return { accepted: false, snapshot: this.snapshot(), resumePolling: false }
    }
    const resumePolling = this.pollingStopped
    this.lastDrawnSeq = token.seq
    this.consecutiveErrors = 0
    this.lastFailureMessage = null
    this.terminalError = false
    this.pollingStopped = false
    this.error = null
    this.drawn = true
    this.state = 'ready'
    return { accepted: true, snapshot: this.snapshot(), resumePolling }
  }

  /**
   * Records a screenshot fetch or decode failure.
   * Failures older than the last drawn frame are ignored; terminal errors (such as `forbidden`)
   * fail immediately, while generic failures enter the error state after `errorThreshold`
   * consecutive failures.
   */
  recordFailure(
    token: StillRequestToken,
    message: string,
    options?: { terminal?: boolean },
  ): StillFailureOutcome {
    if (!this.isCurrent(token) || token.seq <= this.lastDrawnSeq) {
      return { accepted: false, snapshot: this.snapshot(), stopPolling: false }
    }
    const terminal = options?.terminal === true
    if (this.terminalError && !terminal) {
      return { accepted: false, snapshot: this.snapshot(), stopPolling: false }
    }
    if (terminal) {
      this.terminalError = true
      this.lastErrorSeq = Math.max(this.lastErrorSeq, token.seq)
      this.lastFailureMessage = message
      this.error = message
      this.state = 'error'
      this.pollingStopped = true
      return { accepted: true, snapshot: this.snapshot(), stopPolling: true }
    }
    this.consecutiveErrors += 1
    if (token.seq >= this.lastErrorSeq) {
      this.lastErrorSeq = token.seq
      this.lastFailureMessage = message
    }
    if (this.consecutiveErrors >= this.errorThreshold) {
      this.error = this.lastFailureMessage ?? message
      this.state = 'error'
      this.pollingStopped = true
      return { accepted: true, snapshot: this.snapshot(), stopPolling: true }
    }
    return { accepted: true, snapshot: this.snapshot(), stopPolling: false }
  }

  /** Resets polling state for an explicit retry, invalidating earlier in-flight requests. */
  retry(options?: { keepDrawn?: boolean }): DeviceStreamSnapshot {
    this.generation += 1
    this.requestSeq = 0
    this.lastDrawnSeq = 0
    this.lastErrorSeq = 0
    this.consecutiveErrors = 0
    this.lastFailureMessage = null
    this.terminalError = false
    this.pollingStopped = false
    this.state = 'starting'
    this.error = null
    if (options?.keepDrawn === false) this.drawn = false
    return this.snapshot()
  }

  /** Switches to a different device or session, invalidating all prior in-flight requests. */
  resetTarget(deviceId: string, sessionId: string): DeviceStreamSnapshot {
    this.deviceId = deviceId
    this.sessionId = sessionId
    return this.retry({ keepDrawn: false })
  }

  /** Disposes this controller so late responses or decodes are discarded. */
  dispose(): void {
    this.disposed = true
    this.generation += 1
  }
}
