// 插件受控回环端口转发管理器（客户端侧）：
// - 允许持有 `remote.forward` 权限的插件打开本机 `127.0.0.1:<localPort>` -> 目标配对主机 `core:forward` (`127.0.0.1:<remotePort>`) 的受控隧道；
// - 开隧道前通过 Data Lane `core:forward` 预检目标主机策略，目标主机未开启「端口隧道」时立即返回 `forbidden` 错误；
// - 严格按 `pluginId` 归属隔离（跨插件关闭拒绝），并同步投影为 `ActiveUserForwardTunnel` 供「设置 › 远程访问」实时可见与一键「断开全部」关闭；
// - 插件被禁用或卸载时自动关闭并清理该插件归属的全部残留隧道与本地回环监听套接字。

import net from 'node:net'
import type { PluginRemoteForwardTunnel } from '@shared/plugin-remote'
import { PortRequestError } from '@shared/port-rpc'
import type { LaneTarget } from '@shared/remote/data-lane'
import type { MuxStream } from '@shared/remote/stream-mux'
import type { ClientForwardTunnel } from '@shared/remote/transfers'
import {
  isValidForwardHost,
  isValidForwardPort,
  MAX_USER_FORWARDS_PER_DEVICE,
  type ActiveUserForwardTunnel,
} from '@shared/remote/user-forwards'
import type { LogFn } from '../agent-host/storage'
import type { OpenDataStreamOptions } from './data-lane'

const LOOPBACK_V4 = '127.0.0.1'

export type PluginForwardOpenDataStreamFn = (
  hostId: string,
  target: LaneTarget,
  meta?: Record<string, unknown>,
  options?: OpenDataStreamOptions,
) => Promise<MuxStream>

export interface PluginForwardsManagerOptions {
  openDataStream: PluginForwardOpenDataStreamFn
  /** 判断目标本地端口是否为 Kettu 内部保留端口，防止插件占用内部服务端口。 */
  isBlockedLocalPort?: (port: number) => boolean
  /** 查询插件友好展示名称，供设置页活跃隧道摘要展示。 */
  pluginNameOf?: (pluginId: string) => string
  /** 查询目标主机当前传输路径（direct / relay），用于设置页活跃隧道展示。 */
  viaOfHost?: (hostId: string) => 'direct' | 'relay'
  /** 单插件最大并发受控隧道数，默认与设备上限一致（64）。 */
  maxPerPlugin?: number
  /** 活跃隧道集合变化时的回调（用于合并推送至「设置 › 远程访问」）。 */
  onChanged?: () => void
  log?: LogFn
}

interface ManagedPluginTunnel {
  readonly id: string
  readonly pluginId: string
  readonly hostId: string
  readonly localHost: '127.0.0.1'
  readonly localPort: number
  readonly remoteHost: string
  readonly remotePort: number
  readonly createdAt: number
  readonly via: 'direct' | 'relay'
  readonly server: net.Server
  readonly activeBridges: Set<() => void>
  closed: boolean
}

function listenLoopback(
  port: number,
  onConnection: (socket: net.Socket) => void,
): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer({ allowHalfOpen: true }, onConnection)
    const onError = (error: NodeJS.ErrnoException): void => {
      server.close()
      reject(error)
    }
    server.once('error', onError)
    server.listen({ host: LOOPBACK_V4, port, exclusive: true }, () => {
      server.off('error', onError)
      const address = server.address()
      const bound = typeof address === 'object' && address ? address.port : null
      if (bound === null) {
        server.close()
        reject(new Error('Loopback tunnel listener bound without a TCP port'))
        return
      }
      resolve({ server, port: bound })
    })
  })
}

/** 将一条本地 TCP socket 与一条远端 `core:forward` `MuxStream` 双向信用背压桥接。 */
function bridgeLocalSocketToMux(
  socket: net.Socket,
  stream: MuxStream,
  onDone: () => void,
): () => void {
  let cleaned = false
  let streamEnded = false
  let socketEnded = false
  let waitingDrain = false
  let deferredConsume = 0
  let pendingSocketWrites = 0
  let socketToStreamChain: Promise<void> = Promise.resolve()

  const flushDrain = (): void => {
    waitingDrain = false
    if (cleaned || deferredConsume <= 0) return
    const bytes = deferredConsume
    deferredConsume = 0
    stream.consume(bytes)
  }

  const cleanup = (): void => {
    if (cleaned) return
    cleaned = true
    socket.off('drain', flushDrain)
    onDone()
  }

  const teardown = (reason?: string): void => {
    if (cleaned) return
    cleanup()
    if (!socket.destroyed) socket.destroy()
    if (!stream.closed) {
      void stream
        .cancel({ code: 'unavailable', message: reason ?? 'Plugin tunnel closed' })
        .catch(() => {})
    }
  }

  // 1. 远端 MuxStream -> 本地 TCP Socket
  stream.onData((chunk) => {
    if (cleaned || streamEnded || chunk.length === 0) return
    if (socket.destroyed || !socket.writable) {
      teardown('Local tunnel socket is no longer writable')
      return
    }
    const ok = socket.write(chunk)
    if (ok) {
      if (waitingDrain) deferredConsume += chunk.length
      else stream.consume(chunk.length)
    } else {
      deferredConsume += chunk.length
      if (!waitingDrain) {
        waitingDrain = true
        socket.once('drain', flushDrain)
      }
    }
  })

  stream.onEnd(() => {
    if (cleaned || streamEnded) return
    streamEnded = true
    if (!socket.destroyed && socket.writable) socket.end()
    if (socketEnded && socket.destroyed) cleanup()
  })

  stream.onClose((error) => {
    if (cleaned) return
    if (error || !(streamEnded && socketEnded)) {
      cleanup()
      if (!socket.destroyed) socket.destroy()
    } else {
      cleanup()
    }
  })

  // 2. 本地 TCP Socket -> 远端 MuxStream
  socket.on('data', (buf: Buffer) => {
    if (cleaned || socketEnded || buf.length === 0) return
    const payload = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    pendingSocketWrites++
    if (pendingSocketWrites > 0 || stream.sendCredit < payload.length) {
      socket.pause()
    }
    socketToStreamChain = socketToStreamChain
      .then(async () => {
        if (cleaned) return
        await stream.write(payload)
      })
      .catch(() => {
        if (!cleaned) {
          cleanup()
          if (!socket.destroyed) socket.destroy()
        }
        if (!stream.closed) {
          void stream.cancel().catch(() => {})
        }
      })
      .finally(() => {
        pendingSocketWrites--
        if (!cleaned && !socketEnded && pendingSocketWrites === 0 && !socket.destroyed) {
          socket.resume()
        }
      })
  })

  socket.on('end', () => {
    if (cleaned || socketEnded) return
    socketEnded = true
    socketToStreamChain = socketToStreamChain
      .then(async () => {
        if (cleaned) return
        if (!stream.closed && !stream.localEnded) await stream.end()
      })
      .catch(() => {
        if (!cleaned) {
          cleanup()
          if (!socket.destroyed) socket.destroy()
        }
        if (!stream.closed) {
          void stream.cancel().catch(() => {})
        }
      })
  })

  socket.on('error', () => {
    // 错误后紧随 close 事件统一清理
  })

  socket.on('close', () => {
    if (cleaned) return
    if (streamEnded && socketEnded) {
      void socketToStreamChain.finally(() => cleanup())
      return
    }
    teardown('Local tunnel socket closed unexpectedly')
  })

  socket.resume()
  return () => teardown('Plugin tunnel closed')
}

export class PluginForwardsManager {
  private readonly tunnels = new Map<string, ManagedPluginTunnel>()
  private readonly maxPerPlugin: number
  private nextId = 1

  constructor(private readonly options: PluginForwardsManagerOptions) {
    this.maxPerPlugin = options.maxPerPlugin ?? MAX_USER_FORWARDS_PER_DEVICE
  }

  /**
   * 为指定插件打开一条受控本机回环映射到目标主机回环端口的隧道。
   * 建监听前先向目标主机发起 `core:forward` 策略预检：若目标主机未开启「端口隧道」或屏蔽该端口，
   * 立即抛出保留 `forbidden` 错误码的 `PortRequestError`，且绝不残留本机监听端口。
   */
  async open(
    pluginId: string,
    params: { hostId: string; remoteHost?: string; remotePort: number; localPort?: number },
  ): Promise<PluginRemoteForwardTunnel> {
    if (!params.hostId || typeof params.hostId !== 'string') {
      throw new PortRequestError({ code: 'invalid_params', message: 'hostId must be non-empty' })
    }
    const remoteHost = params.remoteHost?.trim() || LOOPBACK_V4
    if (!isValidForwardHost(remoteHost)) {
      throw new PortRequestError({
        code: 'invalid_params',
        message: 'remoteHost must be a valid loopback or LAN host address',
      })
    }
    if (!isValidForwardPort(params.remotePort)) {
      throw new PortRequestError({
        code: 'invalid_params',
        message: 'remotePort must be an integer between 1 and 65535',
      })
    }
    const requestedLocalPort = params.localPort ?? 0
    if (requestedLocalPort !== 0) {
      if (!isValidForwardPort(requestedLocalPort)) {
        throw new PortRequestError({
          code: 'invalid_params',
          message: 'localPort must be 0 or an integer between 1 and 65535',
        })
      }
      if (this.options.isBlockedLocalPort?.(requestedLocalPort)) {
        throw new PortRequestError({
          code: 'forbidden',
          message: `Local port ${requestedLocalPort} is reserved by Kettu`,
        })
      }
    }

    let ownedCount = 0
    for (const tunnel of this.tunnels.values()) {
      if (tunnel.pluginId === pluginId) ownedCount++
    }
    if (ownedCount >= this.maxPerPlugin) {
      throw new PortRequestError({
        code: 'busy',
        message: `Plugin ${pluginId} reached maximum concurrent tunnels (${this.maxPerPlugin})`,
      })
    }

    // 预检目标主机策略与目标端口可达性：若目标主机未开启「端口隧道」，直接透传 `forbidden` 错误。
    const probeStream = await this.options.openDataStream(
      params.hostId,
      { kind: 'core', service: 'forward' },
      { host: remoteHost, port: params.remotePort },
    )
    // 预检通过后立即释放探测流，避免空占目标主机连接槽位。
    void probeStream
      .cancel({ code: 'unavailable', message: 'Forward policy preflight complete' })
      .catch(() => {})

    const id = `pfwd-${this.nextId++}`
    const createdAt = Date.now()
    const via = this.options.viaOfHost?.(params.hostId) ?? 'relay'
    const activeBridges = new Set<() => void>()

    let managed: ManagedPluginTunnel | null = null
    const bound = await listenLoopback(requestedLocalPort, (socket) => {
      if (!managed || managed.closed) {
        socket.destroy()
        return
      }
      // 立即暂停读取，待远端 Data Lane 流握手通过并完成事件绑定后再恢复，避免丢失首包。
      socket.pause()
      const tunnelRef = managed
      void this.options
        .openDataStream(
          tunnelRef.hostId,
          { kind: 'core', service: 'forward' },
          { host: tunnelRef.remoteHost, port: tunnelRef.remotePort },
        )
        .then(
          (stream) => {
            if (tunnelRef.closed || socket.destroyed) {
              socket.destroy()
              void stream.cancel({ code: 'unavailable', message: 'Tunnel closed' }).catch(() => {})
              return
            }
            const closeBridge = bridgeLocalSocketToMux(socket, stream, () => {
              tunnelRef.activeBridges.delete(closeBridge)
            })
            tunnelRef.activeBridges.add(closeBridge)
          },
          (error: unknown) => {
            this.options.log?.(
              'warn',
              `Plugin tunnel ${tunnelRef.id} failed opening forward stream: ${
                error instanceof Error ? error.message : String(error)
              }`,
            )
            if (!socket.destroyed) socket.destroy()
          },
        )
    })

    bound.server.on('error', (error) => {
      this.options.log?.('warn', `Plugin tunnel ${id} listener error: ${error.message}`)
    })

    managed = {
      id,
      pluginId,
      hostId: params.hostId,
      localHost: LOOPBACK_V4,
      localPort: bound.port,
      remoteHost,
      remotePort: params.remotePort,
      createdAt,
      via,
      server: bound.server,
      activeBridges,
      closed: false,
    }
    this.tunnels.set(id, managed)
    this.options.onChanged?.()

    return this.toPublicTunnel(managed)
  }

  /** 仅允许关闭归属当前 `pluginId` 的隧道；跨插件 ID 拒绝并抛出 `forbidden`。 */
  close(pluginId: string, tunnelId: string): void {
    const tunnel = this.tunnels.get(tunnelId)
    if (!tunnel) {
      throw new PortRequestError({
        code: 'not_found',
        message: `Forward tunnel "${tunnelId}" was not found`,
      })
    }
    if (tunnel.pluginId !== pluginId) {
      throw new PortRequestError({
        code: 'forbidden',
        message: `Forward tunnel "${tunnelId}" does not belong to plugin ${pluginId}`,
      })
    }
    this.teardownTunnel(tunnel)
    this.options.onChanged?.()
  }

  /** 仅返回归属指定 `pluginId` 的活跃隧道列表。 */
  list(pluginId: string): PluginRemoteForwardTunnel[] {
    const out: PluginRemoteForwardTunnel[] = []
    for (const tunnel of this.tunnels.values()) {
      if (tunnel.pluginId === pluginId && !tunnel.closed) {
        out.push(this.toPublicTunnel(tunnel))
      }
    }
    out.sort((a, b) => a.createdAt - b.createdAt || a.localPort - b.localPort)
    return out
  }

  /** 关闭指定插件归属的全部残留隧道（插件被禁用或卸载时调用）。 */
  closeByPlugin(pluginId: string, reason = 'Plugin disabled or uninstalled'): number {
    let closedCount = 0
    for (const tunnel of [...this.tunnels.values()]) {
      if (tunnel.pluginId !== pluginId) continue
      this.teardownTunnel(tunnel, reason)
      closedCount++
    }
    if (closedCount > 0) this.options.onChanged?.()
    return closedCount
  }

  /** 关闭全部活跃插件隧道（用户在「设置 › 远程访问」点击「断开全部」或进程退出时调用）。 */
  closeAll(reason = 'Closed by host owner'): number {
    if (this.tunnels.size === 0) return 0
    const count = this.tunnels.size
    for (const tunnel of [...this.tunnels.values()]) {
      this.teardownTunnel(tunnel, reason)
    }
    this.tunnels.clear()
    this.options.onChanged?.()
    return count
  }

  /** 投影为设置页「当前活跃端口隧道」统一视图格式，便于实时展示与一键断开。 */
  listActiveAsUserForwards(): ActiveUserForwardTunnel[] {
    const out: ActiveUserForwardTunnel[] = []
    for (const tunnel of this.tunnels.values()) {
      if (tunnel.closed) continue
      out.push({
        id: tunnel.id,
        deviceId: `plugin:${tunnel.pluginId}`,
        deviceName: this.options.pluginNameOf?.(tunnel.pluginId) ?? tunnel.pluginId,
        host: tunnel.localHost,
        port: tunnel.localPort,
        via: tunnel.via,
        openedAt: tunnel.createdAt,
      })
    }
    out.sort((a, b) => a.openedAt - b.openedAt || a.port - b.port)
    return out
  }

  /** Returns client-facing tunnel records (including `remoteHost` & `via`) for built-in UI. */
  listClientTunnels(pluginId: string, hostId?: string): ClientForwardTunnel[] {
    const out: ClientForwardTunnel[] = []
    for (const tunnel of this.tunnels.values()) {
      if (tunnel.pluginId !== pluginId) continue
      if (hostId && tunnel.hostId !== hostId) continue
      out.push({
        id: tunnel.id,
        hostId: tunnel.hostId,
        localHost: tunnel.localHost,
        localPort: tunnel.localPort,
        remoteHost: tunnel.remoteHost,
        remotePort: tunnel.remotePort,
        via: tunnel.via,
        createdAt: tunnel.createdAt,
      })
    }
    out.sort((a, b) => a.createdAt - b.createdAt || a.localPort - b.localPort)
    return out
  }

  private toPublicTunnel(tunnel: ManagedPluginTunnel): PluginRemoteForwardTunnel {
    return {
      id: tunnel.id,
      hostId: tunnel.hostId,
      localHost: tunnel.localHost,
      localPort: tunnel.localPort,
      remotePort: tunnel.remotePort,
      createdAt: tunnel.createdAt,
    }
  }

  private teardownTunnel(tunnel: ManagedPluginTunnel, reason?: string): void {
    if (tunnel.closed) return
    tunnel.closed = true
    this.tunnels.delete(tunnel.id)
    for (const closeBridge of [...tunnel.activeBridges]) {
      closeBridge()
    }
    tunnel.activeBridges.clear()
    try {
      tunnel.server.close()
    } catch {
      // 监听器已关闭时忽略
    }
    if (reason) {
      this.options.log?.('info', `Closed plugin forward tunnel ${tunnel.id}: ${reason}`)
    }
  }
}
