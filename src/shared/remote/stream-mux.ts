// 数据面连接内多路复用器（StreamMux）：在单条加密通道上并发复用多条全双工逻辑流，
// 提供严格的每流独立发送信用背压、接收端按阈值批量补发信用、TCP 风格双向半关闭、
// 即时取消与可选发送端温和限速钩子。仅使用跨平台运行时原语，不依赖 Node.js。

import { PortRequestError, type PortError } from '../port-rpc'
import { BYTES_PER_FRAME, type ChannelMessage } from './channel'
import {
  DEFAULT_STREAM_WINDOW_BYTES,
  LANE_CREDIT_THRESHOLD,
  MAX_LANE_STREAMS,
  MAX_STREAM_WINDOW_BYTES,
  describeInvalidDataLaneMessage,
  extractInvalidLaneOpenStreamId,
  isInitiatorStreamId,
  isResponderStreamId,
  isValidLaneWindow,
  parseDataLaneMessage,
  parseLaneTarget,
  type DataLaneControlMessage,
  type InvalidDataLaneMessageInfo,
  type LaneAck,
  type LaneCredit,
  type LaneOpen,
  type LaneTarget,
} from './data-lane'
import type { StreamCancel, StreamEnd } from './streams'

const MAX_STREAM_ID = 0xffffffff
/** 默认等待对端返回 `lane.ack` 的超时时间（毫秒）。 */
const DEFAULT_OPEN_TIMEOUT_MS = 15_000
/** 底层传输缓冲超过该字节数时等待 drain，避免写满内存缓冲区。 */
const TRANSPORT_HIGH_WATER = BYTES_PER_FRAME * 4

/** 底层通道适配接口，可对接 `Channel`、`DeviceChannel` 或内存测试管道。 */
export interface StreamMuxTransport {
  sendJson(message: DataLaneControlMessage): Promise<void>
  sendBytes(stream: number, data: Uint8Array): Promise<void>
  /** 可选：返回底层传输尚未发送出去的缓冲字节数。 */
  buffered?(): number
  /** 可选：等待底层传输缓冲排空。 */
  drained?(): Promise<void>
}

/** 可选发送端温和限速器接口（主要用于回落到非 `bulk` 官方中继节点时保护赞助节点）。 */
export interface StreamRateLimiter {
  /** 请求发送 `bytes` 字节配额；若令牌不足则异步等待，`signal` 中止或限速器关闭时提前退出。 */
  acquire(bytes: number, signal?: AbortSignal): Promise<void>
  /** 关闭限速器并释放挂起中的等待者与定时器。 */
  close?(): void
}

/** 基于令牌桶算法的轻量发送限速器，兼容 Vitest 假时钟且无 Node.js 依赖。 */
export class TokenBucketRateLimiter implements StreamRateLimiter {
  private readonly bytesPerSecond: number
  private readonly burstBytes: number
  private readonly now: () => number
  private tokens: number
  private lastRefillAt: number
  private closed = false
  private queue: Promise<void> = Promise.resolve()
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()
  private readonly wakeOnClose = new Set<() => void>()

  constructor(options: { bytesPerSecond: number; burstBytes?: number; now?: () => number }) {
    if (!Number.isFinite(options.bytesPerSecond) || options.bytesPerSecond <= 0) {
      throw new RangeError('bytesPerSecond must be a positive finite number')
    }
    this.bytesPerSecond = options.bytesPerSecond
    this.burstBytes = Math.max(
      BYTES_PER_FRAME,
      options.burstBytes ??
        Math.min(256 * 1024, Math.max(BYTES_PER_FRAME, Math.floor(options.bytesPerSecond / 4))),
    )
    this.now = options.now ?? Date.now
    this.tokens = this.burstBytes
    this.lastRefillAt = this.now()
  }

  acquire(bytes: number, signal?: AbortSignal): Promise<void> {
    if (bytes <= 0) return Promise.resolve()
    const run = async (): Promise<void> => {
      const needed = Math.min(bytes, this.burstBytes)
      for (;;) {
        if (this.closed) throw new Error('Rate limiter closed')
        if (signal?.aborted) throw abortError(signal.reason)
        this.refill()
        if (this.tokens >= needed) {
          this.tokens -= needed
          return
        }
        const deficit = needed - this.tokens
        const waitMs = Math.max(1, Math.ceil((deficit / this.bytesPerSecond) * 1000))
        await this.sleep(waitMs, signal)
      }
    }
    const next = this.queue.then(run, run)
    this.queue = next.catch(() => {})
    return next
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
    for (const wake of this.wakeOnClose) wake()
    this.wakeOnClose.clear()
  }

  private refill(): void {
    const current = this.now()
    const elapsedMs = current - this.lastRefillAt
    if (elapsedMs <= 0) return
    this.lastRefillAt = current
    this.tokens = Math.min(this.burstBytes, this.tokens + (elapsedMs / 1000) * this.bytesPerSecond)
  }

  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.closed) return reject(new Error('Rate limiter closed'))
      if (signal?.aborted) return reject(abortError(signal.reason))
      const onAbort = (): void => {
        cleanup()
        reject(abortError(signal?.reason))
      }
      const onClose = (): void => {
        cleanup()
        reject(new Error('Rate limiter closed'))
      }
      const timer = setTimeout(() => {
        cleanup()
        resolve()
      }, ms)
      const cleanup = (): void => {
        clearTimeout(timer)
        this.timers.delete(timer)
        this.wakeOnClose.delete(onClose)
        signal?.removeEventListener('abort', onAbort)
      }
      this.timers.add(timer)
      this.wakeOnClose.add(onClose)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
}

/** 一条多路复用的双向加密逻辑流。 */
export interface MuxStream {
  readonly id: number
  readonly target: LaneTarget
  readonly meta?: Record<string, unknown>
  /** 当前对端已授予且尚未消耗的发送信用字节数。 */
  readonly sendCredit: number
  /** 本端允许对端在未收到新信用前发送的最大飞行字节窗口。 */
  readonly receiveWindow: number
  /** 本端是否已完成发送方向半关闭。 */
  readonly localEnded: boolean
  /** 远端是否已完成发送方向半关闭。 */
  readonly remoteEnded: boolean
  /** 该流是否已经完全关闭（双端均 end，或被 cancel / 通道断开）。 */
  readonly closed: boolean
  /** 流完全关闭后 resolve 的 Promise（无论是正常结束还是取消）。 */
  readonly done: Promise<void>
  /**
   * 写入字节数据：自动按单帧上限切片发送；仅当本流发送信用归零时异步挂起等待本流信用补充，
   * 绝不阻塞同一数据面连接上的其他逻辑流。
   */
  write(data: Uint8Array, options?: { signal?: AbortSignal }): Promise<void>
  /** 发送 `stream.end` 进行 TCP 风格发送方向半关闭；远端仍可继续发送直至远端半关闭。 */
  end(): Promise<void>
  /** 立即双向取消该流并发送 `stream.cancel`，释放所有缓冲与挂起的写入操作。 */
  cancel(error?: PortError): Promise<void>
  /** 注册字节数据接收回调（按序交付，注册前已到达的缓冲帧会立即按序冲刷）。返回取消订阅函数。 */
  onData(listener: (chunk: Uint8Array) => void): () => void
  /** 注册远端半关闭（EOF）回调；若远端已半关闭则立即触发。返回取消订阅函数。 */
  onEnd(listener: () => void): () => void
  /** 注册流彻底关闭/取消回调；若流已关闭则立即触发。返回取消订阅函数。 */
  onClose(listener: (error?: PortError) => void): () => void
  /** 接收端通知已消费 `bytes` 字节，累计达到窗口阈值（默认 25%）时自动批量发送 `lane.credit`。 */
  consume(bytes: number): void
  /** 接收端显式立即授予 `bytes` 字节信用（可用于小消息及时刷新或动态扩窗）。 */
  grantCredit(bytes: number): void
}

/** 远端请求在本连接上打开新逻辑流时交给处理器的请求上下文。 */
export interface MuxIncomingRequest {
  readonly streamId: number
  readonly target: LaneTarget
  readonly initWindow: number
  readonly meta?: Record<string, unknown>
  /** 接受该流并同步返回激活的 `MuxStream`，同时向对端回复 `lane.ack { ok: true }`。 */
  accept(options?: { initWindow?: number }): MuxStream
  /** 拒绝该流并向对端回复 `lane.ack { ok: false, error }`。 */
  reject(error?: PortError): void
}

export interface OpenStreamOptions {
  /** 附带给远端处理器的元数据（序列化不超过 `MAX_LANE_META_BYTES`）。 */
  meta?: Record<string, unknown>
  /** 本端为该流声明的初始接收窗口，默认 `DEFAULT_STREAM_WINDOW_BYTES`。 */
  initWindow?: number
  /** 等待 `lane.ack` 的超时时间（毫秒），默认 15000。 */
  timeoutMs?: number
  /** 可选取消信号。 */
  signal?: AbortSignal
}

export interface StreamMuxOptions {
  /** `'initiator'` 分配奇数流 ID，`'responder'` 分配偶数流 ID。 */
  role: 'initiator' | 'responder'
  transport: StreamMuxTransport
  /** 接收远端 `lane.open` 时的处理回调；缺省时自动拒绝所有远端开流请求。 */
  onIncoming?: (request: MuxIncomingRequest) => void | Promise<void>
  /** 活跃流数（含握手中）变化时的通知回调，用于驱动连接 60 秒空闲回收计时器。 */
  onActiveCountChange?: (count: number) => void
  /** 收到畸形或不受支持的数据面控制消息时的通知回调（第二参数为脱敏后的诊断摘要）。 */
  onInvalidMessage?: (value: unknown, info: InvalidDataLaneMessageInfo) => void
  /** 默认单流初始接收窗口（字节），默认 `DEFAULT_STREAM_WINDOW_BYTES`。 */
  defaultWindowBytes?: number
  /** 触发批量下发 `lane.credit` 的已消费比例阈值，默认 `LANE_CREDIT_THRESHOLD`（0.25）。 */
  creditThreshold?: number
  /** 单条连接允许的最大并发活跃流数，默认 `MAX_LANE_STREAMS`。 */
  maxStreams?: number
  /** 单帧最大载荷字节数，默认且上限为 `BYTES_PER_FRAME`（确保不超过 64 KiB WS 帧）。 */
  maxFrameBytes?: number
  /** 可选发送端温和限速器钩子。 */
  rateLimiter?: StreamRateLimiter | null
}

function abortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason
  const error = new Error(typeof reason === 'string' && reason.length > 0 ? reason : 'Aborted')
  error.name = 'AbortError'
  return error
}

function portErrorOf(error: unknown, fallbackMessage: string): PortError {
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

function buildUnsupportedLaneOpenMessage(info: InvalidDataLaneMessageInfo): string {
  const suffix = 'Please update Kettu on both client and host.'
  if (info.reason === 'unsupported_core_service') {
    if (info.service && info.service !== '<redacted>') {
      return `Unsupported data lane service "${info.service}". ${suffix}`
    }
    return `Unsupported data lane service. ${suffix}`
  }
  if (info.reason === 'unsupported_target_kind') {
    if (info.targetKind && info.targetKind !== '<redacted>') {
      return `Unsupported data lane target kind "${info.targetKind}". ${suffix}`
    }
    return `Unsupported data lane target kind. ${suffix}`
  }
  return `Unsupported or invalid lane.open request (${info.reason}). ${suffix}`
}

interface PendingOpen {
  target: LaneTarget
  meta?: Record<string, unknown>
  localWindow: number
  timer: ReturnType<typeof setTimeout>
  cleanupSignal: () => void
  resolve: (stream: MuxStream) => void
  reject: (error: Error) => void
}

interface IncomingState {
  settled: boolean
  cancelled: boolean
  cancelError?: PortError
}

interface CreditWaiter {
  resolve: () => void
  reject: (error: Error) => void
  cleanup: () => void
}

/** 内部逻辑流实现：独立持有发送信用、接收窗口、写串行队列与生命周期回调。 */
class MuxStreamImpl implements MuxStream {
  readonly id: number
  readonly target: LaneTarget
  readonly meta?: Record<string, unknown>

  private _sendCredit: number
  private _receiveWindow: number
  private _localEnded = false
  private localEndSent = false
  private _remoteEnded = false
  private _closed = false
  private closeError: PortError | undefined

  /** 对端已发来但本端尚未通过 `consume` / `grantCredit` 归还信用的字节数。 */
  private recvInFlight = 0
  /** 本端已 `consume` 但尚未达到批量补发阈值的累计字节数。 */
  private unackedConsumed = 0

  /** 尚未注册 `onData` 时到达的有序字节队列（总量受 `_receiveWindow` 硬上限保护）。 */
  private readonly pendingIncoming: Uint8Array[] = []
  private readonly dataListeners = new Set<(chunk: Uint8Array) => void>()
  private readonly endListeners = new Set<() => void>()
  private readonly closeListeners = new Set<(error?: PortError) => void>()

  /** 仅属于当前这一条流的发送队列与信用等待者，与其他流完全隔离。 */
  private writeQueue: Promise<void> = Promise.resolve()
  private readonly creditWaiters = new Set<CreditWaiter>()
  private readonly drainWaiters = new Set<(error: Error) => void>()

  private resolveDone!: () => void
  readonly done: Promise<void>

  constructor(
    id: number,
    target: LaneTarget,
    meta: Record<string, unknown> | undefined,
    initialSendCredit: number,
    initialReceiveWindow: number,
    private readonly mux: StreamMux,
  ) {
    this.id = id
    this.target = target
    this.meta = meta
    this._sendCredit = initialSendCredit
    this._receiveWindow = initialReceiveWindow
    this.done = new Promise<void>((resolve) => {
      this.resolveDone = resolve
    })
  }

  get sendCredit(): number {
    return this._sendCredit
  }

  get receiveWindow(): number {
    return this._receiveWindow
  }

  get localEnded(): boolean {
    return this._localEnded
  }

  get remoteEnded(): boolean {
    return this._remoteEnded
  }

  get closed(): boolean {
    return this._closed
  }

  write(data: Uint8Array, options?: { signal?: AbortSignal }): Promise<void> {
    const signal = options?.signal
    if (this._closed) {
      return Promise.reject(
        new PortRequestError(
          this.closeError ?? { code: 'unavailable', message: `Stream ${this.id} is closed` },
        ),
      )
    }
    if (this._localEnded) {
      return Promise.reject(
        new PortRequestError({
          code: 'invalid_params',
          message: `Stream ${this.id} has already ended locally`,
        }),
      )
    }
    if (signal?.aborted) return Promise.reject(abortError(signal.reason))
    if (data.length === 0) return Promise.resolve()

    const task = async (): Promise<void> => {
      let offset = 0
      while (offset < data.length) {
        if (this._closed) {
          throw new PortRequestError(
            this.closeError ?? { code: 'unavailable', message: `Stream ${this.id} is closed` },
          )
        }
        if (this._localEnded) {
          throw new PortRequestError({
            code: 'invalid_params',
            message: `Stream ${this.id} has already ended locally`,
          })
        }
        if (signal?.aborted) throw abortError(signal.reason)

        if (this._sendCredit <= 0) {
          await this.waitForCredit(signal)
          continue
        }

        const chunkLen = Math.min(data.length - offset, this._sendCredit, this.mux.maxFrameBytes)
        if (this.mux.rateLimiter) {
          await this.mux.rateLimiter.acquire(chunkLen, signal)
          if (this._closed) {
            throw new PortRequestError(
              this.closeError ?? { code: 'unavailable', message: `Stream ${this.id} is closed` },
            )
          }
          if (signal?.aborted) throw abortError(signal.reason)
          if (this._sendCredit <= 0) continue
        }

        // Wait for transport drain when buffered bytes exceed high water, racing against abort and close.
        if (
          this.mux.transport.buffered &&
          this.mux.transport.drained &&
          this.mux.transport.buffered() > TRANSPORT_HIGH_WATER
        ) {
          await this.waitForDrain(signal)
          if (this._closed) {
            throw new PortRequestError(
              this.closeError ?? { code: 'unavailable', message: `Stream ${this.id} is closed` },
            )
          }
          if (signal?.aborted) throw abortError(signal.reason)
        }

        const sendLen = Math.min(chunkLen, this._sendCredit)
        const slice = data.subarray(offset, offset + sendLen)
        this._sendCredit -= sendLen
        offset += sendLen
        await this.mux.transport.sendBytes(this.id, slice)
      }
    }

    const next = this.writeQueue.then(task, task)
    this.writeQueue = next.catch(() => {})
    return next
  }

  end(): Promise<void> {
    if (this._closed || this._localEnded) return Promise.resolve()
    const task = async (): Promise<void> => {
      if (this._closed || this._localEnded) return
      this._localEnded = true
      try {
        await this.mux.transport.sendJson({
          type: 'stream.end',
          stream: this.id,
        } satisfies StreamEnd)
      } catch (error) {
        this.finalize({
          code: 'unavailable',
          message:
            error instanceof Error && error.message
              ? error.message
              : `Failed to send stream.end for stream ${this.id}`,
        })
        throw error
      }
      this.localEndSent = true
      if (!this._closed && this._remoteEnded) this.finalize(undefined, true)
    }
    const next = this.writeQueue.then(task, task)
    this.writeQueue = next.catch(() => {})
    return next
  }

  async cancel(error?: PortError): Promise<void> {
    if (this._closed) {
      this.pendingIncoming.length = 0
      this.dataListeners.clear()
      return
    }
    this.finalize(error)
    const msg: StreamCancel = {
      type: 'stream.cancel',
      stream: this.id,
      ...(error ? { error } : {}),
    }
    await this.mux.transport.sendJson(msg).catch(() => {})
  }

  onData(listener: (chunk: Uint8Array) => void): () => void {
    if (this._closed) {
      if (this.pendingIncoming.length === 0) return () => {}
      const queued = this.pendingIncoming.splice(0)
      this.dataListeners.add(listener)
      try {
        for (const chunk of queued) {
          if (!this.dataListeners.has(listener)) break
          listener(chunk)
        }
      } finally {
        this.dataListeners.delete(listener)
      }
      return () => {}
    }
    this.dataListeners.add(listener)
    if (this.pendingIncoming.length > 0) {
      const queued = this.pendingIncoming.splice(0)
      for (const chunk of queued) {
        if (!this.dataListeners.has(listener)) break
        listener(chunk)
      }
    }
    return () => {
      this.dataListeners.delete(listener)
    }
  }

  onEnd(listener: () => void): () => void {
    if (this._remoteEnded) {
      listener()
      return () => {}
    }
    this.endListeners.add(listener)
    return () => {
      this.endListeners.delete(listener)
    }
  }

  onClose(listener: (error?: PortError) => void): () => void {
    if (this._closed) {
      listener(this.closeError)
      return () => {}
    }
    this.closeListeners.add(listener)
    return () => {
      this.closeListeners.delete(listener)
    }
  }

  consume(bytes: number): void {
    if (this._closed || this._remoteEnded) return
    if (!Number.isFinite(bytes) || bytes <= 0) return
    const remainingUnclaimed = Math.max(0, this.recvInFlight - this.unackedConsumed)
    const accepted = Math.min(Math.floor(bytes), remainingUnclaimed)
    if (accepted <= 0) return
    this.unackedConsumed += accepted
    const threshold = Math.max(1, Math.floor(this._receiveWindow * this.mux.creditThreshold))
    if (this.unackedConsumed >= threshold) {
      const addBytes = this.unackedConsumed
      this.unackedConsumed = 0
      this.recvInFlight = Math.max(0, this.recvInFlight - addBytes)
      this.sendCreditUpdate(addBytes)
    }
  }

  grantCredit(bytes: number): void {
    if (this._closed || this._remoteEnded) return
    if (!Number.isSafeInteger(bytes) || bytes <= 0) return
    const reclaimed = Math.min(bytes, this.recvInFlight)
    const extra = bytes - reclaimed
    const allowedExtra = Math.min(extra, Math.max(0, MAX_STREAM_WINDOW_BYTES - this._receiveWindow))
    const grant = reclaimed + allowedExtra
    if (grant <= 0) return
    this.recvInFlight -= reclaimed
    this.unackedConsumed = Math.max(0, this.unackedConsumed - reclaimed)
    this._receiveWindow += allowedExtra
    this.sendCreditUpdate(grant)
  }

  /** 内部方法：处理远端发来的 `lane.credit` 信用补充。 */
  applyRemoteCredit(addBytes: number): void {
    if (this._closed) return
    if (this._sendCredit + addBytes > MAX_STREAM_WINDOW_BYTES) {
      void this.cancel({
        code: 'invalid_params',
        message: `Peer granted credit exceeding maximum window on stream ${this.id}`,
      })
      return
    }
    this._sendCredit += addBytes
    for (const waiter of [...this.creditWaiters]) {
      waiter.cleanup()
      waiter.resolve()
    }
  }

  /** 内部方法：处理远端发来的二进制载荷帧，执行严格接收窗口上限校验。 */
  deliverBytes(data: Uint8Array): void {
    if (this._closed) return
    if (this._remoteEnded) {
      void this.cancel({
        code: 'invalid_params',
        message: `Received bytes after stream.end on stream ${this.id}`,
      })
      return
    }
    if (this.recvInFlight + data.length > this._receiveWindow) {
      void this.cancel({
        code: 'invalid_params',
        message: `Peer exceeded receive window on stream ${this.id}`,
      })
      return
    }
    this.recvInFlight += data.length
    if (this.dataListeners.size === 0) {
      this.pendingIncoming.push(data)
      return
    }
    for (const listener of [...this.dataListeners]) listener(data)
  }

  /** 内部方法：处理远端发来的 `stream.end` 半关闭。 */
  deliverRemoteEnd(): void {
    if (this._closed || this._remoteEnded) return
    this._remoteEnded = true
    for (const listener of [...this.endListeners]) listener()
    this.endListeners.clear()
    if (this.localEndSent) this.finalize(undefined, true)
  }

  /** 内部方法：因远端 `stream.cancel` 或底层通道关闭而彻底终结该流。 */
  deliverCancel(error?: PortError): void {
    this.finalize(error)
  }

  private sendCreditUpdate(addBytes: number): void {
    const credit: LaneCredit = { type: 'lane.credit', stream: this.id, addBytes }
    this.mux.transport.sendJson(credit).catch(() => {})
  }

  private waitForCredit(signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this._closed) {
        return reject(
          new PortRequestError(
            this.closeError ?? { code: 'unavailable', message: `Stream ${this.id} is closed` },
          ),
        )
      }
      if (signal?.aborted) return reject(abortError(signal.reason))
      const onAbort = (): void => {
        waiter.cleanup()
        reject(abortError(signal?.reason))
      }
      const waiter: CreditWaiter = {
        resolve,
        reject,
        cleanup: () => {
          this.creditWaiters.delete(waiter)
          signal?.removeEventListener('abort', onAbort)
        },
      }
      this.creditWaiters.add(waiter)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  private waitForDrain(signal?: AbortSignal): Promise<void> {
    const drainedFn = this.mux.transport.drained
    if (!drainedFn) return Promise.resolve()
    if (this._closed) {
      return Promise.reject(
        new PortRequestError(
          this.closeError ?? { code: 'unavailable', message: `Stream ${this.id} is closed` },
        ),
      )
    }
    if (signal?.aborted) return Promise.reject(abortError(signal.reason))

    return new Promise<void>((resolve, reject) => {
      let settled = false
      const cleanup = (): void => {
        this.drainWaiters.delete(onClose)
        signal?.removeEventListener('abort', onAbort)
      }
      const finishResolve = (): void => {
        if (settled) return
        settled = true
        cleanup()
        resolve()
      }
      const finishReject = (error: unknown): void => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
      const onAbort = (): void => {
        finishReject(abortError(signal?.reason))
      }
      const onClose = (error: Error): void => {
        finishReject(error)
      }
      this.drainWaiters.add(onClose)
      signal?.addEventListener('abort', onAbort, { once: true })

      let drained: Promise<void>
      try {
        drained = drainedFn.call(this.mux.transport)
      } catch (error) {
        finishReject(error)
        return
      }
      drained.then(finishResolve, finishReject)
    })
  }

  private finalize(error: PortError | undefined, preservePending = false): void {
    if (this._closed) return
    this._closed = true
    this.closeError = error
    if (!preservePending || error !== undefined) {
      this.pendingIncoming.length = 0
    }
    const rejectError = new PortRequestError(
      error ?? { code: 'unavailable', message: `Stream ${this.id} closed` },
    )
    for (const waiter of [...this.creditWaiters]) {
      waiter.cleanup()
      waiter.reject(rejectError)
    }
    for (const rejectDrain of [...this.drainWaiters]) {
      rejectDrain(rejectError)
    }
    this.drainWaiters.clear()
    this.mux.streamClosed(this.id)
    for (const listener of [...this.closeListeners]) listener(error)
    this.closeListeners.clear()
    this.dataListeners.clear()
    this.endListeners.clear()
    this.resolveDone()
  }
}

/**
 * 数据面单连接多路复用器：在一条加密 `Channel` 上承载最多 `MAX_LANE_STREAMS` 条独立流控的全双工流。
 */
export class StreamMux {
  readonly role: 'initiator' | 'responder'
  readonly transport: StreamMuxTransport
  readonly defaultWindowBytes: number
  readonly creditThreshold: number
  readonly maxStreams: number
  readonly maxFrameBytes: number
  readonly rateLimiter: StreamRateLimiter | null

  private readonly onIncoming?: StreamMuxOptions['onIncoming']
  private readonly onActiveCountChange?: (count: number) => void
  private readonly onInvalidMessage?: (value: unknown, info: InvalidDataLaneMessageInfo) => void

  private nextStreamId: number
  private closed = false
  private readonly streams = new Map<number, MuxStreamImpl>()
  private readonly pendingOpens = new Map<number, PendingOpen>()
  private readonly incomingPending = new Map<number, IncomingState>()

  constructor(options: StreamMuxOptions) {
    this.role = options.role
    this.transport = options.transport
    this.onIncoming = options.onIncoming
    this.onActiveCountChange = options.onActiveCountChange
    this.onInvalidMessage = options.onInvalidMessage
    this.defaultWindowBytes = options.defaultWindowBytes ?? DEFAULT_STREAM_WINDOW_BYTES
    if (!isValidLaneWindow(this.defaultWindowBytes)) {
      throw new RangeError('defaultWindowBytes must be within valid lane window bounds')
    }
    this.creditThreshold = options.creditThreshold ?? LANE_CREDIT_THRESHOLD
    this.maxStreams = options.maxStreams ?? MAX_LANE_STREAMS
    this.maxFrameBytes = Math.max(
      1,
      Math.min(options.maxFrameBytes ?? BYTES_PER_FRAME, BYTES_PER_FRAME),
    )
    this.rateLimiter = options.rateLimiter ?? null
    this.nextStreamId = options.role === 'initiator' ? 1 : 2
  }

  /** 当前活跃逻辑流数量（含已打开及正在等待 `lane.ack` / 入站审批的流）。 */
  get activeCount(): number {
    return this.streams.size + this.pendingOpens.size + this.incomingPending.size
  }

  /** 是否已关闭。 */
  get isClosed(): boolean {
    return this.closed
  }

  /** 查询当前打开中的指定流（供调试与测试）。 */
  getStream(id: number): MuxStream | undefined {
    return this.streams.get(id)
  }

  /**
   * 主动向对端打开一条新逻辑流，等待 `lane.ack` 后返回激活的 `MuxStream`。
   */
  async openStream(target: LaneTarget, options: OpenStreamOptions = {}): Promise<MuxStream> {
    if (this.closed) {
      throw new PortRequestError({ code: 'unavailable', message: 'Data lane is closed' })
    }
    const validTarget = parseLaneTarget(target)
    if (!validTarget) {
      throw new PortRequestError({ code: 'invalid_params', message: 'Invalid data lane target' })
    }
    const initWindow = options.initWindow ?? this.defaultWindowBytes
    if (!isValidLaneWindow(initWindow)) {
      throw new PortRequestError({ code: 'invalid_params', message: 'Invalid stream window size' })
    }
    if (options.signal?.aborted) throw abortError(options.signal.reason)
    if (this.activeCount >= this.maxStreams) {
      throw new PortRequestError({
        code: 'busy',
        message: 'Data lane reached maximum concurrent streams',
      })
    }
    if (this.nextStreamId > MAX_STREAM_ID) {
      throw new PortRequestError({ code: 'unavailable', message: 'Data lane stream ids exhausted' })
    }

    const streamId = this.nextStreamId
    this.nextStreamId += 2

    const openMsg: LaneOpen = {
      type: 'lane.open',
      stream: streamId,
      target: validTarget,
      initWindow,
      ...(options.meta !== undefined ? { meta: options.meta } : {}),
    }
    // 使用协议解析器做一次自检，确保本地构造的 meta 等字段同样符合线缆边界。
    if (!parseDataLaneMessage(openMsg)) {
      throw new PortRequestError({
        code: 'invalid_params',
        message: 'Invalid lane.open metadata or parameters',
      })
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS
    const opened = new Promise<MuxStream>((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timer)
        cleanupSignal()
        this.pendingOpens.delete(streamId)
        this.notifyActiveCount()
      }
      const onAbort = (): void => {
        if (!this.pendingOpens.has(streamId)) return
        cleanup()
        void this.transport
          .sendJson({ type: 'stream.cancel', stream: streamId } satisfies StreamCancel)
          .catch(() => {})
        reject(abortError(options.signal?.reason))
      }
      const timer = setTimeout(() => {
        if (!this.pendingOpens.has(streamId)) return
        cleanup()
        void this.transport
          .sendJson({
            type: 'stream.cancel',
            stream: streamId,
            error: { code: 'timeout', message: 'Timed out waiting for lane.ack' },
          } satisfies StreamCancel)
          .catch(() => {})
        reject(new PortRequestError({ code: 'timeout', message: 'Timed out waiting for lane.ack' }))
      }, timeoutMs)
      const cleanupSignal = (): void => {
        options.signal?.removeEventListener('abort', onAbort)
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })
      this.pendingOpens.set(streamId, {
        target: validTarget,
        meta: options.meta,
        localWindow: initWindow,
        timer,
        cleanupSignal,
        resolve,
        reject,
      })
      this.notifyActiveCount()
    })
    // Prevent unhandled rejections if opened rejects before sendJson settles or throws.
    opened.catch(() => {})

    try {
      await this.transport.sendJson(openMsg)
    } catch (error) {
      const sendError =
        error instanceof Error ? error : new Error('Failed to send lane.open message')
      const pending = this.pendingOpens.get(streamId)
      if (pending) {
        clearTimeout(pending.timer)
        pending.cleanupSignal()
        this.pendingOpens.delete(streamId)
        this.notifyActiveCount()
      }
      const orphan = this.streams.get(streamId)
      if (orphan) {
        void orphan
          .cancel({
            code: 'unavailable',
            message: sendError.message || 'Failed to send lane.open message',
          })
          .catch(() => {})
      }
      throw sendError
    }

    return opened
  }

  /** 处理一条来自底层 `Channel` 的消息（JSON 控制帧或二进制字节帧）。 */
  handleMessage(message: ChannelMessage): boolean {
    if (this.closed) return false
    if (message.kind === 'bytes') {
      this.handleBytes(message.stream, message.data)
      return true
    }
    return this.handleJson(message.value)
  }

  /** 处理一条来自对端的 JSON 控制消息；返回是否被合法识别。 */
  handleJson(value: unknown): boolean {
    if (this.closed) return false
    const message = parseDataLaneMessage(value)
    if (!message) {
      this.handleInvalidJson(value)
      return false
    }
    switch (message.type) {
      case 'lane.open':
        this.handleLaneOpen(message)
        return true
      case 'lane.ack':
        this.handleLaneAck(message)
        return true
      case 'lane.credit':
        this.streams.get(message.stream)?.applyRemoteCredit(message.addBytes)
        return true
      case 'stream.end':
        this.streams.get(message.stream)?.deliverRemoteEnd()
        return true
      case 'stream.cancel':
        this.handleStreamCancel(message)
        return true
    }
  }

  /** 处理一帧来自对端的二进制流载荷。 */
  handleBytes(streamId: number, data: Uint8Array): void {
    if (this.closed) return
    const stream = this.streams.get(streamId)
    // 流已关闭或刚取消后的滞后帧安全丢弃，不冲击同连接其他流。
    if (!stream) return
    stream.deliverBytes(data)
  }

  /** 关闭整个多路复用器，立即终止所有活跃流、挂起开流与限速器。 */
  close(error?: PortError): void {
    if (this.closed) return
    this.closed = true
    this.rateLimiter?.close?.()
    const closeErr: PortError = error ?? { code: 'unavailable', message: 'Data lane closed' }
    const requestError = new PortRequestError(closeErr)

    for (const [streamId, pending] of [...this.pendingOpens]) {
      clearTimeout(pending.timer)
      pending.cleanupSignal()
      this.pendingOpens.delete(streamId)
      pending.reject(requestError)
    }

    for (const state of this.incomingPending.values()) {
      state.cancelled = true
      state.cancelError = closeErr
    }
    this.incomingPending.clear()

    for (const stream of [...this.streams.values()]) {
      stream.deliverCancel(closeErr)
    }
    this.streams.clear()
    this.notifyActiveCount()
  }

  /** 内部回调：供 `MuxStreamImpl` 在终结时注销并更新活跃计数。 */
  streamClosed(streamId: number): void {
    if (this.streams.delete(streamId)) {
      this.notifyActiveCount()
    }
  }

  private isValidNewRemoteStreamId(streamId: number): boolean {
    const validRemoteId =
      this.role === 'initiator' ? isResponderStreamId(streamId) : isInitiatorStreamId(streamId)
    return (
      validRemoteId &&
      !this.streams.has(streamId) &&
      !this.incomingPending.has(streamId) &&
      !this.pendingOpens.has(streamId)
    )
  }

  private handleInvalidJson(value: unknown): void {
    const info = describeInvalidDataLaneMessage(value)
    const openStreamId = extractInvalidLaneOpenStreamId(value)
    if (openStreamId !== null && this.isValidNewRemoteStreamId(openStreamId)) {
      this.sendAck({
        type: 'lane.ack',
        stream: openStreamId,
        ok: false,
        error: {
          code: 'unsupported',
          message: buildUnsupportedLaneOpenMessage(info),
        },
      })
      this.onInvalidMessage?.(value, { ...info, repliedAck: true })
      return
    }
    this.onInvalidMessage?.(value, info)
  }

  private handleLaneOpen(message: LaneOpen): void {
    if (!this.isValidNewRemoteStreamId(message.stream)) {
      this.sendAck({
        type: 'lane.ack',
        stream: message.stream,
        ok: false,
        error: {
          code: 'invalid_params',
          message: `Invalid or duplicate stream id ${message.stream}`,
        },
      })
      return
    }
    if (this.activeCount >= this.maxStreams) {
      this.sendAck({
        type: 'lane.ack',
        stream: message.stream,
        ok: false,
        error: { code: 'busy', message: 'Data lane reached maximum concurrent streams' },
      })
      return
    }
    if (!this.onIncoming) {
      this.sendAck({
        type: 'lane.ack',
        stream: message.stream,
        ok: false,
        error: { code: 'unavailable', message: 'No handler registered for incoming data streams' },
      })
      return
    }

    const state: IncomingState = { settled: false, cancelled: false }
    this.incomingPending.set(message.stream, state)
    this.notifyActiveCount()

    const request: MuxIncomingRequest = {
      streamId: message.stream,
      target: message.target,
      initWindow: message.initWindow,
      ...(message.meta !== undefined ? { meta: message.meta } : {}),
      accept: (opts) => {
        if (state.settled) {
          throw new Error(`Incoming stream ${message.stream} has already been settled`)
        }
        state.settled = true
        this.incomingPending.delete(message.stream)
        const localWindow = opts?.initWindow ?? this.defaultWindowBytes
        if (!isValidLaneWindow(localWindow)) {
          this.notifyActiveCount()
          this.sendAck({
            type: 'lane.ack',
            stream: message.stream,
            ok: false,
            error: { code: 'invalid_params', message: 'Invalid receive window' },
          })
          throw new PortRequestError({ code: 'invalid_params', message: 'Invalid receive window' })
        }
        const stream = new MuxStreamImpl(
          message.stream,
          message.target,
          message.meta,
          message.initWindow,
          localWindow,
          this,
        )
        if (this.closed || state.cancelled) {
          stream.deliverCancel(
            state.cancelError ?? { code: 'unavailable', message: 'Stream cancelled before accept' },
          )
          this.notifyActiveCount()
          return stream
        }
        this.streams.set(message.stream, stream)
        this.notifyActiveCount()
        this.sendAck({
          type: 'lane.ack',
          stream: message.stream,
          ok: true,
          initWindow: localWindow,
        })
        return stream
      },
      reject: (error) => {
        if (state.settled) return
        state.settled = true
        this.incomingPending.delete(message.stream)
        this.notifyActiveCount()
        if (this.closed || state.cancelled) return
        this.sendAck({
          type: 'lane.ack',
          stream: message.stream,
          ok: false,
          error: error ?? { code: 'forbidden', message: 'Stream rejected' },
        })
      },
    }

    void Promise.resolve()
      .then(() => this.onIncoming!(request))
      .then(
        () => {
          if (!state.settled) {
            request.reject({ code: 'unavailable', message: 'Incoming stream was not accepted' })
          }
        },
        (error) => {
          if (!state.settled) {
            request.reject(portErrorOf(error, 'Incoming stream handler failed'))
          }
        },
      )
  }

  private handleLaneAck(message: LaneAck): void {
    const pending = this.pendingOpens.get(message.stream)
    if (!pending) return
    clearTimeout(pending.timer)
    pending.cleanupSignal()
    this.pendingOpens.delete(message.stream)
    if (!message.ok) {
      this.notifyActiveCount()
      pending.reject(
        new PortRequestError(
          message.error ?? { code: 'unavailable', message: `Stream ${message.stream} rejected` },
        ),
      )
      return
    }
    const stream = new MuxStreamImpl(
      message.stream,
      pending.target,
      pending.meta,
      message.initWindow!,
      pending.localWindow,
      this,
    )
    this.streams.set(message.stream, stream)
    this.notifyActiveCount()
    pending.resolve(stream)
  }

  private handleStreamCancel(message: StreamCancel): void {
    const stream = this.streams.get(message.stream)
    if (stream) {
      stream.deliverCancel(message.error)
      return
    }
    const pending = this.pendingOpens.get(message.stream)
    if (pending) {
      clearTimeout(pending.timer)
      pending.cleanupSignal()
      this.pendingOpens.delete(message.stream)
      this.notifyActiveCount()
      pending.reject(
        new PortRequestError(
          message.error ?? { code: 'unavailable', message: `Stream ${message.stream} cancelled` },
        ),
      )
      return
    }
    const incoming = this.incomingPending.get(message.stream)
    if (incoming) {
      incoming.cancelled = true
      incoming.cancelError = message.error
      this.incomingPending.delete(message.stream)
      this.notifyActiveCount()
    }
  }

  private sendAck(ack: LaneAck): void {
    this.transport.sendJson(ack).catch(() => {})
  }

  private notifyActiveCount(): void {
    this.onActiveCountChange?.(this.activeCount)
  }
}
