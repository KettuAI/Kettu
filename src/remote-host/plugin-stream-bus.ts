// 插件流总线（Plugin Stream Bus）主机侧与客户端侧统一桥接引擎：
// - 与 DataLaneRouter（registerPluginWildcard）和 openDataStream 无缝集成；
// - 强制执行插件命名空间隔离（插件 P 只能访问 `{ kind: 'plugin', pluginId: P, channel }`）
//   与权限校验（`remote.stream`、`remote.hosts`），配对主机列表严格脱敏；
// - 提供 Tier 2 轻量消息通道（单条 JSON/UTF-8 消息硬上限 256 KiB）；
// - 提供 Tier 3 本地二进制套接字桥接（POSIX 0600 Unix Domain Socket / Windows Named Pipe，
//   建连首包 32 字节一次性会话令牌常量时间校验，大块数据零 JSON/base64 直通 MuxStream，
//   支持每流独立信用背压、双向半关闭、取消与进程退出自动清理套接字文件）。

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, rm } from 'node:fs/promises'
import net, { type Server, type Socket } from 'node:net'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import {
  decodeAckPayload,
  decodeCreditPayload,
  decodeErrorPayload,
  decodeOpenPayload,
  encodeAckPayload,
  encodeBusFrame,
  encodeCreditPayload,
  encodeErrorPayload,
  encodeOpenPayload,
  encodeTier2Message,
  MAX_BUS_FRAME_PAYLOAD_BYTES,
  PLUGIN_STREAM_TOKEN_BYTES,
  PluginStreamFrameDecoder,
  PluginStreamFrameType,
  Tier2MessageDecoder,
  type PairedHostSummary,
  type PluginStreamFrame,
  type Tier2MessageChannel,
} from '@shared/plugin-stream-bus'
import { PortRequestError, type PortError } from '@shared/port-rpc'
import {
  isInitiatorStreamId,
  isResponderStreamId,
  isValidChannelName,
  isValidPluginId,
  MAX_LANE_STREAMS,
  type LaneTarget,
} from '@shared/remote/data-lane'
import type { PairedDevice } from '@shared/remote/device'
import type { MuxStream } from '@shared/remote/stream-mux'
import type { LogFn } from '../agent-host/storage'
import {
  allocateNativePluginDataSocketPath,
  type NativePluginDataSocketLease,
} from '../main/native-plugins/host'
import type { DataLaneRouter, IncomingLaneRequest, OpenDataStreamOptions } from './data-lane'

const DEFAULT_AUTH_TIMEOUT_MS = 5_000
const DEFAULT_OPEN_TIMEOUT_MS = 15_000
const MAX_AUTH_FAILURES = 5
const EMPTY_BYTES = new Uint8Array(0)
const WINDOWS_PIPE_PREFIX = '\\\\.\\pipe\\kettu-np-'

/** 权限与插件运行态检查器（由桌面主进程 / agent-host / daemon 注入）。 */
export interface PluginPermissionChecker {
  /** 判断插件是否已安装并处于启用状态。 */
  isEnabled(pluginId: string): boolean
  /** 判断插件是否已获授权持有某项权限（如 `'remote.hosts'`、`'remote.stream'`）。 */
  hasPermission(pluginId: string, permission: string): boolean
}

/** `listPairedHosts` 的最小输入结构：直接兼容 `HostStatus` 与原始主机记录，输出时会严格白名单投影。 */
export interface PairedHostRecord {
  id: string
  name: string
  displayName?: string
  platform: Platform
  online?: boolean
  removed?: boolean
  connection?: { state: string }
}

/** `listPairedHosts` 的宽松输入结构：兼容携带额外敏感字段的原始对象与测试数据。 */
export interface PairedHostInput extends PairedHostRecord {
  [extra: string]: unknown
}

/** 出向打开插件流时的可选参数。 */
export interface OpenPluginStreamOptions extends OpenDataStreamOptions {
  /** 随流透传的轻量元数据对象（序列化不超过 16 KiB）。 */
  meta?: Record<string, unknown>
  /**
   * 可选显式目标插件 ID：若调用方传入了与自身 `callerPluginId` 不同的值，
   * 总线将立即以 `forbidden` 拒绝，防止跨插件命名空间越权。
   */
  targetPluginId?: string
}

/** 入站 Tier 2 轻量消息通道请求上下文。 */
export interface IncomingTier2ChannelRequest {
  readonly streamId: number
  readonly device: PairedDevice
  readonly via: 'direct' | 'relay'
  readonly pluginId: string
  readonly channel: string
  readonly meta?: Record<string, unknown>
  /** 接受入站流并立即返回包装好的 Tier 2 轻量消息通道（单条消息上限 256 KiB）。 */
  accept(options?: { initWindow?: number }): Tier2MessageChannel
  /** 拒绝入站流并向对端回复规范 `PortError`。 */
  reject(error?: PortError): void
}

export type Tier2MessageHandler = (request: IncomingTier2ChannelRequest) => void | Promise<void>

/** Tier 3 原生插件绑定到本地数据套接字后返回的租约句柄（完全兼容 `NativePluginDataSocketLease`）。 */
export interface NativePluginSocketBinding extends NativePluginDataSocketLease {
  readonly pluginId: string
  /** 当前是否已有通过 32 字节令牌认证的原生插件本地连接。 */
  readonly connected: boolean
}

export interface BindNativeSocketOptions {
  /** 指定本地 Unix Domain Socket 路径或 Windows Named Pipe 路径（缺省自动分配）。 */
  socketPath?: string
  /** 指定 32 字节一次性会话认证令牌（缺省自动随机生成）。 */
  token?: Uint8Array
  /** Hands every frame to the system at once instead of letting Node queue it, see `writeAtOnce`. */
  writesAtOnce?: boolean
}

export interface PluginStreamBusDeps {
  /** 可选数据面路由器；传入时自动通过 `registerPluginWildcard` 挂载全局插件通配处理器。 */
  router?: DataLaneRouter
  /** 作为客户端向已配对主机按需打开独立数据面逻辑流（对接 `HostClient.openDataStream`）。 */
  openDataStream: (
    hostId: string,
    target: LaneTarget,
    meta?: Record<string, unknown>,
    options?: OpenDataStreamOptions,
  ) => Promise<MuxStream>
  /** 插件启停状态与权限校验器。 */
  permissions: PluginPermissionChecker
  /** 可选已配对主机数据源，供 `listPairedHosts` 在校验 `remote.hosts` 后输出脱敏摘要。 */
  listPairedHosts?: () => readonly PairedHostRecord[]
  /** Tier 3 本地 Unix Socket 存放目录（POSIX 路径过长时自动回退系统临时目录）。 */
  socketDir?: string
  platform?: NodeJS.Platform
  log?: LogFn
  /** 本地 socket 建连后等待 32 字节一次性认证令牌的超时毫秒数（默认 5000）。 */
  authTimeoutMs?: number
  /** 向 Tier 3 本地插件投递入站 `OPEN` 后等待 `ACK` 的超时毫秒数（默认 15000）。 */
  openTimeoutMs?: number
}

const NOOP_LOG: LogFn = () => {}

function toPortError(error: unknown, fallbackMessage: string): PortError {
  if (error instanceof PortRequestError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.data !== undefined ? { data: error.data } : {}),
    }
  }
  return {
    code: 'internal',
    message: error instanceof Error && error.message ? error.message : fallbackMessage,
  }
}

function tier2RouteKey(pluginId: string, channel: string): string {
  return `${pluginId}\0${channel}`
}

/** Maximum unread Tier 2 messages queued while no `onMessage` listener is attached. */
export const TIER2_MAX_PENDING_MESSAGES = 256

/** Maximum unread Tier 2 wire bytes queued while no `onMessage` listener is attached (1 MiB). */
export const TIER2_MAX_PENDING_BYTES = 1024 * 1024

interface PendingTier2Message {
  message: unknown
  bytes: number
  consumeBytes: number
}

/** 将底层 `MuxStream` 包装为强制执行 `<= 256 KiB` 上限的 Tier 2 轻量消息通道。 */
function wrapTier2Channel(
  pluginId: string,
  channel: string,
  stream: MuxStream,
): Tier2MessageChannel {
  const decoder = new Tier2MessageDecoder()
  const pendingMessages: PendingTier2Message[] = []
  let pendingBytes = 0
  let unconsumedPartialBytes = 0
  let flushing = false
  const messageListeners = new Set<(message: unknown) => void>()
  const endListeners = new Set<() => void>()
  const closeListeners = new Set<(error?: PortError) => void>()
  let remoteEnded = false
  let closed = false
  let closeError: PortError | undefined

  const clearPending = (): void => {
    pendingMessages.length = 0
    pendingBytes = 0
    unconsumedPartialBytes = 0
  }

  const checkPendingLimits = (): boolean => {
    if (closed || messageListeners.size > 0) return false
    if (pendingMessages.length > TIER2_MAX_PENDING_MESSAGES) {
      clearPending()
      void stream.cancel({
        code: 'busy',
        message: `Tier 2 pending message limit exceeded (${TIER2_MAX_PENDING_MESSAGES} messages)`,
      })
      return true
    }
    if (pendingBytes + decoder.bufferedBytes > TIER2_MAX_PENDING_BYTES) {
      clearPending()
      void stream.cancel({
        code: 'busy',
        message: `Tier 2 pending buffer limit exceeded (${TIER2_MAX_PENDING_BYTES} bytes)`,
      })
      return true
    }
    return false
  }

  const flushPending = (): void => {
    if (flushing || closed) return
    flushing = true
    try {
      while (!closed && messageListeners.size > 0 && pendingMessages.length > 0) {
        const next = pendingMessages.shift()!
        pendingBytes = Math.max(0, pendingBytes - next.bytes)
        for (const listener of [...messageListeners]) {
          if (closed) break
          if (!messageListeners.has(listener)) continue
          listener(next.message)
        }
        if (!closed && next.consumeBytes > 0) stream.consume(next.consumeBytes)
      }
      if (!closed && messageListeners.size > 0 && unconsumedPartialBytes > 0) {
        const partial = unconsumedPartialBytes
        unconsumedPartialBytes = 0
        stream.consume(partial)
      }
    } finally {
      flushing = false
    }
    checkPendingLimits()
  }

  stream.onData((chunk) => {
    if (closed) return
    const decoded = decoder.push(chunk)
    if (!decoded.ok) {
      clearPending()
      void stream.cancel({ code: 'invalid_params', message: decoded.message })
      return
    }

    const totalUnconsumed = unconsumedPartialBytes + chunk.byteLength
    const remainingBuffered = decoder.bufferedBytes
    const unconsumedCompleted = Math.max(0, totalUnconsumed - remainingBuffered)
    unconsumedPartialBytes = Math.min(totalUnconsumed, remainingBuffered)

    let totalDecodedBytes = 0
    for (const len of decoded.byteLengths) totalDecodedBytes += len
    let alreadyConsumed = Math.max(0, totalDecodedBytes - unconsumedCompleted)

    for (let i = 0; i < decoded.messages.length; i++) {
      if (closed) return
      const bytes = decoded.byteLengths[i]!
      const skip = Math.min(bytes, alreadyConsumed)
      alreadyConsumed -= skip
      pendingMessages.push({
        message: decoded.messages[i],
        bytes,
        consumeBytes: bytes - skip,
      })
      pendingBytes += bytes
      if (checkPendingLimits()) return
    }

    if (checkPendingLimits()) return
    if (messageListeners.size > 0) flushPending()
  })

  stream.onEnd(() => {
    if (decoder.hasTrailingBytes()) {
      clearPending()
      void stream.cancel({
        code: 'invalid_params',
        message: 'Tier 2 stream ended with truncated message frame',
      })
      return
    }
    remoteEnded = true
    for (const listener of [...endListeners]) listener()
    endListeners.clear()
  })

  stream.onClose((error) => {
    closed = true
    closeError = error
    clearPending()
    for (const listener of [...closeListeners]) listener(error)
    closeListeners.clear()
    messageListeners.clear()
    endListeners.clear()
  })

  return {
    streamId: stream.id,
    pluginId,
    channel,
    meta: stream.meta,
    get closed() {
      return closed || stream.closed
    },
    done: stream.done,
    async send(message: unknown): Promise<void> {
      const encoded = encodeTier2Message(message)
      await stream.write(encoded)
    },
    onMessage(listener: (message: unknown) => void): () => void {
      if (closed || stream.closed) return () => {}
      messageListeners.add(listener)
      flushPending()
      return () => {
        messageListeners.delete(listener)
      }
    },
    onEnd(listener: () => void): () => void {
      if (remoteEnded) {
        listener()
        return () => {}
      }
      endListeners.add(listener)
      return () => {
        endListeners.delete(listener)
      }
    },
    onClose(listener: (error?: PortError) => void): () => void {
      if (closed || stream.closed) {
        listener(closeError)
        return () => {}
      }
      closeListeners.add(listener)
      return () => {
        closeListeners.delete(listener)
      }
    },
    end: () => stream.end(),
    cancel: (error?: PortError) => stream.cancel(error),
  }
}

interface BridgedNativeStream {
  readonly localStreamId: number
  readonly muxStream: MuxStream
  readonly sendWindow: number
  localCreditRemaining: number
  remoteToLocalInFlight: number
  localEndQueued: boolean
  localEndFlushed: boolean
  remoteEnded: boolean
  closed: boolean
  writeQueue: Promise<void>
  unsubData: () => void
  unsubEnd: () => void
  unsubClose: () => void
}

interface PendingInboundOpen {
  readonly localStreamId: number
  readonly request: IncomingLaneRequest
  readonly timer: ReturnType<typeof setTimeout>
  readonly done: () => void
}

/**
 * `socket.write` holds bytes back while the ones before them are still on their way out, until the
 * event loop turns again. A frame that has to leave while the loop stands still, as it does when
 * Windows moves a window of this app, goes straight to the system instead, in the same order.
 */
function writeAtOnce(socket: Socket, bytes: Buffer): void {
  socket._write(bytes, 'buffer' as BufferEncoding, (error) => {
    if (error) socket.destroy(error)
  })
}

/** 单个已通过 32 字节一次性令牌认证的 Tier 3 原生插件本地连接会话。 */
class NativeSocketSession {
  private readonly decoder = new PluginStreamFrameDecoder()
  private readonly streams = new Map<number, BridgedNativeStream>()
  private readonly pendingInbound = new Map<number, PendingInboundOpen>()
  private readonly pendingOutbound = new Set<number>()
  private readonly abortController = new AbortController()
  private nextHostStreamId = 2
  private closed = false

  constructor(
    readonly pluginId: string,
    private readonly socket: Socket,
    private readonly bus: PluginStreamBus,
    private readonly openTimeoutMs: number,
    private readonly log: LogFn,
    private readonly onClosed: () => void,
    private readonly writesAtOnce: boolean,
  ) {
    socket.on('data', (chunk: Buffer) => this.handleChunk(chunk))
    socket.on('close', () => this.close('Native plugin local socket closed'))
    socket.on('error', (error) => {
      this.log('warn', `Native plugin ${this.pluginId} stream socket error: ${error.message}`)
      this.close('Native plugin local socket error')
    })
  }

  get isClosed(): boolean {
    return this.closed
  }

  /** 将认证帧后粘连在同一个数据块里的首批字节喂入帧解码器。 */
  feedInitial(rest: Uint8Array): void {
    if (rest.byteLength > 0) this.handleChunk(rest)
  }

  /** 将一条已通过权限校验的入站数据面流请求转发给本地 Tier 3 原生插件，等待其完成 ACK 或终止。 */
  dispatchIncoming(request: IncomingLaneRequest): Promise<void> {
    if (this.closed) {
      request.reject({
        code: 'unavailable',
        message: `Native plugin ${this.pluginId} stream socket is not connected`,
      })
      return Promise.resolve()
    }
    if (request.target.kind !== 'plugin') {
      request.reject({ code: 'invalid_params', message: 'Expected plugin lane target' })
      return Promise.resolve()
    }
    const target = request.target
    if (this.activeStreamCount() >= MAX_LANE_STREAMS) {
      request.reject({
        code: 'busy',
        message: `Plugin ${this.pluginId} reached maximum concurrent streams`,
      })
      return Promise.resolve()
    }

    const localStreamId = this.nextHostStreamId
    this.nextHostStreamId += 2
    if (!isResponderStreamId(localStreamId)) {
      request.reject({ code: 'unavailable', message: 'Plugin stream ids exhausted' })
      return Promise.resolve()
    }

    return new Promise<void>((resolve) => {
      let finished = false
      const done = (): void => {
        if (finished) return
        finished = true
        resolve()
      }

      const timer = setTimeout(() => {
        const pending = this.pendingInbound.get(localStreamId)
        if (!pending) return
        this.pendingInbound.delete(localStreamId)
        pending.request.reject({
          code: 'timeout',
          message: `Native plugin ${this.pluginId} timed out answering OPEN`,
        })
        this.sendFrame({
          type: PluginStreamFrameType.CANCEL,
          streamId: localStreamId,
          payload: encodeErrorPayload({ code: 'timeout', message: 'Timed out waiting for ACK' }),
        })
        pending.done()
      }, this.openTimeoutMs)
      timer.unref?.()

      this.pendingInbound.set(localStreamId, { localStreamId, request, timer, done })

      const ok = this.sendFrame({
        type: PluginStreamFrameType.OPEN,
        streamId: localStreamId,
        payload: encodeOpenPayload({
          channel: target.channel,
          initWindow: request.initWindow,
          ...(request.meta !== undefined ? { meta: request.meta } : {}),
          peerDeviceId: request.device.id,
          peerDeviceName: request.device.name,
          via: request.via,
        }),
      })
      if (!ok) {
        clearTimeout(timer)
        this.pendingInbound.delete(localStreamId)
        request.reject({
          code: 'unavailable',
          message: `Failed to forward OPEN to native plugin ${this.pluginId}`,
        })
        done()
      }
    })
  }

  /** 主动关闭该本地连接并取消其上所有未决与活跃逻辑流（幂等）。 */
  close(reason = 'Native plugin stream session closed'): void {
    if (this.closed) return
    this.closed = true
    this.abortController.abort(new Error(reason))

    const closeError: PortError = { code: 'unavailable', message: reason }
    for (const [id, pending] of [...this.pendingInbound]) {
      clearTimeout(pending.timer)
      this.pendingInbound.delete(id)
      pending.request.reject(closeError)
      pending.done()
    }
    this.pendingOutbound.clear()

    for (const bridged of [...this.streams.values()]) {
      this.teardownBridged(bridged, true, closeError)
    }
    this.streams.clear()

    if (!this.socket.destroyed) this.socket.destroy()
    this.onClosed()
  }

  private activeStreamCount(): number {
    return this.streams.size + this.pendingInbound.size + this.pendingOutbound.size
  }

  private handleChunk(chunk: Uint8Array): void {
    if (this.closed) return
    const result = this.decoder.push(chunk)
    if (!result.ok) {
      this.log('warn', `Protocol violation from native plugin ${this.pluginId}: ${result.message}`)
      this.sendFrame({
        type: PluginStreamFrameType.ERROR,
        streamId: 0,
        payload: encodeErrorPayload({ code: 'invalid_params', message: result.message }),
      })
      this.close(result.message)
      return
    }
    for (const frame of result.frames) {
      if (this.closed) return
      this.handleFrame(frame)
    }
  }

  private handleFrame(frame: PluginStreamFrame): void {
    switch (frame.type) {
      case PluginStreamFrameType.OPEN:
        void this.handleLocalOpen(frame)
        return
      case PluginStreamFrameType.ACK:
        this.handleLocalAck(frame)
        return
      case PluginStreamFrameType.DATA:
        this.handleLocalData(frame)
        return
      case PluginStreamFrameType.CREDIT:
        this.handleLocalCredit(frame)
        return
      case PluginStreamFrameType.END:
        this.handleLocalEnd(frame)
        return
      case PluginStreamFrameType.CANCEL:
        this.handleLocalCancel(frame)
        return
      case PluginStreamFrameType.ERROR:
        this.handleLocalError(frame)
        return
    }
  }

  private async handleLocalOpen(frame: PluginStreamFrame): Promise<void> {
    const streamId = frame.streamId
    if (
      !isInitiatorStreamId(streamId) ||
      this.streams.has(streamId) ||
      this.pendingOutbound.has(streamId)
    ) {
      this.sendAck(streamId, {
        ok: false,
        error: { code: 'invalid_params', message: `Invalid or duplicate stream id ${streamId}` },
      })
      return
    }
    if (this.activeStreamCount() >= MAX_LANE_STREAMS) {
      this.sendAck(streamId, {
        ok: false,
        error: { code: 'busy', message: 'Maximum concurrent streams reached' },
      })
      return
    }

    const open = decodeOpenPayload(frame.payload)
    if (!open || !open.hostId) {
      this.sendAck(streamId, {
        ok: false,
        error: { code: 'invalid_params', message: 'Malformed OPEN frame payload' },
      })
      return
    }

    // 严格命名空间隔离：本地插件绝不能冒充其他插件 ID 发起出向流。
    if (open.pluginId !== undefined && open.pluginId !== this.pluginId) {
      this.sendAck(streamId, {
        ok: false,
        error: {
          code: 'forbidden',
          message: `Plugin ${this.pluginId} may not open streams for ${open.pluginId}`,
        },
      })
      return
    }

    this.pendingOutbound.add(streamId)
    try {
      const muxStream = await this.bus.openStream(this.pluginId, open.hostId, open.channel, {
        ...(open.initWindow !== undefined ? { initWindow: open.initWindow } : {}),
        ...(open.meta !== undefined ? { meta: open.meta } : {}),
        signal: this.abortController.signal,
      })
      this.pendingOutbound.delete(streamId)
      if (this.closed) {
        void muxStream.cancel({ code: 'unavailable', message: 'Native plugin socket closed' })
        return
      }
      const sendWindow = muxStream.sendCredit
      this.sendAck(streamId, { ok: true, initWindow: sendWindow })
      this.attachBridgedStream(streamId, muxStream, sendWindow)
    } catch (error) {
      this.pendingOutbound.delete(streamId)
      if (!this.closed) {
        this.sendAck(streamId, {
          ok: false,
          error: toPortError(error, 'Failed to open remote plugin stream'),
        })
      }
    }
  }

  private handleLocalAck(frame: PluginStreamFrame): void {
    const pending = this.pendingInbound.get(frame.streamId)
    if (!pending) return
    clearTimeout(pending.timer)
    this.pendingInbound.delete(frame.streamId)

    try {
      const ack = decodeAckPayload(frame.payload)
      if (!ack) {
        pending.request.reject({
          code: 'invalid_params',
          message: 'Native plugin sent malformed ACK payload',
        })
        return
      }
      if (!ack.ok) {
        pending.request.reject(
          ack.error ?? { code: 'forbidden', message: 'Native plugin rejected incoming stream' },
        )
        return
      }

      let muxStream: MuxStream
      try {
        muxStream = pending.request.accept({ initWindow: ack.initWindow })
      } catch (error) {
        this.sendFrame({
          type: PluginStreamFrameType.CANCEL,
          streamId: frame.streamId,
          payload: encodeErrorPayload(toPortError(error, 'Failed to accept incoming stream')),
        })
        return
      }
      this.attachBridgedStream(frame.streamId, muxStream, muxStream.sendCredit)
    } finally {
      pending.done()
    }
  }

  private attachBridgedStream(
    localStreamId: number,
    muxStream: MuxStream,
    sendWindow: number,
  ): void {
    const bridged: BridgedNativeStream = {
      localStreamId,
      muxStream,
      sendWindow,
      localCreditRemaining: sendWindow,
      remoteToLocalInFlight: 0,
      localEndQueued: false,
      localEndFlushed: false,
      remoteEnded: false,
      closed: false,
      writeQueue: Promise.resolve(),
      unsubData: () => {},
      unsubEnd: () => {},
      unsubClose: () => {},
    }

    this.streams.set(localStreamId, bridged)

    bridged.unsubData = muxStream.onData((chunk) => {
      if (bridged.closed || this.closed) return
      let offset = 0
      while (offset < chunk.byteLength) {
        const end = Math.min(chunk.byteLength, offset + MAX_BUS_FRAME_PAYLOAD_BYTES)
        const slice = chunk.subarray(offset, end)
        bridged.remoteToLocalInFlight += slice.byteLength
        if (
          !this.sendFrame({
            type: PluginStreamFrameType.DATA,
            streamId: localStreamId,
            payload: slice,
          })
        ) {
          this.teardownBridged(bridged, true, {
            code: 'unavailable',
            message: 'Failed writing DATA to native plugin socket',
          })
          return
        }
        offset = end
      }
    })

    bridged.unsubEnd = muxStream.onEnd(() => {
      if (bridged.closed || bridged.remoteEnded) return
      bridged.remoteEnded = true
      this.sendFrame({
        type: PluginStreamFrameType.END,
        streamId: localStreamId,
        payload: EMPTY_BYTES,
      })
      if (bridged.localEndFlushed) {
        this.teardownBridged(bridged, false)
      }
    })

    bridged.unsubClose = muxStream.onClose((error) => {
      if (bridged.closed) return
      const cleanHalfClose = bridged.localEndFlushed && bridged.remoteEnded && !error
      this.teardownBridged(bridged, false)
      if (!cleanHalfClose && !this.closed) {
        this.sendFrame({
          type: PluginStreamFrameType.CANCEL,
          streamId: localStreamId,
          payload: encodeErrorPayload(error),
        })
      }
    })
  }

  private handleLocalData(frame: PluginStreamFrame): void {
    const bridged = this.streams.get(frame.streamId)
    if (!bridged || bridged.closed) return
    if (bridged.localEndQueued) {
      this.cancelBridgedAndNotifyLocal(bridged, {
        code: 'invalid_params',
        message: `Received DATA after END on stream ${frame.streamId}`,
      })
      return
    }
    const len = frame.payload.byteLength
    if (len === 0) return
    if (len > bridged.localCreditRemaining) {
      this.cancelBridgedAndNotifyLocal(bridged, {
        code: 'invalid_params',
        message: `Native plugin exceeded send credit on stream ${frame.streamId}`,
      })
      return
    }
    bridged.localCreditRemaining -= len
    const data = frame.payload

    const task = async (): Promise<void> => {
      if (bridged.closed) return
      try {
        await bridged.muxStream.write(data, { signal: this.abortController.signal })
      } catch (error) {
        if (!bridged.closed) {
          this.cancelBridgedAndNotifyLocal(
            bridged,
            toPortError(error, 'Failed forwarding DATA to Data Lane'),
          )
        }
        return
      }
      if (bridged.closed || bridged.localEndQueued || this.closed) return
      // 当远端 MuxStream 接收该分片并完成写入后，按需归还等量本地发送信用，保持严格背压且零死锁。
      const grant = Math.min(len, Math.max(0, bridged.sendWindow - bridged.localCreditRemaining))
      if (grant > 0) {
        bridged.localCreditRemaining += grant
        this.sendFrame({
          type: PluginStreamFrameType.CREDIT,
          streamId: bridged.localStreamId,
          payload: encodeCreditPayload(grant),
        })
      }
    }

    const next = bridged.writeQueue.then(task, task)
    bridged.writeQueue = next.catch(() => {})
  }

  private handleLocalCredit(frame: PluginStreamFrame): void {
    const bridged = this.streams.get(frame.streamId)
    if (!bridged || bridged.closed || bridged.remoteEnded) return
    const addBytes = decodeCreditPayload(frame.payload)
    if (addBytes === null) {
      this.cancelBridgedAndNotifyLocal(bridged, {
        code: 'invalid_params',
        message: 'Invalid CREDIT payload',
      })
      return
    }
    // 严格按本端已发往本地套接字的在途字节数回收信用，防止恶意本地进程无限扩窗。
    const reclaimed = Math.min(addBytes, bridged.remoteToLocalInFlight)
    if (reclaimed > 0) {
      bridged.remoteToLocalInFlight -= reclaimed
      bridged.muxStream.grantCredit(reclaimed)
    }
  }

  private handleLocalEnd(frame: PluginStreamFrame): void {
    const bridged = this.streams.get(frame.streamId)
    if (!bridged || bridged.closed || bridged.localEndQueued) return
    bridged.localEndQueued = true
    const task = async (): Promise<void> => {
      if (bridged.closed) return
      try {
        await bridged.muxStream.end()
      } catch (error) {
        if (!bridged.closed) {
          this.cancelBridgedAndNotifyLocal(
            bridged,
            toPortError(error, 'Failed sending half-close END to Data Lane'),
          )
        }
        return
      }
      bridged.localEndFlushed = true
      if (bridged.remoteEnded) {
        this.teardownBridged(bridged, false)
      }
    }
    const next = bridged.writeQueue.then(task, task)
    bridged.writeQueue = next.catch(() => {})
  }

  private handleLocalCancel(frame: PluginStreamFrame): void {
    const pending = this.pendingInbound.get(frame.streamId)
    if (pending) {
      clearTimeout(pending.timer)
      this.pendingInbound.delete(frame.streamId)
      const err = decodeErrorPayload(frame.payload)
      pending.request.reject(
        err ?? { code: 'unavailable', message: 'Native plugin cancelled pending stream' },
      )
      pending.done()
      return
    }
    const bridged = this.streams.get(frame.streamId)
    if (!bridged || bridged.closed) return
    const parsedErr = decodeErrorPayload(frame.payload)
    this.teardownBridged(bridged, true, parsedErr ?? undefined)
  }

  private handleLocalError(frame: PluginStreamFrame): void {
    const parsedErr = decodeErrorPayload(frame.payload)
    const err = parsedErr ?? { code: 'internal' as const, message: 'Native plugin reported error' }
    if (frame.streamId === 0) {
      this.close(err.message)
      return
    }
    const bridged = this.streams.get(frame.streamId)
    if (bridged && !bridged.closed) {
      this.teardownBridged(bridged, true, err)
    }
  }

  private cancelBridgedAndNotifyLocal(bridged: BridgedNativeStream, error: PortError): void {
    this.teardownBridged(bridged, true, error)
    if (!this.closed) {
      this.sendFrame({
        type: PluginStreamFrameType.CANCEL,
        streamId: bridged.localStreamId,
        payload: encodeErrorPayload(error),
      })
    }
  }

  private teardownBridged(
    bridged: BridgedNativeStream,
    cancelMux: boolean,
    error?: PortError,
  ): void {
    if (bridged.closed) return
    bridged.closed = true
    bridged.unsubData()
    bridged.unsubEnd()
    bridged.unsubClose()
    this.streams.delete(bridged.localStreamId)
    if (cancelMux && !bridged.muxStream.closed) {
      void bridged.muxStream.cancel(error)
    }
  }

  private sendAck(
    streamId: number,
    payload: { ok: true; initWindow: number } | { ok: false; error?: PortError },
  ): void {
    this.sendFrame({
      type: PluginStreamFrameType.ACK,
      streamId,
      payload: encodeAckPayload(payload),
    })
  }

  private sendFrame(frame: PluginStreamFrame): boolean {
    if (this.closed || this.socket.destroyed) return false
    try {
      const encoded = encodeBusFrame(frame)
      if (this.writesAtOnce)
        writeAtOnce(
          this.socket,
          Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength),
        )
      else this.socket.write(encoded)
      return true
    } catch {
      return false
    }
  }
}

interface NativeSocketEndpoint {
  readonly pluginId: string
  readonly socketPath: string
  readonly expectedToken: Buffer
  readonly server: Server
  readonly writesAtOnce: boolean
  readonly unauthSockets: Set<Socket>
  tokenConsumed: boolean
  failedAuthAttempts: number
  session: NativeSocketSession | null
  disposed: boolean
  dispose(): Promise<void>
}

/**
 * 插件流总线（PluginStreamBus）：
 * 统一调度 Tier 2 轻量消息通道与 Tier 3 原生二进制套接字，在 Data Lane 上实施严格的
 * 插件命名空间隔离、权限校验与主机摘要脱敏。
 */
export class PluginStreamBus {
  private readonly log: LogFn
  private readonly platform: NodeJS.Platform
  private readonly authTimeoutMs: number
  private readonly openTimeoutMs: number
  private readonly tier2Handlers = new Map<string, Tier2MessageHandler>()
  private readonly tier2Wildcards = new Map<string, Tier2MessageHandler>()
  private readonly nativeEndpoints = new Map<string, NativeSocketEndpoint>()
  private routerUnsub: (() => void) | null = null
  private disposed = false

  constructor(private readonly deps: PluginStreamBusDeps) {
    this.log = deps.log ?? NOOP_LOG
    this.platform = deps.platform ?? process.platform
    this.authTimeoutMs = deps.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS
    this.openTimeoutMs = deps.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS
    if (deps.router) {
      this.attachRouter(deps.router)
    }
  }

  /** 将当前总线作为全局插件通配处理器挂载到 `DataLaneRouter`（返回注销函数）。 */
  attachRouter(router: DataLaneRouter): () => void {
    this.routerUnsub?.()
    const unsub = router.registerPluginWildcard((request) =>
      this.handleIncomingLaneRequest(request),
    )
    this.routerUnsub = unsub
    return () => {
      if (this.routerUnsub === unsub) this.routerUnsub = null
      unsub()
    }
  }

  /**
   * 列出当前配对主机的最小脱敏摘要（仅 `{ id, name, platform, online }`）。
   * 严格要求调用插件已启用并持有 `'remote.hosts'` 权限，绝不泄露地址、密钥或令牌。
   */
  listPairedHosts(callerPluginId: string): PairedHostSummary[] {
    this.assertAuthorized(callerPluginId, 'remote.hosts')
    const raw = this.deps.listPairedHosts?.() ?? []
    const out: PairedHostSummary[] = []
    for (const host of raw) {
      if (host.removed === true) continue
      const online =
        typeof host.online === 'boolean' ? host.online : host.connection?.state === 'online'
      out.push({
        id: host.id,
        name: host.displayName ?? host.name,
        platform: host.platform,
        online,
      })
    }
    return out
  }

  /**
   * 代表插件 `callerPluginId` 向已配对主机 `hostId` 打开一条命名空间严格隔离的加密逻辑流。
   * 仅允许打开 `{ kind: 'plugin', pluginId: callerPluginId, channel }`，且强制校验 `'remote.stream'`。
   */
  async openStream(
    callerPluginId: string,
    hostId: string,
    channel: string,
    options: OpenPluginStreamOptions = {},
  ): Promise<MuxStream> {
    if (this.disposed) {
      throw new PortRequestError({ code: 'unavailable', message: 'Plugin stream bus is closed' })
    }
    this.assertAuthorized(callerPluginId, 'remote.stream')
    if (options.targetPluginId !== undefined && options.targetPluginId !== callerPluginId) {
      throw new PortRequestError({
        code: 'forbidden',
        message: `Plugin ${callerPluginId} may not access plugin namespace ${options.targetPluginId}`,
      })
    }
    if (typeof hostId !== 'string' || hostId.trim() === '') {
      throw new PortRequestError({ code: 'invalid_params', message: 'hostId must be non-empty' })
    }
    if (!isValidChannelName(channel)) {
      throw new PortRequestError({
        code: 'invalid_params',
        message: `Invalid plugin stream channel name: ${channel}`,
      })
    }

    const target: LaneTarget = {
      kind: 'plugin',
      pluginId: callerPluginId,
      channel,
    }
    return this.deps.openDataStream(hostId, target, options.meta, {
      ...(options.initWindow !== undefined ? { initWindow: options.initWindow } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    })
  }

  /** 打开一条 Tier 2 轻量消息通道（强制每条 JSON/UTF-8 消息 `<= 256 KiB`）。 */
  async openMessageChannel(
    callerPluginId: string,
    hostId: string,
    channel: string,
    options: OpenPluginStreamOptions = {},
  ): Promise<Tier2MessageChannel> {
    const stream = await this.openStream(callerPluginId, hostId, channel, options)
    return wrapTier2Channel(callerPluginId, channel, stream)
  }

  /**
   * 为指定插件注册 Tier 2 入站消息通道处理器；
   * 传入 `channel: '*'` 可监听该插件命名空间下任意未被精确注册的通道。返回注销函数。
   */
  registerMessageHandler(
    pluginId: string,
    channel: string,
    handler: Tier2MessageHandler,
  ): () => void {
    if (!isValidPluginId(pluginId)) {
      throw new PortRequestError({
        code: 'invalid_params',
        message: `Invalid pluginId: ${pluginId}`,
      })
    }
    if (channel === '*') {
      this.tier2Wildcards.set(pluginId, handler)
      return () => {
        if (this.tier2Wildcards.get(pluginId) === handler) {
          this.tier2Wildcards.delete(pluginId)
        }
      }
    }
    if (!isValidChannelName(channel)) {
      throw new PortRequestError({ code: 'invalid_params', message: `Invalid channel: ${channel}` })
    }
    const key = tier2RouteKey(pluginId, channel)
    this.tier2Handlers.set(key, handler)
    return () => {
      if (this.tier2Handlers.get(key) === handler) {
        this.tier2Handlers.delete(key)
      }
    }
  }

  /**
   * 为 Tier 3 原生插件创建 `0600` 本地 Unix Domain Socket（Windows 为 Named Pipe）并绑定一次性 32 字节令牌。
   * 返回的 `NativePluginSocketBinding` 可直接作为 `NativePluginDataSocketLease` 使用，
   * 在插件退出/停止时自动关闭监听并删除磁盘 socket 文件。
   */
  async bindNativePluginSocket(
    pluginId: string,
    options: BindNativeSocketOptions = {},
  ): Promise<NativePluginSocketBinding> {
    if (this.disposed) {
      throw new PortRequestError({ code: 'unavailable', message: 'Plugin stream bus is closed' })
    }
    if (!isValidPluginId(pluginId)) {
      throw new PortRequestError({
        code: 'invalid_params',
        message: `Invalid pluginId: ${pluginId}`,
      })
    }

    const tokenBytes =
      options.token !== undefined
        ? Buffer.from(options.token)
        : randomBytes(PLUGIN_STREAM_TOKEN_BYTES)
    if (tokenBytes.byteLength !== PLUGIN_STREAM_TOKEN_BYTES) {
      throw new PortRequestError({
        code: 'invalid_params',
        message: `Native plugin session token must be exactly ${PLUGIN_STREAM_TOKEN_BYTES} bytes`,
      })
    }

    const socketPath =
      options.socketPath ??
      allocateNativePluginDataSocketPath({
        platform: this.platform,
        socketDir: this.deps.socketDir,
      })
    if (this.platform === 'win32') {
      if (!socketPath.startsWith(WINDOWS_PIPE_PREFIX)) {
        throw new PortRequestError({
          code: 'invalid_params',
          message: `Windows named pipe must start with ${WINDOWS_PIPE_PREFIX}`,
        })
      }
    } else {
      await mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 })
      await rm(socketPath, { force: true })
    }

    // 若同插件已有旧的本地监听实例，先彻底释放，保证单插件仅有一个活跃绑定。
    const existing = this.nativeEndpoints.get(pluginId)
    if (existing) {
      await existing.dispose()
    }

    const expectedToken = Buffer.from(tokenBytes)
    const server = net.createServer()

    const endpoint: NativeSocketEndpoint = {
      pluginId,
      socketPath,
      expectedToken,
      server,
      writesAtOnce: options.writesAtOnce === true,
      unauthSockets: new Set<Socket>(),
      tokenConsumed: false,
      failedAuthAttempts: 0,
      session: null,
      disposed: false,
      dispose: async () => {
        if (endpoint.disposed) return
        endpoint.disposed = true
        endpoint.expectedToken.fill(0)
        if (this.nativeEndpoints.get(pluginId) === endpoint) {
          this.nativeEndpoints.delete(pluginId)
        }
        for (const sock of [...endpoint.unauthSockets]) {
          sock.destroy()
        }
        endpoint.unauthSockets.clear()
        endpoint.session?.close(`Native plugin ${pluginId} stopped`)
        endpoint.session = null
        await new Promise<void>((resolve) => {
          try {
            server.close(() => resolve())
          } catch {
            resolve()
          }
        })
        if (this.platform !== 'win32') {
          await rm(socketPath, { force: true }).catch(() => {})
        }
      },
    }

    server.on('connection', (socket) => this.handleLocalConnection(endpoint, socket))
    server.on('error', (error) => {
      this.log('warn', `Native plugin ${pluginId} socket server error: ${error.message}`)
    })

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => {
          server.off('listening', onListening)
          reject(error)
        }
        const onListening = (): void => {
          server.off('error', onError)
          resolve()
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(socketPath)
      })

      if (this.platform !== 'win32') {
        await chmod(socketPath, 0o600)
      }
    } catch (error) {
      await endpoint.dispose()
      throw error
    }

    this.nativeEndpoints.set(pluginId, endpoint)

    // 返回独立拷贝的 token 给握手帧，避免 endpoint 认证成功后清零影响外部引用。
    const returnedToken = Buffer.from(tokenBytes)
    return {
      pluginId,
      socketPath,
      token: returnedToken,
      get connected() {
        return Boolean(endpoint.session && !endpoint.session.isClosed)
      },
      dispose: () => endpoint.dispose(),
    }
  }

  /**
   * 处理 `DataLaneRouter` 派发下来的入站 `{ kind: 'plugin', pluginId, channel }` 流请求：
   * 严格验证目标插件已启用并持有 `'remote.stream'`，随后路由至对应插件自己的 Tier 2 或 Tier 3 监听器。
   */
  async handleIncomingLaneRequest(request: IncomingLaneRequest): Promise<void> {
    if (this.disposed) {
      request.reject({ code: 'unavailable', message: 'Plugin stream bus is closed' })
      return
    }
    if (request.target.kind !== 'plugin') {
      request.reject({ code: 'invalid_params', message: 'Expected plugin data lane target' })
      return
    }

    const { pluginId, channel } = request.target
    if (!this.deps.permissions.isEnabled(pluginId)) {
      request.reject({
        code: 'forbidden',
        message: `Plugin ${pluginId} is not installed or enabled`,
      })
      return
    }
    if (!this.deps.permissions.hasPermission(pluginId, 'remote.stream')) {
      request.reject({
        code: 'forbidden',
        message: `Plugin ${pluginId} lacks required permission "remote.stream"`,
      })
      return
    }

    const tier2 =
      this.tier2Handlers.get(tier2RouteKey(pluginId, channel)) ??
      this.tier2Wildcards.get(pluginId) ??
      null
    if (tier2) {
      let settled = false
      const tier2Req: IncomingTier2ChannelRequest = {
        streamId: request.streamId,
        device: request.device,
        via: request.via,
        pluginId,
        channel,
        ...(request.meta !== undefined ? { meta: request.meta } : {}),
        accept: (opts) => {
          settled = true
          const stream = request.accept(opts)
          return wrapTier2Channel(pluginId, channel, stream)
        },
        reject: (error) => {
          settled = true
          request.reject(error)
        },
      }
      try {
        await tier2(tier2Req)
        if (!settled) {
          request.reject({
            code: 'unavailable',
            message: `Tier 2 handler for ${pluginId}:${channel} did not settle stream`,
          })
        }
      } catch (error) {
        if (!settled) {
          request.reject(toPortError(error, `Tier 2 handler failed for ${pluginId}:${channel}`))
        }
      }
      return
    }

    const endpoint = this.nativeEndpoints.get(pluginId)
    if (endpoint?.session && !endpoint.session.isClosed) {
      await endpoint.session.dispatchIncoming(request)
      return
    }

    request.reject({
      code: 'not_found',
      message: `No active listener registered for plugin ${pluginId} on channel ${channel}`,
    })
  }

  /** 卸载路由器监听、关闭所有 Tier 3 本地套接字并清理全部磁盘 socket 文件。 */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.routerUnsub?.()
    this.routerUnsub = null
    this.tier2Handlers.clear()
    this.tier2Wildcards.clear()
    const endpoints = [...this.nativeEndpoints.values()]
    this.nativeEndpoints.clear()
    await Promise.all(endpoints.map((endpoint) => endpoint.dispose()))
  }

  private assertAuthorized(pluginId: string, permission: string): void {
    if (!isValidPluginId(pluginId)) {
      throw new PortRequestError({
        code: 'invalid_params',
        message: `Invalid pluginId: ${pluginId}`,
      })
    }
    if (!this.deps.permissions.isEnabled(pluginId)) {
      throw new PortRequestError({
        code: 'forbidden',
        message: `Plugin ${pluginId} is not installed or enabled`,
      })
    }
    if (!this.deps.permissions.hasPermission(pluginId, permission)) {
      throw new PortRequestError({
        code: 'forbidden',
        message: `Plugin ${pluginId} lacks required permission "${permission}"`,
      })
    }
  }

  private handleLocalConnection(endpoint: NativeSocketEndpoint, socket: Socket): void {
    // 一次性会话令牌已被消费、已超过认证失败次数或绑定已销毁时，立即丢弃连接不作任何响应。
    if (
      endpoint.disposed ||
      endpoint.tokenConsumed ||
      endpoint.failedAuthAttempts >= MAX_AUTH_FAILURES
    ) {
      socket.destroy()
      return
    }

    endpoint.unauthSockets.add(socket)
    let authChunks: Buffer[] = []
    let authBytes = 0
    let done = false

    const cleanupAuth = (): void => {
      if (done) return
      done = true
      clearTimeout(authTimer)
      endpoint.unauthSockets.delete(socket)
      socket.off('data', onAuthData)
      socket.off('close', onAuthClose)
      socket.off('error', onAuthClose)
    }

    const onAuthClose = (): void => {
      cleanupAuth()
    }

    const authTimer = setTimeout(() => {
      cleanupAuth()
      socket.destroy()
    }, this.authTimeoutMs)
    authTimer.unref?.()

    const onAuthData = (chunk: Buffer): void => {
      if (done) return
      authChunks.push(chunk)
      authBytes += chunk.byteLength
      if (authBytes < PLUGIN_STREAM_TOKEN_BYTES) return

      cleanupAuth()
      const combined =
        authChunks.length === 1 ? authChunks[0]! : Buffer.concat(authChunks, authBytes)
      authChunks = []

      if (endpoint.disposed || endpoint.tokenConsumed) {
        socket.destroy()
        return
      }

      const candidate = combined.subarray(0, PLUGIN_STREAM_TOKEN_BYTES)
      const valid = timingSafeEqual(candidate, endpoint.expectedToken)
      if (!valid) {
        endpoint.failedAuthAttempts++
        this.log(
          'warn',
          `Rejected invalid session token on native plugin ${endpoint.pluginId} socket`,
        )
        socket.destroy()
        return
      }

      // 一次性令牌校验通过后立即消费并擦除内存中的明文令牌，禁止任何二次重放连接。
      endpoint.tokenConsumed = true
      endpoint.expectedToken.fill(0)

      const session = new NativeSocketSession(
        endpoint.pluginId,
        socket,
        this,
        this.openTimeoutMs,
        this.log,
        () => {
          if (endpoint.session === session) endpoint.session = null
        },
        endpoint.writesAtOnce,
      )
      endpoint.session = session

      const rest = combined.subarray(PLUGIN_STREAM_TOKEN_BYTES)
      if (rest.byteLength > 0) {
        session.feedInitial(rest)
      }
    }

    socket.on('data', onAuthData)
    socket.once('close', onAuthClose)
    socket.once('error', onAuthClose)
  }
}

/** 创建 `PluginStreamBus` 实例的工厂函数。 */
export function createPluginStreamBus(deps: PluginStreamBusDeps): PluginStreamBus {
  return new PluginStreamBus(deps)
}

/**
 * 一行式将 `PluginStreamBus` 挂载至 `DataLaneRouter` 的便捷助手：
 * 适用于 `remote-host/start.ts` 等入口在构建 `DataLaneRouter` 后直接启用插件流总线。
 */
export function attachPluginStreamBus(
  router: DataLaneRouter,
  deps: Omit<PluginStreamBusDeps, 'router'>,
): PluginStreamBus {
  return new PluginStreamBus({ ...deps, router })
}
