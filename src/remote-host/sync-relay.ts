// 在线配置同步热推中继与 Noise 通道同步主密钥交接（core:sync）：
// - `DataLaneSyncPeerNotifier` 实现 `SyncPeerNotifier` 接口（并附 `notifyPeers` 别名），
//   通过已认证的独立数据面 `core:sync` 将轻量变更通知热推给在线配对主机并唤醒本地订阅者；
// - `SyncRelayService` 同时承载 `core:sync` 下的加密主密钥交接（复用 `encodeKeyHandoff` / `decodeKeyHandoff`），
//   发送主密钥前强制要求源主机主人通过显式确认钩子放行（未配置、拒绝或超时均 fail-closed）。

import { createHash, randomBytes } from 'node:crypto'
import {
  isConfigSyncDomain,
  LOCAL_SYNC_ACCOUNT_ID,
  type SyncKeyHandoffEnvelope,
  type SyncPeerChangeEntry,
  type SyncPeerChangeNotification,
  type SyncPeerNotifier,
} from '@shared/config-sync'
import { PortRequestError, type PortErrorCode } from '@shared/port-rpc'
import type { LaneTarget } from '@shared/remote/data-lane'
import type { PairedDevice } from '@shared/remote/device'
import type { MuxStream } from '@shared/remote/stream-mux'
import { wholeJson } from '@shared/whole-text'
import type { LogFn } from '../agent-host/storage'
import {
  decodeKeyHandoff,
  encodeKeyHandoff,
  SyncCryptoError,
  SYNC_DEFAULT_HANDOFF_TTL_MS,
} from '../main/sync/crypto'
import type { DataLaneRouter, IncomingLaneRequest, OpenDataStreamOptions } from './data-lane'

/** 单次变更通知 JSON 载荷最大允许字节数（4 MiB，兼容携带小体积内联密文）。 */
const MAX_SYNC_NOTIFY_BYTES = 4 * 1024 * 1024

/** 单次变更通知中允许的最大变更条目数。 */
const MAX_SYNC_NOTIFY_CHANGES = 512

/** 主密钥交接请求/应答 JSON 载荷最大字节数（16 KiB）。 */
const MAX_HANDOFF_PAYLOAD_BYTES = 16 * 1024

/** 主密钥交接信封允许的最大有效期（10 分钟）。 */
const MAX_HANDOFF_TTL_MS = 10 * 60 * 1000
const MIN_HANDOFF_TTL_MS = 1_000

const DEFAULT_SYNC_STREAM_TIMEOUT_MS = 15_000
const DEFAULT_HANDOFF_CONFIRM_TIMEOUT_MS = 60_000

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

export type SyncOpenDataStreamFn = (
  hostId: string,
  target: LaneTarget,
  meta?: Record<string, unknown>,
  options?: OpenDataStreamOptions,
) => Promise<MuxStream>

type SyncStreamAction = 'notify' | 'key-handoff-request' | 'key-handoff-push'

interface WirePeerChangeEntry {
  domain: SyncPeerChangeEntry['domain']
  itemId: string
  revision: number
  deleted: boolean
  etag?: string | null
  schemaVersion?: number
  ciphertextBase64?: string
  updatedAt: number
}

interface WirePeerChangeNotification {
  version: 1
  accountId: string
  sourceDeviceId: string
  vaultGeneration: number
  changes: WirePeerChangeEntry[]
  sentAt: number
}

interface WireSyncReply {
  ok: boolean
  code?: PortErrorCode
  message?: string
  envelope?: string
  fingerprint?: string
}

/** 计算 Noise 密钥转交双方一致显示的 6 位安全核对码（格式化为 `XXX XXX`）。 */
export function computeHandoffSasCode(params: {
  accountId: string
  targetDeviceId: string
  nonce: string
}): string {
  const digest = createHash('sha256')
    .update('kettu-sync/handoff-sas/1\n')
    .update(params.accountId)
    .update('\n')
    .update(params.targetDeviceId)
    .update('\n')
    .update(params.nonce)
    .digest()
  const num = digest.readUInt32BE(0) % 1_000_000
  const digits = String(num).padStart(6, '0')
  return `${digits.slice(0, 3)} ${digits.slice(3)}`
}

/** 源主机发出同步主密钥前提交给主人确认钩子的上下文信息。 */
export interface SyncKeyHandoffConfirmRequest {
  accountId: string
  targetDeviceId: string
  /** 发起拉取请求的已配对设备（Pull 模式下提供）。 */
  requestingDevice?: PairedDevice
  /** 主动推送时的目标远端主机 ID（Push 模式下提供）。 */
  targetHostId?: string
  /** 入站数据面连接路径（直连或中继）。 */
  via?: 'direct' | 'relay'
  /** 请求随机 nonce（双方用于确定性派生一致的 6 位 SAS 安全码）。 */
  requestNonce?: string
  /** 供源设备与新设备屏幕人工核对的 6 位安全码（如 `482 917`）。 */
  sasCode?: string
}

export interface DataLaneSyncPeerNotifierOptions {
  /** 按主机 ID 打开独立数据面逻辑流（通常指向 `HostClient.openDataStream`）。 */
  openDataStream: SyncOpenDataStreamFn
  /** 返回当前在线、可接收热推通知的已配对远端主机 ID 列表。 */
  listPeerHostIds: () => readonly string[]
  /** 单条通知流超时时间（毫秒），默认 15 秒。 */
  timeoutMs?: number
  /** 向单个远端主机投递失败时的可选回调（不阻断向其余在线主机广播）。 */
  onDeliveryError?: (hostId: string, error: unknown) => void
  log?: LogFn
}

export interface SyncRelayServiceOptions {
  /** 可选：出向打开数据面流的函数（用于广播通知与发起密钥交接）。 */
  openDataStream?: SyncOpenDataStreamFn
  /** 可选：返回在线已配对主机 ID 列表（用于热推通知广播）。 */
  listPeerHostIds?: () => readonly string[]
  /** 可选：返回本机当前登录的 Kettu 账号 ID，用于强制校验账号隔离。 */
  getAccountId?: () => string | null
  /** 可选：返回本机设备 ID，用于封装或校验主密钥交接信封。 */
  getLocalDeviceId?: () => string | null
  /** 可选：读取当前账号已初始化的同步主密钥（仅在主人显式确认后调用）。 */
  getMasterKey?: (accountId: string) => Promise<Uint8Array | null>
  /**
   * 源主机发送主密钥信封前的显式主人确认钩子。
   * 未提供、返回 `false`、抛错或超时均视为拒绝（fail-closed），绝不泄露主密钥。
   */
  confirmKeyHandoff?: (request: SyncKeyHandoffConfirmRequest) => Promise<boolean>
  /** 可选：作为目标主机收到并验签通过的 Push 模式主密钥交接信封回调。 */
  onKeyHandoffReceived?: (result: {
    masterKey: Uint8Array
    envelope: SyncKeyHandoffEnvelope
    fromDevice: PairedDevice
  }) => void | Promise<void>
  /** 可选：主人确认超时时间（毫秒），默认 60 秒。 */
  confirmTimeoutMs?: number
  /** 可选：数据面单流读写超时（毫秒），默认 15 秒。 */
  streamTimeoutMs?: number
  /** 可选：广播通知单节点投递失败回调。 */
  onDeliveryError?: (hostId: string, error: unknown) => void
  /** 可选：可注入时间源（便于验证信封过期与时钟偏移）。 */
  now?: () => number
  log?: LogFn
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isNonEmptyToken(value: unknown, maxLen = 256): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= maxLen && !value.includes('\0')
  )
}

function encodeNotificationWire(notification: SyncPeerChangeNotification): Uint8Array {
  const wire: WirePeerChangeNotification = {
    version: 1,
    accountId: notification.accountId,
    sourceDeviceId: notification.sourceDeviceId,
    vaultGeneration: notification.vaultGeneration,
    sentAt: notification.sentAt,
    changes: notification.changes.map((entry) => ({
      domain: entry.domain,
      itemId: entry.itemId,
      revision: entry.revision,
      deleted: entry.deleted,
      ...(entry.etag !== undefined ? { etag: entry.etag } : {}),
      ...(entry.schemaVersion !== undefined ? { schemaVersion: entry.schemaVersion } : {}),
      ...(entry.ciphertext !== undefined
        ? { ciphertextBase64: Buffer.from(entry.ciphertext).toString('base64') }
        : {}),
      updatedAt: entry.updatedAt,
    })),
  }
  return textEncoder.encode(wholeJson(JSON.stringify(wire)))
}

function parseNotificationWire(raw: unknown): SyncPeerChangeNotification | null {
  if (!isPlainObject(raw) || raw.version !== 1) return null
  const { accountId, sourceDeviceId, vaultGeneration, changes, sentAt } = raw
  if (
    !isNonEmptyToken(accountId) ||
    !isNonEmptyToken(sourceDeviceId) ||
    typeof vaultGeneration !== 'number' ||
    !Number.isSafeInteger(vaultGeneration) ||
    vaultGeneration < 0 ||
    typeof sentAt !== 'number' ||
    !Number.isFinite(sentAt) ||
    !Array.isArray(changes) ||
    changes.length > MAX_SYNC_NOTIFY_CHANGES
  ) {
    return null
  }

  const parsedChanges: SyncPeerChangeEntry[] = []
  for (const item of changes) {
    if (!isPlainObject(item)) return null
    const { domain, itemId, revision, deleted, etag, schemaVersion, ciphertextBase64, updatedAt } =
      item
    if (
      !isConfigSyncDomain(domain) ||
      !isNonEmptyToken(itemId, 512) ||
      typeof revision !== 'number' ||
      !Number.isSafeInteger(revision) ||
      revision < 0 ||
      typeof deleted !== 'boolean' ||
      typeof updatedAt !== 'number' ||
      !Number.isFinite(updatedAt)
    ) {
      return null
    }
    if (etag !== undefined && etag !== null && (typeof etag !== 'string' || etag.length > 256)) {
      return null
    }
    if (
      schemaVersion !== undefined &&
      (typeof schemaVersion !== 'number' ||
        !Number.isSafeInteger(schemaVersion) ||
        schemaVersion < 1)
    ) {
      return null
    }
    let ciphertext: Uint8Array | undefined
    if (ciphertextBase64 !== undefined) {
      if (typeof ciphertextBase64 !== 'string') return null
      const buf = Buffer.from(ciphertextBase64, 'base64')
      if (buf.toString('base64') !== ciphertextBase64) return null
      ciphertext = new Uint8Array(buf)
    }
    parsedChanges.push({
      domain,
      itemId,
      revision,
      deleted,
      ...(etag !== undefined ? { etag } : {}),
      ...(schemaVersion !== undefined ? { schemaVersion } : {}),
      ...(ciphertext !== undefined ? { ciphertext } : {}),
      updatedAt,
    })
  }

  return {
    accountId,
    sourceDeviceId,
    vaultGeneration,
    changes: parsedChanges,
    sentAt,
  }
}

async function readStreamJson(
  stream: MuxStream,
  maxBytes: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<unknown> {
  const chunks: Uint8Array[] = []
  let total = 0
  await new Promise<void>((resolve, reject) => {
    let settled = false
    let ended = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const finish = (err?: Error): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (err) reject(err)
      else resolve()
    }

    const onAbort = (): void => {
      void stream.cancel({ code: 'timeout', message: 'Sync stream aborted' }).catch(() => {})
      finish(signal?.reason instanceof Error ? signal.reason : new Error('Sync stream aborted'))
    }

    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        void stream.cancel({ code: 'timeout', message: 'Sync stream timed out' }).catch(() => {})
        finish(new PortRequestError({ code: 'timeout', message: 'Sync stream timed out' }))
      }, timeoutMs)
      timer.unref?.()
    }

    stream.onData((chunk) => {
      if (settled) return
      total += chunk.length
      if (total > maxBytes) {
        const err = new PortRequestError({
          code: 'invalid_params',
          message: `Sync stream payload exceeded ${maxBytes} bytes`,
        })
        void stream.cancel({ code: err.code, message: err.message }).catch(() => {})
        finish(err)
        return
      }
      chunks.push(chunk.slice())
      stream.consume(chunk.length)
    })

    stream.onEnd(() => {
      ended = true
      finish()
    })

    stream.onClose((error) => {
      if (!ended) {
        finish(
          error
            ? new PortRequestError(error)
            : new PortRequestError({
                code: 'unavailable',
                message: 'Sync stream closed before EOF',
              }),
        )
      }
    })
  })

  const combined = new Uint8Array(total)
  let offset = 0
  for (const part of chunks) {
    combined.set(part, offset)
    offset += part.length
  }
  try {
    return JSON.parse(textDecoder.decode(combined))
  } catch {
    throw new PortRequestError({ code: 'invalid_params', message: 'Invalid JSON on sync stream' })
  }
}

async function writeStreamJsonAndEnd(stream: MuxStream, payload: unknown): Promise<void> {
  if (stream.closed || stream.localEnded) return
  await stream.write(textEncoder.encode(wholeJson(JSON.stringify(payload))))
  await stream.end()
}

async function waitWithTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  if (timeoutMs <= 0) return promise
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), timeoutMs)
    timer.unref?.()
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * 基于独立数据面 `core:sync` 的在线配对主机热推通知器，实现 `SyncPeerNotifier` 契约。
 */
export class DataLaneSyncPeerNotifier implements SyncPeerNotifier {
  private readonly listeners = new Set<(notification: SyncPeerChangeNotification) => void>()
  private readonly timeoutMs: number

  constructor(private readonly options: DataLaneSyncPeerNotifierOptions) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_SYNC_STREAM_TIMEOUT_MS
  }

  /** 向所有在线已配对主机广播轻量配置变更通知（实现 `SyncPeerNotifier.notify`）。 */
  async notify(notification: SyncPeerChangeNotification): Promise<void> {
    const peerIds = [...new Set(this.options.listPeerHostIds())]
    if (peerIds.length === 0) return
    const encoded = encodeNotificationWire(notification)
    if (encoded.byteLength > MAX_SYNC_NOTIFY_BYTES) {
      throw new PortRequestError({
        code: 'invalid_params',
        message: 'Sync peer change notification exceeds maximum payload size',
      })
    }

    await Promise.allSettled(
      peerIds.map(async (hostId) => {
        try {
          await this.sendToPeer(hostId, encoded)
        } catch (error) {
          this.options.log?.(
            'warn',
            `Failed to push sync notification to host ${hostId}: ${error instanceof Error ? error.message : String(error)}`,
          )
          this.options.onDeliveryError?.(hostId, error)
        }
      }),
    )
  }

  /** `notify` 的语义化别名，供协调调用方直接使用。 */
  notifyPeers(notification: SyncPeerChangeNotification): Promise<void> {
    return this.notify(notification)
  }

  /** 注册入站在线变更通知监听器（供 `ConfigSyncManager` 订阅）。 */
  subscribe(listener: (notification: SyncPeerChangeNotification) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 分派来自远端配对主机的已校验变更通知至全部本地订阅者。 */
  emitIncoming(notification: SyncPeerChangeNotification): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(notification)
      } catch (error) {
        this.options.log?.(
          'warn',
          `Sync peer listener threw error: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
  }

  private async sendToPeer(hostId: string, encoded: Uint8Array): Promise<void> {
    const stream = await this.options.openDataStream(
      hostId,
      { kind: 'core', service: 'sync' },
      { action: 'notify' satisfies SyncStreamAction },
      { timeoutMs: this.timeoutMs },
    )
    try {
      await stream.write(encoded)
      await stream.end()
      const reply = (await readStreamJson(
        stream,
        MAX_HANDOFF_PAYLOAD_BYTES,
        this.timeoutMs,
      )) as WireSyncReply
      if (!isPlainObject(reply) || reply.ok !== true) {
        const code: PortErrorCode =
          typeof reply?.code === 'string' ? (reply.code as PortErrorCode) : 'unavailable'
        throw new PortRequestError({
          code,
          message: typeof reply?.message === 'string' ? reply.message : 'Peer rejected sync notify',
        })
      }
    } catch (error) {
      if (!stream.closed) await stream.cancel().catch(() => {})
      throw error
    }
  }
}

/**
 * 配置同步数据面中继服务（挂载于 `DataLaneRouter` 的 `core:sync`）：
 * 1. 提供 `peerNotifier`（`DataLaneSyncPeerNotifier`）实现在线主机间秒级同步热推；
 * 2. 提供经 Noise 加密通道的同步主密钥交接（`requestKeyHandoff` / `sendKeyHandoff`），
 *    严格复用 `encodeKeyHandoff` / `decodeKeyHandoff` 并强制源主机主人显式确认。
 */
export class SyncRelayService {
  readonly peerNotifier: DataLaneSyncPeerNotifier
  private readonly seenHandoffNonces = new Set<string>()
  private readonly confirmTimeoutMs: number
  private readonly streamTimeoutMs: number
  private readonly now: () => number

  constructor(private readonly options: SyncRelayServiceOptions = {}) {
    this.confirmTimeoutMs = options.confirmTimeoutMs ?? DEFAULT_HANDOFF_CONFIRM_TIMEOUT_MS
    this.streamTimeoutMs = options.streamTimeoutMs ?? DEFAULT_SYNC_STREAM_TIMEOUT_MS
    this.now = options.now ?? (() => Date.now())

    this.peerNotifier = new DataLaneSyncPeerNotifier({
      openDataStream: (hostId, target, meta, openOpts) => {
        if (!this.options.openDataStream) {
          return Promise.reject(
            new PortRequestError({
              code: 'unavailable',
              message: 'Outbound data stream is not configured for sync peer notifications',
            }),
          )
        }
        return this.options.openDataStream(hostId, target, meta, openOpts)
      },
      listPeerHostIds: () => this.options.listPeerHostIds?.() ?? [],
      timeoutMs: this.streamTimeoutMs,
      onDeliveryError: options.onDeliveryError,
      log: options.log,
    })
  }

  /** 注册 `core:sync` 处理器到数据面路由器，返回注销函数。 */
  register(router: DataLaneRouter): () => void {
    return router.registerCore('sync', (request) => this.handleSyncStream(request))
  }

  /**
   * 目标新设备经已认证的 Noise Data Lane 向源主机请求同步主密钥交接信封：
   * 源主机必须在主人显式确认后才使用 `encodeKeyHandoff` 打包返回；本端再以 `decodeKeyHandoff`
   * 严格校验账号、目标设备、过期时间、防重放 nonce 与密钥指纹。
   */
  async requestKeyHandoff(
    hostId: string,
    params: {
      accountId: string
      targetDeviceId: string
      nonce?: string
      ttlMs?: number
      signal?: AbortSignal
    },
  ): Promise<{ masterKey: Uint8Array; envelope: SyncKeyHandoffEnvelope }> {
    if (!this.options.openDataStream) {
      throw new PortRequestError({
        code: 'unavailable',
        message: 'Outbound data stream is not configured for key handoff',
      })
    }
    const requestNonce = params.nonce ?? randomBytes(16).toString('base64url')
    const stream = await this.options.openDataStream(
      hostId,
      { kind: 'core', service: 'sync' },
      { action: 'key-handoff-request' satisfies SyncStreamAction },
      { timeoutMs: this.streamTimeoutMs, ...(params.signal ? { signal: params.signal } : {}) },
    )
    try {
      await writeStreamJsonAndEnd(stream, {
        accountId: params.accountId,
        targetDeviceId: params.targetDeviceId,
        nonce: requestNonce,
        ...(params.ttlMs !== undefined ? { ttlMs: params.ttlMs } : {}),
      })
      const reply = (await readStreamJson(
        stream,
        MAX_HANDOFF_PAYLOAD_BYTES,
        this.confirmTimeoutMs + this.streamTimeoutMs,
        params.signal,
      )) as WireSyncReply
      if (!isPlainObject(reply) || reply.ok !== true || typeof reply.envelope !== 'string') {
        const code: PortErrorCode =
          typeof reply?.code === 'string' ? (reply.code as PortErrorCode) : 'forbidden'
        throw new PortRequestError({
          code,
          message:
            typeof reply?.message === 'string' ? reply.message : 'Source host denied key handoff',
        })
      }
      return decodeKeyHandoff(reply.envelope, {
        expectedAccountId: params.accountId,
        expectedTargetDeviceId: params.targetDeviceId,
        now: this.now(),
        seenNonces: this.seenHandoffNonces,
      })
    } catch (error) {
      if (!stream.closed) await stream.cancel().catch(() => {})
      throw error
    }
  }

  /**
   * 源主机主动将同步主密钥交接信封推送至指定在线配对主机（Push 模式）：
   * 发送前同样强制要求源主机主人经 `confirmKeyHandoff` 显式确认。
   */
  async sendKeyHandoff(
    hostId: string,
    params: {
      accountId: string
      targetDeviceId: string
      ttlMs?: number
      signal?: AbortSignal
    },
  ): Promise<{ fingerprint: string }> {
    if (!this.options.openDataStream) {
      throw new PortRequestError({
        code: 'unavailable',
        message: 'Outbound data stream is not configured for key handoff',
      })
    }
    const envelope = await this.authorizeAndEncodeHandoff({
      accountId: params.accountId,
      targetDeviceId: params.targetDeviceId,
      ttlMs: params.ttlMs,
      targetHostId: hostId,
    })

    const stream = await this.options.openDataStream(
      hostId,
      { kind: 'core', service: 'sync' },
      { action: 'key-handoff-push' satisfies SyncStreamAction },
      { timeoutMs: this.streamTimeoutMs, ...(params.signal ? { signal: params.signal } : {}) },
    )
    try {
      await writeStreamJsonAndEnd(stream, { envelope })
      const reply = (await readStreamJson(
        stream,
        MAX_HANDOFF_PAYLOAD_BYTES,
        this.streamTimeoutMs,
        params.signal,
      )) as WireSyncReply
      if (!isPlainObject(reply) || reply.ok !== true || typeof reply.fingerprint !== 'string') {
        const code: PortErrorCode =
          typeof reply?.code === 'string' ? (reply.code as PortErrorCode) : 'unavailable'
        throw new PortRequestError({
          code,
          message:
            typeof reply?.message === 'string' ? reply.message : 'Target host rejected key handoff',
        })
      }
      return { fingerprint: reply.fingerprint }
    } catch (error) {
      if (!stream.closed) await stream.cancel().catch(() => {})
      throw error
    }
  }

  private async handleSyncStream(request: IncomingLaneRequest): Promise<void> {
    const action = request.meta?.action
    if (action === 'notify') {
      await this.handleInboundNotify(request)
      return
    }
    if (action === 'key-handoff-request') {
      await this.handleInboundKeyHandoffRequest(request)
      return
    }
    if (action === 'key-handoff-push') {
      await this.handleInboundKeyHandoffPush(request)
      return
    }
    request.reject({
      code: 'invalid_params',
      message: `Unsupported core:sync action: ${String(action)}`,
    })
  }

  private async handleInboundNotify(request: IncomingLaneRequest): Promise<void> {
    const stream = request.accept()
    try {
      const raw = await readStreamJson(stream, MAX_SYNC_NOTIFY_BYTES, this.streamTimeoutMs)
      const notification = parseNotificationWire(raw)
      if (!notification) {
        await writeStreamJsonAndEnd(stream, {
          ok: false,
          code: 'invalid_params',
          message: 'Malformed sync peer change notification',
        } satisfies WireSyncReply)
        return
      }
      const expectedAccount = this.resolveExpectedAccountId()
      if (!expectedAccount || notification.accountId !== expectedAccount) {
        await writeStreamJsonAndEnd(stream, {
          ok: false,
          code: 'forbidden',
          message: 'Sync peer notification account mismatch',
        } satisfies WireSyncReply)
        return
      }
      await writeStreamJsonAndEnd(stream, { ok: true } satisfies WireSyncReply)
      this.peerNotifier.emitIncoming(notification)
    } catch (error) {
      if (!stream.closed) {
        const err =
          error instanceof PortRequestError
            ? { code: error.code, message: error.message }
            : {
                code: 'internal' as const,
                message: error instanceof Error ? error.message : 'Sync notify failed',
              }
        await writeStreamJsonAndEnd(stream, {
          ok: false,
          code: err.code,
          message: err.message,
        } satisfies WireSyncReply).catch(() => {})
      }
    }
  }

  private async handleInboundKeyHandoffRequest(request: IncomingLaneRequest): Promise<void> {
    const stream = request.accept()
    try {
      const raw = await readStreamJson(stream, MAX_HANDOFF_PAYLOAD_BYTES, this.streamTimeoutMs)
      if (!isPlainObject(raw)) {
        await writeStreamJsonAndEnd(stream, {
          ok: false,
          code: 'invalid_params',
          message: 'Key handoff request must be a JSON object',
        } satisfies WireSyncReply)
        return
      }
      const { accountId, targetDeviceId, ttlMs, nonce } = raw
      if (!isNonEmptyToken(accountId) || !isNonEmptyToken(targetDeviceId)) {
        await writeStreamJsonAndEnd(stream, {
          ok: false,
          code: 'invalid_params',
          message: 'Key handoff request requires valid accountId and targetDeviceId',
        } satisfies WireSyncReply)
        return
      }
      if (nonce !== undefined && !isNonEmptyToken(nonce, 128)) {
        await writeStreamJsonAndEnd(stream, {
          ok: false,
          code: 'invalid_params',
          message: 'Key handoff request nonce is invalid',
        } satisfies WireSyncReply)
        return
      }
      if (
        ttlMs !== undefined &&
        (typeof ttlMs !== 'number' ||
          !Number.isFinite(ttlMs) ||
          ttlMs < MIN_HANDOFF_TTL_MS ||
          ttlMs > MAX_HANDOFF_TTL_MS)
      ) {
        await writeStreamJsonAndEnd(stream, {
          ok: false,
          code: 'invalid_params',
          message: 'Key handoff ttlMs is out of allowed bounds',
        } satisfies WireSyncReply)
        return
      }

      const requestNonce = nonce ?? randomBytes(16).toString('base64url')
      const envelope = await this.authorizeAndEncodeHandoff({
        accountId,
        targetDeviceId,
        ttlMs,
        requestingDevice: request.device,
        via: request.via,
        requestNonce,
      })
      await writeStreamJsonAndEnd(stream, { ok: true, envelope } satisfies WireSyncReply)
    } catch (error) {
      const reply: WireSyncReply =
        error instanceof PortRequestError
          ? { ok: false, code: error.code, message: error.message }
          : {
              ok: false,
              code: 'internal',
              message: error instanceof Error ? error.message : 'Key handoff failed',
            }
      await writeStreamJsonAndEnd(stream, reply).catch(() => {})
    }
  }

  private async handleInboundKeyHandoffPush(request: IncomingLaneRequest): Promise<void> {
    const stream = request.accept()
    try {
      if (!this.options.onKeyHandoffReceived) {
        await writeStreamJsonAndEnd(stream, {
          ok: false,
          code: 'unavailable',
          message: 'Target host is not accepting key handoffs',
        } satisfies WireSyncReply)
        return
      }
      const expectedAccount = this.resolveExpectedAccountId()
      if (!expectedAccount) {
        await writeStreamJsonAndEnd(stream, {
          ok: false,
          code: 'forbidden',
          message: 'Target host account state is not ready for key handoff',
        } satisfies WireSyncReply)
        return
      }
      const raw = await readStreamJson(stream, MAX_HANDOFF_PAYLOAD_BYTES, this.streamTimeoutMs)
      if (!isPlainObject(raw) || typeof raw.envelope !== 'string') {
        await writeStreamJsonAndEnd(stream, {
          ok: false,
          code: 'invalid_params',
          message: 'Key handoff push requires an envelope string',
        } satisfies WireSyncReply)
        return
      }

      const localDeviceId = this.options.getLocalDeviceId?.() ?? undefined
      const decoded = decodeKeyHandoff(raw.envelope, {
        expectedAccountId: expectedAccount,
        ...(localDeviceId ? { expectedTargetDeviceId: localDeviceId } : {}),
        now: this.now(),
        seenNonces: this.seenHandoffNonces,
      })

      await this.options.onKeyHandoffReceived({
        masterKey: decoded.masterKey,
        envelope: decoded.envelope,
        fromDevice: request.device,
      })

      await writeStreamJsonAndEnd(stream, {
        ok: true,
        fingerprint: decoded.envelope.keyFingerprint,
      } satisfies WireSyncReply)
    } catch (error) {
      const reply: WireSyncReply =
        error instanceof PortRequestError
          ? { ok: false, code: error.code, message: error.message }
          : error instanceof SyncCryptoError
            ? { ok: false, code: 'forbidden', message: error.message }
            : {
                ok: false,
                code: 'internal',
                message: error instanceof Error ? error.message : 'Key handoff import failed',
              }
      await writeStreamJsonAndEnd(stream, reply).catch(() => {})
    }
  }

  private resolveExpectedAccountId(): string {
    const localAccount = this.options.getAccountId?.() ?? null
    return localAccount === null ? LOCAL_SYNC_ACCOUNT_ID : localAccount
  }

  /**
   * 源主机统一密钥交接鉴权流程：
   * 1. 校验账号隔离；
   * 2. 强制要求 `confirmKeyHandoff` 主人显式确认通过（缺省、拒绝、超时或抛错一律拒绝）；
   * 3. 确认通过后才读取同步主密钥并使用 `encodeKeyHandoff` 打包限时防重放信封。
   */
  private async authorizeAndEncodeHandoff(params: {
    accountId: string
    targetDeviceId: string
    ttlMs?: number
    requestingDevice?: PairedDevice
    targetHostId?: string
    via?: 'direct' | 'relay'
    requestNonce?: string
  }): Promise<string> {
    const expectedAccount = this.resolveExpectedAccountId()
    if (!expectedAccount || expectedAccount !== params.accountId) {
      throw new PortRequestError({
        code: 'forbidden',
        message:
          expectedAccount === LOCAL_SYNC_ACCOUNT_ID
            ? 'Key handoff account does not match local host mode'
            : 'Key handoff account does not match signed-in host account',
      })
    }
    if (!this.options.confirmKeyHandoff) {
      throw new PortRequestError({
        code: 'forbidden',
        message: 'Key handoff requires explicit owner confirmation on source host',
      })
    }
    if (!this.options.getMasterKey) {
      throw new PortRequestError({
        code: 'unavailable',
        message: 'Sync master key provider is not configured on source host',
      })
    }

    const requestNonce = params.requestNonce ?? randomBytes(16).toString('base64url')
    const sasCode = computeHandoffSasCode({
      accountId: params.accountId,
      targetDeviceId: params.targetDeviceId,
      nonce: requestNonce,
    })

    let approved: boolean
    try {
      approved = await waitWithTimeout(
        this.options.confirmKeyHandoff({
          accountId: params.accountId,
          targetDeviceId: params.targetDeviceId,
          ...(params.requestingDevice ? { requestingDevice: params.requestingDevice } : {}),
          ...(params.targetHostId ? { targetHostId: params.targetHostId } : {}),
          ...(params.via ? { via: params.via } : {}),
          requestNonce,
          sasCode,
        }),
        this.confirmTimeoutMs,
        false,
      )
    } catch {
      approved = false
    }

    if (!approved) {
      throw new PortRequestError({
        code: 'forbidden',
        message: 'Sync master key handoff was declined by host owner',
      })
    }

    const masterKey = await this.options.getMasterKey(params.accountId)
    if (!masterKey) {
      throw new PortRequestError({
        code: 'not_found',
        message: 'Sync master key is not initialized on source host',
      })
    }

    const sourceDeviceId = this.options.getLocalDeviceId?.() ?? 'host'
    return encodeKeyHandoff({
      masterKey,
      accountId: params.accountId,
      sourceDeviceId,
      targetDeviceId: params.targetDeviceId,
      ttlMs: params.ttlMs ?? SYNC_DEFAULT_HANDOFF_TTL_MS,
      now: this.now(),
    })
  }
}
