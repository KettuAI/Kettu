// 主机侧与客户端侧独立数据面（Data Lane）路由器与连接生命周期管理：
// - DataLaneRouter：提供 core 服务与 plugin 命名空间（含插件级/全局通配）注册接口，供上层模块解耦挂载；
// - HostDataLane：承载主机侧已认证配对设备的 `role: 'data'` 连接，零会话开销、60 秒空闲自动断开；
// - ClientDataLane / ClientDataLanePool：客户端按需惰性建连、复用、响应中继 drain 切路、非 bulk 回落限速与 60 秒空闲回收。

import { PortRequestError, type PortError } from '@shared/port-rpc'
import type { Channel, ChannelMessage } from '@shared/remote/channel'
import type { DeviceChannel } from '@shared/remote/device-channel'
import type { PairedDevice } from '@shared/remote/device'
import {
  DATA_LANE_IDLE_MS,
  FALLBACK_RATE_LIMIT_BYTES_PER_SEC,
  formatInvalidDataLaneMessage,
  type CoreLaneService,
  type DataLaneControlMessage,
  type LaneTarget,
} from '@shared/remote/data-lane'
import {
  DEVICE_KEEPALIVE,
  HOST_KEEPALIVE,
  KEEPALIVE_VERSION,
  Keepalive,
  keepaliveMessage,
  type KeepaliveTimings,
  type Ping,
  type Pong,
} from '@shared/remote/keepalive'
import {
  parseClosing,
  type Closing,
  type ClosingReason,
  type Welcome,
} from '@shared/remote/protocol'
import { relayOrigin } from '@shared/remote/relay'
import {
  isRelayVia,
  type DataLaneReport,
  type DeviceSessionReport,
  type P2pLinkStatus,
  type SessionPath,
} from '@shared/remote/sessions'
import {
  StreamMux,
  TokenBucketRateLimiter,
  type MuxIncomingRequest,
  type MuxStream,
  type OpenStreamOptions,
  type StreamRateLimiter,
} from '@shared/remote/stream-mux'
import type { Transport } from '@shared/remote/transport'
import type { LogFn } from '../agent-host/storage'
import type { Via } from './dial'
import type { AcceptVia } from './server'

/** Relay policy for dialing or reusing a Data Lane connection. */
export type DataLaneRelayPolicy = 'any' | 'no-main' | 'no-community' | 'no-official'

/** Effective transport route used by a client Data Lane connection. */
export type DataLaneRouteKind =
  | 'lan-direct'
  | 'direct'
  | 'ssh'
  | 'p2p'
  | 'own-relay'
  | 'official-relay'
  | 'community-relay'
  | 'main-relay'

/** Resolves a relay policy from `relayPolicy` and legacy `disallowMainRelay` flags. */
export function resolveDataLaneRelayPolicy(options?: {
  relayPolicy?: DataLaneRelayPolicy
  disallowMainRelay?: boolean
  allowMainRelay?: boolean
}): DataLaneRelayPolicy {
  if (options?.relayPolicy) return options.relayPolicy
  if (options?.disallowMainRelay === true || options?.allowMainRelay === false) return 'no-main'
  return 'any'
}

/** Picks the stricter of two relay policies (`no-official` > `no-community` > `no-main` > `any`). */
export function stricterRelayPolicy(
  a: DataLaneRelayPolicy,
  b: DataLaneRelayPolicy,
): DataLaneRelayPolicy {
  if (a === 'no-official' || b === 'no-official') return 'no-official'
  if (a === 'no-community' || b === 'no-community') return 'no-community'
  if (a === 'no-main' || b === 'no-main') return 'no-main'
  return 'any'
}

/** True when a Data Lane satisfies `policy`. */
export function laneSatisfiesRelayPolicy(
  lane: { viaOfficialRelay: boolean; viaCommunityRelay?: boolean; viaMainRelay: boolean },
  policy: DataLaneRelayPolicy,
): boolean {
  if (policy === 'no-official') {
    return !lane.viaOfficialRelay && !lane.viaCommunityRelay && !lane.viaMainRelay
  }
  if (policy === 'no-community') return !lane.viaCommunityRelay && !lane.viaMainRelay
  if (policy === 'no-main') return !lane.viaMainRelay
  return true
}

/** 主机侧收到一条已认证配对设备发起的入站数据面逻辑流请求。 */
export interface IncomingLaneRequest {
  readonly streamId: number
  /** 已通过 Noise_IK 认证且处于有效配对状态的对端设备信息。 */
  readonly device: PairedDevice
  /** 该数据面连接的接入路径：直连或中继。 */
  readonly via: 'direct' | 'relay'
  /** Explicit inbound transport origin (`lan-direct`, `direct`, `ssh`, `p2p`, `own-relay`, `official-relay`, `community-relay`, `main-relay`). */
  readonly acceptVia?: AcceptVia
  /** True when the Data Lane arrived via any Kettu cloud relay (official, community, or primary fallback). */
  readonly viaOfficialRelay?: boolean
  /** True when the Data Lane arrived via a free community relay pool node. */
  readonly viaCommunityRelay?: boolean
  /** True when the Data Lane arrived via the primary fallback main relay. */
  readonly viaMainRelay?: boolean
  /** Optional hook exposing underlying transport send-buffer bytes (e.g., SCTP `bufferedAmount`). */
  readonly bufferedBytes?: () => number
  readonly target: LaneTarget
  readonly initWindow: number
  readonly meta?: Record<string, unknown>
  /** 接受该逻辑流并同步返回激活的 `MuxStream`，同时自动回复 `lane.ack { ok: true }`。 */
  accept(options?: { initWindow?: number }): MuxStream
  /** 拒绝该逻辑流并向对端回复 `lane.ack { ok: false, error }`。 */
  reject(error?: PortError): void
}

/** 主机侧数据面流处理器签名。 */
export type DataLaneHandler = (request: IncomingLaneRequest) => void | Promise<void>

/**
 * 数据面流路由器：按 `core` 服务名或 `plugin` 命名空间分派入站逻辑流，
 * 供上层插件总线、受控端口转发与文件收件箱模块独立注册，无需改动 `server.ts` 内部实现。
 */
export class DataLaneRouter {
  private readonly coreHandlers = new Map<CoreLaneService, DataLaneHandler>()
  private readonly pluginHandlers = new Map<string, DataLaneHandler>()
  private readonly pluginWildcardByPlugin = new Map<string, DataLaneHandler>()
  private globalPluginWildcard: DataLaneHandler | null = null

  /** 注册核心内置服务处理器（如 `'forward'`、`'inbox'`、`'ports'`、`'sync'`）；返回注销函数。 */
  registerCore(service: CoreLaneService, handler: DataLaneHandler): () => void {
    this.coreHandlers.set(service, handler)
    return () => {
      if (this.coreHandlers.get(service) === handler) {
        this.coreHandlers.delete(service)
      }
    }
  }

  /** 注册指定插件与通道的精确处理器；返回注销函数。 */
  registerPlugin(pluginId: string, channel: string, handler: DataLaneHandler): () => void {
    const key = pluginRouteKey(pluginId, channel)
    this.pluginHandlers.set(key, handler)
    return () => {
      if (this.pluginHandlers.get(key) === handler) {
        this.pluginHandlers.delete(key)
      }
    }
  }

  /**
   * 注册插件通配处理器：
   * - 传入 `pluginId` 时匹配该插件下任意未被精确注册的通道；
   * - 省略 `pluginId` 时作为全局插件总线通配处理器，兜底接管所有插件流请求。
   */
  registerPluginWildcard(handler: DataLaneHandler, pluginId?: string): () => void {
    if (pluginId !== undefined) {
      this.pluginWildcardByPlugin.set(pluginId, handler)
      return () => {
        if (this.pluginWildcardByPlugin.get(pluginId) === handler) {
          this.pluginWildcardByPlugin.delete(pluginId)
        }
      }
    }
    this.globalPluginWildcard = handler
    return () => {
      if (this.globalPluginWildcard === handler) {
        this.globalPluginWildcard = null
      }
    }
  }

  /** 查询某核心服务是否已有注册处理器。 */
  hasCore(service: CoreLaneService): boolean {
    return this.coreHandlers.has(service)
  }

  /** 查询某插件与通道是否有匹配处理器（含插件级或全局通配）。 */
  hasPlugin(pluginId: string, channel: string): boolean {
    return (
      this.pluginHandlers.has(pluginRouteKey(pluginId, channel)) ||
      this.pluginWildcardByPlugin.has(pluginId) ||
      this.globalPluginWildcard !== null
    )
  }

  /** 按优先级解析目标对应的处理器：精确匹配优先于插件级通配，最后回落到全局插件通配。 */
  resolve(target: LaneTarget): DataLaneHandler | null {
    if (target.kind === 'core') {
      return this.coreHandlers.get(target.service) ?? null
    }
    return (
      this.pluginHandlers.get(pluginRouteKey(target.pluginId, target.channel)) ??
      this.pluginWildcardByPlugin.get(target.pluginId) ??
      this.globalPluginWildcard
    )
  }

  /** 将入站流请求派发给匹配的处理器；未注册或处理器抛错时以规范 `PortError` 拒绝。 */
  async dispatch(request: IncomingLaneRequest): Promise<void> {
    const handler = this.resolve(request.target)
    if (!handler) {
      const label =
        request.target.kind === 'core'
          ? `core:${request.target.service}`
          : `plugin:${request.target.pluginId}:${request.target.channel}`
      request.reject({
        code: 'unavailable',
        message: `No data lane handler registered for ${label}`,
      })
      return
    }
    try {
      await handler(request)
    } catch (error) {
      if (error instanceof PortRequestError) {
        request.reject({
          code: error.code,
          message: error.message,
          ...(error.data !== undefined ? { data: error.data } : {}),
        })
      } else {
        request.reject({
          code: 'internal',
          message:
            error instanceof Error && error.message ? error.message : 'Data lane handler failed',
        })
      }
    }
  }
}

function pluginRouteKey(pluginId: string, channel: string): string {
  return `${pluginId}\0${channel}`
}

export interface HostDataLaneOptions {
  device: PairedDevice
  via: 'direct' | 'relay'
  acceptVia?: AcceptVia
  relay?: string | null
  viaOfficialRelay?: boolean
  viaCommunityRelay?: boolean
  viaMainRelay?: boolean
  version: number
  channel: Channel
  transport: Transport
  router: DataLaneRouter
  log: LogFn
  idleMs?: number
  keepalive?: KeepaliveTimings
  peekBytes?: () => { in: number; out: number }
  onStreamsChanged?: () => void
  onEnded: () => void
}

/**
 * 主机侧单条独立数据面连接：不创建 `DeviceSession`、不推送会话补丁、不保留离线队列，
 * 专职在独立 Noise 加密通道上运行 `StreamMux` 并将入站流派发至 `DataLaneRouter`。
 */
export class HostDataLane {
  readonly device: PairedDevice
  readonly via: 'direct' | 'relay'
  readonly acceptVia: AcceptVia
  readonly relayOrigin: string | null
  readonly viaOfficialRelay: boolean
  readonly viaCommunityRelay: boolean
  readonly viaMainRelay: boolean
  readonly mux: StreamMux

  private readonly channel: Channel
  private readonly transport: Transport
  private readonly router: DataLaneRouter
  private readonly log: LogFn
  private readonly idleMs: number
  private readonly onEnded: () => void
  private readonly peekWireBytes: (() => { in: number; out: number }) | null
  private readonly onStreamsChanged: (() => void) | null
  private onTraffic: (() => void) | null = null
  private payloadBytesIn = 0
  private payloadBytesOut = 0
  private keepalive: Keepalive | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private closing: Promise<void> | null = null
  private closed = false

  constructor(options: HostDataLaneOptions) {
    this.device = options.device
    this.via = options.via
    this.viaMainRelay = options.viaMainRelay === true || options.acceptVia === 'main-relay'
    this.viaCommunityRelay =
      options.viaCommunityRelay === true || options.acceptVia === 'community-relay'
    this.viaOfficialRelay =
      options.viaOfficialRelay === true || this.viaCommunityRelay || this.viaMainRelay
    this.acceptVia =
      options.acceptVia ??
      (this.viaMainRelay
        ? 'main-relay'
        : this.viaCommunityRelay
          ? 'community-relay'
          : this.viaOfficialRelay
            ? 'official-relay'
            : options.via === 'relay'
              ? 'own-relay'
              : 'direct')
    this.relayOrigin = options.relay ? relayOrigin(options.relay) : null
    this.channel = options.channel
    this.transport = options.transport
    this.router = options.router
    this.log = options.log
    this.idleMs = options.idleMs ?? DATA_LANE_IDLE_MS
    this.onEnded = options.onEnded
    this.peekWireBytes = options.peekBytes ?? null
    this.onStreamsChanged = options.onStreamsChanged ?? null

    this.mux = new StreamMux({
      role: 'responder',
      transport: {
        sendJson: (message: DataLaneControlMessage) =>
          this.channel.send({ kind: 'json', value: message }),
        sendBytes: (stream: number, data: Uint8Array) => {
          this.payloadBytesOut += data.byteLength
          this.onTraffic?.()
          return this.channel.send({ kind: 'bytes', stream, data })
        },
        buffered: () => this.transport.buffered(),
        drained: () => this.transport.drained(),
      },
      onIncoming: (request: MuxIncomingRequest) => this.handleIncoming(request),
      onActiveCountChange: (count) => this.handleActiveCount(count),
      onInvalidMessage: (_value, info) => {
        const detail = formatInvalidDataLaneMessage(info)
        const action = info.repliedAck ? 'Rejected unsupported' : 'Ignored malformed'
        this.log('warn', `${action} data lane message from device ${this.device.id} (${detail})`)
      },
    })

    if (options.version >= KEEPALIVE_VERSION) {
      this.keepalive = new Keepalive({
        ...(options.keepalive ?? HOST_KEEPALIVE),
        ping: () => this.sendKeepalive({ type: 'ping' } satisfies Ping),
        silent: () => {
          this.log('info', `Data lane for device ${this.device.id} stopped answering`)
          this.end()
        },
      })
    }

    // 初始零活跃流时立即开始空闲计时，避免客户端建连后闲置占用中继槽位。
    this.armIdleTimer()
  }

  get activeStreams(): number {
    return this.mux.activeCount
  }

  get isClosed(): boolean {
    return this.closed
  }

  path(): SessionPath {
    return this.relayOrigin && isRelayVia(this.acceptVia)
      ? { via: this.acceptVia, relay: this.relayOrigin }
      : { via: this.acceptVia }
  }

  bytes(): { in: number; out: number } {
    if (this.peekWireBytes) return this.peekWireBytes()
    return { in: this.payloadBytesIn, out: this.payloadBytesOut }
  }

  setTrafficListener(listener: (() => void) | null): void {
    this.onTraffic = listener
  }

  /** 接收一条来自已认证设备的加密通道消息。 */
  receive(message: ChannelMessage): void {
    if (this.closed) return
    this.keepalive?.heard()
    if (message.kind === 'bytes') {
      this.payloadBytesIn += message.data.byteLength
      this.onTraffic?.()
    } else {
      const pingPong = keepaliveMessage(message.value)
      if (pingPong === 'ping') this.sendKeepalive({ type: 'pong' } satisfies Pong)
      if (pingPong) return
    }
    this.mux.handleMessage(message)
  }

  /** 发送可选的 `closing` 原因帧后关闭该数据面连接。 */
  close(reason?: ClosingReason): Promise<void> {
    if (this.closed) return this.closing ?? Promise.resolve()
    if (this.closing) return this.closing
    this.closing = (async () => {
      if (reason) {
        const closing: Closing = { type: 'closing', reason }
        await this.channel
          .send({ kind: 'json', value: closing }, { priority: 'high' })
          .catch(() => {})
      }
      this.end()
    })()
    return this.closing
  }

  /** 立即终止连接并释放多路复用器、空闲计时器与保活状态（幂等）。 */
  end(): void {
    if (this.closed) return
    this.closed = true
    this.clearIdleTimer()
    this.keepalive?.stop()
    this.keepalive = null
    this.mux.close({ code: 'unavailable', message: 'Host data lane closed' })
    this.transport.close()
    this.onEnded()
  }

  private handleIncoming(request: MuxIncomingRequest): Promise<void> {
    return this.router.dispatch({
      streamId: request.streamId,
      device: this.device,
      via: this.via,
      acceptVia: this.acceptVia,
      viaOfficialRelay: this.viaOfficialRelay,
      viaCommunityRelay: this.viaCommunityRelay,
      viaMainRelay: this.viaMainRelay,
      bufferedBytes: () => this.transport.buffered(),
      target: request.target,
      initWindow: request.initWindow,
      ...(request.meta !== undefined ? { meta: request.meta } : {}),
      accept: (opts) => request.accept(opts),
      reject: (error) => request.reject(error),
    })
  }

  private handleActiveCount(count: number): void {
    if (this.closed) return
    if (count > 0) this.clearIdleTimer()
    else this.armIdleTimer()
    this.onStreamsChanged?.()
  }

  private armIdleTimer(): void {
    if (this.closed || this.idleTimer || this.mux.activeCount > 0) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (!this.closed && this.mux.activeCount === 0) {
        this.log('info', `Closing idle data lane for device ${this.device.id}`)
        this.end()
      }
    }, this.idleMs)
    this.idleTimer.unref?.()
  }

  private clearIdleTimer(): void {
    if (!this.idleTimer) return
    clearTimeout(this.idleTimer)
    this.idleTimer = null
  }

  private sendKeepalive(value: Ping | Pong): void {
    this.channel.send({ kind: 'json', value }, { priority: 'high' }).catch(() => {})
  }
}

/**
 * Aggregates live and historical companion Data Lane traffic & active stream counts per paired
 * device so `RemoteServer.sessionReports()` reflects real `kettu-data` / `role: 'data'` activity.
 */
export class HostDataLaneTracker {
  private readonly live = new Set<HostDataLane>()
  private readonly settledBytes = new Map<string, { in: number; out: number }>()
  private notifyTimer: ReturnType<typeof setTimeout> | null = null
  private trafficTimer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly onChanged: () => void) {}

  added(lane: HostDataLane): void {
    lane.setTrafficListener(() => this.trafficChanged())
    this.live.add(lane)
    this.onChanged()
  }

  ended(lane: HostDataLane): void {
    if (!this.live.delete(lane)) return
    lane.setTrafficListener(null)
    const last = lane.bytes()
    const prev = this.settledBytes.get(lane.device.id) ?? { in: 0, out: 0 }
    this.settledBytes.set(lane.device.id, {
      in: prev.in + last.in,
      out: prev.out + last.out,
    })
    this.onChanged()
  }

  /** Captures a per-session Data Lane byte baseline when a brand-new `DeviceSession` opens. */
  captureBaseline(deviceId: string): { in: number; out: number } {
    const raw = this.rawTotals(deviceId)
    return { in: raw.bytesIn, out: raw.bytesOut }
  }

  changed(): void {
    if (this.notifyTimer) return
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null
      this.onChanged()
    }, 250)
    this.notifyTimer.unref?.()
  }

  private trafficChanged(): void {
    if (this.notifyTimer || this.trafficTimer) return
    this.trafficTimer = setTimeout(() => {
      this.trafficTimer = null
      this.onChanged()
    }, 1_000)
    this.trafficTimer.unref?.()
  }

  stop(): void {
    if (this.notifyTimer) clearTimeout(this.notifyTimer)
    this.notifyTimer = null
    if (this.trafficTimer) clearTimeout(this.trafficTimer)
    this.trafficTimer = null
    this.live.clear()
  }

  private rawTotals(deviceId: string): {
    bytesIn: number
    bytesOut: number
    primary: HostDataLane | null
    totalStreams: number
  } {
    const settled = this.settledBytes.get(deviceId) ?? { in: 0, out: 0 }
    let bytesIn = settled.in
    let bytesOut = settled.out
    let primary: HostDataLane | null = null
    let totalStreams = 0

    for (const lane of this.live) {
      if (lane.device.id !== deviceId || lane.isClosed) continue
      const current = lane.bytes()
      bytesIn += current.in
      bytesOut += current.out
      totalStreams += lane.activeStreams
      if (!primary || lane.activeStreams >= primary.activeStreams) {
        primary = lane
      }
    }

    return { bytesIn, bytesOut, primary, totalStreams }
  }

  snapshot(
    deviceId: string,
    baseline?: { readonly in: number; readonly out: number },
  ): {
    dataBytesIn: number
    dataBytesOut: number
    dataLane?: DataLaneReport
  } {
    const { bytesIn: rawIn, bytesOut: rawOut, primary, totalStreams } = this.rawTotals(deviceId)
    const bytesIn = Math.max(0, rawIn - (baseline?.in ?? 0))
    const bytesOut = Math.max(0, rawOut - (baseline?.out ?? 0))

    return {
      dataBytesIn: bytesIn,
      dataBytesOut: bytesOut,
      ...(primary
        ? {
            dataLane: {
              ...primary.path(),
              streams: totalStreams,
              bytesIn,
              bytesOut,
            },
          }
        : {}),
    }
  }

  buildSessionReport(params: {
    device: string
    path: SessionPath
    address?: string | null
    rtt: number | null
    since: number
    controlIn: number
    controlOut: number
    baseline?: { readonly in: number; readonly out: number }
    p2p?: P2pLinkStatus
    standby?: SessionPath
  }): DeviceSessionReport {
    const dl = this.snapshot(params.device, params.baseline)
    const p2p =
      params.p2p ?? (params.path.via === 'p2p' ? ({ state: 'connected' } as const) : undefined)
    return {
      device: params.device,
      ...params.path,
      ...(params.address ? { address: params.address } : {}),
      rtt: params.rtt,
      since: params.since,
      bytesIn: params.controlIn + dl.dataBytesIn,
      bytesOut: params.controlOut + dl.dataBytesOut,
      ...(dl.dataBytesIn > 0 ? { dataBytesIn: dl.dataBytesIn } : {}),
      ...(dl.dataBytesOut > 0 ? { dataBytesOut: dl.dataBytesOut } : {}),
      ...(dl.dataLane ? { dataLane: dl.dataLane } : {}),
      ...(p2p ? { p2p } : {}),
      ...(params.standby ? { standby: params.standby } : {}),
    }
  }
}

export interface ClientDataLaneOptions {
  hostId: string
  channel: DeviceChannel
  via: Via
  viaOfficialRelay?: boolean
  viaCommunityRelay?: boolean
  viaMainRelay?: boolean
  routeKind?: DataLaneRouteKind
  welcome: Welcome
  rateLimited: boolean
  rateLimiter: StreamRateLimiter | null
  log: LogFn
  idleMs?: number
  keepalive?: KeepaliveTimings
  onStreamsChanged?: () => void
  onTrafficChanged?: () => void
  onEnded: () => void
}

/**
 * 客户端侧单条独立数据面连接：复用 Noise 通道运行 `StreamMux`，支持 60 秒空闲回收、
 * 响应中继 `drain` 排空并在回落非 `bulk` 中继时自动挂接温和发送限速器。
 */
export class ClientDataLane {
  readonly hostId: string
  readonly via: Via
  readonly viaOfficialRelay: boolean
  readonly viaCommunityRelay: boolean
  readonly viaMainRelay: boolean
  readonly routeKind: DataLaneRouteKind
  readonly welcome: Welcome
  readonly rateLimited: boolean
  readonly mux: StreamMux

  private readonly channel: DeviceChannel
  private readonly log: LogFn
  private readonly idleMs: number
  private readonly onStreamsChanged: (() => void) | null
  private readonly onTrafficChanged: (() => void) | null
  private readonly onEnded: () => void
  private _bytesIn = 0
  private _bytesOut = 0
  private keepalive: Keepalive | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private _draining = false
  private _closed = false
  private _closingReason: ClosingReason | null = null

  constructor(options: ClientDataLaneOptions) {
    this.hostId = options.hostId
    this.via = options.via
    this.viaMainRelay = options.viaMainRelay === true || options.routeKind === 'main-relay'
    this.viaCommunityRelay =
      options.viaCommunityRelay === true || options.routeKind === 'community-relay'
    this.viaOfficialRelay =
      options.viaOfficialRelay === true || this.viaCommunityRelay || this.viaMainRelay
    this.routeKind =
      options.routeKind ??
      ('peer' in options.via
        ? 'p2p'
        : 'relay' in options.via
          ? options.via.own
            ? 'own-relay'
            : this.viaMainRelay
              ? 'main-relay'
              : this.viaCommunityRelay
                ? 'community-relay'
                : 'official-relay'
          : 'direct')
    this.welcome = options.welcome
    this.rateLimited = options.rateLimited
    this.channel = options.channel
    this.log = options.log
    this.idleMs = options.idleMs ?? DATA_LANE_IDLE_MS
    this.onStreamsChanged = options.onStreamsChanged ?? null
    this.onTrafficChanged = options.onTrafficChanged ?? null
    this.onEnded = options.onEnded

    this.mux = new StreamMux({
      role: 'initiator',
      transport: {
        sendJson: (message: DataLaneControlMessage) => this.channel.send(message),
        sendBytes: (stream: number, data: Uint8Array) => {
          this._bytesOut += data.byteLength
          this.onTrafficChanged?.()
          return this.channel.sendBytes(stream, data)
        },
        buffered: () => this.channel.buffered(),
        drained: () => this.channel.drained(),
      },
      rateLimiter: options.rateLimiter,
      onActiveCountChange: (count) => this.handleActiveCount(count),
      onInvalidMessage: (_value, info) => {
        const detail = formatInvalidDataLaneMessage(info)
        const action = info.repliedAck ? 'Rejected unsupported' : 'Ignored malformed'
        this.log('warn', `${action} data lane message from host ${this.hostId} (${detail})`)
      },
    })

    if (options.welcome.protocol >= KEEPALIVE_VERSION) {
      this.keepalive = new Keepalive({
        ...(options.keepalive ?? DEVICE_KEEPALIVE),
        ping: () => {
          this.channel.send({ type: 'ping' } satisfies Ping).catch(() => {})
        },
        silent: () => {
          this.log('warn', `Data lane to host ${this.hostId} stopped answering`)
          this.close()
        },
      })
    }

    this.channel.onMessage((value) => this.receiveJson(value))
    this.channel.onBytes((stream, data) => {
      if (this._closed) return
      this._bytesIn += data.byteLength
      this.onTrafficChanged?.()
      this.keepalive?.heard()
      this.mux.handleBytes(stream, data)
    })
    void this.channel.closed.then(() => this.end())

    this.armIdleTimer()
  }

  get draining(): boolean {
    return this._draining
  }

  get closed(): boolean {
    return this._closed
  }

  get activeStreams(): number {
    return this.mux.activeCount
  }

  get bytesIn(): number {
    return this._bytesIn
  }

  get bytesOut(): number {
    return this._bytesOut
  }

  path(): SessionPath {
    if ('relay' in this.via && isRelayVia(this.routeKind)) {
      const origin = relayOrigin(this.via.relay)
      return origin ? { via: this.routeKind, relay: origin } : { via: this.routeKind }
    }
    return { via: this.routeKind }
  }

  get closingReason(): ClosingReason | null {
    return this._closingReason
  }

  /** 在当前数据面连接上打开一条新逻辑流。 */
  openStream(
    target: LaneTarget,
    meta?: Record<string, unknown>,
    options: OpenDataStreamOptions = {},
  ): Promise<MuxStream> {
    const openOptions: OpenStreamOptions = {
      ...(meta !== undefined ? { meta } : {}),
      ...(options.initWindow !== undefined ? { initWindow: options.initWindow } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    }
    return this.mux.openStream(target, openOptions)
  }

  /** 标记所在中继节点正在排空：不再接纳新流；当 `closeIfIdle` 为 true 且无活跃流时立刻关闭。 */
  markDraining(closeIfIdle = true): void {
    if (this._closed || this._draining) return
    this._draining = true
    if (closeIfIdle && this.mux.activeCount === 0) {
      this.close()
    }
  }

  /** 主动关闭该客户端数据面连接。 */
  close(): void {
    if (this._closed) return
    this.end()
  }

  private receiveJson(value: unknown): void {
    if (this._closed) return
    this.keepalive?.heard()
    const pingPong = keepaliveMessage(value)
    if (pingPong === 'ping') {
      this.channel.send({ type: 'pong' } satisfies Pong).catch(() => {})
      return
    }
    if (pingPong) return
    const closing = parseClosing(value)
    if (closing) {
      this._closingReason = closing.reason
      return
    }
    this.mux.handleJson(value)
  }

  private handleActiveCount(count: number): void {
    if (this._closed) return
    this.onStreamsChanged?.()
    if (count > 0) {
      this.clearIdleTimer()
      return
    }
    if (this._draining) {
      this.close()
      return
    }
    this.armIdleTimer()
  }

  private armIdleTimer(): void {
    if (this._closed || this.idleTimer || this.mux.activeCount > 0) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (!this._closed && this.mux.activeCount === 0) {
        this.close()
      }
    }, this.idleMs)
    this.idleTimer.unref?.()
  }

  private clearIdleTimer(): void {
    if (!this.idleTimer) return
    clearTimeout(this.idleTimer)
    this.idleTimer = null
  }

  private end(): void {
    if (this._closed) return
    this._closed = true
    this.clearIdleTimer()
    this.keepalive?.stop()
    this.keepalive = null
    this.mux.close({
      code:
        this._closingReason === 'removed' || this._closingReason === 'other_account'
          ? 'forbidden'
          : 'unavailable',
      message: this._closingReason
        ? `Data lane closed by host (${this._closingReason})`
        : 'Data lane closed',
    })
    this.channel.close()
    this.onEnded()
  }
}

export interface OpenDataStreamOptions {
  /** 本端期望的初始接收窗口（字节），缺省为 `DEFAULT_STREAM_WINDOW_BYTES`。 */
  initWindow?: number
  /** 等待 `lane.ack` 的超时时间（毫秒）。 */
  timeoutMs?: number
  /** 可选取消信号，作用于按需建连与开流握手阶段。 */
  signal?: AbortSignal
  /** Relay restriction policy (`'any'`, `'no-main'`, or `'no-official'`). */
  relayPolicy?: DataLaneRelayPolicy
  /** Legacy alias for `relayPolicy: 'no-main'`. */
  disallowMainRelay?: boolean
  /** When true, bypasses client P2P failure backoff for explicit user reconnect actions. */
  bypassP2pBackoff?: boolean
}

export interface DialDataLaneOptions {
  /** Relay restriction policy (`'any'`, `'no-main'`, or `'no-official'`). */
  relayPolicy?: DataLaneRelayPolicy
  /** Legacy alias for `relayPolicy: 'no-main'` when false. */
  allowMainRelay?: boolean
  /** When true, bypasses client P2P failure backoff for explicit user reconnect actions. */
  bypassP2pBackoff?: boolean
}

/** 底层数据面拨号结果，由 `HostClient` 完成直连/SSH/P2P/中继选路及握手后交付给连接池。 */
export interface DialedDataLane {
  channel: DeviceChannel
  via: Via
  /** True when established over any Kettu cloud relay (official, community, or primary fallback). */
  viaOfficialRelay?: boolean
  /** True when established over a community relay pool node. */
  viaCommunityRelay?: boolean
  /** True when established over the primary fallback main relay. */
  viaMainRelay?: boolean
  /** Effective route classification for viewer telemetry and diagnostics. */
  routeKind?: DataLaneRouteKind
  welcome: Welcome
  /** 是否经由非 `bulk` 官方中继节点回落连接；为 true 时自动启用保守发送限速。 */
  rateLimited: boolean
  /** 若连接建立前即已收到排空通知则为 true。 */
  alreadyDrained: boolean
  /** 注册该中继连接的排空监听，收到 `drain` 时回调。 */
  onDrained(listener: () => void): () => void
}

export interface OpenedDataStream {
  stream: MuxStream
  lane: ClientDataLane
}

export interface ClientDataLanePoolOptions {
  /** 按主机 ID 拨号建立 `role: 'data'` 连接并完成 welcome 验证。 */
  dial(hostId: string, signal: AbortSignal, options?: DialDataLaneOptions): Promise<DialedDataLane>
  log: LogFn
  idleMs?: number
  keepalive?: KeepaliveTimings
  /** 非 `bulk` 中继回落路径上的保守发送速率上限（字节/秒）。 */
  fallbackRateBytesPerSec?: number
  now?: () => number
  /** Fired (throttled on stream activity, immediate on lane open/close) for topology observability. */
  onChanged?: () => void
  /**
   * When true, `no-community` (Remote Desktop) dials Direct/P2P instead of reusing an already-open
   * `official-relay` Data Lane from a prior non-video stream while P2P remains eligible.
   */
  shouldBypassOfficialRelayForP2p?: (
    hostId: string,
    options: { bypassP2pBackoff?: boolean },
  ) => boolean
}

interface PendingDial {
  hostId: string
  controller: AbortController
  promise: Promise<ClientDataLane>
}

/**
 * 客户端多主机 Data Lane 按需连接池：
 * - 首次为某主机调用 `openDataStream` 时惰性建立独立 `role: 'data'` 连接，并发调用合并复用同一建连；
 * - 收到中继 `drain` 时将旧连接移出活跃槽位继续服务存量流，新流自动拨号切换至健康节点；
 * - 零活跃流超过 `idleMs`（默认 60 秒）后自动断开释放中继槽位。
 */
export class ClientDataLanePool {
  private readonly activeLanes = new Map<string, ClientDataLane>()
  private readonly drainingLanes = new Map<string, Set<ClientDataLane>>()
  private readonly pendingDials = new Map<string, PendingDial>()
  private readonly settledBytes = new Map<string, { in: number; out: number }>()
  private readonly hostBaselines = new Map<string, { in: number; out: number }>()
  private notifyTimer: ReturnType<typeof setTimeout> | null = null
  private trafficTimer: ReturnType<typeof setTimeout> | null = null
  private closed = false

  constructor(private readonly options: ClientDataLanePoolOptions) {}

  private scheduleNotify(): void {
    if (!this.options.onChanged || this.notifyTimer) return
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null
      if (!this.closed) this.options.onChanged?.()
    }, 250)
    this.notifyTimer.unref?.()
  }

  private scheduleTrafficNotify(): void {
    if (!this.options.onChanged || this.notifyTimer || this.trafficTimer) return
    this.trafficTimer = setTimeout(() => {
      this.trafficTimer = null
      if (!this.closed) this.options.onChanged?.()
    }, 1_000)
    this.trafficTimer.unref?.()
  }

  private rawHostTotals(hostId: string): {
    bytesIn: number
    bytesOut: number
    totalStreams: number
    primary: ClientDataLane | null
  } {
    const settled = this.settledBytes.get(hostId) ?? { in: 0, out: 0 }
    let bytesIn = settled.in
    let bytesOut = settled.out
    let totalStreams = 0
    const active = this.getActiveLane(hostId)
    if (active) {
      bytesIn += active.bytesIn
      bytesOut += active.bytesOut
      totalStreams += active.activeStreams
    }
    const draining = this.drainingLanes.get(hostId)
    let fallbackLane: ClientDataLane | null = null
    if (draining) {
      for (const lane of draining) {
        if (lane.closed) continue
        bytesIn += lane.bytesIn
        bytesOut += lane.bytesOut
        totalStreams += lane.activeStreams
        fallbackLane ??= lane
      }
    }
    return { bytesIn, bytesOut, totalStreams, primary: active ?? fallbackLane }
  }

  /** Captures a Data Lane byte baseline when a client Control Lane session ends or resets. */
  resetHostBaseline(hostId: string): void {
    const raw = this.rawHostTotals(hostId)
    this.hostBaselines.set(hostId, { in: raw.bytesIn, out: raw.bytesOut })
  }

  /** Returns live Data Lane route, active stream count, and cumulative bytes for `hostId`. */
  hostReport(hostId: string): {
    dataBytesIn: number
    dataBytesOut: number
    dataLane?: DataLaneReport
  } {
    const { bytesIn: rawIn, bytesOut: rawOut, totalStreams, primary } = this.rawHostTotals(hostId)
    const baseline = this.hostBaselines.get(hostId)
    const bytesIn = Math.max(0, rawIn - (baseline?.in ?? 0))
    const bytesOut = Math.max(0, rawOut - (baseline?.out ?? 0))
    return {
      dataBytesIn: bytesIn,
      dataBytesOut: bytesOut,
      ...(primary
        ? {
            dataLane: {
              ...primary.path(),
              streams: totalStreams,
              bytesIn,
              bytesOut,
            },
          }
        : {}),
    }
  }

  /** 获取某主机当前活跃的客户端数据面连接（若尚未按需建立或已排空则返回 null）。 */
  getActiveLane(hostId: string): ClientDataLane | null {
    const lane = this.activeLanes.get(hostId) ?? null
    return lane && !lane.closed && !lane.draining ? lane : null
  }

  /** 返回某主机（或所有主机）当前仍存活的数据面连接总数（含排空收尾中的连接）。 */
  laneCount(hostId?: string): number {
    if (hostId !== undefined) {
      const active = this.activeLanes.has(hostId) ? 1 : 0
      const draining = this.drainingLanes.get(hostId)?.size ?? 0
      return active + draining
    }
    let total = this.activeLanes.size
    for (const set of this.drainingLanes.values()) total += set.size
    return total
  }

  /**
   * 按需在目标主机的数据面上打开一条逻辑流，同时返回底层 `ClientDataLane`（含实际路径信息）。
   * 若复用的既有连接在开流瞬间恰好因空闲超时断开，自动透明重建一次后重试。
   */
  async openDataStreamWithLane(
    hostId: string,
    target: LaneTarget,
    meta?: Record<string, unknown>,
    options: OpenDataStreamOptions = {},
  ): Promise<OpenedDataStream> {
    if (this.closed) {
      throw new PortRequestError({ code: 'unavailable', message: 'Data lane pool is closed' })
    }
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error ? options.signal.reason : new Error('Aborted')
    }

    const relayPolicy = resolveDataLaneRelayPolicy(options)
    const reused = this.getActiveLane(hostId)
    if (reused && this.canReuseLane(hostId, reused, relayPolicy, options)) {
      try {
        const stream = await reused.openStream(target, meta, options)
        return { stream, lane: reused }
      } catch (error) {
        // 仅当复用的旧通道在开流瞬间断开且调用方未主动取消时，透明重建一次新通道重试。
        if (!reused.closed || options.signal?.aborted || this.closed) throw error
      }
    }

    const lane = await this.acquireLane(hostId, options.signal, {
      relayPolicy,
      allowMainRelay: relayPolicy === 'any',
      ...(options.bypassP2pBackoff ? { bypassP2pBackoff: true } : {}),
    })
    const stream = await lane.openStream(target, meta, options)
    return { stream, lane }
  }

  /**
   * 按需在目标主机的数据面上打开一条逻辑流。
   * 若复用的既有连接在开流瞬间恰好因空闲超时断开，自动透明重建一次后重试。
   */
  async openDataStream(
    hostId: string,
    target: LaneTarget,
    meta?: Record<string, unknown>,
    options: OpenDataStreamOptions = {},
  ): Promise<MuxStream> {
    const opened = await this.openDataStreamWithLane(hostId, target, meta, options)
    return opened.stream
  }

  /** 关闭指定主机的所有数据面连接及进行中的拨号。 */
  closeHost(hostId: string): void {
    for (const [key, pending] of [...this.pendingDials.entries()]) {
      if (pending.hostId !== hostId) continue
      this.pendingDials.delete(key)
      pending.controller.abort(new Error('Host data lane closed'))
    }
    const active = this.activeLanes.get(hostId)
    if (active) {
      this.activeLanes.delete(hostId)
      active.close()
    }
    const draining = this.drainingLanes.get(hostId)
    if (draining) {
      this.drainingLanes.delete(hostId)
      for (const lane of [...draining]) lane.close()
    }
  }

  /** 关闭所有主机的全部数据面连接并拒绝后续建连。 */
  closeAll(): void {
    if (this.closed) return
    this.closed = true
    if (this.notifyTimer) clearTimeout(this.notifyTimer)
    this.notifyTimer = null
    if (this.trafficTimer) clearTimeout(this.trafficTimer)
    this.trafficTimer = null
    const hostIds = new Set<string>([
      ...[...this.pendingDials.values()].map((pending) => pending.hostId),
      ...this.activeLanes.keys(),
      ...this.drainingLanes.keys(),
    ])
    for (const hostId of hostIds) this.closeHost(hostId)
  }

  private async acquireLane(
    hostId: string,
    signal?: AbortSignal,
    dialOptions: DialDataLaneOptions = {},
  ): Promise<ClientDataLane> {
    const relayPolicy = resolveDataLaneRelayPolicy(dialOptions)
    const existing = this.getActiveLane(hostId)
    if (existing && this.canReuseLane(hostId, existing, relayPolicy, dialOptions)) return existing

    const dialKey = relayPolicy === 'any' ? hostId : `${hostId}\0${relayPolicy}`
    let pending = this.pendingDials.get(dialKey)
    if (!pending) {
      const controller = new AbortController()
      const promise = this.dialAndWrap(hostId, controller.signal, {
        relayPolicy,
        allowMainRelay: relayPolicy === 'any',
        ...(dialOptions.bypassP2pBackoff ? { bypassP2pBackoff: true } : {}),
      }).finally(() => {
        if (this.pendingDials.get(dialKey)?.controller === controller) {
          this.pendingDials.delete(dialKey)
        }
      })
      // 避免单次调用取消后孤立建连失败触发未捕获 Rejection
      promise.catch(() => {})
      pending = { hostId, controller, promise }
      this.pendingDials.set(dialKey, pending)
    }

    if (!signal) return pending.promise
    return new Promise<ClientDataLane>((resolve, reject) => {
      if (signal.aborted) {
        return reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'))
      }
      const onAbort = (): void => {
        reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      pending.promise.then(
        (lane) => {
          signal.removeEventListener('abort', onAbort)
          resolve(lane)
        },
        (error) => {
          signal.removeEventListener('abort', onAbort)
          reject(error)
        },
      )
    })
  }

  private async dialAndWrap(
    hostId: string,
    signal: AbortSignal,
    dialOptions: DialDataLaneOptions,
  ): Promise<ClientDataLane> {
    const dialed = await this.options.dial(hostId, signal, dialOptions)
    if (this.closed || signal.aborted) {
      dialed.channel.close()
      throw new PortRequestError({ code: 'unavailable', message: 'Data lane dial aborted' })
    }

    const rateLimiter = dialed.rateLimited
      ? new TokenBucketRateLimiter({
          bytesPerSecond: this.options.fallbackRateBytesPerSec ?? FALLBACK_RATE_LIMIT_BYTES_PER_SEC,
          now: this.options.now,
        })
      : null

    let unsubscribeDrain: (() => void) | null = null
    const viaMainRelay = dialed.viaMainRelay === true || dialed.routeKind === 'main-relay'
    const viaCommunityRelay =
      dialed.viaCommunityRelay === true || dialed.routeKind === 'community-relay'
    const viaOfficialRelay = dialed.viaOfficialRelay === true || viaCommunityRelay || viaMainRelay
    const lane = new ClientDataLane({
      hostId,
      channel: dialed.channel,
      via: dialed.via,
      viaOfficialRelay,
      viaCommunityRelay,
      viaMainRelay,
      ...(dialed.routeKind ? { routeKind: dialed.routeKind } : {}),
      welcome: dialed.welcome,
      rateLimited: dialed.rateLimited,
      rateLimiter,
      log: this.options.log,
      idleMs: this.options.idleMs,
      keepalive: this.options.keepalive,
      onStreamsChanged: () => this.scheduleNotify(),
      onTrafficChanged: () => this.scheduleTrafficNotify(),
      onEnded: () => {
        unsubscribeDrain?.()
        unsubscribeDrain = null
        const prev = this.settledBytes.get(hostId) ?? { in: 0, out: 0 }
        this.settledBytes.set(hostId, {
          in: prev.in + lane.bytesIn,
          out: prev.out + lane.bytesOut,
        })
        if (this.activeLanes.get(hostId) === lane) {
          this.activeLanes.delete(hostId)
        }
        const set = this.drainingLanes.get(hostId)
        if (set) {
          set.delete(lane)
          if (set.size === 0) this.drainingLanes.delete(hostId)
        }
        if (!this.closed) this.options.onChanged?.()
      },
    })

    if (dialed.alreadyDrained) {
      // 握手刚完成中继就已发出 drain：放进排空集合允许首条流正常收尾，同时不再接纳后续新流。
      this.moveToDraining(hostId, lane, false)
    } else {
      const previous = this.activeLanes.get(hostId)
      if (previous && previous !== lane) {
        const degradesPrevious =
          !previous.closed &&
          !previous.draining &&
          ((viaOfficialRelay && !previous.viaOfficialRelay) ||
            (viaCommunityRelay && !previous.viaCommunityRelay) ||
            (viaMainRelay && !previous.viaMainRelay))
        if (degradesPrevious) {
          // Do not replace a stronger non-official / non-main lane with a more restricted relay lane.
          this.moveToDraining(hostId, lane, false)
          return lane
        }
        this.moveToDraining(hostId, previous, true)
      }
      this.activeLanes.set(hostId, lane)
      unsubscribeDrain = dialed.onDrained(() => {
        this.moveToDraining(hostId, lane, true)
      })
    }

    if (!this.closed) this.options.onChanged?.()
    return lane
  }

  private canReuseLane(
    hostId: string,
    lane: ClientDataLane,
    relayPolicy: DataLaneRelayPolicy,
    options?: { bypassP2pBackoff?: boolean },
  ): boolean {
    if (!laneSatisfiesRelayPolicy(lane, relayPolicy)) return false
    if (
      relayPolicy === 'no-community' &&
      lane.viaOfficialRelay &&
      this.options.shouldBypassOfficialRelayForP2p?.(hostId, {
        bypassP2pBackoff: options?.bypassP2pBackoff,
      })
    ) {
      return false
    }
    return true
  }

  private moveToDraining(hostId: string, lane: ClientDataLane, closeIfIdle: boolean): void {
    if (lane.closed) return
    if (this.activeLanes.get(hostId) === lane) {
      this.activeLanes.delete(hostId)
    }
    let set = this.drainingLanes.get(hostId)
    if (!set) {
      set = new Set()
      this.drainingLanes.set(hostId, set)
    }
    set.add(lane)
    lane.markDraining(closeIfIdle)
  }
}
