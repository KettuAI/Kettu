// Host-side bridge to the Tier 3 `sh.kettu.remote-desktop` native plugin.
// Manages on-demand process startup (materializing `Kettu Remote Desktop.app` on macOS),
// binds a local 0600 Stream Bus socket via `PluginStreamBus.bindNativeSocket`, exchanges
// stdio JSON line control messages, and opens bidirectional `rd/control` + unidirectional
// `rd/video` streams per viewer.

import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import {
  NATIVE_PLUGIN_HANDSHAKE_TYPE,
  REMOTE_DESKTOP_PLUGIN_ID,
  type NativePluginHandshakeFrame,
  type NativePluginRunState,
} from '@shared/native-plugins'
import { PLUGIN_STREAM_BUS_PROTOCOL_VERSION } from '@shared/plugin-stream-bus'
import { PortRequestError, type PortError } from '@shared/port-rpc'
import type { LaneTarget } from '@shared/remote/data-lane'
import type { PairedDevice } from '@shared/remote/device'
import type { MuxStream } from '@shared/remote/stream-mux'
import {
  encodeRemoteDesktopControlMessage,
  isRemoteDesktopDisplay,
  REMOTE_DESKTOP_CONTROL_CHANNEL,
  REMOTE_DESKTOP_IPC_PROTOCOL_VERSION,
  REMOTE_DESKTOP_VIDEO_CHANNEL,
  RemoteDesktopControlDecoder,
  type RemoteDesktopDisplay,
  type RemoteDesktopHostToPluginControl,
  type RemoteDesktopPermissionKind,
  type RemoteDesktopPermissions,
  type RemoteDesktopPluginToHostControl,
} from '@shared/remote-desktop'
import {
  PluginStreamBus,
  type NativePluginSocketBinding,
} from '../../remote-host/plugin-stream-bus'
import { materializeRemoteDesktopHelperApp } from '../native-plugins/helper-app'
import {
  allocateNativePluginDataSocketPath,
  generateNativePluginSessionToken,
  parseNativeStdioFrame,
  sanitizedNativeEnv,
  spawnManagedNativeProcess,
  type ManagedNativeProcess,
  type NativePluginLogger,
  type NativeProcessSpawner,
} from '../native-plugins/host'

const READY_TIMEOUT_MS = 10_000
const STDIO_RPC_TIMEOUT_MS = 10_000
const SOCKET_CONNECT_TIMEOUT_MS = 5_000
const QUIT_WAIT_MS = 1_000
const CONTROL_INIT_WINDOW = 262_144
const VIDEO_INIT_WINDOW = 1_048_576
const MAX_LINE_BYTES = 1_048_576

/** Snapshot of capabilities, permissions, and monitors reported by the native plugin. */
export interface RemoteDesktopPluginState {
  version: string | null
  hardwareEncoder: boolean
  permissions: RemoteDesktopPermissions
  displays: RemoteDesktopDisplay[]
}

/** Active viewer streams (`rd/control` + `rd/video`) opened into the native plugin. */
export interface RemoteDesktopPluginViewerStreams {
  sendControl(message: RemoteDesktopHostToPluginControl): Promise<void>
  onControl(listener: (message: RemoteDesktopPluginToHostControl) => void): () => void
  /** Receives raw binary chunks from the plugin's `rd/video` stream (24-byte-header packets). */
  onVideoBytes(listener: (chunk: Uint8Array) => void): () => void
  onClose(listener: (error?: PortError) => void): () => void
  close(): Promise<void>
}

/** Minimal interface implemented by both the real local plugin bridge and unit-test mocks. */
export interface RemoteDesktopPluginBridge {
  readonly runState: NativePluginRunState
  readonly state: RemoteDesktopPluginState
  onStateChange(listener: (state: RemoteDesktopPluginState) => void): () => void
  onRunStateChange(listener: (runState: NativePluginRunState) => void): () => void
  /** `assertAllowed` throws when the program may not start; it is asked right before the start. */
  ensureStarted(
    binaryPath: string,
    version?: string,
    assertAllowed?: () => void,
  ): Promise<RemoteDesktopPluginState>
  probe(): Promise<RemoteDesktopPluginState>
  requestPermission(permission: RemoteDesktopPermissionKind): Promise<RemoteDesktopPluginState>
  openViewerStreams(params: {
    viewerId: string
    peerDeviceId: string
    peerDeviceName: string
    via: 'direct' | 'relay' | 'local'
  }): Promise<RemoteDesktopPluginViewerStreams>
  disconnectAll(): Promise<void>
  stop(): Promise<void>
}

export interface LocalRemoteDesktopPluginBridgeOptions {
  platform?: NodeJS.Platform
  socketDir?: string
  spawnProcess?: NativeProcessSpawner
  /** Optional external PluginStreamBus (defaults to an isolated local bus for this plugin). */
  streamBus?: PluginStreamBus
  /** Optional runtime permission check backed by `ClientNativePluginHost.hasPermission`. */
  hasPermission?: (permission: string) => boolean
  materializeHelperApp?: typeof materializeRemoteDesktopHelperApp
  readyTimeoutMs?: number
  rpcTimeoutMs?: number
  socketConnectTimeoutMs?: number
  quitWaitMs?: number
  log?: NativePluginLogger
}

const SILENT_LOG: NativePluginLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

function emptyPluginState(): RemoteDesktopPluginState {
  return {
    version: null,
    hardwareEncoder: false,
    permissions: { screenRecording: false, accessibility: false },
    displays: [],
  }
}

function parsePermissions(raw: unknown): RemoteDesktopPermissions | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  if (typeof r.screenRecording !== 'boolean' || typeof r.accessibility !== 'boolean') return null
  return { screenRecording: r.screenRecording, accessibility: r.accessibility }
}

function parseDisplays(raw: unknown): RemoteDesktopDisplay[] | null {
  if (!Array.isArray(raw)) return null
  const out: RemoteDesktopDisplay[] = []
  for (const entry of raw) {
    if (isRemoteDesktopDisplay(entry)) {
      out.push({
        id: entry.id,
        index: entry.index,
        name: entry.name,
        width: entry.width,
        height: entry.height,
        scaleFactor: entry.scaleFactor,
        primary: entry.primary,
      })
    }
  }
  return out
}

/**
 * In-memory paired `MuxStream` endpoints so `PluginStreamBus.handleIncomingLaneRequest` can
 * bridge a local host caller directly onto the Tier 3 native plugin's `0600` Stream Bus socket.
 */
function createMemoryMuxStreamPair(
  id: number,
  target: LaneTarget,
  meta: Record<string, unknown> | undefined,
  initWindow: number,
): { host: MuxStream; bus: MuxStream } {
  const makeSide = (peerRef: () => SideState): { state: SideState; stream: MuxStream } => {
    const dataListeners = new Set<(chunk: Uint8Array) => void>()
    const endListeners = new Set<() => void>()
    const closeListeners = new Set<(error?: PortError) => void>()
    const pendingData: Uint8Array[] = []
    let resolveDone!: () => void
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve
    })

    const state: SideState = {
      localEnded: false,
      remoteEnded: false,
      closed: false,
      closeError: undefined,
      deliverData(chunk: Uint8Array): void {
        if (state.closed) return
        if (dataListeners.size === 0) {
          pendingData.push(chunk)
          return
        }
        for (const listener of [...dataListeners]) listener(chunk)
      },
      deliverEnd(): void {
        if (state.closed || state.remoteEnded) return
        state.remoteEnded = true
        for (const listener of [...endListeners]) listener()
        endListeners.clear()
        if (state.localEnded) state.finishClose(undefined)
      },
      finishClose(error?: PortError): void {
        if (state.closed) return
        state.closed = true
        state.closeError = error
        pendingData.length = 0
        for (const listener of [...closeListeners]) listener(error)
        closeListeners.clear()
        dataListeners.clear()
        endListeners.clear()
        resolveDone()
      },
    }

    const stream: MuxStream = {
      id,
      target,
      ...(meta !== undefined ? { meta } : {}),
      get sendCredit() {
        return initWindow
      },
      get receiveWindow() {
        return initWindow
      },
      get localEnded() {
        return state.localEnded
      },
      get remoteEnded() {
        return state.remoteEnded
      },
      get closed() {
        return state.closed
      },
      done,
      async write(data: Uint8Array): Promise<void> {
        if (state.closed || state.localEnded) {
          throw new PortRequestError({ code: 'unavailable', message: 'Stream is closed' })
        }
        if (data.byteLength > 0) {
          peerRef().deliverData(data)
        }
      },
      async end(): Promise<void> {
        if (state.closed || state.localEnded) return
        state.localEnded = true
        peerRef().deliverEnd()
        if (state.remoteEnded) state.finishClose(undefined)
      },
      async cancel(error?: PortError): Promise<void> {
        if (state.closed) return
        state.finishClose(error)
        peerRef().finishClose(error)
      },
      onData(listener: (chunk: Uint8Array) => void): () => void {
        dataListeners.add(listener)
        if (pendingData.length > 0) {
          const queued = pendingData.splice(0)
          for (const chunk of queued) {
            if (!dataListeners.has(listener)) break
            listener(chunk)
          }
        }
        return () => {
          dataListeners.delete(listener)
        }
      },
      onEnd(listener: () => void): () => void {
        if (state.remoteEnded) {
          listener()
          return () => {}
        }
        endListeners.add(listener)
        return () => {
          endListeners.delete(listener)
        }
      },
      onClose(listener: (error?: PortError) => void): () => void {
        if (state.closed) {
          listener(state.closeError)
          return () => {}
        }
        closeListeners.add(listener)
        return () => {
          closeListeners.delete(listener)
        }
      },
      consume(): void {},
      grantCredit(): void {},
    }

    return { state, stream }
  }

  const peer: { b: SideState | null } = { b: null }
  const a = makeSide(() => peer.b!)
  const b = makeSide(() => a.state)
  peer.b = b.state
  return { host: a.stream, bus: b.stream }
}

interface SideState {
  localEnded: boolean
  remoteEnded: boolean
  closed: boolean
  closeError: PortError | undefined
  deliverData(chunk: Uint8Array): void
  deliverEnd(): void
  finishClose(error?: PortError): void
}

/** Line splitter enforcing the 1 MiB stdio frame ceiling. */
class StdioLineSplitter {
  private readonly chunks: Buffer[] = []
  private bytes = 0
  private discarding = false

  constructor(private readonly onLine: (line: string) => void) {}

  push(chunk: Uint8Array): void {
    const buf = Buffer.from(chunk)
    let start = 0
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] !== 0x0a) continue
      const part = buf.subarray(start, i)
      start = i + 1
      if (this.discarding) {
        this.discarding = false
        continue
      }
      if (this.bytes + part.length > MAX_LINE_BYTES) {
        this.chunks.length = 0
        this.bytes = 0
        continue
      }
      const full =
        this.chunks.length === 0
          ? part
          : Buffer.concat([...this.chunks, part], this.bytes + part.length)
      this.chunks.length = 0
      this.bytes = 0
      const line = full.toString('utf8').replace(/\r$/, '')
      if (line.length > 0) this.onLine(line)
    }
    if (start >= buf.length) return
    const tail = buf.subarray(start)
    if (this.discarding) return
    if (this.bytes + tail.length > MAX_LINE_BYTES) {
      this.chunks.length = 0
      this.bytes = 0
      this.discarding = true
      return
    }
    this.chunks.push(tail)
    this.bytes += tail.length
  }
}

interface PendingStdioRequest {
  resolve(message: Record<string, unknown>): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
}

export class LocalRemoteDesktopPluginBridge implements RemoteDesktopPluginBridge {
  private readonly platform: NodeJS.Platform
  private readonly log: NativePluginLogger
  private readonly readyTimeoutMs: number
  private readonly rpcTimeoutMs: number
  private readonly socketConnectTimeoutMs: number
  private readonly quitWaitMs: number
  private readonly bus: PluginStreamBus
  private readonly ownsBus: boolean
  private readonly events = new EventEmitter()

  private _runState: NativePluginRunState = { state: 'off' }
  private _state: RemoteDesktopPluginState = emptyPluginState()
  private proc: ManagedNativeProcess | null = null
  private binding: NativePluginSocketBinding | null = null
  private starting: Promise<RemoteDesktopPluginState> | null = null
  private startedBinary: string | null = null
  private nextRequestId = 1
  private nextLocalStreamId = 1
  private readonly pendingStdio = new Map<number, PendingStdioRequest>()
  private readyResolve: ((state: RemoteDesktopPluginState) => void) | null = null
  private readyReject: ((error: Error) => void) | null = null
  private stopping = false
  private stoppingProc: ManagedNativeProcess | null = null
  private stoppingResolve: (() => void) | null = null
  private readonly exitedProcs = new WeakSet<ManagedNativeProcess>()

  constructor(private readonly options: LocalRemoteDesktopPluginBridgeOptions = {}) {
    this.platform = options.platform ?? process.platform
    this.log = options.log ?? SILENT_LOG
    this.readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? STDIO_RPC_TIMEOUT_MS
    this.socketConnectTimeoutMs = options.socketConnectTimeoutMs ?? SOCKET_CONNECT_TIMEOUT_MS
    this.quitWaitMs = options.quitWaitMs ?? QUIT_WAIT_MS

    if (options.streamBus) {
      this.bus = options.streamBus
      this.ownsBus = false
    } else {
      this.bus = new PluginStreamBus({
        platform: this.platform,
        socketDir: options.socketDir,
        openDataStream: async () => {
          throw new PortRequestError({
            code: 'unsupported',
            message: 'Outbound data streams are not supported by the local remote desktop bridge',
          })
        },
        permissions: {
          isEnabled: (id) => id === REMOTE_DESKTOP_PLUGIN_ID,
          hasPermission: (id, permission) =>
            id === REMOTE_DESKTOP_PLUGIN_ID &&
            (options.hasPermission
              ? options.hasPermission(permission)
              : permission === 'remote.stream'),
        },
        log: (level, message) => {
          if (level === 'error') this.log.error(message)
          else if (level === 'warn') this.log.warn(message)
          else this.log.info(message)
        },
      })
      this.ownsBus = true
    }
  }

  get runState(): NativePluginRunState {
    return this._runState
  }

  get state(): RemoteDesktopPluginState {
    return structuredClone(this._state)
  }

  onStateChange(listener: (state: RemoteDesktopPluginState) => void): () => void {
    this.events.on('state', listener)
    return () => {
      this.events.off('state', listener)
    }
  }

  onRunStateChange(listener: (runState: NativePluginRunState) => void): () => void {
    this.events.on('runState', listener)
    return () => {
      this.events.off('runState', listener)
    }
  }

  async ensureStarted(
    binaryPath: string,
    version?: string,
    assertAllowed?: () => void,
  ): Promise<RemoteDesktopPluginState> {
    if (this.proc && this.startedBinary === binaryPath && this._runState.state === 'running') {
      return this.state
    }
    if (this.starting) return this.starting

    this.starting = this.startInternal(binaryPath, version, assertAllowed).finally(() => {
      this.starting = null
    })
    return this.starting
  }

  async probe(): Promise<RemoteDesktopPluginState> {
    if (!this.proc) {
      throw new PortRequestError({
        code: 'unavailable',
        message: 'Remote Desktop helper is not running',
      })
    }
    const reply = await this.sendStdioRequest('rd.probe', {})
    this.applyStateFields(reply)
    return this.state
  }

  async requestPermission(
    permission: RemoteDesktopPermissionKind,
  ): Promise<RemoteDesktopPluginState> {
    if (!this.proc) {
      throw new PortRequestError({
        code: 'unavailable',
        message: 'Remote Desktop helper is not running',
      })
    }
    const reply = await this.sendStdioRequest('rd.requestPermission', { permission })
    this.applyStateFields(reply)
    return this.state
  }

  async openViewerStreams(params: {
    viewerId: string
    peerDeviceId: string
    peerDeviceName: string
    via: 'direct' | 'relay' | 'local'
  }): Promise<RemoteDesktopPluginViewerStreams> {
    if (!this.proc || !this.binding) {
      throw new PortRequestError({
        code: 'unavailable',
        message: 'Remote Desktop helper is not running',
      })
    }
    await this.waitForSocketConnected()

    const via: 'direct' | 'relay' = params.via === 'relay' ? 'relay' : 'direct'
    const device: PairedDevice = {
      id: params.peerDeviceId,
      publicKey: '',
      name: params.peerDeviceName,
      kind: params.via === 'local' ? 'desktop' : 'remote',
      platform: this.platform,
      model: '',
      addedAt: 0,
      lastConnectedAt: Date.now(),
      account: null,
    }

    const controlStream = await this.openLocalBusStream(
      REMOTE_DESKTOP_CONTROL_CHANNEL,
      CONTROL_INIT_WINDOW,
      {
        viewerId: params.viewerId,
        peerDeviceId: params.peerDeviceId,
        peerDeviceName: params.peerDeviceName,
        via,
      },
      device,
      via,
    )

    let videoStream: MuxStream
    try {
      videoStream = await this.openLocalBusStream(
        REMOTE_DESKTOP_VIDEO_CHANNEL,
        VIDEO_INIT_WINDOW,
        { viewerId: params.viewerId },
        device,
        via,
      )
    } catch (error) {
      await controlStream.cancel().catch(() => {})
      throw error
    }

    const controlDecoder = new RemoteDesktopControlDecoder()
    const controlListeners = new Set<(message: RemoteDesktopPluginToHostControl) => void>()
    const videoListeners = new Set<(chunk: Uint8Array) => void>()
    const closeListeners = new Set<(error?: PortError) => void>()
    const queuedControl: RemoteDesktopPluginToHostControl[] = []
    const queuedVideo: Uint8Array[] = []
    let closed = false

    const notifyClose = (error?: PortError): void => {
      if (closed) return
      closed = true
      queuedControl.length = 0
      queuedVideo.length = 0
      for (const listener of [...closeListeners]) listener(error)
      closeListeners.clear()
      controlListeners.clear()
      videoListeners.clear()
    }

    controlStream.onData((chunk) => {
      controlStream.consume(chunk.byteLength)
      const decoded = controlDecoder.push(chunk)
      if (!decoded.ok) {
        this.log.warn(`Malformed rd/control message from plugin: ${decoded.message}`)
        return
      }
      for (const raw of decoded.messages) {
        if (typeof raw !== 'object' || raw === null) continue
        const msg = raw as RemoteDesktopPluginToHostControl
        if (controlListeners.size === 0) queuedControl.push(msg)
        else for (const listener of [...controlListeners]) listener(msg)
      }
    })

    videoStream.onData((chunk) => {
      videoStream.consume(chunk.byteLength)
      if (chunk.byteLength === 0) return
      if (videoListeners.size === 0) queuedVideo.push(chunk)
      else for (const listener of [...videoListeners]) listener(chunk)
    })

    controlStream.onClose((error) => {
      void videoStream.cancel(error).catch(() => {})
      notifyClose(error)
    })
    videoStream.onClose((error) => {
      void controlStream.cancel(error).catch(() => {})
      notifyClose(error)
    })

    const checkControlPermission = (): void => {
      if (this.options.hasPermission && !this.options.hasPermission('desktop.control')) {
        throw new PortRequestError({
          code: 'forbidden',
          message: `Plugin ${REMOTE_DESKTOP_PLUGIN_ID} lacks required permission "desktop.control"`,
        })
      }
    }

    return {
      async sendControl(message: RemoteDesktopHostToPluginControl): Promise<void> {
        if (closed) return
        if (
          message.type === 'input' ||
          message.type === 'input.releaseAll' ||
          (message.type === 'session.start' && message.mode === 'control') ||
          (message.type === 'session.setMode' && message.mode === 'control')
        ) {
          checkControlPermission()
        }
        const encoded = encodeRemoteDesktopControlMessage(message)
        await controlStream.write(encoded)
      },
      onControl(listener: (message: RemoteDesktopPluginToHostControl) => void): () => void {
        controlListeners.add(listener)
        if (queuedControl.length > 0) {
          for (const msg of queuedControl.splice(0)) {
            if (!controlListeners.has(listener)) break
            listener(msg)
          }
        }
        return () => {
          controlListeners.delete(listener)
        }
      },
      onVideoBytes(listener: (chunk: Uint8Array) => void): () => void {
        videoListeners.add(listener)
        if (queuedVideo.length > 0) {
          for (const chunk of queuedVideo.splice(0)) {
            if (!videoListeners.has(listener)) break
            listener(chunk)
          }
        }
        return () => {
          videoListeners.delete(listener)
        }
      },
      onClose(listener: (error?: PortError) => void): () => void {
        if (closed) {
          listener()
          return () => {}
        }
        closeListeners.add(listener)
        return () => {
          closeListeners.delete(listener)
        }
      },
      async close(): Promise<void> {
        if (closed) return
        await Promise.all([
          controlStream.cancel().catch(() => {}),
          videoStream.cancel().catch(() => {}),
        ])
        notifyClose()
      },
    }
  }

  async disconnectAll(): Promise<void> {
    if (!this.proc) return
    try {
      this.proc.write(`${JSON.stringify({ type: 'rd.disconnectAll' })}\n`)
    } catch {
      // Ignore write failures during shutdown.
    }
  }

  async stop(): Promise<void> {
    this.stopping = true
    const proc = this.proc
    this.proc = null
    this.startedBinary = null
    this.rejectAllPending(new Error('Remote Desktop helper stopped'))

    if (proc && !this.exitedProcs.has(proc)) {
      await new Promise<void>((resolve) => {
        let settled = false
        const done = (): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (this.stoppingProc === proc) {
            this.stoppingProc = null
            this.stoppingResolve = null
          }
          resolve()
        }
        const timer = setTimeout(() => {
          proc.kill('SIGKILL')
          done()
        }, this.quitWaitMs)
        timer.unref?.()
        this.stoppingProc = proc
        this.stoppingResolve = done
        try {
          proc.write(`${JSON.stringify({ type: 'quit' })}\n`)
        } catch {
          proc.kill('SIGTERM')
        }
      })
    }

    const binding = this.binding
    this.binding = null
    if (binding) {
      await Promise.resolve(binding.dispose()).catch(() => {})
    }
    this.stopping = false
    this.setRunState({ state: 'off' })
  }

  async dispose(): Promise<void> {
    await this.stop()
    if (this.ownsBus) {
      await this.bus.dispose()
    }
  }

  private async startInternal(
    binaryPath: string,
    version?: string,
    assertAllowed?: () => void,
  ): Promise<RemoteDesktopPluginState> {
    if (this.proc) {
      await this.stop()
    }

    this.setRunState({ state: 'starting' })
    const materialize = this.options.materializeHelperApp ?? materializeRemoteDesktopHelperApp
    const materialized = await materialize(binaryPath, {
      version,
      platform: this.platform,
    })

    const socketPath = allocateNativePluginDataSocketPath({
      platform: this.platform,
      socketDir: this.options.socketDir ?? join(process.cwd(), '.kettu-rd-sockets'),
    })
    const token = generateNativePluginSessionToken()
    const binding = await this.bus.bindNativePluginSocket(REMOTE_DESKTOP_PLUGIN_ID, {
      socketPath,
      token,
    })
    this.binding = binding

    try {
      assertAllowed?.()
    } catch (error) {
      await Promise.resolve(binding.dispose()).catch(() => {})
      this.binding = null
      this.setRunState({ state: 'off' })
      throw error
    }

    const spawnFn = this.options.spawnProcess ?? spawnManagedNativeProcess
    const env = sanitizedNativeEnv({ platform: this.platform })

    let child: ManagedNativeProcess
    try {
      child = await spawnFn(materialized.executablePath, env)
    } catch (error) {
      await Promise.resolve(binding.dispose()).catch(() => {})
      this.binding = null
      const detail = error instanceof Error ? error.message : String(error)
      this.setRunState({ state: 'failed', reason: 'missing', detail })
      throw new PortRequestError({ code: 'unavailable', message: detail })
    }

    this.proc = child
    this.startedBinary = binaryPath

    const readyPromise = new Promise<RemoteDesktopPluginState>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.readyReject) {
          const rej = this.readyReject
          this.readyResolve = null
          this.readyReject = null
          rej(
            new PortRequestError({
              code: 'timeout',
              message: 'Remote Desktop helper timed out during startup',
            }),
          )
        }
      }, this.readyTimeoutMs)
      timer.unref?.()

      this.readyResolve = (state) => {
        clearTimeout(timer)
        this.readyResolve = null
        this.readyReject = null
        resolve(state)
      }
      this.readyReject = (error) => {
        clearTimeout(timer)
        this.readyResolve = null
        this.readyReject = null
        reject(error)
      }
    })

    const splitter = new StdioLineSplitter((line) => this.handleStdoutLine(line))
    child.onStdout((chunk) => splitter.push(chunk))
    child.onStderr((text) => {
      const trimmed = text.trim()
      if (trimmed) this.log.warn(`[remote-desktop] ${trimmed}`)
    })
    child.onExit((code, signal) => {
      this.exitedProcs.add(child)
      if (this.stoppingProc === child) {
        this.stoppingResolve?.()
      }
      if (this.proc !== child) return
      this.proc = null
      this.startedBinary = null
      const currentBinding = this.binding
      this.binding = null
      if (currentBinding) void Promise.resolve(currentBinding.dispose()).catch(() => {})

      const exitError = new PortRequestError({
        code: 'unavailable',
        message: `Remote Desktop helper exited (code=${String(code)}, signal=${String(signal)})`,
      })
      if (this.readyReject) {
        this.readyReject(exitError)
      }
      this.rejectAllPending(exitError)
      if (!this.stopping) {
        this.setRunState({
          state: 'failed',
          reason: 'crashed',
          detail: exitError.message,
        })
      }
    })

    const handshake: NativePluginHandshakeFrame = {
      type: NATIVE_PLUGIN_HANDSHAKE_TYPE,
      protocolVersion: REMOTE_DESKTOP_IPC_PROTOCOL_VERSION,
      pluginId: REMOTE_DESKTOP_PLUGIN_ID,
      streamBus: {
        socketPath: binding.socketPath,
        tokenHex: Buffer.from(binding.token).toString('hex'),
        protocolVersion: PLUGIN_STREAM_BUS_PROTOCOL_VERSION,
      },
    }
    child.write(`${JSON.stringify(handshake)}\n`)

    try {
      const state = await readyPromise
      this.setRunState({ state: 'running' })
      return state
    } catch (error) {
      await this.stop().catch(() => {})
      throw error
    }
  }

  private handleStdoutLine(line: string): void {
    const parsed = parseNativeStdioFrame(line)
    if (!parsed.ok) {
      this.log.warn(`Ignored invalid stdio line from Remote Desktop helper: ${parsed.reason}`)
      return
    }
    const msg = parsed.message
    if (msg.type === 'rd.ready') {
      this.applyStateFields(msg)
      this.readyResolve?.(this.state)
      return
    }
    if (msg.type === 'rd.state') {
      this.applyStateFields(msg)
      return
    }
    if (
      (msg.type === 'rd.probe.result' || msg.type === 'rd.requestPermission.result') &&
      typeof msg.id === 'number'
    ) {
      const pending = this.pendingStdio.get(msg.id)
      if (!pending) return
      clearTimeout(pending.timer)
      this.pendingStdio.delete(msg.id)
      pending.resolve(msg)
    }
  }

  private applyStateFields(msg: Record<string, unknown>): void {
    let changed = false
    const next: RemoteDesktopPluginState = {
      ...this._state,
      permissions: { ...this._state.permissions },
      displays: [...this._state.displays],
    }

    if (typeof msg.version === 'string' && msg.version.trim() !== '') {
      if (next.version !== msg.version) {
        next.version = msg.version
        changed = true
      }
    }
    if (typeof msg.hardwareEncoder === 'boolean' && next.hardwareEncoder !== msg.hardwareEncoder) {
      next.hardwareEncoder = msg.hardwareEncoder
      changed = true
    }
    const perms = parsePermissions(msg.permissions)
    if (perms) {
      if (
        perms.screenRecording !== next.permissions.screenRecording ||
        perms.accessibility !== next.permissions.accessibility
      ) {
        next.permissions = perms
        changed = true
      }
    }
    const displays = parseDisplays(msg.displays)
    if (displays) {
      if (JSON.stringify(displays) !== JSON.stringify(next.displays)) {
        next.displays = displays
        changed = true
      }
    }

    if (changed) {
      this._state = next
      this.events.emit('state', this.state)
    }
  }

  private sendStdioRequest(
    type: 'rd.probe' | 'rd.requestPermission',
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const proc = this.proc
    if (!proc) {
      return Promise.reject(
        new PortRequestError({
          code: 'unavailable',
          message: 'Remote Desktop helper is not running',
        }),
      )
    }
    const id = this.nextRequestId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingStdio.delete(id)
        reject(new PortRequestError({ code: 'timeout', message: `Timed out waiting for ${type}` }))
      }, this.rpcTimeoutMs)
      timer.unref?.()
      this.pendingStdio.set(id, { resolve, reject, timer })
      try {
        proc.write(`${JSON.stringify({ type, id, ...payload })}\n`)
      } catch (error) {
        clearTimeout(timer)
        this.pendingStdio.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private async waitForSocketConnected(): Promise<void> {
    const binding = this.binding
    if (!binding) {
      throw new PortRequestError({
        code: 'unavailable',
        message: 'Remote Desktop helper socket is not bound',
      })
    }
    if (binding.connected) return
    const deadline = Date.now() + this.socketConnectTimeoutMs
    while (!binding.connected) {
      if (this.binding !== binding || !this.proc) {
        throw new PortRequestError({
          code: 'unavailable',
          message: 'Remote Desktop helper disconnected before attaching stream socket',
        })
      }
      if (Date.now() >= deadline) {
        throw new PortRequestError({
          code: 'timeout',
          message: 'Timed out waiting for Remote Desktop helper to connect to local Stream Bus',
        })
      }
      await new Promise((resolve) => setTimeout(resolve, 15))
    }
  }

  private openLocalBusStream(
    channel: string,
    initWindow: number,
    meta: Record<string, unknown>,
    device: PairedDevice,
    via: 'direct' | 'relay',
  ): Promise<MuxStream> {
    const streamId = this.nextLocalStreamId++
    const target: LaneTarget = {
      kind: 'plugin',
      pluginId: REMOTE_DESKTOP_PLUGIN_ID,
      channel,
    }
    const pair = createMemoryMuxStreamPair(streamId, target, meta, initWindow)

    return new Promise<MuxStream>((resolve, reject) => {
      let settled = false
      void this.bus
        .handleIncomingLaneRequest({
          streamId,
          device,
          via,
          target,
          initWindow,
          meta,
          accept: () => {
            settled = true
            resolve(pair.host)
            return pair.bus
          },
          reject: (error) => {
            if (settled) return
            settled = true
            reject(
              new PortRequestError(
                error ?? { code: 'unavailable', message: `Plugin refused ${channel}` },
              ),
            )
          },
        })
        .then(() => {
          if (!settled) {
            settled = true
            reject(
              new PortRequestError({
                code: 'unavailable',
                message: `Plugin did not accept ${channel}`,
              }),
            )
          }
        })
        .catch((error) => {
          if (!settled) {
            settled = true
            reject(error)
          }
        })
    })
  }

  private rejectAllPending(error: Error): void {
    for (const [id, pending] of [...this.pendingStdio]) {
      clearTimeout(pending.timer)
      this.pendingStdio.delete(id)
      pending.reject(error)
    }
  }

  private setRunState(next: NativePluginRunState): void {
    if (JSON.stringify(this._runState) === JSON.stringify(next)) return
    this._runState = next
    this.events.emit('runState', next)
  }
}
