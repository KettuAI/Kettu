// 纯 Node.js 出向主机连接池：监听私有套接字接收 remote-host 为每个已连远端主机打开的主协议端口，
// 负责并发 RPC 复用、connecting 阶段请求暂存排队、主机事件转发、断线清理与优雅关闭。

import type { Server } from 'node:net'
import type { PortChannel } from '@shared/port-channel'
import type { PortError } from '@shared/port-rpc'
import { DEVICE_ID } from '@shared/remote/device'
import type { HostStatus } from '@shared/remote/hosts'
import { listenPorts, privateSocketPath, type SocketPath } from '@shared/socket-port'

/** 远端主机处于首次 connecting 状态时，请求最多等待的毫秒数。 */
export const DAEMON_HOLD_MS = 20_000

/** Maximum time a newly accepted host-pool connection may wait before completing its handshake. */
export const DAEMON_HANDSHAKE_MS = 10_000

/** Maximum number of concurrent unhandshaked connections accepted by the host pool. */
export const MAX_PENDING_HANDSHAKES = 64

/**
 * Fallback ceiling for in-flight RPCs to a connected host; exceeds the 2 min dispatch timeout
 * plus 10 min late-adoption window so legitimate slow bridge calls are never cut short.
 */
export const DAEMON_CALL_TIMEOUT_MS = 15 * 60_000

/** 单台远端主机最多暂存的等待中请求数量，超出则直接返回离线错误。 */
const MAX_HELD = 500

/** 停止连接池时等待监听套接字关闭的最长毫秒数。 */
const CLOSE_WAIT_MS = 2_000

type Answer = { type: 'response'; result: unknown } | { type: 'error'; error: PortError }

interface InFlight {
  hostId: string
  timer: ReturnType<typeof setTimeout>
  answer(answer: Answer): void
}

interface Held {
  method: string
  params: unknown
  timer: ReturnType<typeof setTimeout>
  answer(answer: Answer): void
}

export interface DaemonHostPoolOptions {
  /** 测试可注入自定义等待超时毫秒数。 */
  holdMs?: number
  /** Custom handshake timeout (ms) for newly accepted connections; defaults to DAEMON_HANDSHAKE_MS. */
  handshakeMs?: number
  /** Custom cap on concurrent unhandshaked connections; defaults to MAX_PENDING_HANDSHAKES. */
  maxPendingHandshakes?: number
  /** Custom fallback timeout (ms) for in-flight RPCs; defaults to DAEMON_CALL_TIMEOUT_MS. */
  callTimeoutMs?: number
  /** 远端主机主协议端口建连完成。 */
  opened?(hostId: string): void
  /** 远端主机主协议端口断开。 */
  ended?(hostId: string): void
  /** 收到远端主机事件（如 session.summary / session.removed）。 */
  event?(hostId: string, event: unknown): void
  /** 收到远端主机 resync 通知。 */
  resync?(hostId: string): void
  /** 告警日志回调。 */
  warn?(message: string): void
}

function offlineError(): PortError {
  return {
    code: 'host_offline',
    message: 'Host is offline.',
    log: 'The host is not connected',
  }
}

function endedError(): PortError {
  return {
    code: 'host_restarted',
    message: 'The connection to the host ended.',
    log: 'The connection to the host ended',
  }
}

function timeoutError(method: string, timeoutMs: number): PortError {
  return {
    code: 'timeout',
    message: 'The remote host request timed out.',
    log: `Remote host request "${method}" timed out after ${timeoutMs} ms`,
  }
}

/** 校验 remote-host 连入时的首条握手包。 */
function parseConnectMessage(data: unknown): string | null {
  if (typeof data !== 'object' || data === null) return null
  const { type, hostId } = data as { type?: unknown; hostId?: unknown }
  if (type !== 'daemon-host:connect') return null
  if (typeof hostId !== 'string' || !DEVICE_ID.test(hostId)) return null
  return hostId
}

export class DaemonHostPool {
  private readonly hosts = new Map<string, PortChannel>()
  private readonly pendingPorts = new Map<PortChannel, ReturnType<typeof setTimeout>>()
  private readonly inFlight = new Map<number, InFlight>()
  private readonly held = new Map<string, Held[]>()
  /** 当前正在连接中的主机集合；在集合内的离线调用进入暂存队列而非立即失败。 */
  private connecting = new Set<string>()
  private nextId = 1
  private folder: SocketPath | null = null
  private server: Server | null = null
  private closed = false

  constructor(private readonly options: DaemonHostPoolOptions = {}) {}

  /** 当前监听的私有套接字路径；未启动或已停止时为 null。 */
  get socketPath(): string | null {
    return this.folder?.path ?? null
  }

  /** 启动私有套接字监听，供 remote-host 通过 openMainPort 回连。 */
  async start(): Promise<string> {
    if (this.closed) throw new Error('DaemonHostPool is closed')
    if (this.folder && this.server) return this.folder.path
    const folder = await privateSocketPath('host-pool')
    try {
      const server = await listenPorts(folder.path, (port) => this.accept(port))
      this.folder = folder
      this.server = server
      return folder.path
    } catch (error) {
      await folder.remove().catch(() => {})
      throw error
    }
  }

  /** 返回当前持有活跃主协议端口的远端主机 id 列表。 */
  openHosts(): string[] {
    return [...this.hosts.keys()]
  }

  /** 直接注册一个已建立的远端主机端口（用于套接字握手完成后或单元测试）。 */
  opened(hostId: string, port: PortChannel): void {
    if (this.closed) {
      port.close()
      return
    }
    const previous = this.hosts.get(hostId)
    if (previous) this.ended(hostId, previous)
    this.hosts.set(hostId, port)
    port.onMessage((data) => this.fromHost(hostId, port, data))
    port.onClose(() => {
      if (this.hosts.get(hostId) === port) this.ended(hostId, port)
    })
    for (const item of this.held.get(hostId)?.splice(0) ?? []) {
      clearTimeout(item.timer)
      this.send(item.answer, hostId, item.method, item.params)
    }
    this.held.delete(hostId)
    this.options.opened?.(hostId)
  }

  /** 同步最新远端主机连接状态；不再处于 connecting 状态的主机立即释放失败其暂存请求。 */
  connections(hosts: readonly HostStatus[] | null): void {
    this.connecting = new Set(
      (hosts ?? []).filter((host) => host.connection.state === 'connecting').map((host) => host.id),
    )
    for (const hostId of [...this.held.keys()]) {
      if (!this.connecting.has(hostId)) this.failHeld(hostId)
    }
  }

  /** 向指定远端主机发起一次主协议 RPC 请求；若主机正在连接则按超时排队等待。 */
  call(hostId: string, method: string, params: unknown): Promise<unknown> {
    if (this.closed) return Promise.reject(offlineError())
    return new Promise((resolve, reject) => {
      const answer = (reply: Answer): void => {
        if (reply.type === 'response') resolve(reply.result)
        else reject(reply.error)
      }
      if (this.hosts.has(hostId)) {
        this.send(answer, hostId, method, params)
        return
      }
      const list = this.held.get(hostId) ?? []
      if (!this.connecting.has(hostId) || list.length >= MAX_HELD) {
        answer({ type: 'error', error: offlineError() })
        return
      }
      const held: Held = {
        method,
        params,
        answer,
        timer: setTimeout(() => {
          const waiting = this.held.get(hostId)
          const index = waiting?.indexOf(held) ?? -1
          if (index < 0) return
          waiting!.splice(index, 1)
          if (waiting!.length === 0) this.held.delete(hostId)
          answer({ type: 'error', error: offlineError() })
        }, this.options.holdMs ?? DAEMON_HOLD_MS),
      }
      list.push(held)
      this.held.set(hostId, list)
    })
  }

  /** 关闭所有远端连接、清理暂存请求并移除私有监听套接字。 */
  async stop(): Promise<void> {
    this.closed = true
    for (const [hostId, port] of [...this.hosts]) this.ended(hostId, port)
    for (const [id, request] of [...this.inFlight]) {
      clearTimeout(request.timer)
      this.inFlight.delete(id)
      request.answer({ type: 'error', error: endedError() })
    }
    for (const hostId of [...this.held.keys()]) this.failHeld(hostId)
    for (const port of [...this.pendingPorts.keys()]) {
      this.clearPending(port)
      port.close()
    }
    const server = this.server
    this.server = null
    if (server) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, CLOSE_WAIT_MS)
        server.close(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
    const folder = this.folder
    this.folder = null
    await folder?.remove().catch((error: unknown) => {
      this.options.warn?.(`Could not remove host pool socket folder: ${(error as Error).message}`)
    })
  }

  private clearPending(port: PortChannel): boolean {
    const timer = this.pendingPorts.get(port)
    if (timer === undefined) return false
    clearTimeout(timer)
    this.pendingPorts.delete(port)
    return true
  }

  private accept(port: PortChannel): void {
    if (this.closed) {
      port.close()
      return
    }
    const maxPending = this.options.maxPendingHandshakes ?? MAX_PENDING_HANDSHAKES
    if (this.pendingPorts.size >= maxPending) {
      this.options.warn?.(
        `Rejected a host pool connection: pending handshake limit (${maxPending}) reached`,
      )
      port.close()
      return
    }
    const handshakeMs = this.options.handshakeMs ?? DAEMON_HANDSHAKE_MS
    const timer = setTimeout(() => {
      if (!this.clearPending(port)) return
      this.options.warn?.(
        `Closed a host pool connection that did not complete handshake within ${handshakeMs} ms`,
      )
      port.close()
    }, handshakeMs)
    this.pendingPorts.set(port, timer)
    port.onClose(() => {
      this.clearPending(port)
    })
    port.onMessage((data) => {
      if (!this.clearPending(port)) return
      const hostId = parseConnectMessage(data)
      if (!hostId) {
        this.options.warn?.('Closed a host pool connection with an invalid handshake')
        port.close()
        return
      }
      this.opened(hostId, port)
    })
  }

  private send(
    answer: (reply: Answer) => void,
    hostId: string,
    method: string,
    params: unknown,
  ): void {
    const port = this.hosts.get(hostId)
    if (!port) {
      answer({ type: 'error', error: offlineError() })
      return
    }
    const id = this.nextId++
    const timeoutMs = this.options.callTimeoutMs ?? DAEMON_CALL_TIMEOUT_MS
    const timer = setTimeout(() => {
      const request = this.inFlight.get(id)
      if (!request) return
      this.inFlight.delete(id)
      request.answer({ type: 'error', error: timeoutError(method, timeoutMs) })
    }, timeoutMs)
    this.inFlight.set(id, { hostId, timer, answer })
    try {
      port.send({ type: 'request', id, method, params })
    } catch (error) {
      clearTimeout(timer)
      if (this.inFlight.delete(id)) {
        answer({
          type: 'error',
          error: { code: 'invalid_params', message: (error as Error).message },
        })
      }
    }
  }

  private failHeld(hostId: string): void {
    const list = this.held.get(hostId) ?? []
    this.held.delete(hostId)
    for (const item of list) {
      clearTimeout(item.timer)
      item.answer({ type: 'error', error: offlineError() })
    }
  }

  private ended(hostId: string, port: PortChannel): void {
    this.hosts.delete(hostId)
    port.close()
    this.options.ended?.(hostId)
    for (const [id, request] of [...this.inFlight]) {
      if (request.hostId !== hostId) continue
      clearTimeout(request.timer)
      this.inFlight.delete(id)
      request.answer({ type: 'error', error: endedError() })
    }
  }

  private fromHost(hostId: string, port: PortChannel, data: unknown): void {
    if (this.hosts.get(hostId) !== port || typeof data !== 'object' || data === null) return
    const message = data as Record<string, unknown>
    if (message.type === 'response' || message.type === 'error') {
      const request = typeof message.id === 'number' ? this.inFlight.get(message.id) : undefined
      if (!request || request.hostId !== hostId) return
      clearTimeout(request.timer)
      this.inFlight.delete(message.id as number)
      if (message.type === 'response') {
        request.answer({ type: 'response', result: message.result })
      } else {
        const err = message.error as Partial<PortError> | undefined
        request.answer({
          type: 'error',
          error: {
            code: typeof err?.code === 'string' ? (err.code as PortError['code']) : 'internal',
            message: typeof err?.message === 'string' ? err.message : 'Remote host error',
            ...(typeof err?.log === 'string' ? { log: err.log } : {}),
          },
        })
      }
      return
    }
    if (message.type === 'resync') {
      this.options.resync?.(hostId)
      return
    }
    if (message.type !== 'event' || typeof message.event !== 'object' || message.event === null) {
      return
    }
    const event = message.event as { type?: unknown }
    // 无头 daemon 不会上报 browser 能力，若远端仍发来 browser.call 则防御性忽略。
    if (event.type === 'browser.call') {
      this.options.warn?.(`Ignored unexpected browser.call from remote host ${hostId}`)
      return
    }
    this.options.event?.(hostId, event)
  }
}
