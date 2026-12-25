// Local IPC server receiving Native Messaging connections relayed by `kettu-browser-host`.
// Supports multi-profile connections, Unix Domain Socket (0600) on macOS/Linux, authenticated
// loopback TCP on Windows (and tests), and 768 KiB chunked request/event multiplexing.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { dirname } from 'node:path'
import {
  normalizeExternalExtensionBrowserId,
  resolveExtensionBrowserIdentity,
  type ExternalActionFeedback,
  type ExternalExtensionBrowserId,
} from '@shared/browser'
import {
  ExtensionChunkReassembler,
  NativeFrameDecoder,
  encodeExtensionFrames,
  packNativeFrame,
} from './extension-framing'
import {
  connectDescriptorPath,
  currentNativeHostEnv,
  defaultUnixSocketPath,
  type NativeHostEnv,
} from './native-messaging'

export interface ExtensionTabRecord {
  tabId: number
  windowId: number
  title: string
  url: string
  active: boolean
  favIconUrl?: string
  groupId: number
  inKettuGroup: boolean
  /** Optional CDP targetId reported by newer browser extensions. */
  targetId?: string
}

export interface ExtensionOverlayConflict {
  tabId: number
  targetId?: string
  conflictingHostId: string
}

export interface ExtensionTabControlPayload {
  tabId: number
  sessionId: string
  sessionTitle: string | null
  agentName: string | null
  controlKind: 'agent' | 'you' | 'asks'
  controlReason?: string | null
}

export interface ExtensionDebuggerDetachMeta {
  rawReason?: string
  targetId?: string
  tabActive?: boolean
  windowFocused?: boolean
  activeTabId?: number | null
  devtoolsAttached?: boolean
  selfInitiated?: boolean
}

export interface ExtensionDesktopStatePayload {
  connected: boolean
  appVersion: string | null
  sessionId: string | null
  sessionTitle: string | null
  agentName: string | null
  controlKind: 'idle' | 'agent' | 'you' | 'asks'
  controlReason?: string | null
  activeTabId: number | null
  ownedTabIds: number[]
  sharedTabIds: number[]
  /** Per-controlled-tab control states for this browser instance (ignored by older extensions). */
  tabControls?: ExtensionTabControlPayload[]
  isolateTabs: boolean
  autoTakeOverOnInteract: boolean
  idleDetachMs: number | null
  /** 当桌面端尚无聚焦普通会话、共享标签暂存等待绑定下一个会话时为 true。 */
  pendingShare?: boolean
  /** 最近一次扩展端操作的执行结果与错误提示（供弹窗展示，旧版扩展可忽略）。 */
  actionFeedback?: ExternalActionFeedback | null
  /** Forward-compatible update hint for outdated unpacked offline builds; null otherwise. */
  extensionUpdate?: { latestVersion: string; releaseUrl: string } | null
}

export type ExtensionDisconnectInitiator = 'desktop' | 'browser' | 'host' | 'extension' | 'ipc'

export interface ExtensionDisconnectInfo {
  initiator: ExtensionDisconnectInitiator
  reason: string
  exitCode: number | null
  connectedDurationMs: number
  lastInboundAgoMs: number
  lastPingLatencyMs: number | null
  missedHeartbeats: number
  hostPid: number | null
  hostUptimeMs: number | null
}

export interface ExtensionReconnectReport {
  initiator: string | null
  reason: string | null
  disconnectedAt: number | null
  gapMs: number | null
  previousConnectedAt: number | null
  hostExitCode: number | null
  trigger: string | null
  swRestarted: boolean
}

export interface ExtensionHello {
  instanceId: string
  profileName: string
  browserId: ExternalExtensionBrowserId | null
  browserName: string
  browserVersion: string
  extensionVersion: string
  extensionId: string
  hostPid: number | null
  reconnect: ExtensionReconnectReport | null
}

export type ExtensionUserAction =
  | 'shareTab'
  | 'revokeTab'
  | 'takeOver'
  | 'handBack'
  | 'detachTab'
  | 'focusKettu'
  | 'renameProfile'
  | 'openExtensionUpdate'

export interface ExtensionServerEvents {
  onConnect?(conn: ExtensionConnection, reconnectGapMs?: number | null): void
  onDisconnect?(conn: ExtensionConnection, info?: ExtensionDisconnectInfo): void
  onCdpEvent?(
    conn: ExtensionConnection,
    tabId: number,
    method: string,
    params: Record<string, unknown>,
  ): void
  onDebuggerDetached?(
    conn: ExtensionConnection,
    tabId: number,
    reason: string,
    meta?: ExtensionDebuggerDetachMeta,
  ): void
  onTabUpdated?(conn: ExtensionConnection, tab: ExtensionTabRecord): void
  onTabActivated?(conn: ExtensionConnection, tabId: number, windowId: number): void
  onTabRemoved?(conn: ExtensionConnection, tabId: number): void
  onUserInteract?(conn: ExtensionConnection, tabId: number): void
  onUserAction?(
    conn: ExtensionConnection,
    action: ExtensionUserAction,
    data: { tabId?: number; targetId?: string; profileName?: string },
  ): void
  onOverlayConflict?(conn: ExtensionConnection, conflict: ExtensionOverlayConflict): void
  initialState?(conn: ExtensionConnection): ExtensionDesktopStatePayload
  log?(level: 'info' | 'warn', message: string, data?: Record<string, unknown>): void
}

interface PendingReq {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
}

interface PendingPing {
  resolve(latencyMs: number): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
  startedAt: number
}

export class ExtensionConnection {
  readonly instanceId: string
  profileName: string
  readonly browserId: ExternalExtensionBrowserId | null
  readonly browserName: string
  readonly browserVersion: string
  readonly extensionVersion: string
  readonly extensionId: string
  readonly hostPid: number | null
  readonly reconnectReport: ExtensionReconnectReport | null
  readonly connectedAt: number
  lastInboundAt: number
  lastPingLatencyMs: number | null = null
  missedHeartbeats = 0
  private readonly socket: Socket
  private readonly pending = new Map<number, PendingReq>()
  private readonly pingWaiters = new Map<number, PendingPing>()
  private nextId = 1
  private lastPingTs = 0
  private closed = false

  constructor(socket: Socket, hello: ExtensionHello) {
    const now = Date.now()
    this.socket = socket
    this.instanceId = hello.instanceId
    this.profileName = hello.profileName
    this.browserId = hello.browserId
    this.browserName = hello.browserName
    this.browserVersion = hello.browserVersion
    this.extensionVersion = hello.extensionVersion
    this.extensionId = hello.extensionId
    this.hostPid = hello.hostPid
    this.reconnectReport = hello.reconnect
    this.connectedAt = now
    this.lastInboundAt = now
  }

  get alive(): boolean {
    return !this.closed && !this.socket.destroyed
  }

  markInbound(now = Date.now()): void {
    this.lastInboundAt = now
  }

  sendMessage(message: object): void {
    if (!this.alive) return
    for (const frame of encodeExtensionFrames(message)) {
      this.socket.write(packNativeFrame(frame))
    }
  }

  request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 20_000,
  ): Promise<T> {
    if (!this.alive) {
      return Promise.reject(new Error('Browser extension is disconnected'))
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Extension request ${method} timed out`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      })
      try {
        this.sendMessage({ type: 'req', id, method, params })
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  ping(timeoutMs = 5_000): Promise<number> {
    if (!this.alive) return Promise.reject(new Error('Browser extension is disconnected'))
    const startedAt = Date.now()
    const ts = Math.max(startedAt, this.lastPingTs + 1)
    this.lastPingTs = ts
    return new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pingWaiters.delete(ts)
        reject(new Error('Extension ping timed out'))
      }, timeoutMs)
      timer.unref?.()
      this.pingWaiters.set(ts, {
        resolve,
        reject,
        timer,
        startedAt,
      })
      try {
        this.sendMessage({ type: 'ping', ts })
      } catch (err) {
        clearTimeout(timer)
        this.pingWaiters.delete(ts)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  sendStateSync(state: ExtensionDesktopStatePayload): void {
    this.sendMessage({ type: 'stateSync', state })
  }

  handleReply(id: number, ok: boolean, result?: unknown, error?: string): void {
    const entry = this.pending.get(id)
    if (!entry) return
    this.pending.delete(id)
    clearTimeout(entry.timer)
    if (ok) entry.resolve(result)
    else entry.reject(new Error(error ?? 'Extension request failed'))
  }

  handlePong(ts: number): void {
    const waiter = this.pingWaiters.get(ts)
    if (!waiter) return
    this.pingWaiters.delete(ts)
    clearTimeout(waiter.timer)
    const latencyMs = Math.max(0, Date.now() - waiter.startedAt)
    this.lastPingLatencyMs = latencyMs
    this.missedHeartbeats = 0
    waiter.resolve(latencyMs)
  }

  close(reason = 'Extension connection closed'): void {
    if (this.closed) return
    this.closed = true
    const err = new Error(reason)
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(err)
    }
    this.pending.clear()
    for (const [, waiter] of this.pingWaiters) {
      clearTimeout(waiter.timer)
      waiter.reject(err)
    }
    this.pingWaiters.clear()
    if (!this.socket.destroyed) this.socket.destroy()
  }
}

export function normalizeReportedTargetId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.startsWith('ext:')) return undefined
  return trimmed
}

export interface ExtensionServerOptions {
  appVersion: string
  env?: NativeHostEnv
  events?: ExtensionServerEvents
  /** Override transport for tests or explicit platform behavior. */
  transport?: 'unix' | 'tcp'
  /** Override Unix socket path (tests). */
  socketPath?: string
  /** Override connect descriptor file path (tests). */
  connectFilePath?: string
  /** Periodic keepalive ping interval in ms (default 15_000; 0 disables heartbeats). */
  heartbeatIntervalMs?: number
  /** Timeout per heartbeat ping in ms (default 5_000). */
  heartbeatTimeoutMs?: number
  /** Consecutive missed heartbeats before evicting an unresponsive connection (default 2). */
  maxMissedHeartbeats?: number
  /** Threshold in ms above which a ping or heartbeat logs a slow-latency warning (default 1_000). */
  slowPingWarnMs?: number
  /** How long the Kettu named by an existing TCP connect file has to prove itself (default 3_000). */
  probeTimeoutMs?: number
}

const SOCKET_PROBE_TIMEOUT_MS = 500
const TCP_PROBE_TIMEOUT_MS = 3_000
const CONNECT_FILE_CLAIM_ATTEMPTS = 5
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 5_000
const DEFAULT_MAX_MISSED_HEARTBEATS = 2
const DEFAULT_SLOW_PING_WARN_MS = 1_000
const MAX_DISCONNECT_HISTORY = 64

interface DisconnectAttribution {
  initiator: ExtensionDisconnectInitiator
  reason: string
  exitCode: number | null
  hostUptimeMs?: number | null
}

interface DisconnectRecord {
  at: number
  info: ExtensionDisconnectInfo
}

interface HeartbeatState {
  timer: ReturnType<typeof setTimeout> | null
  probing: boolean
}

function normalizePid(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : null
}

function normalizeNonNegativeNumber(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : null
}

function normalizeShortString(raw: unknown, maxLen = 160): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed
}

function normalizeDisconnectInitiator(raw: unknown): ExtensionDisconnectInitiator {
  if (
    raw === 'desktop' ||
    raw === 'browser' ||
    raw === 'host' ||
    raw === 'extension' ||
    raw === 'ipc'
  ) {
    return raw
  }
  return 'host'
}

function parseReconnectReport(raw: unknown): ExtensionReconnectReport | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  const initiator = normalizeShortString(rec.initiator, 32)
  const reason = normalizeShortString(rec.reason, 160)
  const trigger = normalizeShortString(rec.trigger, 64)
  const disconnectedAt = normalizeNonNegativeNumber(rec.disconnectedAt)
  const gapMs = normalizeNonNegativeNumber(rec.gapMs)
  const previousConnectedAt = normalizeNonNegativeNumber(rec.previousConnectedAt)
  const hostExitCode =
    typeof rec.hostExitCode === 'number' && Number.isInteger(rec.hostExitCode)
      ? rec.hostExitCode
      : null
  const swRestarted = rec.swRestarted === true
  if (
    !initiator &&
    !reason &&
    !trigger &&
    disconnectedAt === null &&
    gapMs === null &&
    previousConnectedAt === null &&
    hostExitCode === null &&
    !swRestarted
  ) {
    return null
  }
  return {
    initiator,
    reason,
    disconnectedAt,
    gapMs,
    previousConnectedAt,
    hostExitCode,
    trigger,
    swRestarted,
  }
}

interface SocketIdentity {
  dev: number
  ino: number
}

function probeUnixSocket(
  socketPath: string,
  timeoutMs = SOCKET_PROBE_TIMEOUT_MS,
): Promise<'live' | 'stale' | 'unknown'> {
  return new Promise((resolve) => {
    let settled = false
    const socket = createConnection({ path: socketPath })
    const finish = (status: 'live' | 'stale' | 'unknown') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeAllListeners()
      socket.on('error', () => {})
      socket.destroy()
      resolve(status)
    }
    const timer = setTimeout(() => finish('live'), timeoutMs)
    socket.once('connect', () => finish('live'))
    socket.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNREFUSED' || err.code === 'ENOENT') {
        finish('stale')
        return
      }
      finish('unknown')
    })
  })
}

interface TcpEndpoint {
  port: number
  token: string
}

function probeProof(token: string, role: 'prober' | 'server', nonce: string): string {
  return createHmac('sha256', token).update(`kettu-browser-probe:${role}:${nonce}`).digest('hex')
}

function sameSecret(expected: string, candidate: unknown): boolean {
  if (typeof candidate !== 'string') return false
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(candidate, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

/**
 * Whether the Kettu that wrote `endpoint` still listens there. Both sides prove they know the
 * connect file's token without sending it, since any program may hold the port by now. A port that
 * refuses, stays silent or answers anything else is not a running Kettu.
 */
function confirmTcpEndpoint(endpoint: TcpEndpoint, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const nonce = randomBytes(32).toString('hex')
    const decoder = new NativeFrameDecoder()
    const socket = createConnection({ host: '127.0.0.1', port: endpoint.port })
    const finish = (confirmed: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeAllListeners()
      socket.on('error', () => {})
      socket.destroy()
      resolve(confirmed)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    socket.once('connect', () => {
      const proof = probeProof(endpoint.token, 'prober', nonce)
      socket.write(packNativeFrame({ type: 'probe', nonce, proof }))
    })
    socket.once('error', () => finish(false))
    socket.once('close', () => finish(false))
    socket.on('data', (chunk: Buffer) => {
      try {
        const [reply] = decoder.push(chunk)
        if (reply === undefined) return
        const rec = reply as { type?: unknown; proof?: unknown } | null
        finish(
          rec?.type === 'probeReply' &&
            sameSecret(probeProof(endpoint.token, 'server', nonce), rec.proof),
        )
      } catch {
        finish(false)
      }
    })
  })
}

function parseConnectTcpEndpoint(content: string): TcpEndpoint | null {
  const lines = content.split(/\r?\n/)
  if (lines[0]?.trim() !== 'kettu-browser-host 1') return null
  let port = 0
  let token = ''
  for (const line of lines.slice(1)) {
    if (line.startsWith('port=')) port = Number(line.slice('port='.length).trim())
    else if (line.startsWith('token=')) token = line.slice('token='.length).trim()
  }
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !token) return null
  return { port, token }
}

function busyEndpointError(endpoint: string, cause?: unknown): NodeJS.ErrnoException {
  const err = new Error(
    `Extension IPC endpoint ${endpoint} is already in use by another running instance`,
    cause !== undefined ? { cause } : undefined,
  ) as NodeJS.ErrnoException
  err.code = 'EADDRINUSE'
  return err
}

export class ExtensionServer {
  private readonly appVersion: string
  private readonly env: NativeHostEnv
  private readonly events: ExtensionServerEvents
  private readonly mode: 'unix' | 'tcp'
  private readonly customSocketPath?: string
  private readonly customConnectPath?: string
  private readonly heartbeatIntervalMs: number
  private readonly heartbeatTimeoutMs: number
  private readonly maxMissedHeartbeats: number
  private readonly slowPingWarnMs: number
  private readonly probeTimeoutMs: number

  private server: Server | null = null
  private activeIpcPath: string | null = null
  private activeConnectFile: string | null = null
  private writtenConnectContent: string | null = null
  private ownedSocket: SocketIdentity | null = null
  private tcpPort: number | null = null
  private tcpToken: string | null = null

  private readonly connections = new Map<string, ExtensionConnection>()
  private readonly heartbeats = new Map<ExtensionConnection, HeartbeatState>()
  private readonly pendingDisconnectMeta = new WeakMap<ExtensionConnection, DisconnectAttribution>()
  private readonly lastDisconnectByInstance = new Map<string, DisconnectRecord>()
  private defaultInstanceId: string | null = null

  constructor(options: ExtensionServerOptions) {
    this.appVersion = options.appVersion
    this.env = options.env ?? currentNativeHostEnv()
    this.events = options.events ?? {}
    this.mode = options.transport ?? (this.env.platform === 'win32' ? 'tcp' : 'unix')
    this.customSocketPath = options.socketPath
    this.customConnectPath = options.connectFilePath
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs !== undefined
        ? Math.max(0, options.heartbeatIntervalMs)
        : DEFAULT_HEARTBEAT_INTERVAL_MS
    this.heartbeatTimeoutMs = Math.max(
      20,
      options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS,
    )
    this.maxMissedHeartbeats = Math.max(
      1,
      Math.floor(options.maxMissedHeartbeats ?? DEFAULT_MAX_MISSED_HEARTBEATS),
    )
    this.slowPingWarnMs = Math.max(50, options.slowPingWarnMs ?? DEFAULT_SLOW_PING_WARN_MS)
    this.probeTimeoutMs = options.probeTimeoutMs ?? TCP_PROBE_TIMEOUT_MS
  }

  get ipcPath(): string | null {
    return this.activeIpcPath
  }

  get port(): number | null {
    return this.tcpPort
  }

  get authToken(): string | null {
    return this.tcpToken
  }

  get isListening(): boolean {
    return this.server !== null
  }

  listConnections(): ExtensionConnection[] {
    return [...this.connections.values()].filter((c) => c.alive)
  }

  /**
   * Returns the live connection for `instanceId` when specified, or `null` if that profile is
   * offline. When `instanceId` is omitted or `null`, falls back to `getDefaultConnection()`.
   */
  getConnection(instanceId?: string | null): ExtensionConnection | null {
    if (instanceId !== undefined && instanceId !== null) {
      const exact = this.connections.get(instanceId)
      return exact?.alive ? exact : null
    }
    return this.getDefaultConnection()
  }

  /** Returns the preferred default live connection, or the first available live connection. */
  getDefaultConnection(): ExtensionConnection | null {
    if (this.defaultInstanceId) {
      const preferred = this.connections.get(this.defaultInstanceId)
      if (preferred?.alive) return preferred
    }
    for (const conn of this.connections.values()) {
      if (conn.alive) return conn
    }
    return null
  }

  getDefaultInstanceId(): string | null {
    if (this.defaultInstanceId && this.connections.get(this.defaultInstanceId)?.alive) {
      return this.defaultInstanceId
    }
    const first = this.listConnections()[0]
    return first?.instanceId ?? null
  }

  setDefaultInstanceId(instanceId: string): boolean {
    if (!this.connections.get(instanceId)?.alive) return false
    this.defaultInstanceId = instanceId
    return true
  }

  broadcastState(state: ExtensionDesktopStatePayload): void {
    for (const conn of this.connections.values()) {
      if (conn.alive) conn.sendStateSync(state)
    }
  }

  /** Returns the most recent recorded disconnect metadata for `instanceId`, if any. */
  getLastDisconnect(instanceId: string): DisconnectRecord | null {
    return this.lastDisconnectByInstance.get(instanceId) ?? null
  }

  /**
   * Immediately triggers a liveness ping across all live connections (e.g. after system wake
   * from sleep) so responsive extensions stay warm and stale ones are evicted quickly.
   */
  probeAllConnectionsNow(): void {
    for (const conn of [...this.connections.values()]) {
      if (!conn.alive) continue
      this.runHeartbeatProbe(conn)
    }
  }

  /**
   * Synchronously evicts a dead or wedged connection, logs structured disconnect attribution,
   * updates active connection maps, closes the IPC socket, and fires `onDisconnect` once.
   */
  evictConnection(
    conn: ExtensionConnection,
    closeReason: string,
    attribution: {
      initiator: ExtensionDisconnectInitiator
      reason: string
      exitCode: number | null
      hostUptimeMs?: number | null
    },
  ): boolean {
    if (this.connections.get(conn.instanceId) !== conn) return false
    this.pendingDisconnectMeta.set(conn, attribution)
    return this.finalizeDisconnect(conn, closeReason, attribution)
  }

  async start(): Promise<void> {
    if (this.server) return

    const server = createServer((socket) => this.acceptSocket(socket))

    if (this.mode === 'unix') {
      const socketPath = this.customSocketPath ?? defaultUnixSocketPath(this.env)
      await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 })
      try {
        await this.listenUnix(server, socketPath)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code !== 'EADDRINUSE') throw err
        const existing = await lstat(socketPath).catch((statErr: NodeJS.ErrnoException) => {
          if (statErr.code === 'ENOENT') return null
          throw statErr
        })
        if (existing) {
          if (!existing.isSocket()) {
            throw new Error(`Extension IPC path ${socketPath} already exists and is not a socket`, {
              cause: err,
            })
          }
          const state = await probeUnixSocket(socketPath)
          if (state !== 'stale') {
            throw busyEndpointError(socketPath, err)
          }
          // Only unlink the stale socket if its inode did not change while we probed it.
          const current = await lstat(socketPath).catch(() => null)
          if (
            current &&
            current.isSocket() &&
            current.dev === existing.dev &&
            current.ino === existing.ino
          ) {
            await unlink(socketPath).catch((unlinkErr: NodeJS.ErrnoException) => {
              if (unlinkErr.code !== 'ENOENT') throw unlinkErr
            })
          }
        }
        await this.listenUnix(server, socketPath)
      }
      await chmod(socketPath, 0o600).catch(() => {})
      const boundStat = await lstat(socketPath).catch(() => null)
      const ownedSocket =
        boundStat && boundStat.isSocket() ? { dev: boundStat.dev, ino: boundStat.ino } : null
      try {
        await this.writeConnectFile(`kettu-browser-host 1\nsocket=${socketPath}\n`)
      } catch (err) {
        if (await this.matchesOwnedSocket(socketPath, ownedSocket)) {
          await new Promise<void>((resolve) => server.close(() => resolve()))
          await unlink(socketPath).catch(() => {})
        } else {
          server.removeAllListeners('connection')
          server.on('connection', (socket) => socket.destroy())
          server.unref()
        }
        throw err
      }
      this.ownedSocket = ownedSocket
      this.activeIpcPath = socketPath
    } else {
      const sockets = new Set<Socket>()
      server.on('connection', (socket) => {
        sockets.add(socket)
        socket.once('close', () => sockets.delete(socket))
      })
      const token = randomBytes(32).toString('hex')
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          server.off('listening', onListening)
          reject(err)
        }
        const onListening = () => {
          server.off('error', onError)
          resolve()
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(0, '127.0.0.1')
      })
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      // Set before the file names this server, so another instance starting now can confirm it.
      this.tcpToken = token
      try {
        await this.claimConnectFile({ port, token })
      } catch (err) {
        this.tcpToken = null
        this.activeConnectFile = null
        this.writtenConnectContent = null
        for (const socket of sockets) socket.destroy()
        await new Promise<void>((resolve) => server.close(() => resolve()))
        throw err
      }
      this.tcpPort = port
      this.activeIpcPath = `127.0.0.1:${port}`
    }

    this.server = server
    server.on('error', (err) => {
      this.events.log?.('warn', 'Extension IPC server error', { error: err.message })
    })
  }

  async close(): Promise<void> {
    for (const conn of [...this.connections.values()]) {
      this.stopHeartbeat(conn)
      this.pendingDisconnectMeta.set(conn, {
        initiator: 'desktop',
        reason: 'desktop_shutdown',
        exitCode: null,
      })
      conn.close('Kettu desktop shutting down')
    }
    this.heartbeats.clear()
    this.connections.clear()
    this.defaultInstanceId = null

    const srv = this.server
    const ipcPath = this.activeIpcPath
    const connectFile = this.activeConnectFile
    const writtenConnect = this.writtenConnectContent
    const ownedSocket = this.ownedSocket

    this.server = null
    this.activeIpcPath = null
    this.activeConnectFile = null
    this.writtenConnectContent = null
    this.ownedSocket = null
    this.tcpPort = null
    this.tcpToken = null

    const ownsUnixSocket =
      this.mode === 'unix' && ipcPath !== null
        ? await this.matchesOwnedSocket(ipcPath, ownedSocket)
        : false

    if (srv) {
      if (this.mode === 'unix' && !ownsUnixSocket) {
        // Another instance replaced the socket path; calling `srv.close()` would let libuv unlink
        // the replacement socket file. Stop accepting new clients and unref the orphaned handle.
        srv.removeAllListeners('connection')
        srv.on('connection', (socket) => socket.destroy())
        srv.unref()
      } else {
        await new Promise<void>((resolve) => srv.close(() => resolve()))
      }
    }
    if (this.mode === 'unix' && ipcPath && ownsUnixSocket) {
      if (await this.matchesOwnedSocket(ipcPath, ownedSocket)) {
        await unlink(ipcPath).catch(() => {})
      }
    }
    if (connectFile && writtenConnect !== null && (this.mode !== 'unix' || ownsUnixSocket)) {
      const current = await readFile(connectFile, 'utf8').catch(() => null)
      if (current === writtenConnect) {
        await unlink(connectFile).catch(() => {})
      }
    }
  }

  private listenUnix(server: Server, socketPath: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening)
        reject(err)
      }
      const onListening = () => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(socketPath)
    })
  }

  private async matchesOwnedSocket(
    socketPath: string,
    owned: SocketIdentity | null,
  ): Promise<boolean> {
    if (!owned) return false
    const current = await lstat(socketPath).catch(() => null)
    return (
      current !== null &&
      current.isSocket() &&
      current.dev === owned.dev &&
      current.ino === owned.ino
    )
  }

  /**
   * Points the connect file at `own` unless a running Kettu holds it. The file is read again after
   * each probe and write, so of two instances starting at once the one it does not name gives way.
   */
  private async claimConnectFile(own: TcpEndpoint): Promise<void> {
    const filePath = this.customConnectPath ?? connectDescriptorPath(this.env)
    const content = `kettu-browser-host 1\nport=${own.port}\ntoken=${own.token}\n`
    const read = () => readFile(filePath, 'utf8').catch(() => null)
    for (let attempt = 0; attempt < CONNECT_FILE_CLAIM_ATTEMPTS; attempt++) {
      const existing = await read()
      const holder = existing === null ? null : parseConnectTcpEndpoint(existing)
      if (holder?.token === own.token && holder.port === own.port) return
      if (holder && (await confirmTcpEndpoint(holder, this.probeTimeoutMs))) {
        throw busyEndpointError(`127.0.0.1:${holder.port}`)
      }
      if ((await read()) !== existing) continue
      await this.writeConnectFile(content)
    }
    await this.writeConnectFile(content)
  }

  private async writeConnectFile(content: string): Promise<void> {
    const filePath = this.customConnectPath ?? connectDescriptorPath(this.env)
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
    await writeFile(filePath, content, { encoding: 'utf8', mode: 0o600 })
    if (this.env.platform !== 'win32') {
      await chmod(filePath, 0o600).catch(() => {})
    }
    this.activeConnectFile = filePath
    this.writtenConnectContent = content
  }

  private verifyTcpToken(candidate: string): boolean {
    return this.tcpToken !== null && sameSecret(this.tcpToken, candidate)
  }

  /** Answers another starting Kettu's probe, only once it has proved it knows the token. */
  private answerProbe(socket: Socket, rec: Record<string, unknown>): void {
    const { nonce, proof } = rec
    if (
      !this.tcpToken ||
      typeof nonce !== 'string' ||
      !/^[0-9a-f]{64}$/.test(nonce) ||
      !sameSecret(probeProof(this.tcpToken, 'prober', nonce), proof)
    ) {
      socket.destroy()
      return
    }
    socket.end(
      packNativeFrame({ type: 'probeReply', proof: probeProof(this.tcpToken, 'server', nonce) }),
    )
  }

  private stopHeartbeat(conn: ExtensionConnection): void {
    const state = this.heartbeats.get(conn)
    if (!state) return
    if (state.timer) clearTimeout(state.timer)
    this.heartbeats.delete(conn)
  }

  private scheduleHeartbeat(conn: ExtensionConnection, delayMs = this.heartbeatIntervalMs): void {
    if (this.heartbeatIntervalMs <= 0 || !conn.alive) return
    if (this.connections.get(conn.instanceId) !== conn) return
    let state = this.heartbeats.get(conn)
    if (!state) {
      state = { timer: null, probing: false }
      this.heartbeats.set(conn, state)
    }
    if (state.timer) clearTimeout(state.timer)
    const waitMs = Math.max(10, delayMs)
    state.timer = setTimeout(() => {
      const active = this.heartbeats.get(conn)
      if (!active) return
      active.timer = null
      if (!conn.alive || this.connections.get(conn.instanceId) !== conn) {
        this.stopHeartbeat(conn)
        return
      }
      const idleMs = Date.now() - conn.lastInboundAt
      const minIdleBeforePing = Math.floor(this.heartbeatIntervalMs / 2)
      if (idleMs < minIdleBeforePing) {
        this.scheduleHeartbeat(conn, this.heartbeatIntervalMs - idleMs)
        return
      }
      this.runHeartbeatProbe(conn)
    }, waitMs)
    state.timer.unref?.()
  }

  private runHeartbeatProbe(conn: ExtensionConnection): void {
    if (!conn.alive || this.connections.get(conn.instanceId) !== conn) {
      this.stopHeartbeat(conn)
      return
    }
    let state = this.heartbeats.get(conn)
    if (!state) {
      state = { timer: null, probing: false }
      this.heartbeats.set(conn, state)
    }
    if (state.probing) return
    if (state.timer) {
      clearTimeout(state.timer)
      state.timer = null
    }
    state.probing = true
    void conn
      .ping(this.heartbeatTimeoutMs)
      .then((latencyMs) => {
        const active = this.heartbeats.get(conn)
        if (!active) return
        active.probing = false
        if (!conn.alive || this.connections.get(conn.instanceId) !== conn) {
          this.stopHeartbeat(conn)
          return
        }
        if (latencyMs >= this.slowPingWarnMs) {
          this.events.log?.('warn', 'Slow extension heartbeat ping', {
            instanceId: conn.instanceId,
            browserName: conn.browserName,
            profileName: conn.profileName,
            hostPid: conn.hostPid,
            latencyMs,
          })
        }
        this.scheduleHeartbeat(conn, this.heartbeatIntervalMs)
      })
      .catch((error: unknown) => {
        const active = this.heartbeats.get(conn)
        if (active) active.probing = false
        if (!conn.alive || this.connections.get(conn.instanceId) !== conn) {
          this.stopHeartbeat(conn)
          return
        }
        conn.missedHeartbeats += 1
        const errMsg = error instanceof Error ? error.message : String(error)
        this.events.log?.('warn', 'Extension heartbeat ping failed', {
          instanceId: conn.instanceId,
          browserName: conn.browserName,
          profileName: conn.profileName,
          hostPid: conn.hostPid,
          missedHeartbeats: conn.missedHeartbeats,
          maxMissedHeartbeats: this.maxMissedHeartbeats,
          lastInboundAgoMs: Math.max(0, Date.now() - conn.lastInboundAt),
          error: errMsg,
        })
        if (conn.missedHeartbeats >= this.maxMissedHeartbeats) {
          this.evictConnection(conn, 'Extension heartbeat timed out', {
            initiator: 'desktop',
            reason: 'heartbeat_timeout',
            exitCode: null,
          })
          return
        }
        // Trigger a quick confirmation probe so truly dead pipes are evicted promptly without
        // waiting another full idle interval.
        const retryDelayMs = Math.min(1_000, Math.max(10, Math.floor(this.heartbeatIntervalMs / 3)))
        this.scheduleHeartbeat(conn, retryDelayMs)
      })
  }

  private recordDisconnectHistory(instanceId: string, record: DisconnectRecord): void {
    this.lastDisconnectByInstance.delete(instanceId)
    this.lastDisconnectByInstance.set(instanceId, record)
    if (this.lastDisconnectByInstance.size > MAX_DISCONNECT_HISTORY) {
      const oldestKey = this.lastDisconnectByInstance.keys().next().value
      if (oldestKey !== undefined) this.lastDisconnectByInstance.delete(oldestKey)
    }
  }

  private finalizeDisconnect(
    conn: ExtensionConnection,
    closeReason: string,
    attribution: DisconnectAttribution,
  ): boolean {
    const current = this.connections.get(conn.instanceId)
    if (current !== conn) return false
    this.stopHeartbeat(conn)
    this.connections.delete(conn.instanceId)
    if (this.defaultInstanceId === conn.instanceId) {
      this.defaultInstanceId = this.listConnections()[0]?.instanceId ?? null
    }
    const now = Date.now()
    const info: ExtensionDisconnectInfo = {
      initiator: attribution.initiator,
      reason: attribution.reason,
      exitCode: attribution.exitCode,
      connectedDurationMs: Math.max(0, now - conn.connectedAt),
      lastInboundAgoMs: Math.max(0, now - conn.lastInboundAt),
      lastPingLatencyMs: conn.lastPingLatencyMs,
      missedHeartbeats: conn.missedHeartbeats,
      hostPid: conn.hostPid,
      hostUptimeMs: attribution.hostUptimeMs ?? null,
    }
    this.recordDisconnectHistory(conn.instanceId, { at: now, info })
    const logLevel: 'info' | 'warn' = attribution.reason === 'desktop_shutdown' ? 'info' : 'warn'
    this.events.log?.(logLevel, 'Extension IPC disconnected', {
      instanceId: conn.instanceId,
      browserName: conn.browserName,
      profileName: conn.profileName,
      hostPid: info.hostPid,
      initiator: info.initiator,
      reason: info.reason,
      exitCode: info.exitCode,
      connectedDurationMs: info.connectedDurationMs,
      lastInboundAgoMs: info.lastInboundAgoMs,
      lastPingLatencyMs: info.lastPingLatencyMs,
      missedHeartbeats: info.missedHeartbeats,
      hostUptimeMs: info.hostUptimeMs,
    })
    conn.close(closeReason)
    this.events.onDisconnect?.(conn, info)
    return true
  }

  private acceptSocket(socket: Socket): void {
    const decoder = new NativeFrameDecoder()
    const reassembler = new ExtensionChunkReassembler()
    let authenticated = this.mode === 'unix'
    let hostInfoReceived = false
    let hostBrowserId: ExternalExtensionBrowserId | null = null
    let hostPid: number | null = null
    let closingAttribution: DisconnectAttribution | null = null
    let socketErrorReason: string | null = null
    let cleanedUp = false
    let conn: ExtensionConnection | null = null

    socket.on('data', (chunk: Buffer) => {
      let frames: unknown[]
      try {
        frames = decoder.push(chunk)
      } catch (err) {
        this.events.log?.('warn', 'Dropped malformed Native Messaging frame', {
          error: err instanceof Error ? err.message : String(err),
        })
        socket.destroy()
        return
      }

      for (const raw of frames) {
        const msg = reassembler.push(raw)
        if (!msg || typeof msg !== 'object') continue
        const rec = msg as Record<string, unknown>

        if (!authenticated) {
          if (
            rec.type === 'auth' &&
            typeof rec.token === 'string' &&
            this.verifyTcpToken(rec.token)
          ) {
            authenticated = true
            continue
          }
          if (rec.type === 'probe') {
            this.answerProbe(socket, rec)
            return
          }
          socket.destroy()
          return
        }

        if (rec.type === 'hostClosing') {
          const reason = normalizeShortString(rec.reason, 120) ?? 'host_closing'
          const ioKind = normalizeShortString(rec.ioKind, 64)
          closingAttribution = {
            initiator: normalizeDisconnectInitiator(rec.initiator),
            reason: ioKind ? `${reason}:${ioKind}` : reason,
            exitCode:
              typeof rec.exitCode === 'number' && Number.isInteger(rec.exitCode)
                ? rec.exitCode
                : null,
            hostUptimeMs: normalizeNonNegativeNumber(rec.uptimeMs),
          }
          continue
        }

        if (!conn) {
          // Capture normalized host browser identity and PID emitted by kettu-browser-host before hello.
          if (rec.type === 'hostInfo') {
            if (!hostInfoReceived) {
              hostInfoReceived = true
              hostBrowserId = normalizeExternalExtensionBrowserId(rec.hostBrowserId)
              hostPid = normalizePid(rec.pid)
            }
            continue
          }
          if (rec.type !== 'hello' || typeof rec.instanceId !== 'string' || !rec.instanceId) {
            continue
          }
          const resolvedBrowser = resolveExtensionBrowserIdentity({
            hostBrowserId,
            reportedBrowserId: rec.browserId,
            reportedBrowserName: rec.browserName,
          })
          const hello: ExtensionHello = {
            instanceId: rec.instanceId,
            profileName:
              typeof rec.profileName === 'string' && rec.profileName ? rec.profileName : 'Default',
            browserId: resolvedBrowser.browserId,
            browserName: resolvedBrowser.browserName,
            browserVersion: typeof rec.browserVersion === 'string' ? rec.browserVersion : '0',
            extensionVersion:
              typeof rec.extensionVersion === 'string' ? rec.extensionVersion : '0.0.0',
            extensionId: typeof rec.extensionId === 'string' ? rec.extensionId : '',
            hostPid,
            reconnect: parseReconnectReport(rec.reconnect),
          }
          const previous = this.connections.get(hello.instanceId)
          if (previous) {
            this.stopHeartbeat(previous)
            const now = Date.now()
            this.pendingDisconnectMeta.set(previous, {
              initiator: 'desktop',
              reason: 'replaced_by_new_connection',
              exitCode: null,
            })
            this.events.log?.('info', 'Replaced existing extension IPC connection', {
              instanceId: previous.instanceId,
              previousHostPid: previous.hostPid,
              nextHostPid: hello.hostPid,
              previousConnectedDurationMs: Math.max(0, now - previous.connectedAt),
            })
            previous.close('Replaced by newer extension connection')
          }

          const priorDisconnect = this.lastDisconnectByInstance.get(hello.instanceId) ?? null
          const reconnectGapMs = priorDisconnect
            ? Math.max(0, Date.now() - priorDisconnect.at)
            : null

          conn = new ExtensionConnection(socket, hello)
          this.connections.set(hello.instanceId, conn)
          if (!this.defaultInstanceId) this.defaultInstanceId = hello.instanceId

          const initialState: ExtensionDesktopStatePayload = this.events.initialState?.(conn) ?? {
            connected: true,
            appVersion: this.appVersion,
            sessionId: null,
            sessionTitle: null,
            agentName: null,
            controlKind: 'idle',
            controlReason: null,
            activeTabId: null,
            ownedTabIds: [],
            sharedTabIds: [],
            tabControls: [],
            isolateTabs: true,
            autoTakeOverOnInteract: false,
            idleDetachMs: 60_000,
          }
          conn.sendMessage({
            type: 'welcome',
            appVersion: this.appVersion,
            ipcPath: this.activeIpcPath ?? undefined,
            ...(this.heartbeatIntervalMs > 0
              ? { heartbeatIntervalMs: this.heartbeatIntervalMs }
              : {}),
            state: initialState,
          })
          this.events.log?.(
            'info',
            reconnectGapMs !== null ? 'Extension IPC reconnected' : 'Extension IPC connected',
            {
              instanceId: conn.instanceId,
              browserName: conn.browserName,
              profileName: conn.profileName,
              extensionVersion: conn.extensionVersion,
              hostPid: conn.hostPid,
              ...(reconnectGapMs !== null ? { reconnectGapMs } : {}),
              ...(priorDisconnect
                ? {
                    previousInitiator: priorDisconnect.info.initiator,
                    previousReason: priorDisconnect.info.reason,
                    previousExitCode: priorDisconnect.info.exitCode,
                  }
                : {}),
              ...(conn.reconnectReport ? { extensionReconnect: conn.reconnectReport } : {}),
            },
          )
          this.scheduleHeartbeat(conn)
          this.events.onConnect?.(conn, reconnectGapMs)
          continue
        }

        conn.markInbound()
        this.dispatchMessage(conn, rec)
      }
    })

    const cleanup = () => {
      if (cleanedUp) return
      cleanedUp = true
      reassembler.clear()
      if (!conn) return
      this.stopHeartbeat(conn)
      const explicitMeta = this.pendingDisconnectMeta.get(conn)
      const attribution: DisconnectAttribution = explicitMeta ??
        closingAttribution ?? {
          initiator: socketErrorReason ? 'ipc' : 'host',
          reason: socketErrorReason ?? 'socket_close',
          exitCode: null,
        }
      this.finalizeDisconnect(conn, 'Extension disconnected', attribution)
    }

    socket.on('close', cleanup)
    socket.on('error', (err: NodeJS.ErrnoException) => {
      const code = typeof err.code === 'string' && err.code ? err.code : err.message
      socketErrorReason = `socket_error:${code || 'unknown'}`
      cleanup()
    })
  }

  private dispatchMessage(conn: ExtensionConnection, rec: Record<string, unknown>): void {
    switch (rec.type) {
      case 'reply':
        if (typeof rec.id === 'number') {
          conn.handleReply(
            rec.id,
            rec.ok === true,
            rec.result,
            typeof rec.error === 'string' ? rec.error : undefined,
          )
        }
        return
      case 'ping':
        if (typeof rec.ts === 'number') {
          conn.sendMessage({ type: 'pong', ts: rec.ts })
        }
        return
      case 'pong':
        if (typeof rec.ts === 'number') conn.handlePong(rec.ts)
        return
      case 'cdpEvent':
        if (typeof rec.tabId === 'number' && typeof rec.method === 'string') {
          const params =
            rec.params && typeof rec.params === 'object'
              ? (rec.params as Record<string, unknown>)
              : {}
          this.events.onCdpEvent?.(conn, rec.tabId, rec.method, params)
        }
        return
      case 'debuggerDetached':
        if (typeof rec.tabId === 'number' && typeof rec.reason === 'string') {
          const targetId = normalizeReportedTargetId(rec.targetId)
          const meta: ExtensionDebuggerDetachMeta = {}
          if (typeof rec.rawReason === 'string' && rec.rawReason.trim()) {
            meta.rawReason = rec.rawReason.trim()
          }
          if (targetId) meta.targetId = targetId
          if (typeof rec.tabActive === 'boolean') meta.tabActive = rec.tabActive
          if (typeof rec.windowFocused === 'boolean') meta.windowFocused = rec.windowFocused
          if (typeof rec.activeTabId === 'number' || rec.activeTabId === null) {
            meta.activeTabId = rec.activeTabId
          }
          if (typeof rec.devtoolsAttached === 'boolean') {
            meta.devtoolsAttached = rec.devtoolsAttached
          }
          if (typeof rec.selfInitiated === 'boolean') meta.selfInitiated = rec.selfInitiated
          const hasMeta = Object.keys(meta).length > 0
          this.events.onDebuggerDetached?.(conn, rec.tabId, rec.reason, hasMeta ? meta : undefined)
        }
        return
      case 'tabUpdated':
        if (rec.tab && typeof rec.tab === 'object') {
          const rawTab = rec.tab as ExtensionTabRecord & { targetId?: unknown }
          const normalizedTargetId = normalizeReportedTargetId(rawTab.targetId)
          const tab: ExtensionTabRecord = {
            ...rawTab,
            ...(normalizedTargetId ? { targetId: normalizedTargetId } : { targetId: undefined }),
          }
          if (!normalizedTargetId) delete tab.targetId
          this.events.onTabUpdated?.(conn, tab)
        }
        return
      case 'tabActivated':
        if (typeof rec.tabId === 'number' && typeof rec.windowId === 'number') {
          this.events.onTabActivated?.(conn, rec.tabId, rec.windowId)
        }
        return
      case 'tabRemoved':
        if (typeof rec.tabId === 'number') {
          this.events.onTabRemoved?.(conn, rec.tabId)
        }
        return
      case 'userInteract':
        if (typeof rec.tabId === 'number') {
          this.events.onUserInteract?.(conn, rec.tabId)
        }
        return
      case 'overlayConflict':
        if (
          typeof rec.tabId === 'number' &&
          typeof rec.conflictingHostId === 'string' &&
          rec.conflictingHostId.trim()
        ) {
          const targetId = normalizeReportedTargetId(rec.targetId)
          this.events.onOverlayConflict?.(conn, {
            tabId: rec.tabId,
            ...(targetId ? { targetId } : {}),
            conflictingHostId: rec.conflictingHostId.trim(),
          })
        }
        return
      case 'userAction': {
        const action = rec.action
        if (
          action === 'shareTab' ||
          action === 'revokeTab' ||
          action === 'takeOver' ||
          action === 'handBack' ||
          action === 'detachTab' ||
          action === 'focusKettu' ||
          action === 'renameProfile' ||
          action === 'openExtensionUpdate'
        ) {
          if (
            action === 'renameProfile' &&
            typeof rec.profileName === 'string' &&
            rec.profileName.trim()
          ) {
            conn.profileName = rec.profileName.trim()
          }
          const targetId = normalizeReportedTargetId(rec.targetId)
          this.events.onUserAction?.(conn, action, {
            tabId: typeof rec.tabId === 'number' ? rec.tabId : undefined,
            ...(targetId ? { targetId } : {}),
            profileName: typeof rec.profileName === 'string' ? rec.profileName : undefined,
          })
        }
        return
      }
    }
  }
}
