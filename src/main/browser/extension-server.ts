// Local IPC server receiving Native Messaging connections relayed by `kettu-browser-host`.
// Supports multi-profile connections, Unix Domain Socket (0600) on macOS/Linux, authenticated
// loopback TCP on Windows (and tests), and 768 KiB chunked request/event multiplexing.

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, unlink, writeFile } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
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
  isolateTabs: boolean
  autoTakeOverOnInteract: boolean
  idleDetachMs: number | null
  /** 当桌面端尚无聚焦普通会话、共享标签暂存等待绑定下一个会话时为 true。 */
  pendingShare?: boolean
  /** 最近一次扩展端操作的执行结果与错误提示（供弹窗展示，旧版扩展可忽略）。 */
  actionFeedback?: ExternalActionFeedback | null
}

export interface ExtensionHello {
  instanceId: string
  profileName: string
  browserId: ExternalExtensionBrowserId | null
  browserName: string
  browserVersion: string
  extensionVersion: string
  extensionId: string
}

export type ExtensionUserAction =
  'shareTab' | 'revokeTab' | 'takeOver' | 'handBack' | 'detachTab' | 'focusKettu' | 'renameProfile'

export interface ExtensionServerEvents {
  onConnect?(conn: ExtensionConnection): void
  onDisconnect?(conn: ExtensionConnection): void
  onCdpEvent?(
    conn: ExtensionConnection,
    tabId: number,
    method: string,
    params: Record<string, unknown>,
  ): void
  onDebuggerDetached?(conn: ExtensionConnection, tabId: number, reason: string): void
  onTabUpdated?(conn: ExtensionConnection, tab: ExtensionTabRecord): void
  onTabRemoved?(conn: ExtensionConnection, tabId: number): void
  onUserInteract?(conn: ExtensionConnection, tabId: number): void
  onUserAction?(
    conn: ExtensionConnection,
    action: ExtensionUserAction,
    data: { tabId?: number; profileName?: string },
  ): void
  initialState?(conn: ExtensionConnection): ExtensionDesktopStatePayload
  log?(level: 'info' | 'warn', message: string, data?: Record<string, unknown>): void
}

interface PendingReq {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
}

export class ExtensionConnection {
  readonly instanceId: string
  profileName: string
  readonly browserId: ExternalExtensionBrowserId | null
  readonly browserName: string
  readonly browserVersion: string
  readonly extensionVersion: string
  readonly extensionId: string
  private readonly socket: Socket
  private readonly pending = new Map<number, PendingReq>()
  private readonly pingWaiters = new Map<number, () => void>()
  private nextId = 1
  private closed = false

  constructor(socket: Socket, hello: ExtensionHello) {
    this.socket = socket
    this.instanceId = hello.instanceId
    this.profileName = hello.profileName
    this.browserId = hello.browserId
    this.browserName = hello.browserName
    this.browserVersion = hello.browserVersion
    this.extensionVersion = hello.extensionVersion
    this.extensionId = hello.extensionId
  }

  get alive(): boolean {
    return !this.closed && !this.socket.destroyed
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
    const ts = Date.now()
    return new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pingWaiters.delete(ts)
        reject(new Error('Extension ping timed out'))
      }, timeoutMs)
      this.pingWaiters.set(ts, () => {
        clearTimeout(timer)
        resolve(Date.now() - ts)
      })
      this.sendMessage({ type: 'ping', ts })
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
    waiter()
  }

  close(reason = 'Extension connection closed'): void {
    if (this.closed) return
    this.closed = true
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(new Error(reason))
    }
    this.pending.clear()
    this.pingWaiters.clear()
    if (!this.socket.destroyed) this.socket.destroy()
  }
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
}

export class ExtensionServer {
  private readonly appVersion: string
  private readonly env: NativeHostEnv
  private readonly events: ExtensionServerEvents
  private readonly mode: 'unix' | 'tcp'
  private readonly customSocketPath?: string
  private readonly customConnectPath?: string

  private server: Server | null = null
  private activeIpcPath: string | null = null
  private activeConnectFile: string | null = null
  private tcpPort: number | null = null
  private tcpToken: string | null = null

  private readonly connections = new Map<string, ExtensionConnection>()
  private defaultInstanceId: string | null = null

  constructor(options: ExtensionServerOptions) {
    this.appVersion = options.appVersion
    this.env = options.env ?? currentNativeHostEnv()
    this.events = options.events ?? {}
    this.mode = options.transport ?? (this.env.platform === 'win32' ? 'tcp' : 'unix')
    this.customSocketPath = options.socketPath
    this.customConnectPath = options.connectFilePath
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

  getConnection(instanceId?: string | null): ExtensionConnection | null {
    if (instanceId) {
      const exact = this.connections.get(instanceId)
      if (exact?.alive) return exact
    }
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

  async start(): Promise<void> {
    if (this.server) return

    const server = createServer((socket) => this.acceptSocket(socket))

    if (this.mode === 'unix') {
      const socketPath = this.customSocketPath ?? defaultUnixSocketPath(this.env)
      await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 })
      await unlink(socketPath).catch(() => {})
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(socketPath, () => {
          server.off('error', reject)
          resolve()
        })
      })
      await chmod(socketPath, 0o600).catch(() => {})
      this.activeIpcPath = socketPath
      await this.writeConnectFile(`kettu-browser-host 1\nsocket=${socketPath}\n`)
    } else {
      const token = randomBytes(32).toString('hex')
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject)
          resolve()
        })
      })
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      this.tcpPort = port
      this.tcpToken = token
      this.activeIpcPath = `127.0.0.1:${port}`
      await this.writeConnectFile(`kettu-browser-host 1\nport=${port}\ntoken=${token}\n`)
    }

    this.server = server
    server.on('error', (err) => {
      this.events.log?.('warn', 'Extension IPC server error', { error: err.message })
    })
  }

  async close(): Promise<void> {
    for (const conn of this.connections.values()) {
      conn.close('Kettu desktop shutting down')
    }
    this.connections.clear()
    this.defaultInstanceId = null

    if (this.server) {
      const srv = this.server
      this.server = null
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
    if (this.mode === 'unix' && this.activeIpcPath) {
      await unlink(this.activeIpcPath).catch(() => {})
    }
    if (this.activeConnectFile) {
      await unlink(this.activeConnectFile).catch(() => {})
      this.activeConnectFile = null
    }
    this.activeIpcPath = null
    this.tcpPort = null
    this.tcpToken = null
  }

  private async writeConnectFile(content: string): Promise<void> {
    const filePath = this.customConnectPath ?? connectDescriptorPath(this.env)
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
    await writeFile(filePath, content, { encoding: 'utf8', mode: 0o600 })
    if (this.env.platform !== 'win32') {
      await chmod(filePath, 0o600).catch(() => {})
    }
    this.activeConnectFile = filePath
  }

  private verifyTcpToken(candidate: string): boolean {
    if (!this.tcpToken) return false
    const expected = Buffer.from(this.tcpToken, 'utf8')
    const actual = Buffer.from(candidate, 'utf8')
    if (expected.length !== actual.length) return false
    return timingSafeEqual(expected, actual)
  }

  private acceptSocket(socket: Socket): void {
    const decoder = new NativeFrameDecoder()
    const reassembler = new ExtensionChunkReassembler()
    let authenticated = this.mode === 'unix'
    let hostInfoReceived = false
    let hostBrowserId: ExternalExtensionBrowserId | null = null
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
          socket.destroy()
          return
        }

        if (!conn) {
          // 接收 kettu-browser-host 在转发 hello 之前主动上报的规范宿主浏览器标识（仅采信首个 hostInfo）。
          if (rec.type === 'hostInfo') {
            if (!hostInfoReceived) {
              hostInfoReceived = true
              hostBrowserId = normalizeExternalExtensionBrowserId(rec.hostBrowserId)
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
          }
          const previous = this.connections.get(hello.instanceId)
          if (previous) previous.close('Replaced by newer extension connection')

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
            isolateTabs: true,
            autoTakeOverOnInteract: false,
            idleDetachMs: 60_000,
          }
          conn.sendMessage({
            type: 'welcome',
            appVersion: this.appVersion,
            ipcPath: this.activeIpcPath ?? undefined,
            state: initialState,
          })
          this.events.onConnect?.(conn)
          continue
        }

        this.dispatchMessage(conn, rec)
      }
    })

    const cleanup = () => {
      reassembler.clear()
      if (!conn) return
      const current = this.connections.get(conn.instanceId)
      if (current === conn) {
        this.connections.delete(conn.instanceId)
        if (this.defaultInstanceId === conn.instanceId) {
          this.defaultInstanceId = this.listConnections()[0]?.instanceId ?? null
        }
        conn.close('Extension disconnected')
        this.events.onDisconnect?.(conn)
      }
    }

    socket.on('close', cleanup)
    socket.on('error', cleanup)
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
          this.events.onDebuggerDetached?.(conn, rec.tabId, rec.reason)
        }
        return
      case 'tabUpdated':
        if (rec.tab && typeof rec.tab === 'object') {
          this.events.onTabUpdated?.(conn, rec.tab as ExtensionTabRecord)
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
      case 'userAction': {
        const action = rec.action
        if (
          action === 'shareTab' ||
          action === 'revokeTab' ||
          action === 'takeOver' ||
          action === 'handBack' ||
          action === 'detachTab' ||
          action === 'focusKettu' ||
          action === 'renameProfile'
        ) {
          if (
            action === 'renameProfile' &&
            typeof rec.profileName === 'string' &&
            rec.profileName.trim()
          ) {
            conn.profileName = rec.profileName.trim()
          }
          this.events.onUserAction?.(conn, action, {
            tabId: typeof rec.tabId === 'number' ? rec.tabId : undefined,
            profileName: typeof rec.profileName === 'string' ? rec.profileName : undefined,
          })
        }
        return
      }
    }
  }
}
