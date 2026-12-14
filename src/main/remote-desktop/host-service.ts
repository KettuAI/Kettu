// Host-side security gate, single-controller mutex, Computer Use coordinator, and dual-path
// transport (RPC + raw binary Data Lane) for Kettu Remote Desktop (`sh.kettu.remote-desktop`).

import { randomUUID } from 'node:crypto'
import type { ComputerHold } from '@shared/computer-use'
import { portError } from '@shared/hosts-text'
import { REMOTE_DESKTOP_PLUGIN_ID, type NativePluginRunState } from '@shared/native-plugins'
import type { PortChannel } from '@shared/port-channel'
import { PortRequestError, type PortError, type ToPort } from '@shared/port-rpc'
import type { MuxStream } from '@shared/remote/stream-mux'
import {
  encodeRemoteDesktopControlMessage,
  isRemoteDesktopCodec,
  isRemoteDesktopMode,
  isRemoteDesktopPermissionKind,
  isRemoteDesktopQuality,
  isRemoteDesktopLocalMethod,
  REMOTE_DESKTOP_CONTROL_CHANNEL,
  REMOTE_DESKTOP_MAX_IN_FLIGHT_FRAMES,
  REMOTE_DESKTOP_VIDEO_CHANNEL,
  RemoteDesktopControlDecoder,
  RemoteDesktopVideoStreamDecoder,
  sanitizeRemoteDesktopInputEvent,
  type RemoteDesktopCloseReason,
  type RemoteDesktopCodec,
  type RemoteDesktopControllerInfo,
  type RemoteDesktopDisplay,
  type RemoteDesktopEvent,
  type RemoteDesktopHostToPluginControl,
  type RemoteDesktopHostStatus,
  type RemoteDesktopIndicatorState,
  type RemoteDesktopMode,
  type RemoteDesktopOpenParams,
  type RemoteDesktopOpenResult,
  type RemoteDesktopQuality,
  type RemoteDesktopSettings,
  type RemoteDesktopVideoPacket,
} from '@shared/remote-desktop'
import type { DataLaneRouter, IncomingLaneRequest } from '../../remote-host/data-lane'
import type { NativePluginDriver, NativePluginLogger } from '../native-plugins/host'
import {
  LocalRemoteDesktopPluginBridge,
  type RemoteDesktopPluginBridge,
  type RemoteDesktopPluginState,
  type RemoteDesktopPluginViewerStreams,
} from './plugin-bridge'
import { lockHostScreen, type ScreenLocker } from './screen-lock'

/** Identity attached to every incoming local or remote Remote Desktop port / lane stream. */
export interface RemoteDesktopCaller {
  kind: 'local' | 'remote'
  deviceId: string
  deviceName: string
  via: 'direct' | 'relay' | 'local'
  /** Caller authorization role; isolated external Bot sessions are always rejected. */
  role?: 'owner' | 'bot'
}

export interface RemoteDesktopHostServiceDeps {
  /** False on headless Linux daemons; true on macOS/Windows desktop hosts. */
  supported: boolean
  platform?: NodeJS.Platform
  /** Reads the live `settings.remoteDesktop` slice. */
  getSettings(): RemoteDesktopSettings
  /** Resets `settings.remoteDesktop.enabled = false` when the plugin is uninstalled. */
  disableRemoteDesktopSetting?(): void
  /** Returns whether `sh.kettu.remote-desktop` is installed and its managed binary path. */
  getInstalledBinary(): {
    installed: boolean
    enabled: boolean
    binaryPath: string | null
    version?: string
  }
  /** Current Computer Use hold, if an agent turn is actively holding the desktop. */
  getComputerHold?: () => ComputerHold | null
  /** Pauses / takes over an active Computer Use session when a human remote controller acts. */
  pauseComputerUse?: (sessionId: string) => void | Promise<void>
  /** Notified whenever the top-of-screen indicator pill should show, update, or hide. */
  onIndicatorChange?: (indicator: RemoteDesktopIndicatorState | null) => void
  /** Injectable OS screen lock callback used when `autoLockOnDisconnect` is enabled. */
  lockScreen?: ScreenLocker
  /** Injectable plugin bridge (defaults to `LocalRemoteDesktopPluginBridge`). */
  bridge?: RemoteDesktopPluginBridge
  socketDir?: string
  log?: NativePluginLogger
}

/** Messages carried over a cross-process binary Data Lane bridge port (`remote-host` <-> `main`). */
export type RemoteDesktopLanePortMessage =
  | { type: 'lane.data'; data: Uint8Array }
  | { type: 'lane.end' }
  | { type: 'lane.close'; error?: PortError }
  | { type: 'lane.ack'; ok: true }
  | { type: 'lane.ack'; ok: false; error: PortError }

interface ClientPortEntry {
  readonly port: PortChannel
  readonly caller: RemoteDesktopCaller
  readonly viewerIds: Set<string>
}

interface ViewerRecord {
  readonly viewerId: string
  readonly caller: RemoteDesktopCaller
  readonly portEntry: ClientPortEntry | null
  readonly pluginStreams: RemoteDesktopPluginViewerStreams
  readonly videoDecoder: RemoteDesktopVideoStreamDecoder
  mode: RemoteDesktopMode
  quality: RemoteDesktopQuality
  codec: RemoteDesktopCodec
  displayIndex: number
  mapPrimaryModifier: boolean
  paused: boolean
  width: number
  height: number
  hardwareEncoder: boolean
  /** Optional raw binary Data Lane stream attached for zero-base64 `rd/video` delivery. */
  dataLaneVideo: DataLaneOutputSink | null
  /** Optional raw binary Data Lane stream attached for `rd/control` delivery. */
  dataLaneControl: DataLaneOutputSink | null
  /** Per-viewer sliding-window state for JSON/base64 RPC video frames (`maxInFlight = 2`). */
  inFlightSeqs: number[]
  pendingFrame: RemoteDesktopVideoPacket | null
  skippedSinceAck: boolean
  /** Latest `avcC` config packet cached for replay before recovery keyframes. */
  lastConfigPacket: RemoteDesktopVideoPacket | null
  /** True until the viewer acks a frame at or after `lastConfigPacket.seq`, or on keyframe request. */
  needsConfigReplay: boolean
  /** Avoids emitting a duplicate `config` when the previous RPC packet was already `config`. */
  lastDeliveredWasConfig: boolean
  /** Deferred `session.start` control frame flushed right after `remoteDesktop.open` responds. */
  pendingStart: RemoteDesktopHostToPluginControl | null
  closing: boolean
}

interface DataLaneOutputSink {
  write(data: Uint8Array): Promise<void>
  close(error?: PortError): void
}

const SILENT_LOG: NativePluginLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

function asRecord(params: unknown): Record<string, unknown> {
  if (params === undefined || params === null) return {}
  if (typeof params !== 'object' || Array.isArray(params)) {
    throw new PortRequestError({ code: 'invalid_params', message: 'params must be an object' })
  }
  return params as Record<string, unknown>
}

function requireViewerId(record: Record<string, unknown>): string {
  const id = record.viewerId
  if (typeof id !== 'string' || id.trim().length === 0 || id.length > 128) {
    throw new PortRequestError({
      code: 'invalid_params',
      message: 'viewerId must be a non-empty string',
    })
  }
  return id
}

function toPortError(error: unknown): PortError {
  if (error instanceof PortRequestError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.data !== undefined ? { data: error.data } : {}),
    }
  }
  return {
    code: 'internal',
    message: error instanceof Error && error.message ? error.message : String(error),
  }
}

export class RemoteDesktopHostService {
  private readonly platform: NodeJS.Platform
  private readonly log: NativePluginLogger
  private readonly bridge: RemoteDesktopPluginBridge
  private readonly ownsBridge: boolean
  private readonly lockScreen: ScreenLocker

  private readonly ports = new Set<ClientPortEntry>()
  private readonly viewers = new Map<string, ViewerRecord>()
  private readonly runStateListeners = new Set<(state: NativePluginRunState) => void>()

  private activeControllerId: string | null = null
  private pluginState: RemoteDesktopPluginState
  private hasProbedState: boolean
  private initialProbeInFlight: Promise<boolean> | null = null
  private probeEpoch = 0
  private lastIndicatorJson: string | null = null
  private unsubBridgeState: (() => void) | null = null
  private unsubBridgeRunState: (() => void) | null = null
  private disposed = false

  constructor(private readonly deps: RemoteDesktopHostServiceDeps) {
    this.platform = deps.platform ?? process.platform
    this.log = deps.log ?? SILENT_LOG
    this.lockScreen = deps.lockScreen ?? (() => lockHostScreen(this.platform))

    if (deps.bridge) {
      this.bridge = deps.bridge
      this.ownsBridge = false
    } else {
      this.bridge = new LocalRemoteDesktopPluginBridge({
        platform: this.platform,
        socketDir: deps.socketDir,
        log: this.log,
      })
      this.ownsBridge = true
    }

    this.pluginState = this.bridge.state
    this.hasProbedState = this.pluginState.version !== null
    this.unsubBridgeState = this.bridge.onStateChange((state) => {
      this.pluginState = state
      if (state.version !== null) {
        this.hasProbedState = true
      }
      this.broadcastStatus()
    })
    this.unsubBridgeRunState = this.bridge.onRunStateChange((runState) => {
      for (const listener of this.runStateListeners) listener(runState)
      if (runState.state === 'failed' || runState.state === 'off') {
        if (this.viewers.size > 0) {
          void this.disconnectAll('plugin_stopped')
        }
      }
      this.broadcastStatus()
    })
  }

  /** Creates the `NativePluginDriver` registered with `ClientNativePluginHost`. */
  createNativePluginDriver(): NativePluginDriver {
    return {
      id: REMOTE_DESKTOP_PLUGIN_ID,
      getRunState: () => {
        if (this.viewers.size > 0 && this.bridge.runState.state === 'running') {
          return { state: 'running' }
        }
        return this.bridge.runState
      },
      onRunStateChange: (listener) => {
        this.runStateListeners.add(listener)
        return () => {
          this.runStateListeners.delete(listener)
        }
      },
      sync: async ({ installed, enabled, binaryPath }) => {
        if (!installed || !enabled) {
          this.probeEpoch++
          this.initialProbeInFlight = null
          await this.disconnectAll('plugin_stopped')
          await this.bridge.stop()
          this.hasProbedState = this.bridge.state.version !== null
        } else {
          await this.ensureInitialStatusProbed(binaryPath)
        }
        this.broadcastStatus()
      },
      restart: async ({ installed, enabled, binaryPath }) => {
        this.probeEpoch++
        this.initialProbeInFlight = null
        await this.disconnectAll('plugin_stopped')
        await this.bridge.stop()
        this.hasProbedState = this.bridge.state.version !== null
        if (installed && enabled && binaryPath && this.deps.getSettings().enabled) {
          await this.ensurePluginStarted(binaryPath, this.deps.getInstalledBinary().version)
        }
        this.broadcastStatus()
      },
      stop: async () => {
        this.probeEpoch++
        this.initialProbeInFlight = null
        await this.disconnectAll('plugin_stopped')
        await this.bridge.stop()
        this.hasProbedState = this.bridge.state.version !== null
      },
      onUninstall: async () => {
        this.probeEpoch++
        this.initialProbeInFlight = null
        await this.disconnectAll('plugin_stopped')
        await this.bridge.stop()
        this.hasProbedState = this.bridge.state.version !== null
        this.deps.disableRemoteDesktopSetting?.()
        this.broadcastStatus()
      },
    }
  }

  /** Returns the current host status snapshot (safe to expose to local UI and paired owner devices). */
  getStatus(): RemoteDesktopHostStatus {
    const settings = this.deps.getSettings()
    const plugin = this.deps.getInstalledBinary()
    const installed = this.deps.supported && plugin.installed && Boolean(plugin.binaryPath)
    const permissions = this.effectivePermissions()
    const permissionsReady =
      this.platform === 'darwin' ? permissions.screenRecording && permissions.accessibility : true
    const activeController = this.activeControllerInfo()
    const hold = this.deps.getComputerHold?.() ?? null
    const agentOperator =
      hold && hold.control === 'agent'
        ? { sessionId: hold.sessionId, agentName: hold.agentName || 'Agent' }
        : null

    return {
      supported: this.deps.supported,
      installed,
      enabled: this.deps.supported && installed && plugin.enabled && settings.enabled,
      permissions,
      permissionsReady: installed ? permissionsReady : false,
      hardwareEncoder: this.pluginState.hardwareEncoder,
      displays: structuredClone(this.pluginState.displays),
      activeController,
      viewerCount: this.viewers.size,
      agentOperator,
    }
  }

  /** Current top-of-screen indicator state, or null when no remote desktop viewer is connected. */
  getIndicatorState(): RemoteDesktopIndicatorState | null {
    if (this.viewers.size === 0) return null
    const controller = this.activeControllerInfo()
    if (controller) {
      return {
        mode: 'control',
        deviceName: controller.deviceName,
        viewerCount: this.viewers.size,
      }
    }
    const first = this.viewers.values().next().value
    if (!first) return null
    return {
      mode: 'view',
      deviceName: first.caller.deviceName,
      viewerCount: this.viewers.size,
    }
  }

  /** Notified by main when `settings.remoteDesktop` changes. */
  onSettingsChanged(next: RemoteDesktopSettings): void {
    if (!next.enabled && this.viewers.size > 0) {
      void this.disconnectAll('disabled')
    }
    for (const viewer of this.viewers.values()) {
      if (viewer.mapPrimaryModifier !== next.smartModifierMap) {
        viewer.mapPrimaryModifier = next.smartModifierMap
        void viewer.pluginStreams
          .sendControl({
            type: 'session.setModifierMap',
            mapPrimaryModifier: next.smartModifierMap,
          })
          .catch(() => {})
      }
    }
    this.broadcastStatus()
    if (next.enabled && !this.hasProbedState) {
      void this.ensureInitialStatusProbed().then((changed) => {
        if (changed) this.broadcastStatus()
      })
    }
  }

  /** Notified by main when Computer Use hold changes. */
  onComputerHoldChanged(): void {
    this.broadcastStatus()
  }

  /** Connects a local desktop renderer window port (raw `Uint8Array` frames, full local access). */
  connectLocalPort(port: PortChannel): void {
    this.attachPort(port, {
      kind: 'local',
      deviceId: 'local',
      deviceName: 'This computer',
      via: 'local',
      role: 'owner',
    })
  }

  /** Connects a paired remote device port (forwarded from `remote-host` utility process). */
  connectRemotePort(caller: Omit<RemoteDesktopCaller, 'kind'>, port: PortChannel): void {
    this.attachPort(port, {
      ...caller,
      kind: 'remote',
    })
  }

  /**
   * Registers `sh.kettu.remote-desktop` channels (`rd/control` and `rd/video`) directly on a
   * `DataLaneRouter` so Data Lane clients stream raw 24-byte-header video packets with zero base64.
   */
  registerDataLane(router: DataLaneRouter): () => void {
    const offControl = router.registerPlugin(
      REMOTE_DESKTOP_PLUGIN_ID,
      REMOTE_DESKTOP_CONTROL_CHANNEL,
      (req) => this.handleIncomingLaneRequest(req, REMOTE_DESKTOP_CONTROL_CHANNEL),
    )
    const offVideo = router.registerPlugin(
      REMOTE_DESKTOP_PLUGIN_ID,
      REMOTE_DESKTOP_VIDEO_CHANNEL,
      (req) => this.handleIncomingLaneRequest(req, REMOTE_DESKTOP_VIDEO_CHANNEL),
    )
    return () => {
      offControl()
      offVideo()
    }
  }

  /**
   * Accepts a cross-process binary Data Lane bridge port from `remote-host` (raw `Uint8Array`,
   * zero base64). Answers `{ type: 'lane.ack', ok: true }` or `{ type: 'lane.ack', ok: false, error }`.
   */
  connectDataLanePort(
    caller: Omit<RemoteDesktopCaller, 'kind'>,
    channel: string,
    meta: Record<string, unknown> | undefined,
    port: PortChannel<RemoteDesktopLanePortMessage>,
  ): void {
    if (channel !== REMOTE_DESKTOP_CONTROL_CHANNEL && channel !== REMOTE_DESKTOP_VIDEO_CHANNEL) {
      port.send({
        type: 'lane.ack',
        ok: false,
        error: {
          code: 'invalid_params',
          message: `Unsupported remote desktop lane channel: ${channel}`,
        },
      })
      port.close()
      return
    }

    const fullCaller: RemoteDesktopCaller = { ...caller, kind: 'remote' }
    const dataListeners = new Set<(chunk: Uint8Array) => void>()
    const closeListeners = new Set<() => void>()
    let closed = false

    const sink: DataLaneOutputSink = {
      write: async (data) => {
        if (closed) return
        port.send({ type: 'lane.data', data })
      },
      close: (error) => {
        if (closed) return
        closed = true
        port.send({ type: 'lane.close', ...(error ? { error } : {}) })
        port.close()
      },
    }

    port.onMessage((raw) => {
      if (closed || !raw || typeof raw !== 'object') return
      const msg = raw as RemoteDesktopLanePortMessage
      if (msg.type === 'lane.data' && msg.data instanceof Uint8Array) {
        for (const listener of [...dataListeners]) listener(msg.data)
      } else if (msg.type === 'lane.end' || msg.type === 'lane.close') {
        closed = true
        for (const listener of [...closeListeners]) listener()
      }
    })
    port.onClose(() => {
      if (closed) return
      closed = true
      for (const listener of [...closeListeners]) listener()
    })

    void this.attachDataLane(
      fullCaller,
      channel,
      meta,
      sink,
      (listener) => {
        dataListeners.add(listener)
      },
      (listener) => {
        closeListeners.add(listener)
      },
    ).then(
      () => {
        if (!closed) port.send({ type: 'lane.ack', ok: true })
      },
      (error) => {
        const portErr = toPortError(error)
        if (!closed) {
          port.send({ type: 'lane.ack', ok: false, error: portErr })
          port.close()
        }
      },
    )
  }

  /**
   * Demotes the active controller to read-only `'view'` mode (triggered by the host top-of-screen
   * indicator pill's "Read-only" button).
   */
  async demoteActiveControllerToReadOnly(): Promise<void> {
    if (!this.activeControllerId) return
    const controller = this.viewers.get(this.activeControllerId)
    this.activeControllerId = null
    if (controller) {
      controller.mode = 'view'
      await controller.pluginStreams
        .sendControl({ type: 'session.setMode', mode: 'view' })
        .catch(() => {})
      this.emitToViewer(controller, {
        type: 'remoteDesktop.modeChanged',
        viewerId: controller.viewerId,
        mode: 'view',
        activeController: null,
      })
    }
    this.syncIndicator()
    this.broadcastStatus()
  }

  /** Immediately disconnects all active remote desktop viewers and stops capture. */
  async disconnectAll(reason: RemoteDesktopCloseReason = 'host_disconnected'): Promise<void> {
    const active = [...this.viewers.values()]
    const hadRemoteController = active.some((v) => v.mode === 'control' && v.caller.via !== 'local')
    this.activeControllerId = null
    this.viewers.clear()

    for (const viewer of active) {
      viewer.closing = true
      this.emitToViewer(viewer, {
        type: 'remoteDesktop.closed',
        viewerId: viewer.viewerId,
        reason,
      })
      viewer.portEntry?.viewerIds.delete(viewer.viewerId)
      viewer.dataLaneVideo?.close({ code: 'unavailable', message: `Closed: ${reason}` })
      viewer.dataLaneControl?.close({ code: 'unavailable', message: `Closed: ${reason}` })
      await viewer.pluginStreams.close().catch(() => {})
    }

    await this.bridge.disconnectAll().catch(() => {})
    this.syncIndicator()
    this.broadcastStatus()

    if (hadRemoteController && this.deps.getSettings().autoLockOnDisconnect) {
      await Promise.resolve(this.lockScreen()).catch(() => {})
    }
  }

  /** Disposes all active viewers and stops the underlying helper process. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.probeEpoch++
    this.initialProbeInFlight = null
    await this.disconnectAll('plugin_stopped')
    this.unsubBridgeState?.()
    this.unsubBridgeRunState?.()
    if (this.ownsBridge && this.bridge instanceof LocalRemoteDesktopPluginBridge) {
      await this.bridge.dispose()
    } else {
      await this.bridge.stop()
    }
    for (const entry of [...this.ports]) {
      this.ports.delete(entry)
      entry.port.close()
    }
  }

  /** Executes a single RPC call directly (also convenient for unit testing). */
  async handleRequest(
    caller: RemoteDesktopCaller,
    method: string,
    params: unknown,
    portEntry: ClientPortEntry | null = null,
  ): Promise<unknown> {
    this.assertAuthorizedCaller(caller)

    if (caller.kind === 'remote' && isRemoteDesktopLocalMethod(method)) {
      throw new PortRequestError({
        code: 'forbidden',
        message: `Method "${method}" is only allowed locally on the host computer`,
      })
    }

    switch (method) {
      case 'remoteDesktop.status': {
        const changed = await this.ensureInitialStatusProbed()
        if (changed) this.broadcastStatus()
        return this.getStatus()
      }

      case 'remoteDesktop.probePermissions':
        return this.handleProbePermissions()

      case 'remoteDesktop.requestPermission': {
        const record = asRecord(params)
        if (!isRemoteDesktopPermissionKind(record.permission)) {
          throw new PortRequestError({
            code: 'invalid_params',
            message: '"permission" must be "screenRecording" or "accessibility"',
          })
        }
        return this.handleRequestPermission(record.permission)
      }

      case 'remoteDesktop.disconnectAll':
        await this.disconnectAll('host_disconnected')
        return { ok: true }

      case 'remoteDesktop.open':
        return this.handleOpen(caller, asRecord(params) as RemoteDesktopOpenParams, portEntry)

      case 'remoteDesktop.close': {
        const viewerId = requireViewerId(asRecord(params))
        const viewer = this.requireOwnedViewer(caller, viewerId)
        await this.closeViewer(viewer, 'host_disconnected', false)
        return { ok: true }
      }

      case 'remoteDesktop.takeOver': {
        const viewerId = requireViewerId(asRecord(params))
        const viewer = this.requireOwnedViewer(caller, viewerId)
        return this.promoteToController(viewer)
      }

      case 'remoteDesktop.setMode': {
        const record = asRecord(params)
        const viewerId = requireViewerId(record)
        if (!isRemoteDesktopMode(record.mode)) {
          throw new PortRequestError({
            code: 'invalid_params',
            message: '"mode" must be "control" or "view"',
          })
        }
        const viewer = this.requireOwnedViewer(caller, viewerId)
        return this.handleSetMode(viewer, record.mode)
      }

      case 'remoteDesktop.selectDisplay': {
        const record = asRecord(params)
        const viewerId = requireViewerId(record)
        const displayIndex = record.displayIndex
        if (
          typeof displayIndex !== 'number' ||
          !Number.isInteger(displayIndex) ||
          displayIndex < 0
        ) {
          throw new PortRequestError({
            code: 'invalid_params',
            message: '"displayIndex" must be a non-negative integer',
          })
        }
        const viewer = this.requireOwnedViewer(caller, viewerId)
        return this.handleSelectDisplay(viewer, displayIndex)
      }

      case 'remoteDesktop.setQuality': {
        const record = asRecord(params)
        const viewerId = requireViewerId(record)
        if (!isRemoteDesktopQuality(record.quality)) {
          throw new PortRequestError({
            code: 'invalid_params',
            message: '"quality" must be "auto", "smooth", "crisp", or "native"',
          })
        }
        const viewer = this.requireOwnedViewer(caller, viewerId)
        viewer.quality = record.quality
        await viewer.pluginStreams.sendControl({
          type: 'session.setQuality',
          quality: record.quality,
        })
        return { quality: viewer.quality }
      }

      case 'remoteDesktop.pause': {
        const record = asRecord(params)
        const viewerId = requireViewerId(record)
        if (typeof record.paused !== 'boolean') {
          throw new PortRequestError({
            code: 'invalid_params',
            message: '"paused" must be a boolean',
          })
        }
        const viewer = this.requireOwnedViewer(caller, viewerId)
        viewer.paused = record.paused
        await viewer.pluginStreams.sendControl({
          type: 'video.pause',
          paused: record.paused,
        })
        return { paused: viewer.paused }
      }

      case 'remoteDesktop.requestKeyframe': {
        const record = asRecord(params)
        const viewerId = requireViewerId(record)
        const viewer = this.requireOwnedViewer(caller, viewerId)
        viewer.needsConfigReplay = true
        // Clear stale RPC backpressure so the recovery keyframe is never wedged behind lost frames.
        viewer.inFlightSeqs = []
        viewer.pendingFrame = null
        viewer.skippedSinceAck = false
        if (!viewer.dataLaneVideo && viewer.lastConfigPacket !== null) {
          this.deliverRpcVideoPacket(viewer, viewer.lastConfigPacket)
        }
        await viewer.pluginStreams.sendControl({ type: 'video.requestKeyframe' }).catch(() => {})
        return { ok: true }
      }

      case 'remoteDesktop.ack': {
        const record = asRecord(params)
        const viewerId = requireViewerId(record)
        const seq = record.seq
        if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) {
          throw new PortRequestError({
            code: 'invalid_params',
            message: '"seq" must be a non-negative integer',
          })
        }
        const decodeMs = record.decodeMs
        if (
          decodeMs !== undefined &&
          (typeof decodeMs !== 'number' || !Number.isFinite(decodeMs) || decodeMs < 0)
        ) {
          throw new PortRequestError({
            code: 'invalid_params',
            message: '"decodeMs" must be a non-negative finite number',
          })
        }
        const viewer = this.requireOwnedViewer(caller, viewerId)
        this.handleAck(viewer, seq, decodeMs)
        return { ok: true }
      }

      case 'remoteDesktop.input': {
        const record = asRecord(params)
        const viewerId = requireViewerId(record)
        const viewer = this.requireOwnedViewer(caller, viewerId)
        const sanitized = sanitizeRemoteDesktopInputEvent(record.event)
        if (!sanitized) {
          throw new PortRequestError({
            code: 'invalid_params',
            message: 'Invalid remote desktop input event',
          })
        }
        // Hard security invariant: read-only viewers can never inject input.
        if (viewer.mode !== 'control') {
          return { ok: true }
        }
        await this.pauseAgentComputerUseIfNeeded()
        await viewer.pluginStreams.sendControl({ type: 'input', event: sanitized })
        return { ok: true }
      }

      default:
        throw new PortRequestError({
          code: 'unknown_method',
          message: `Unknown remote desktop method "${method}"`,
        })
    }
  }

  private attachPort(port: PortChannel, caller: RemoteDesktopCaller): void {
    const entry: ClientPortEntry = { port, caller, viewerIds: new Set() }
    this.ports.add(entry)

    port.onMessage((raw) => {
      if (!raw || typeof raw !== 'object') return
      const msg = raw as Partial<ToPort>
      if (msg.type !== 'request' || typeof msg.id !== 'number' || typeof msg.method !== 'string') {
        return
      }
      const { id, method, params } = msg
      void this.handleRequest(caller, method, params, entry).then(
        (result) => {
          const openedViewer =
            method === 'remoteDesktop.open' &&
            result &&
            typeof result === 'object' &&
            typeof (result as { viewerId?: unknown }).viewerId === 'string'
              ? this.viewers.get((result as { viewerId: string }).viewerId)
              : undefined
          if (this.ports.has(entry)) {
            port.send({ type: 'response', id, result })
            if (openedViewer) this.flushViewerStart(openedViewer)
          } else if (openedViewer) {
            void this.closeViewer(openedViewer, 'host_disconnected', false)
          }
        },
        (error) => {
          if (this.ports.has(entry)) {
            port.send({ type: 'error', id, error: toPortError(error) })
          }
        },
      )
    })

    port.onClose(() => {
      this.ports.delete(entry)
      for (const viewerId of [...entry.viewerIds]) {
        const viewer = this.viewers.get(viewerId)
        if (viewer) {
          void this.closeViewer(viewer, 'host_disconnected', false)
        }
      }
    })
  }

  private async handleIncomingLaneRequest(
    request: IncomingLaneRequest,
    channel: typeof REMOTE_DESKTOP_CONTROL_CHANNEL | typeof REMOTE_DESKTOP_VIDEO_CHANNEL,
  ): Promise<void> {
    if (request.viaMainRelay === true) {
      request.reject(portError('restricted', 'remoteDesktop.mainRelayRestricted'))
      return
    }
    const caller: RemoteDesktopCaller = {
      kind: 'remote',
      deviceId: request.device.id,
      deviceName: request.device.name,
      via: request.via,
      role: 'owner',
    }

    let acceptedStream: MuxStream | null = null
    const dataListeners = new Set<(chunk: Uint8Array) => void>()
    const closeListeners = new Set<() => void>()

    const sink: DataLaneOutputSink = {
      write: async (data) => {
        if (!acceptedStream || acceptedStream.closed) return
        await acceptedStream.write(data)
      },
      close: (error) => {
        if (!acceptedStream || acceptedStream.closed) return
        void acceptedStream.cancel(error).catch(() => {})
      },
    }

    try {
      await this.attachDataLane(
        caller,
        channel,
        request.meta,
        sink,
        (listener) => {
          dataListeners.add(listener)
        },
        (listener) => {
          closeListeners.add(listener)
        },
      )
      acceptedStream = request.accept({
        initWindow: channel === REMOTE_DESKTOP_VIDEO_CHANNEL ? 1_048_576 : 262_144,
      })
      acceptedStream.onData((chunk) => {
        acceptedStream?.consume(chunk.byteLength)
        for (const listener of [...dataListeners]) listener(chunk)
      })
      acceptedStream.onClose(() => {
        for (const listener of [...closeListeners]) listener()
      })
    } catch (error) {
      request.reject(toPortError(error))
    }
  }

  private async attachDataLane(
    caller: RemoteDesktopCaller,
    channel: typeof REMOTE_DESKTOP_CONTROL_CHANNEL | typeof REMOTE_DESKTOP_VIDEO_CHANNEL,
    meta: Record<string, unknown> | undefined,
    sink: DataLaneOutputSink,
    onData: (listener: (chunk: Uint8Array) => void) => void,
    onClose: (listener: () => void) => void,
  ): Promise<void> {
    this.assertAuthorizedCaller(caller)
    this.assertHostReadyForStreaming()

    const requestedViewerId =
      typeof meta?.viewerId === 'string' && meta.viewerId.trim() ? meta.viewerId.trim() : null

    if (channel === REMOTE_DESKTOP_VIDEO_CHANNEL) {
      if (!requestedViewerId) {
        throw new PortRequestError({
          code: 'invalid_params',
          message: 'rd/video stream requires meta.viewerId',
        })
      }
      const viewer = this.requireOwnedViewer(caller, requestedViewerId)
      viewer.dataLaneVideo?.close()
      viewer.dataLaneVideo = sink
      onClose(() => {
        if (viewer.dataLaneVideo === sink) {
          viewer.dataLaneVideo = null
        }
      })
      // Request a fresh config + keyframe immediately so the Data Lane client decodes cleanly.
      void viewer.pluginStreams.sendControl({ type: 'video.requestKeyframe' }).catch(() => {})
      return
    }

    // `rd/control`: attach to an existing viewer if owned, or open a fresh standalone viewer session.
    let viewer = requestedViewerId ? this.viewers.get(requestedViewerId) : undefined
    if (viewer) {
      if (viewer.caller.deviceId !== caller.deviceId) {
        throw new PortRequestError({
          code: 'forbidden',
          message: 'Viewer belongs to another device',
        })
      }
    } else {
      const openParams: RemoteDesktopOpenParams = {
        mode: isRemoteDesktopMode(meta?.mode) ? meta.mode : 'control',
        takeOver: meta?.takeOver === true,
        quality: isRemoteDesktopQuality(meta?.quality) ? meta.quality : undefined,
        codec: isRemoteDesktopCodec(meta?.codec) ? meta.codec : 'h264',
        displayIndex:
          typeof meta?.displayIndex === 'number' && Number.isInteger(meta.displayIndex)
            ? meta.displayIndex
            : 0,
      }
      const opened = await this.handleOpen(caller, openParams, null, requestedViewerId ?? undefined)
      viewer = this.viewers.get(opened.viewerId)
      if (!viewer) {
        throw new PortRequestError({ code: 'internal', message: 'Failed to create viewer' })
      }
    }

    viewer.dataLaneControl = sink
    const controlDecoder = new RemoteDesktopControlDecoder()
    const targetViewer = viewer

    onData((chunk) => {
      const decoded = controlDecoder.push(chunk)
      if (!decoded.ok) {
        this.log.warn(
          `Invalid rd/control packet from device ${caller.deviceId}: ${decoded.message}`,
        )
        return
      }
      for (const raw of decoded.messages) {
        if (!raw || typeof raw !== 'object') continue
        void this.handleDataLaneControlMessage(targetViewer, raw as Record<string, unknown>)
      }
    })

    onClose(() => {
      if (targetViewer.dataLaneControl === sink) {
        targetViewer.dataLaneControl = null
        // Standalone Data Lane viewers close when their control lane drops.
        if (targetViewer.portEntry === null && !targetViewer.closing) {
          void this.closeViewer(targetViewer, 'host_disconnected', false)
        }
      }
    })
  }

  private async handleDataLaneControlMessage(
    viewer: ViewerRecord,
    msg: Record<string, unknown>,
  ): Promise<void> {
    const type = msg.type
    if (typeof type !== 'string') return

    switch (type) {
      case 'input': {
        if (viewer.mode !== 'control') return
        const sanitized = sanitizeRemoteDesktopInputEvent(msg.event)
        if (!sanitized) return
        await this.pauseAgentComputerUseIfNeeded()
        await viewer.pluginStreams.sendControl({ type: 'input', event: sanitized }).catch(() => {})
        break
      }
      case 'video.ack': {
        if (typeof msg.seq === 'number' && Number.isInteger(msg.seq) && msg.seq >= 0) {
          const decodeMs = typeof msg.decodeMs === 'number' ? msg.decodeMs : undefined
          this.handleAck(viewer, msg.seq, decodeMs)
        }
        break
      }
      case 'video.pause': {
        if (typeof msg.paused === 'boolean') {
          viewer.paused = msg.paused
          await viewer.pluginStreams
            .sendControl({ type: 'video.pause', paused: msg.paused })
            .catch(() => {})
        }
        break
      }
      case 'video.requestKeyframe': {
        await viewer.pluginStreams.sendControl({ type: 'video.requestKeyframe' }).catch(() => {})
        break
      }
      case 'session.setQuality': {
        if (isRemoteDesktopQuality(msg.quality)) {
          viewer.quality = msg.quality
          await viewer.pluginStreams
            .sendControl({ type: 'session.setQuality', quality: msg.quality })
            .catch(() => {})
        }
        break
      }
      case 'session.selectDisplay': {
        if (
          typeof msg.displayIndex === 'number' &&
          Number.isInteger(msg.displayIndex) &&
          msg.displayIndex >= 0
        ) {
          await this.handleSelectDisplay(viewer, msg.displayIndex).catch(() => {})
        }
        break
      }
      case 'session.setMode': {
        if (isRemoteDesktopMode(msg.mode)) {
          await this.handleSetMode(viewer, msg.mode).catch(() => {})
        }
        break
      }
      case 'session.takeOver': {
        await this.promoteToController(viewer).catch(() => {})
        break
      }
    }
  }

  private async handleProbePermissions(): Promise<RemoteDesktopHostStatus> {
    if (!this.deps.supported) return this.getStatus()
    const plugin = this.deps.getInstalledBinary()
    if (!plugin.installed || !plugin.binaryPath) return this.getStatus()
    await this.ensurePluginStarted(plugin.binaryPath, plugin.version)
    this.pluginState = await this.bridge.probe()
    this.hasProbedState = true
    this.broadcastStatus()
    return this.getStatus()
  }

  private async handleRequestPermission(
    permission: 'screenRecording' | 'accessibility',
  ): Promise<RemoteDesktopHostStatus> {
    if (!this.deps.supported) {
      throw new PortRequestError({
        code: 'unsupported',
        message: 'Remote Desktop is not supported on this host',
      })
    }
    const plugin = this.deps.getInstalledBinary()
    if (!plugin.installed || !plugin.binaryPath) {
      throw new PortRequestError({
        code: 'unavailable',
        message: 'Install the Remote Desktop plugin first',
      })
    }
    await this.ensurePluginStarted(plugin.binaryPath, plugin.version)
    this.pluginState = await this.bridge.requestPermission(permission)
    this.hasProbedState = true
    this.broadcastStatus()
    return this.getStatus()
  }

  private async handleOpen(
    caller: RemoteDesktopCaller,
    params: RemoteDesktopOpenParams,
    portEntry: ClientPortEntry | null,
    forcedViewerId?: string,
  ): Promise<RemoteDesktopOpenResult> {
    const plugin = this.assertHostReadyForStreaming()
    const settings = this.deps.getSettings()

    const pluginState = await this.ensurePluginStarted(plugin.binaryPath!, plugin.version)
    this.pluginState = pluginState

    const perms = this.effectivePermissions()
    if (this.platform === 'darwin' && (!perms.screenRecording || !perms.accessibility)) {
      throw new PortRequestError({
        code: 'forbidden',
        message:
          'Remote Desktop permissions (Screen Recording and Accessibility) are not granted on this computer',
      })
    }

    const requestedMode: RemoteDesktopMode = isRemoteDesktopMode(params.mode)
      ? params.mode
      : 'control'
    const quality: RemoteDesktopQuality = isRemoteDesktopQuality(params.quality)
      ? params.quality
      : settings.defaultQuality
    const codec: RemoteDesktopCodec = isRemoteDesktopCodec(params.codec) ? params.codec : 'h264'
    const mapPrimaryModifier =
      typeof params.mapPrimaryModifier === 'boolean'
        ? params.mapPrimaryModifier
        : settings.smartModifierMap

    const displays = this.pluginState.displays
    const requestedDisplay =
      typeof params.displayIndex === 'number' &&
      Number.isInteger(params.displayIndex) &&
      params.displayIndex >= 0
        ? params.displayIndex
        : 0
    const activeDisplay = displays.find((d) => d.index === requestedDisplay) ??
      displays.find((d) => d.primary) ??
      displays[0] ?? {
        id: 0,
        index: 0,
        name: 'Primary Display',
        width: 1920,
        height: 1080,
        scaleFactor: 1,
        primary: true,
      }

    const viewerId = forcedViewerId ?? `rd_${randomUUID().replaceAll('-', '').slice(0, 16)}`
    if (this.viewers.has(viewerId)) {
      throw new PortRequestError({ code: 'conflict', message: `Viewer ${viewerId} already exists` })
    }

    const pluginStreams = await this.bridge.openViewerStreams({
      viewerId,
      peerDeviceId: caller.deviceId,
      peerDeviceName: caller.deviceName,
      via: caller.via,
    })

    // Enforce Single-Controller Mutex atomically.
    let grantedMode: RemoteDesktopMode = 'view'
    let demotedPrevious: ViewerRecord | null = null
    if (requestedMode === 'control') {
      if (this.activeControllerId === null) {
        grantedMode = 'control'
        this.activeControllerId = viewerId
      } else if (params.takeOver === true) {
        demotedPrevious = this.viewers.get(this.activeControllerId) ?? null
        grantedMode = 'control'
        this.activeControllerId = viewerId
      } else {
        grantedMode = 'view'
      }
    }

    const viewer: ViewerRecord = {
      viewerId,
      caller,
      portEntry,
      pluginStreams,
      videoDecoder: new RemoteDesktopVideoStreamDecoder(),
      mode: grantedMode,
      quality,
      codec,
      displayIndex: activeDisplay.index,
      mapPrimaryModifier,
      paused: false,
      width: activeDisplay.width,
      height: activeDisplay.height,
      hardwareEncoder: this.pluginState.hardwareEncoder,
      dataLaneVideo: null,
      dataLaneControl: null,
      inFlightSeqs: [],
      pendingFrame: null,
      skippedSinceAck: false,
      lastConfigPacket: null,
      needsConfigReplay: true,
      lastDeliveredWasConfig: false,
      pendingStart: null,
      closing: false,
    }

    this.viewers.set(viewerId, viewer)
    portEntry?.viewerIds.add(viewerId)

    if (demotedPrevious) {
      demotedPrevious.mode = 'view'
      await demotedPrevious.pluginStreams
        .sendControl({ type: 'session.setMode', mode: 'view' })
        .catch(() => {})
      this.emitToViewer(demotedPrevious, {
        type: 'remoteDesktop.modeChanged',
        viewerId: demotedPrevious.viewerId,
        mode: 'view',
        activeController: this.activeControllerInfo(),
      })
    }

    if (grantedMode === 'control') {
      await this.pauseAgentComputerUseIfNeeded()
    }

    this.wirePluginStreams(viewer)

    const startMsg: RemoteDesktopHostToPluginControl = {
      type: 'session.start',
      viewerId,
      mode: grantedMode,
      quality,
      codec,
      displayIndex: activeDisplay.index,
      mapPrimaryModifier,
    }
    // Defer `session.start` until after the `remoteDesktop.open` RPC response is dispatched so the
    // initial `H264_CONFIG` + `H264_KEY` packets do not race ahead of the open reply.
    viewer.pendingStart = startMsg
    if (portEntry === null) {
      queueMicrotask(() => {
        this.flushViewerStart(viewer)
      })
    }

    this.syncIndicator()
    this.broadcastStatus()

    return {
      viewerId,
      mode: grantedMode,
      displays: structuredClone(displays.length > 0 ? displays : [activeDisplay]),
      activeDisplayIndex: activeDisplay.index,
      codec,
      hardwareEncoder: viewer.hardwareEncoder,
      width: viewer.width,
      height: viewer.height,
      activeController: this.activeControllerInfo(),
    }
  }

  private async promoteToController(
    viewer: ViewerRecord,
  ): Promise<{ mode: 'control'; activeController: RemoteDesktopControllerInfo }> {
    const previousId = this.activeControllerId
    if (previousId !== viewer.viewerId) {
      const previous = previousId ? this.viewers.get(previousId) : undefined
      this.activeControllerId = viewer.viewerId
      viewer.mode = 'control'

      const nextController = this.activeControllerInfo()!
      if (previous) {
        previous.mode = 'view'
        await previous.pluginStreams
          .sendControl({ type: 'session.setMode', mode: 'view' })
          .catch(() => {})
        this.emitToViewer(previous, {
          type: 'remoteDesktop.modeChanged',
          viewerId: previous.viewerId,
          mode: 'view',
          activeController: nextController,
        })
      }

      await viewer.pluginStreams
        .sendControl({ type: 'session.setMode', mode: 'control' })
        .catch(() => {})
      this.emitToViewer(viewer, {
        type: 'remoteDesktop.modeChanged',
        viewerId: viewer.viewerId,
        mode: 'control',
        activeController: nextController,
      })

      await this.pauseAgentComputerUseIfNeeded()
      this.syncIndicator()
      this.broadcastStatus()
    }

    return {
      mode: 'control',
      activeController: this.activeControllerInfo()!,
    }
  }

  private async handleSetMode(
    viewer: ViewerRecord,
    mode: RemoteDesktopMode,
  ): Promise<{ mode: RemoteDesktopMode; activeController: RemoteDesktopControllerInfo | null }> {
    if (mode === 'view') {
      if (this.activeControllerId === viewer.viewerId) {
        this.activeControllerId = null
      }
      if (viewer.mode !== 'view') {
        viewer.mode = 'view'
        await viewer.pluginStreams
          .sendControl({ type: 'session.setMode', mode: 'view' })
          .catch(() => {})
        this.emitToViewer(viewer, {
          type: 'remoteDesktop.modeChanged',
          viewerId: viewer.viewerId,
          mode: 'view',
          activeController: this.activeControllerInfo(),
        })
        this.syncIndicator()
        this.broadcastStatus()
      }
      return { mode: 'view', activeController: this.activeControllerInfo() }
    }

    // Requesting `control` via `setMode` only succeeds when no other viewer holds control;
    // taking over from another controller requires explicit `remoteDesktop.takeOver`.
    if (this.activeControllerId === null || this.activeControllerId === viewer.viewerId) {
      return this.promoteToController(viewer)
    }

    return {
      mode: viewer.mode,
      activeController: this.activeControllerInfo(),
    }
  }

  private async handleSelectDisplay(
    viewer: ViewerRecord,
    displayIndex: number,
  ): Promise<{ activeDisplayIndex: number; display: RemoteDesktopDisplay }> {
    const displays = this.pluginState.displays
    const display = displays.find((d) => d.index === displayIndex) ?? {
      id: displayIndex,
      index: displayIndex,
      name: `Display ${displayIndex + 1}`,
      width: viewer.width,
      height: viewer.height,
      scaleFactor: 1,
      primary: displayIndex === 0,
    }
    viewer.displayIndex = display.index
    viewer.width = display.width
    viewer.height = display.height
    await viewer.pluginStreams.sendControl({
      type: 'session.selectDisplay',
      displayIndex: display.index,
    })
    return { activeDisplayIndex: display.index, display }
  }

  private handleAck(viewer: ViewerRecord, seq: number, decodeMs?: number): void {
    void viewer.pluginStreams
      .sendControl({
        type: 'video.ack',
        seq,
        ...(decodeMs !== undefined ? { decodeMs } : {}),
      })
      .catch(() => {})

    // Release acknowledged frames (cumulative up to `seq`).
    viewer.inFlightSeqs = viewer.inFlightSeqs.filter((s) => s > seq)
    if (viewer.lastConfigPacket !== null && seq >= viewer.lastConfigPacket.seq) {
      viewer.needsConfigReplay = false
    }

    if (
      viewer.pendingFrame !== null &&
      viewer.inFlightSeqs.length < REMOTE_DESKTOP_MAX_IN_FLIGHT_FRAMES
    ) {
      const next = viewer.pendingFrame
      viewer.pendingFrame = null
      const hadSkipped = viewer.skippedSinceAck
      viewer.skippedSinceAck = false

      this.deliverRpcVideoPacket(viewer, next)

      if (hadSkipped && next.kind !== 'key') {
        void viewer.pluginStreams.sendControl({ type: 'video.requestKeyframe' }).catch(() => {})
      }
    }
  }

  private wirePluginStreams(viewer: ViewerRecord): void {
    viewer.pluginStreams.onControl((msg) => {
      if (viewer.closing) return
      switch (msg.type) {
        case 'session.ready':
          viewer.displayIndex = msg.activeDisplayIndex
          viewer.codec = msg.codec
          viewer.hardwareEncoder = msg.hardware
          viewer.width = msg.width
          viewer.height = msg.height
          if (msg.displays.length > 0) {
            this.pluginState = {
              ...this.pluginState,
              displays: structuredClone(msg.displays),
              hardwareEncoder: msg.hardware,
            }
          }
          if (viewer.dataLaneControl) {
            void viewer.dataLaneControl
              .write(encodeRemoteDesktopControlMessage(msg))
              .catch(() => {})
          }
          break

        case 'displays.changed':
          viewer.displayIndex = msg.activeDisplayIndex
          this.pluginState = {
            ...this.pluginState,
            displays: structuredClone(msg.displays),
          }
          this.emitToViewer(viewer, {
            type: 'remoteDesktop.displays',
            viewerId: viewer.viewerId,
            displays: msg.displays,
            activeDisplayIndex: msg.activeDisplayIndex,
          })
          if (viewer.dataLaneControl) {
            void viewer.dataLaneControl
              .write(encodeRemoteDesktopControlMessage(msg))
              .catch(() => {})
          }
          break

        case 'cursor.state':
          this.emitToViewer(viewer, {
            type: 'remoteDesktop.cursor',
            viewerId: viewer.viewerId,
            x: msg.x,
            y: msg.y,
            visible: msg.visible,
            shape: msg.shape,
          })
          if (viewer.dataLaneControl) {
            void viewer.dataLaneControl
              .write(encodeRemoteDesktopControlMessage(msg))
              .catch(() => {})
          }
          break

        case 'notice':
          this.emitToViewer(viewer, {
            type: 'remoteDesktop.notice',
            viewerId: viewer.viewerId,
            code: msg.code,
            message: msg.message,
          })
          if (viewer.dataLaneControl) {
            void viewer.dataLaneControl
              .write(encodeRemoteDesktopControlMessage(msg))
              .catch(() => {})
          }
          break
      }
    })

    viewer.pluginStreams.onVideoBytes((chunk) => {
      if (viewer.closing) return
      // Fast path: raw 24-byte-header packets straight over Data Lane with zero base64!
      if (viewer.dataLaneVideo) {
        void viewer.dataLaneVideo.write(chunk).catch(() => {})
        return
      }

      const decoded = viewer.videoDecoder.push(chunk)
      if (!decoded.ok) {
        this.log.warn(
          `Invalid rd/video packet from plugin for ${viewer.viewerId}: ${decoded.message}`,
        )
        return
      }
      for (const packet of decoded.packets) {
        this.enqueueRpcVideoPacket(viewer, packet)
      }
    })

    viewer.pluginStreams.onClose(() => {
      if (!viewer.closing) {
        void this.closeViewer(viewer, 'plugin_stopped', true)
      }
    })
  }

  /**
   * Enforces per-viewer `maxInFlight = 2` sliding-window gating on the JSON/base64 RPC path:
   * - `config` (`avcC`) frames are ALWAYS delivered immediately without consuming window slots.
   * - When `inFlight >= 2`, intermediate `delta` frames are dropped and only the newest frame is
   *   retained for delivery on `remoteDesktop.ack`, flagging a keyframe request when skipped.
   */
  private enqueueRpcVideoPacket(viewer: ViewerRecord, packet: RemoteDesktopVideoPacket): void {
    if (packet.kind === 'config') {
      viewer.lastConfigPacket = packet
      viewer.needsConfigReplay = true
      this.deliverRpcVideoPacket(viewer, packet)
      return
    }
    if (viewer.inFlightSeqs.length < REMOTE_DESKTOP_MAX_IN_FLIGHT_FRAMES) {
      this.deliverRpcVideoPacket(viewer, packet)
      return
    }
    if (viewer.pendingFrame !== null) {
      // Replacing a previously queued frame means at least one frame was skipped.
      viewer.skippedSinceAck = true
    }
    if (packet.kind === 'key') {
      // A keyframe resets stream continuity cleanly.
      viewer.skippedSinceAck = false
    }
    viewer.pendingFrame = packet
  }

  private deliverRpcVideoPacket(viewer: ViewerRecord, packet: RemoteDesktopVideoPacket): void {
    if (packet.kind === 'config') {
      viewer.lastDeliveredWasConfig = true
      this.emitRpcVideoPacket(viewer, packet)
      return
    }
    if (
      packet.kind === 'key' &&
      viewer.needsConfigReplay &&
      viewer.lastConfigPacket !== null &&
      !viewer.lastDeliveredWasConfig &&
      packet.seq > viewer.lastConfigPacket.seq + 1
    ) {
      this.emitRpcVideoPacket(viewer, viewer.lastConfigPacket)
    }
    viewer.lastDeliveredWasConfig = false
    viewer.inFlightSeqs.push(packet.seq)
    this.emitRpcVideoPacket(viewer, packet)
  }

  private emitRpcVideoPacket(viewer: ViewerRecord, packet: RemoteDesktopVideoPacket): void {
    this.emitToViewer(viewer, {
      type: 'remoteDesktop.frame',
      viewerId: viewer.viewerId,
      kind: packet.kind,
      displayIndex: packet.displayIndex,
      seq: packet.seq,
      timestampUs: packet.timestampUs,
      width: packet.width,
      height: packet.height,
      cursorIncluded: packet.cursorIncluded,
      hardwareEncoded: packet.hardwareEncoded,
      data: packet.payload,
    })
  }

  private flushViewerStart(viewer: ViewerRecord): void {
    const startMsg = viewer.pendingStart
    if (!startMsg || viewer.closing || this.viewers.get(viewer.viewerId) !== viewer) return
    viewer.pendingStart = null
    void viewer.pluginStreams.sendControl(startMsg).catch(() => {
      if (!viewer.closing) {
        void this.closeViewer(viewer, 'plugin_stopped', true)
      }
    })
  }

  private async closeViewer(
    viewer: ViewerRecord,
    reason: RemoteDesktopCloseReason,
    emitClosedEvent: boolean,
  ): Promise<void> {
    if (viewer.closing) return
    viewer.closing = true

    const wasRemoteController =
      this.activeControllerId === viewer.viewerId && viewer.caller.via !== 'local'

    this.viewers.delete(viewer.viewerId)
    viewer.portEntry?.viewerIds.delete(viewer.viewerId)
    if (this.activeControllerId === viewer.viewerId) {
      this.activeControllerId = null
    }

    if (emitClosedEvent) {
      this.emitToViewer(viewer, {
        type: 'remoteDesktop.closed',
        viewerId: viewer.viewerId,
        reason,
      })
    }

    viewer.dataLaneVideo?.close()
    viewer.dataLaneControl?.close()
    await viewer.pluginStreams.close().catch(() => {})

    if (this.viewers.size === 0) {
      await this.bridge.disconnectAll().catch(() => {})
    }

    this.syncIndicator()
    this.broadcastStatus()

    if (
      wasRemoteController &&
      this.activeControllerId === null &&
      this.deps.getSettings().autoLockOnDisconnect
    ) {
      await Promise.resolve(this.lockScreen()).catch(() => {})
    }
  }

  private assertAuthorizedCaller(caller: RemoteDesktopCaller): void {
    if (caller.role === 'bot') {
      throw new PortRequestError({
        code: 'forbidden',
        message: 'External bot sessions may not access Remote Desktop',
      })
    }
  }

  private assertHostReadyForStreaming(): {
    installed: boolean
    enabled: boolean
    binaryPath: string | null
    version?: string
  } {
    if (!this.deps.supported) {
      throw new PortRequestError({
        code: 'unavailable',
        message: 'Remote Desktop is not supported on this host',
      })
    }
    const plugin = this.deps.getInstalledBinary()
    if (!plugin.installed || !plugin.binaryPath) {
      throw new PortRequestError({
        code: 'unavailable',
        message: 'Remote Desktop plugin is not installed on this computer',
      })
    }
    if (!plugin.enabled || !this.deps.getSettings().enabled) {
      throw new PortRequestError({
        code: 'forbidden',
        message: 'Remote Desktop is disabled on this computer; enable it locally first',
      })
    }
    return plugin
  }

  private requireOwnedViewer(caller: RemoteDesktopCaller, viewerId: string): ViewerRecord {
    const viewer = this.viewers.get(viewerId)
    if (!viewer) {
      throw new PortRequestError({
        code: 'not_found',
        message: `Remote Desktop viewer "${viewerId}" is not active`,
      })
    }
    if (caller.kind === 'remote' && viewer.caller.deviceId !== caller.deviceId) {
      throw new PortRequestError({
        code: 'forbidden',
        message: 'You may only control your own Remote Desktop viewer session',
      })
    }
    return viewer
  }

  private async ensureInitialStatusProbed(binaryPathOverride?: string | null): Promise<boolean> {
    if (this.disposed || !this.deps.supported || this.hasProbedState) return false
    const plugin = this.deps.getInstalledBinary()
    const binaryPath = binaryPathOverride ?? plugin.binaryPath
    if (!plugin.installed || !plugin.enabled || !binaryPath || !this.deps.getSettings().enabled) {
      return false
    }

    if (this.initialProbeInFlight) {
      return this.initialProbeInFlight
    }

    const epoch = this.probeEpoch
    const beforeJson = JSON.stringify(this.pluginState)
    const run = (async (): Promise<boolean> => {
      try {
        const startedState = await this.ensurePluginStarted(binaryPath, plugin.version)
        if (this.disposed || this.probeEpoch !== epoch) return false
        if (startedState.version === null) {
          const probedState = await this.bridge.probe()
          if (this.disposed || this.probeEpoch !== epoch) return false
          this.pluginState = probedState
        }
        this.hasProbedState = true
        return JSON.stringify(this.pluginState) !== beforeJson
      } catch (error) {
        this.log.warn(
          `Failed to probe initial Remote Desktop status: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
        return false
      } finally {
        if (this.probeEpoch === epoch) {
          this.initialProbeInFlight = null
        }
      }
    })()

    this.initialProbeInFlight = run
    return run
  }

  private async ensurePluginStarted(
    binaryPath: string,
    version?: string,
  ): Promise<RemoteDesktopPluginState> {
    const epoch = this.probeEpoch
    const state = await this.bridge.ensureStarted(binaryPath, version)
    if (!this.disposed && this.probeEpoch === epoch) {
      this.pluginState = state
      if (state.version !== null) {
        this.hasProbedState = true
      }
    }
    return state
  }

  private effectivePermissions(): { screenRecording: boolean; accessibility: boolean } {
    if (this.platform !== 'darwin') {
      return { screenRecording: true, accessibility: true }
    }
    return { ...this.pluginState.permissions }
  }

  private activeControllerInfo(): RemoteDesktopControllerInfo | null {
    if (!this.activeControllerId) return null
    const viewer = this.viewers.get(this.activeControllerId)
    if (!viewer) return null
    return {
      viewerId: viewer.viewerId,
      deviceId: viewer.caller.deviceId,
      deviceName: viewer.caller.deviceName,
      via: viewer.caller.via,
    }
  }

  private async pauseAgentComputerUseIfNeeded(): Promise<void> {
    const hold = this.deps.getComputerHold?.() ?? null
    if (!hold || hold.control !== 'agent') return
    try {
      await this.deps.pauseComputerUse?.(hold.sessionId)
    } catch (error) {
      this.log.warn(
        `Failed to pause Computer Use session ${hold.sessionId} for remote desktop controller: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  }

  private emitToViewer(viewer: ViewerRecord, event: RemoteDesktopEvent): void {
    if (viewer.portEntry && this.ports.has(viewer.portEntry)) {
      viewer.portEntry.port.send({ type: 'event', event })
    }
  }

  private broadcastStatus(): void {
    const event: RemoteDesktopEvent = {
      type: 'remoteDesktop.status',
      status: this.getStatus(),
    }
    for (const entry of this.ports) {
      entry.port.send({ type: 'event', event })
    }
  }

  private syncIndicator(): void {
    const indicator = this.getIndicatorState()
    const encoded = JSON.stringify(indicator)
    if (encoded === this.lastIndicatorJson) return
    this.lastIndicatorJson = encoded
    this.deps.onIndicatorChange?.(indicator)
  }
}
