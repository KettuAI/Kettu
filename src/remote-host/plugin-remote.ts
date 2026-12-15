// Remote Host 侧的 Tier 2 插件远程数据原语统一协调桥：
// - 管理动态插件权限表，为 `PluginStreamBus` 提供实时 `PluginPermissionChecker`；
// - 处理来自主进程转发的 `remote.hosts.list`、`remote.forward.*`、`remote.inbox.*`、`remote.stream.send` 调用；
// - 管理持有 `remote.stream` 权限插件的 Tier 2 入站消息通配路由，按 `pluginId` 严格隔离并上报至主进程。

import { randomUUID } from 'node:crypto'
import { statfs } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  PLUGIN_REMOTE_INBOX_MAX_BYTES,
  type PluginRemoteAnswer,
  type PluginRemoteCall,
  type PluginRemoteHostSummary,
  type PluginRemoteInboxSendResult,
  type PluginRemoteInboxStatus,
  type PluginRemotePortSummary,
} from '@shared/plugin-remote'
import { PortRequestError } from '@shared/port-rpc'
import { isValidPluginId, type LaneTarget } from '@shared/remote/data-lane'
import { sanitizeInboxFilename, type InboxRecentItem } from '@shared/remote/inbox'
import type { ActiveUserForwardTunnel } from '@shared/remote/user-forwards'
import type { RemoteInboxSettings } from '@shared/settings'
import type { LogFn } from '../agent-host/storage'
import type { OpenDataStreamOptions } from './data-lane'
import { computeBytesSha256, InboxTransferError, sendBytesToInbox } from './inbox'
import { PluginForwardsManager } from './plugin-forwards'
import type { PluginPermissionChecker, PluginStreamBus } from './plugin-stream-bus'
import { discoverRemoteLoopbackPorts } from './user-forwards'

/** `stream.send` 在发送端半关闭后等待对端流结束的保护超时（毫秒）。 */
const STREAM_SEND_CLOSE_WAIT_MS = 10_000
/** Default host-side timeout for an in-flight plugin `inbox.send` transfer (120 s). */
const DEFAULT_PLUGIN_INBOX_SEND_TIMEOUT_MS = 120_000
const MAX_HOST_ID_CHARS = 128
const PLUGIN_REMOTE_INBOX_MAX_BASE64_CHARS = Math.ceil(PLUGIN_REMOTE_INBOX_MAX_BYTES / 3) * 4
const CANONICAL_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/

export interface PluginRemoteInboundMessage {
  pluginId: string
  fromHostId: string
  channel: string
  payload: unknown
}

export interface PluginRemoteBridgeDeps {
  openDataStream: (
    hostId: string,
    target: LaneTarget,
    meta?: Record<string, unknown>,
    options?: OpenDataStreamOptions,
  ) => Promise<import('@shared/remote/stream-mux').MuxStream>
  /** 可选覆盖外部权限检查器（测试直接注入时优先使用，否则读同步过来的动态权限表）。 */
  externalPermissions?: PluginPermissionChecker
  /** 实时读取本机收件箱配置与最近接收记录（用于 `remote.inbox.status`）。 */
  getInboxSnapshot?: () => {
    resolvedDir: string
    config: RemoteInboxSettings
    recent: InboxRecentItem[]
  }
  /** 判断本机回环端口是否被 Kettu 内部保留。 */
  isBlockedLocalPort?: (port: number) => boolean
  /** 查询目标配对主机当前传输路径（direct / relay）。 */
  viaOfHost?: (hostId: string) => 'direct' | 'relay'
  /** 插件活跃端口隧道集合变化时的回调（用于合并推送至「设置 › 远程访问」）。 */
  onForwardsChanged?: () => void
  /** 收到远端同插件发来的 Tier 2 轻量消息时上报给主进程。 */
  onRemoteMessage?: (message: PluginRemoteInboundMessage) => void
  /** Optional override for per-transfer timeout on plugin `inbox.send` (defaults to 120 s). */
  inboxSendTimeoutMs?: number
  log?: LogFn
}

/** 将本机收件箱绝对路径中的用户主目录前缀折叠为 `~` 以便安全脱敏展示。 */
export function formatDisplayInboxDir(dir: string): string {
  const normalized = dir.trim()
  if (!normalized) return '~/Downloads/Kettu Drop'
  const home = os.homedir()
  if (home && normalized === home) return '~'
  if (home && (normalized.startsWith(`${home}/`) || normalized.startsWith(`${home}\\`))) {
    return `~${normalized.slice(home.length).replace(/\\/g, '/')}`
  }
  const unixHome = normalized.match(/^\/(?:Users|home)\/[^/]+(\/.*)?$/)
  if (unixHome) return `~${unixHome[1] ?? ''}`
  return normalized
}

async function probeDirFreeBytes(targetDir: string): Promise<number | null> {
  let probe = targetDir
  for (let depth = 0; depth < 8; depth++) {
    try {
      const stats = await statfs(probe)
      const avail = Number(stats.bavail) * Number(stats.bsize)
      return Number.isFinite(avail) && avail >= 0 ? Math.floor(avail) : null
    } catch {
      const parent = path.dirname(probe)
      if (parent === probe) break
      probe = parent
    }
  }
  return null
}

class PluginTransferCancelledError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PluginTransferCancelledError'
  }
}

function toAnswerError(error: unknown): PluginRemoteAnswer {
  if (error instanceof PluginTransferCancelledError) {
    return { ok: false, code: 'cancelled', message: error.message }
  }
  if (error instanceof PortRequestError) {
    return { ok: false, code: error.code, message: error.message }
  }
  if (error instanceof InboxTransferError) {
    return { ok: false, code: error.code, message: error.message }
  }
  return {
    ok: false,
    code: 'failed',
    message: error instanceof Error && error.message ? error.message : String(error),
  }
}

export class PluginRemoteBridge {
  private readonly permissionsMap = new Map<string, Set<string>>()
  private readonly titlesMap = new Map<string, string>()
  private readonly tier2Unsubs = new Map<string, () => void>()
  private readonly activeInboxTransfers = new Map<string, Set<AbortController>>()
  private bus: PluginStreamBus | null = null
  readonly forwards: PluginForwardsManager

  /** 动态权限检查器，直接供 `PluginStreamBus` 构造时挂载使用。 */
  readonly permissions: PluginPermissionChecker = {
    isEnabled: (pluginId) =>
      this.deps.externalPermissions
        ? this.deps.externalPermissions.isEnabled(pluginId)
        : this.permissionsMap.has(pluginId),
    hasPermission: (pluginId, permission) =>
      this.deps.externalPermissions
        ? this.deps.externalPermissions.hasPermission(pluginId, permission)
        : (this.permissionsMap.get(pluginId)?.has(permission) ?? false),
  }

  constructor(private readonly deps: PluginRemoteBridgeDeps) {
    this.forwards = new PluginForwardsManager({
      openDataStream: deps.openDataStream,
      isBlockedLocalPort: deps.isBlockedLocalPort,
      pluginNameOf: (pluginId) => this.titlesMap.get(pluginId) ?? pluginId,
      viaOfHost: deps.viaOfHost,
      onChanged: deps.onForwardsChanged,
      log: deps.log,
    })
  }

  /** 绑定 `PluginStreamBus` 实例，并同步挂载现有已授权插件的 Tier 2 入站处理器。 */
  attachBus(bus: PluginStreamBus): void {
    this.bus = bus
    this.reconcileTier2Handlers()
  }

  /**
   * 同步主进程下发的已启用插件权限快照与展示标题：
   * - 自动关闭被禁用、卸载或失去 `remote.forward` 权限插件的残留隧道；
   * - 按最新 `remote.stream` 权限热注册/注销 Tier 2 入站消息通配处理器。
   */
  updatePermissions(permissions: Record<string, string[]>, titles?: Record<string, string>): void {
    const prevIds = new Set(this.permissionsMap.keys())
    this.permissionsMap.clear()
    this.titlesMap.clear()

    for (const [pluginId, perms] of Object.entries(permissions)) {
      if (!isValidPluginId(pluginId) || !Array.isArray(perms)) continue
      this.permissionsMap.set(
        pluginId,
        new Set(perms.filter((p): p is string => typeof p === 'string')),
      )
      const title = titles?.[pluginId]
      if (typeof title === 'string' && title.trim().length > 0) {
        this.titlesMap.set(pluginId, title.trim())
      }
    }

    // 清理不再启用或已丧失 `remote.forward` 权限的插件残留隧道
    for (const pluginId of prevIds) {
      if (!this.permissionsMap.get(pluginId)?.has('remote.forward')) {
        this.forwards.closeByPlugin(
          pluginId,
          'Plugin disabled, uninstalled, or lost remote.forward',
        )
      }
      if (!this.permissionsMap.get(pluginId)?.has('remote.stream')) {
        this.abortPluginInboxTransfers(
          pluginId,
          'Plugin disabled, uninstalled, or lost remote.stream',
        )
      }
    }
    for (const pluginId of [...this.activeInboxTransfers.keys()]) {
      if (!this.permissionsMap.get(pluginId)?.has('remote.stream')) {
        this.abortPluginInboxTransfers(
          pluginId,
          'Plugin disabled, uninstalled, or lost remote.stream',
        )
      }
    }
    // 兜底检查所有活跃隧道，确保即使首次同步前已存在的隧道也被同步校验
    for (const tunnel of this.forwards.listActiveAsUserForwards()) {
      const pid = tunnel.deviceId.startsWith('plugin:')
        ? tunnel.deviceId.slice('plugin:'.length)
        : ''
      if (pid && !this.permissionsMap.get(pid)?.has('remote.forward')) {
        this.forwards.closeByPlugin(pid, 'Plugin disabled, uninstalled, or lost remote.forward')
      }
    }

    this.reconcileTier2Handlers()
  }

  /** 为指定已授权插件确保注册了 Tier 2 入站处理器（便于测试在不走 `updatePermissions` 时启用接收）。 */
  ensureTier2Handler(pluginId: string): void {
    if (!this.bus || this.tier2Unsubs.has(pluginId)) return
    if (
      !this.permissions.isEnabled(pluginId) ||
      !this.permissions.hasPermission(pluginId, 'remote.stream')
    ) {
      return
    }
    this.mountTier2Handler(pluginId)
  }

  /** 关闭指定插件归属的全部活跃端口隧道。 */
  closePluginTunnels(pluginId: string, reason?: string): number {
    return this.forwards.closeByPlugin(pluginId, reason)
  }

  /** 关闭所有活跃插件端口隧道（用于一键「断开全部」或进程退出）。 */
  closeAllTunnels(reason?: string): number {
    return this.forwards.closeAll(reason)
  }

  /** 导出当前活跃插件端口隧道，便于与主机侧 `UserForwardsService` 合并展示。 */
  listActiveTunnels(): ActiveUserForwardTunnel[] {
    return this.forwards.listActiveAsUserForwards()
  }

  /** Aborts every in-flight plugin inbox transfer belonging to `pluginId`. */
  abortPluginInboxTransfers(pluginId: string, reason = 'Inbox transfer cancelled'): number {
    const active = this.activeInboxTransfers.get(pluginId)
    if (!active || active.size === 0) return 0
    this.activeInboxTransfers.delete(pluginId)
    const abortReason = new PluginTransferCancelledError(reason)
    let count = 0
    for (const controller of active) {
      if (!controller.signal.aborted) {
        controller.abort(abortReason)
      }
      count += 1
    }
    return count
  }

  /** Aborts every in-flight plugin inbox transfer across all plugins. */
  abortAllInboxTransfers(reason = 'Inbox transfer cancelled'): number {
    let count = 0
    for (const pluginId of [...this.activeInboxTransfers.keys()]) {
      count += this.abortPluginInboxTransfers(pluginId, reason)
    }
    return count
  }

  /** Returns the number of currently active plugin inbox transfers (overall or for one plugin). */
  activeInboxTransferCount(pluginId?: string): number {
    if (pluginId !== undefined) return this.activeInboxTransfers.get(pluginId)?.size ?? 0
    let total = 0
    for (const set of this.activeInboxTransfers.values()) total += set.size
    return total
  }

  /** 清理全部 Tier 2 处理器、活跃隧道与进行中的收件箱传输。 */
  dispose(): void {
    for (const unsub of this.tier2Unsubs.values()) unsub()
    this.tier2Unsubs.clear()
    this.abortAllInboxTransfers('Remote host stopping')
    this.forwards.closeAll('Remote host stopping')
  }

  /** 分发执行一次来自 `agent-host` 的插件远程数据原语调用。 */
  async handleCall(pluginId: string, call: PluginRemoteCall): Promise<PluginRemoteAnswer> {
    try {
      switch (call.kind) {
        case 'hosts.list': {
          this.assertPermission(pluginId, 'remote.hosts')
          if (!this.bus) {
            throw new PortRequestError({
              code: 'unavailable',
              message: 'Plugin stream bus is unavailable',
            })
          }
          const hosts: PluginRemoteHostSummary[] = this.bus.listPairedHosts(pluginId).map((h) => ({
            id: h.id,
            name: h.name,
            platform: h.platform,
            online: h.online,
          }))
          return { ok: true, result: hosts }
        }
        case 'forward.listPorts': {
          this.assertPermission(pluginId, 'remote.forward')
          const rawPorts = await discoverRemoteLoopbackPorts(this.deps.openDataStream, call.hostId)
          const byPort = new Map<number, PluginRemotePortSummary>()
          for (const item of rawPorts) {
            const existing = byPort.get(item.port)
            if (!existing) {
              byPort.set(item.port, {
                port: item.port,
                ...(item.process !== undefined ? { processName: item.process } : {}),
                protocol: 'tcp',
              })
            } else if (existing.processName === undefined && item.process !== undefined) {
              existing.processName = item.process
            }
          }
          const sorted = [...byPort.values()].sort((a, b) => a.port - b.port)
          return { ok: true, result: sorted }
        }
        case 'forward.open': {
          this.assertPermission(pluginId, 'remote.forward')
          const tunnel = await this.forwards.open(pluginId, {
            hostId: call.hostId,
            remotePort: call.remotePort,
            ...(call.localPort !== undefined ? { localPort: call.localPort } : {}),
          })
          return { ok: true, result: tunnel }
        }
        case 'forward.close': {
          this.assertPermission(pluginId, 'remote.forward')
          this.forwards.close(pluginId, call.tunnelId)
          return { ok: true, result: null }
        }
        case 'forward.list': {
          this.assertPermission(pluginId, 'remote.forward')
          return { ok: true, result: this.forwards.list(pluginId) }
        }
        case 'inbox.status': {
          this.assertPermission(pluginId, 'remote.stream')
          const snap = this.deps.getInboxSnapshot?.()
          if (!snap) {
            throw new PortRequestError({
              code: 'unavailable',
              message: 'Inbox service is unavailable',
            })
          }
          const freeBytes = await probeDirFreeBytes(snap.resolvedDir)
          const status: PluginRemoteInboxStatus = {
            displayDir: formatDisplayInboxDir(snap.resolvedDir),
            requireConfirm: snap.config.requireConfirm,
            freeBytes,
            minFreeBytes: snap.config.minFreeBytes,
            recent: snap.recent.map((item) => ({
              transferId: item.transferId,
              fileName: item.filename,
              sizeBytes: item.sizeBytes,
              fromDeviceId: item.deviceId,
              fromDeviceName: item.deviceName,
              receivedAt: item.receivedAt,
              sha256Verified: item.sha256Verified,
            })),
          }
          return { ok: true, result: status }
        }
        case 'inbox.send': {
          this.assertPermission(pluginId, 'remote.stream')
          const raw = call as unknown as Record<string, unknown>
          if ('filePath' in raw && raw.filePath !== undefined) {
            throw new PortRequestError({
              code: 'invalid_params',
              message: 'inbox.send does not accept local file paths',
            })
          }
          const result = await this.sendInboxBytes(
            pluginId,
            call.hostId,
            call.fileName,
            call.dataBase64,
          )
          return { ok: true, result }
        }
        case 'stream.send': {
          this.assertPermission(pluginId, 'remote.stream')
          if (!this.bus) {
            throw new PortRequestError({
              code: 'unavailable',
              message: 'Plugin stream bus is unavailable',
            })
          }
          const channel = await this.bus.openMessageChannel(pluginId, call.hostId, call.channel)
          try {
            await channel.send(call.payload)
            await channel.end()
            // 等待对端确认完成或超时保护，避免发送端过早忽略底层写失败。
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, STREAM_SEND_CLOSE_WAIT_MS)
              timer.unref?.()
              void channel.done.finally(() => {
                clearTimeout(timer)
                resolve()
              })
            })
          } catch (error) {
            if (!channel.closed) void channel.cancel().catch(() => {})
            throw error
          }
          return { ok: true, result: null }
        }
      }
    } catch (error) {
      return toAnswerError(error)
    }
  }

  private decodeInboxBytes(dataBase64: unknown): Uint8Array {
    if (
      typeof dataBase64 !== 'string' ||
      dataBase64.length === 0 ||
      dataBase64.length > PLUGIN_REMOTE_INBOX_MAX_BASE64_CHARS ||
      dataBase64.length % 4 !== 0 ||
      !CANONICAL_BASE64_RE.test(dataBase64)
    ) {
      throw new PortRequestError({
        code: 'invalid_params',
        message: 'dataBase64 must be a valid bounded base64 payload',
      })
    }
    const decoded = Buffer.from(dataBase64, 'base64')
    if (decoded.byteLength === 0 || decoded.byteLength > PLUGIN_REMOTE_INBOX_MAX_BYTES) {
      throw new PortRequestError({
        code: 'invalid_params',
        message: `Payload must be 1 byte to ${PLUGIN_REMOTE_INBOX_MAX_BYTES} bytes`,
      })
    }
    return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength)
  }

  private async sendInboxBytes(
    pluginId: string,
    hostId: string,
    fileName: string,
    dataBase64: string,
  ): Promise<PluginRemoteInboxSendResult> {
    if (
      typeof hostId !== 'string' ||
      hostId.trim().length === 0 ||
      hostId.length > MAX_HOST_ID_CHARS
    ) {
      throw new PortRequestError({
        code: 'invalid_params',
        message: 'hostId must be a non-empty string',
      })
    }
    const safeName = sanitizeInboxFilename(fileName)
    if (!safeName) {
      throw new PortRequestError({
        code: 'invalid_params',
        message: 'fileName is invalid or unsafe',
      })
    }
    const bytes = this.decodeInboxBytes(dataBase64)
    const normalizedHostId = hostId.trim()
    const transferId = randomUUID()
    const sha256 = computeBytesSha256(bytes)

    const controller = new AbortController()
    let set = this.activeInboxTransfers.get(pluginId)
    if (!set) {
      set = new Set()
      this.activeInboxTransfers.set(pluginId, set)
    }
    set.add(controller)

    const timeoutMs = this.deps.inboxSendTimeoutMs ?? DEFAULT_PLUGIN_INBOX_SEND_TIMEOUT_MS
    let timer: ReturnType<typeof setTimeout> | null = null
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (!controller.signal.aborted) {
          controller.abort(
            new PortRequestError({
              code: 'timeout',
              message: `Inbox transfer timed out after ${timeoutMs} ms`,
            }),
          )
        }
      }, timeoutMs)
      timer.unref?.()
    }

    try {
      const sent = await sendBytesToInbox(this.deps.openDataStream, normalizedHostId, bytes, {
        transferId,
        filename: safeName,
        sha256,
        signal: controller.signal,
      })
      return {
        transferId: sent.transferId,
        fileName: sent.savedName,
        sizeBytes: sent.bytesWritten,
        sha256: sent.sha256,
        status: 'completed',
      }
    } catch (error) {
      if (error instanceof InboxTransferError && error.code === 'declined') {
        return {
          transferId,
          fileName: safeName,
          sizeBytes: bytes.byteLength,
          sha256,
          status: 'rejected',
        }
      }
      throw error
    } finally {
      if (timer) clearTimeout(timer)
      const current = this.activeInboxTransfers.get(pluginId)
      if (current) {
        current.delete(controller)
        if (current.size === 0) this.activeInboxTransfers.delete(pluginId)
      }
    }
  }

  private assertPermission(pluginId: string, permission: string): void {
    if (!isValidPluginId(pluginId)) {
      throw new PortRequestError({
        code: 'invalid_params',
        message: `Invalid pluginId: ${pluginId}`,
      })
    }
    if (!this.permissions.isEnabled(pluginId)) {
      throw new PortRequestError({
        code: 'forbidden',
        message: `Plugin ${pluginId} is not installed or enabled`,
      })
    }
    if (!this.permissions.hasPermission(pluginId, permission)) {
      throw new PortRequestError({
        code: 'forbidden',
        message: `Plugin ${pluginId} lacks required permission "${permission}"`,
      })
    }
  }

  private reconcileTier2Handlers(): void {
    if (!this.bus) return
    const wanted = new Set<string>()
    for (const [pluginId, perms] of this.permissionsMap) {
      if (perms.has('remote.stream')) wanted.add(pluginId)
    }
    for (const [pluginId, unsub] of [...this.tier2Unsubs]) {
      if (!wanted.has(pluginId)) {
        this.tier2Unsubs.delete(pluginId)
        unsub()
      }
    }
    for (const pluginId of wanted) {
      if (!this.tier2Unsubs.has(pluginId)) {
        this.mountTier2Handler(pluginId)
      }
    }
  }

  private mountTier2Handler(pluginId: string): void {
    if (!this.bus) return
    const unsub = this.bus.registerMessageHandler(pluginId, '*', (request) => {
      const channel = request.accept()
      channel.onMessage((payload) => {
        this.deps.onRemoteMessage?.({
          pluginId,
          fromHostId: request.device.id,
          channel: request.channel,
          payload,
        })
      })
      channel.onEnd(() => {
        void channel.end().catch(() => {})
      })
    })
    this.tier2Unsubs.set(pluginId, unsub)
  }
}
