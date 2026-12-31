// Flattened CDP WebSocket client for Chrome 144+ native remote debugging (`DevToolsActivePort`).
// Multiplexes browser-level commands and per-tab attached sessions over one loopback WebSocket.

import type { ClientRequest } from 'node:http'
import type { Socket } from 'node:net'
import WebSocket from 'ws'
import { CHROME_APPROVAL_URL, chromeOwnsSocket } from './autoconnect-port'
import type { CdpMessageListener, CdpTarget } from './transport'

const CONNECT_TIMEOUT_MS = 15_000
const COMMAND_TIMEOUT_MS = 20_000

export interface RemoteTargetInfo {
  targetId: string
  type: string
  title: string
  url: string
  attached?: boolean
  active?: boolean
  openerId?: string
  browserContextId?: string
}

export interface BrowserVersionInfo {
  product: string
  protocolVersion: string
  userAgent: string
}

interface PendingCommand {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface AttachedSession {
  readonly targetId: string
  readonly sessionId: string
  url: string
  title: string
  destroyed: boolean
  crashed: boolean
  readonly listeners: Set<CdpMessageListener>
}

export interface ExternalCdpClientOptions {
  wsUrl: string
  connectTimeoutMs?: number
  commandTimeoutMs?: number
  onTargetCreated?: (info: RemoteTargetInfo) => void
  onTargetInfoChanged?: (info: RemoteTargetInfo) => void
  onTargetDestroyed?: (targetId: string) => void
  onSessionDetached?: (sessionId: string, targetId?: string) => void
  onClose?: (reason: string) => void
}

/**
 * Wraps one flattened CDP target session (`Target.attachToTarget` with `flatten: true`) as a
 * standard `CdpTarget` compatible with `BrowserCdp`.
 */
export class ExternalCdpTarget implements CdpTarget {
  constructor(
    private readonly client: ExternalCdpClient,
    private readonly session: AttachedSession,
  ) {}

  get targetId(): string {
    return this.session.targetId
  }

  get sessionId(): string {
    return this.session.sessionId
  }

  getURL(): string {
    return this.session.url
  }

  getTitle(): string {
    return this.session.title
  }

  updateMeta(meta: { url?: string; title?: string }): void {
    if (meta.url !== undefined) this.session.url = meta.url
    if (meta.title !== undefined) this.session.title = meta.title
  }

  isDestroyed(): boolean {
    return this.session.destroyed || !this.client.isConnected()
  }

  isCrashed(): boolean {
    return this.session.crashed
  }

  sendCommand<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (this.isDestroyed()) {
      return Promise.reject(new Error('The external browser tab is no longer attached.'))
    }
    return this.client.send<T>(method, params, this.session.sessionId)
  }

  onMessage(listener: CdpMessageListener): () => void {
    this.session.listeners.add(listener)
    return () => {
      this.session.listeners.delete(listener)
    }
  }
}

// ws can supply an already-connected socket. Never send the upgrade after timeout or reset.
function finishChromeRequest(req: ClientRequest, settled: () => boolean): void {
  const onSocket = (tcp: Socket): void => {
    const stopped = (): boolean => settled() || req.destroyed || tcp.destroyed
    const verify = async (): Promise<void> => {
      if (stopped()) return
      try {
        const port = tcp.localPort
        const verified = port !== undefined && (await chromeOwnsSocket(port, stopped))
        if (stopped()) return
        if (verified) {
          req.end()
          return
        }
      } catch {
        // A failed probe must never authorize an upgrade.
      }
      if (!stopped()) req.destroy(new Error('Could not verify the Chrome connection.'))
    }
    if (tcp.connecting) tcp.once('connect', () => void verify())
    else void verify()
  }
  if (req.socket) onSocket(req.socket)
  else req.once('socket', onSocket)
}

export class ExternalCdpClient {
  private ws: WebSocket | null = null
  private nextId = 1
  private readonly pending = new Map<number, PendingCommand>()
  private readonly sessions = new Map<string, AttachedSession>()
  private readonly sessionByTarget = new Map<string, AttachedSession>()
  private readonly targets = new Map<string, RemoteTargetInfo>()
  private closed = false

  constructor(private readonly options: ExternalCdpClientOptions) {}

  isConnected(): boolean {
    return !this.closed && this.ws !== null && this.ws.readyState === WebSocket.OPEN
  }

  async connect(): Promise<BrowserVersionInfo> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return this.getVersion()
    }
    this.closed = false
    const timeoutMs = this.options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const socket = new WebSocket(this.options.wsUrl, {
        finishRequest: (req) => {
          if (this.options.wsUrl !== CHROME_APPROVAL_URL) return req.end()
          finishChromeRequest(req, () => settled || this.closed)
        },
      })
      this.ws = socket
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          socket.terminate()
        } catch {
          // Ignore close races during timeout.
        }
        reject(
          new Error(
            'Timed out waiting for Chrome remote debugging authorization. Click Allow in Chrome and try again.',
          ),
        )
      }, timeoutMs)

      socket.once('open', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.bindSocket(socket)
        resolve()
      })

      socket.once('error', (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(new Error(`Could not connect to Chrome remote debugging: ${error.message}`))
      })

      socket.once('close', (code) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(new Error(`Chrome closed the remote debugging connection (code ${code}).`))
      })
    })

    const version = await this.getVersion()
    await this.send('Target.setDiscoverTargets', { discover: true }).catch(() => {})
    const { targetInfos } = await this.send<{ targetInfos?: RemoteTargetInfo[] }>(
      'Target.getTargets',
    )
    for (const info of targetInfos ?? []) {
      this.targets.set(info.targetId, info)
    }
    return version
  }

  private bindSocket(socket: WebSocket): void {
    socket.on('message', (data) => {
      let msg: {
        id?: number
        method?: string
        params?: Record<string, unknown>
        result?: unknown
        error?: { code?: number; message?: string }
        sessionId?: string
      }
      try {
        const text = typeof data === 'string' ? data : data.toString('utf8')
        msg = JSON.parse(text) as typeof msg
      } catch {
        return
      }

      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id)
        if (!entry) return
        this.pending.delete(msg.id)
        clearTimeout(entry.timer)
        if (msg.error) {
          entry.reject(new Error(msg.error.message || `CDP error ${msg.error.code ?? ''}`.trim()))
        } else {
          entry.resolve(msg.result ?? {})
        }
        return
      }

      if (typeof msg.method !== 'string') return
      const params = msg.params ?? {}
      if (msg.sessionId) {
        this.handleSessionEvent(msg.sessionId, msg.method, params)
      } else {
        this.handleBrowserEvent(msg.method, params)
      }
    })

    socket.on('close', (code, reasonBuf) => {
      const reason = reasonBuf.toString('utf8') || `closed (${code})`
      this.teardown(reason)
    })

    socket.on('error', (error) => {
      this.teardown(error.message)
    })
  }

  private handleBrowserEvent(method: string, params: Record<string, unknown>): void {
    if (method === 'Target.targetCreated') {
      const info = params.targetInfo as RemoteTargetInfo | undefined
      if (info?.targetId) {
        this.targets.set(info.targetId, info)
        this.options.onTargetCreated?.(info)
      }
      return
    }
    if (method === 'Target.targetInfoChanged') {
      const info = params.targetInfo as RemoteTargetInfo | undefined
      if (info?.targetId) {
        this.targets.set(info.targetId, info)
        const session = this.sessionByTarget.get(info.targetId)
        if (session) {
          if (typeof info.url === 'string') session.url = info.url
          if (typeof info.title === 'string') session.title = info.title
        }
        this.options.onTargetInfoChanged?.(info)
      }
      return
    }
    if (method === 'Target.targetDestroyed') {
      const targetId = typeof params.targetId === 'string' ? params.targetId : null
      if (!targetId) return
      this.targets.delete(targetId)
      const session = this.sessionByTarget.get(targetId)
      if (session) {
        session.destroyed = true
        this.sessionByTarget.delete(targetId)
        this.sessions.delete(session.sessionId)
      }
      this.options.onTargetDestroyed?.(targetId)
      return
    }
    if (method === 'Target.detachedFromTarget') {
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : null
      const targetId = typeof params.targetId === 'string' ? params.targetId : undefined
      if (!sessionId) return
      const session = this.sessions.get(sessionId)
      if (session) {
        session.destroyed = true
        this.sessions.delete(sessionId)
        if (this.sessionByTarget.get(session.targetId) === session) {
          this.sessionByTarget.delete(session.targetId)
        }
      }
      this.options.onSessionDetached?.(sessionId, targetId ?? session?.targetId)
    }
  }

  private handleSessionEvent(
    sessionId: string,
    method: string,
    params: Record<string, unknown>,
  ): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    if (method === 'Inspector.targetCrashed') {
      session.crashed = true
    } else if (method === 'Page.frameNavigated') {
      const frame = params.frame as { parentId?: string; url?: string } | undefined
      if (frame && !frame.parentId && typeof frame.url === 'string') {
        session.url = frame.url
      }
    } else if (method === 'Page.navigatedWithinDocument' && typeof params.url === 'string') {
      session.url = params.url
    }
    for (const listener of [...session.listeners]) {
      listener(method, params)
    }
  }

  send<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<T> {
    if (!this.isConnected() || !this.ws) {
      return Promise.reject(new Error('External Chrome is not connected.'))
    }
    const id = this.nextId++
    const payload: Record<string, unknown> = { id, method, params }
    if (sessionId) payload.sessionId = sessionId
    const timeoutMs = this.options.commandTimeoutMs ?? COMMAND_TIMEOUT_MS
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP command ${method} timed out after ${timeoutMs} ms.`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      })
      try {
        this.ws!.send(JSON.stringify(payload))
      } catch (error) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  async getVersion(): Promise<BrowserVersionInfo> {
    const raw = await this.send<{
      product?: string
      protocolVersion?: string
      userAgent?: string
    }>('Browser.getVersion')
    return {
      product: raw.product ?? 'Chrome',
      protocolVersion: raw.protocolVersion ?? '1.3',
      userAgent: raw.userAgent ?? '',
    }
  }

  async listPageTargets(): Promise<RemoteTargetInfo[]> {
    const { targetInfos } = await this.send<{ targetInfos?: RemoteTargetInfo[] }>(
      'Target.getTargets',
    )
    const pages: RemoteTargetInfo[] = []
    this.targets.clear()
    for (const info of targetInfos ?? []) {
      this.targets.set(info.targetId, info)
      if (info.type === 'page') pages.push(info)
    }
    return pages
  }

  knownTarget(targetId: string): RemoteTargetInfo | null {
    return this.targets.get(targetId) ?? null
  }

  /** Without `background`, Chrome shows the new tab and raises its window. */
  async createTarget(url: string, options: { background: boolean }): Promise<string> {
    const { targetId } = await this.send<{ targetId: string }>('Target.createTarget', {
      url,
      background: options.background,
    })
    return targetId
  }

  async attachTarget(targetId: string): Promise<ExternalCdpTarget> {
    const existing = this.sessionByTarget.get(targetId)
    if (existing && !existing.destroyed) {
      return new ExternalCdpTarget(this, existing)
    }
    const { sessionId } = await this.send<{ sessionId: string }>('Target.attachToTarget', {
      targetId,
      flatten: true,
    })
    const info = this.targets.get(targetId)
    const session: AttachedSession = {
      targetId,
      sessionId,
      url: info?.url ?? 'about:blank',
      title: info?.title ?? '',
      destroyed: false,
      crashed: false,
      listeners: new Set(),
    }
    this.sessions.set(sessionId, session)
    this.sessionByTarget.set(targetId, session)
    return new ExternalCdpTarget(this, session)
  }

  attachedTarget(targetId: string): ExternalCdpTarget | null {
    const session = this.sessionByTarget.get(targetId)
    if (!session || session.destroyed) return null
    return new ExternalCdpTarget(this, session)
  }

  async detachTarget(targetId: string): Promise<void> {
    const session = this.sessionByTarget.get(targetId)
    if (!session) return
    session.destroyed = true
    this.sessionByTarget.delete(targetId)
    this.sessions.delete(session.sessionId)
    if (this.isConnected()) {
      await this.send('Target.detachFromTarget', { sessionId: session.sessionId }).catch(() => {})
    }
  }

  async activateTarget(targetId: string): Promise<void> {
    await this.send('Target.activateTarget', { targetId })
  }

  async closeTarget(targetId: string): Promise<void> {
    await this.detachTarget(targetId)
    if (this.isConnected()) {
      await this.send('Target.closeTarget', { targetId }).catch(() => {})
    }
    this.targets.delete(targetId)
  }

  close(): void {
    this.teardown('disconnected')
  }

  private teardown(reason: string): void {
    if (this.closed) return
    this.closed = true
    const socket = this.ws
    this.ws = null
    if (
      socket &&
      (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
    ) {
      try {
        socket.close()
      } catch {
        // Ignore close errors during teardown.
      }
    }
    const err = new Error(`External Chrome connection closed: ${reason}`)
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(err)
    }
    this.pending.clear()
    for (const session of this.sessions.values()) {
      session.destroyed = true
    }
    this.sessions.clear()
    this.sessionByTarget.clear()
    this.targets.clear()
    this.options.onClose?.(reason)
  }
}
