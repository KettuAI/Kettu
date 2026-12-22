// 主机内置流式文件收件箱原语（core:inbox）与客户端流式发送助手：
// - 独立于聊天附件小体积上传（uploads.ts），无小文件字节上限，直接流式落盘支持多 GB 传输；
// - 严格校验文件名、realpath/O_NOFOLLOW 防符号链接逃逸、磁盘可用空间余量、可选人工确认；
// - 原生支持 `.kettu-drop-<transferId>.part` + sidecar 断点续传，续传时先流式重算前缀 SHA-256，
//   保证端到端全文件 SHA-256 完整性校验；
// - 采用原子无覆盖落盘与 `foo (1).ext` 自动避让重命名，绝不覆盖收件箱中已有文件。

import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants, type Stats } from 'node:fs'
import {
  link,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  statfs,
  type FileHandle,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PortRequestError } from '@shared/port-rpc'
import type { LaneTarget } from '@shared/remote/data-lane'
import type { PairedDevice } from '@shared/remote/device'
import {
  encodeInboxControlFrame,
  formatCollisionFilename,
  INBOX_MAX_CONTROL_FRAME_BYTES,
  INBOX_META_SUFFIX,
  INBOX_PART_PREFIX,
  INBOX_PART_SUFFIX,
  INBOX_SEND_TIMEOUT_MS,
  parseInboxCompleteReply,
  parseInboxOffer,
  parseInboxOfferReply,
  sanitizeInboxFilename,
  type InboxCompleteReply,
  type InboxErrorCode,
  type InboxOffer,
  type InboxOfferReply,
  type InboxRecentItem,
} from '@shared/remote/inbox'
import type { MuxStream } from '@shared/remote/stream-mux'
import {
  DEFAULT_INBOX_DIR_NAME,
  DEFAULT_REMOTE_INBOX_SETTINGS,
  type RemoteInboxSettings,
} from '@shared/settings'
import type { LogFn } from '../agent-host/storage'
import type { DataLaneRouter, IncomingLaneRequest, OpenDataStreamOptions } from './data-lane'

const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0
const FILE_MODE = 0o600
const HASH_READ_CHUNK_BYTES = 64 * 1024
const SEND_CHUNK_BYTES = 64 * 1024
const MAX_COLLISION_ATTEMPTS = 10_000
const DEFAULT_MAX_CONCURRENT_PER_DEVICE = 8
const MAX_SIDECAR_BYTES = 16 * 1024
const MAX_RECENT_INBOX_ITEMS = 10

const textDecoder = new TextDecoder()

export type InboxOpenDataStreamFn = (
  hostId: string,
  target: LaneTarget,
  meta?: Record<string, unknown>,
  options?: OpenDataStreamOptions,
) => Promise<MuxStream>

/** 收件箱传输错误，携带协议级结构化错误码。 */
export class InboxTransferError extends Error {
  constructor(
    readonly code: InboxErrorCode,
    message?: string,
  ) {
    super(message ?? `Inbox transfer failed (${code})`)
    this.name = 'InboxTransferError'
  }
}

export interface InboxReceivedEvent {
  device: PairedDevice
  offer: InboxOffer
  savedName: string
  savedPath: string
  bytesWritten: number
}

export interface HostInboxServiceOptions {
  /** 实时读取主机收件箱配置（目录、确认开关、最小磁盘预留字节）。 */
  getConfig: () => RemoteInboxSettings
  /** 当 `config.dir === null` 时使用的默认收件箱根目录，缺省为 `~/Downloads/Kettu Drop`。 */
  defaultInboxDir?: () => string
  /** 可注入的磁盘可用空间检测函数（字节），缺省调用 `fs.promises.statfs`。 */
  checkDiskFreeBytes?: (dirPath: string) => Promise<number>
  /**
   * 当 `config.requireConfirm === true` 时触发的本机显式确认钩子；未注入时默认拒绝。
   * `signal` aborts once the answer no longer matters: the sender cancelled, or time ran out.
   */
  requestConfirmation?: RequestInboxConfirmation
  /** 等待人工确认的超时时间（毫秒），默认与发送端时限一致；超时视为拒绝。 */
  confirmTimeoutMs?: number
  /** 单台配对设备允许的并发收件箱传输数上限，默认 8。 */
  maxConcurrentPerDevice?: number
  /** 文件校验通过并原子落盘后的可选回调通知。 */
  onReceived?: (event: InboxReceivedEvent) => void
  log?: LogFn
}

interface PartSidecarMetadata {
  version: 1
  transferId: string
  filename: string
  sizeBytes: number
  sha256: string
  deviceId: string
  updatedAt: number
}

const defaultInboxDirFn = (): string => path.join(os.homedir(), 'Downloads', DEFAULT_INBOX_DIR_NAME)

async function defaultCheckDiskFreeBytes(dirPath: string): Promise<number> {
  const stats = await statfs(dirPath)
  const avail = Number(stats.bavail) * Number(stats.bsize)
  if (!Number.isFinite(avail) || avail < 0) {
    throw new Error('Could not determine available disk space')
  }
  return avail
}

/** 校验 `targetPath` 是否严格位于已规范化的 `realRoot` 目录内部（拒绝本身及越界逃逸）。 */
function isStrictlyInsideRoot(realRoot: string, targetPath: string): boolean {
  const rel = path.relative(realRoot, targetPath)
  if (!rel || rel === '.' || rel === '..') return false
  if (rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || rel.startsWith('..\\')) {
    return false
  }
  if (path.isAbsolute(rel)) return false
  // 收件箱内文件必须直接落在根目录单层下，不包含任何子目录分隔符
  if (rel.includes('/') || rel.includes('\\')) return false
  return true
}

/** 循环写入全部字节直至落盘，兼容底层短写。 */
async function writeAll(handle: FileHandle, data: Uint8Array): Promise<void> {
  let offset = 0
  while (offset < data.byteLength) {
    const { bytesWritten } = await handle.write(data, offset, data.byteLength - offset)
    if (bytesWritten <= 0) throw new Error('Short write while appending inbox part file')
    offset += bytesWritten
  }
}

/** 流式读取已存在 `.part` 文件的前 `expectedBytes` 字节喂入 SHA-256 哈希器，避免占满内存。 */
async function hashExistingPrefix(
  partPath: string,
  expectedBytes: number,
  hasher: ReturnType<typeof createHash>,
): Promise<void> {
  const handle = await open(partPath, fsConstants.O_RDONLY | O_NOFOLLOW)
  try {
    const buf = Buffer.allocUnsafe(Math.min(HASH_READ_CHUNK_BYTES, Math.max(1, expectedBytes)))
    let remaining = expectedBytes
    let pos = 0
    while (remaining > 0) {
      const toRead = Math.min(buf.length, remaining)
      const { bytesRead } = await handle.read(buf, 0, toRead, pos)
      if (bytesRead <= 0) {
        throw new Error('Part file truncated while hashing resume prefix')
      }
      hasher.update(buf.subarray(0, bytesRead))
      pos += bytesRead
      remaining -= bytesRead
    }
  } finally {
    await handle.close().catch(() => {})
  }
}

/** 校验路径若存在则绝不能为符号链接，否则抛错阻断 symlink 逃逸。 */
async function assertNotSymlink(filePath: string): Promise<Stats | null> {
  try {
    const st = await lstat(filePath)
    if (st.isSymbolicLink()) {
      throw new InboxTransferError('io_error', 'Refusing to follow symbolic link inside inbox')
    }
    return st
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function parseSidecar(raw: unknown): PartSidecarMetadata | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (
    r.version !== 1 ||
    typeof r.transferId !== 'string' ||
    typeof r.filename !== 'string' ||
    typeof r.sizeBytes !== 'number' ||
    !Number.isSafeInteger(r.sizeBytes) ||
    r.sizeBytes < 0 ||
    typeof r.sha256 !== 'string' ||
    typeof r.deviceId !== 'string' ||
    typeof r.updatedAt !== 'number'
  ) {
    return null
  }
  return {
    version: 1,
    transferId: r.transferId,
    filename: r.filename,
    sizeBytes: r.sizeBytes,
    sha256: r.sha256,
    deviceId: r.deviceId,
    updatedAt: r.updatedAt,
  }
}

/** 将 sidecar 元数据以 `O_NOFOLLOW` + `0o600` 安全写入收件箱目录。 */
async function writeSidecar(metaPath: string, metadata: PartSidecarMetadata): Promise<void> {
  await assertNotSymlink(metaPath)
  const handle = await open(
    metaPath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | O_NOFOLLOW,
    FILE_MODE,
  )
  try {
    await writeAll(handle, Buffer.from(`${JSON.stringify(metadata)}\n`, 'utf8'))
  } finally {
    await handle.close().catch(() => {})
  }
}

/**
 * 原子且绝不覆盖已有文件的最终落盘：
 * 优先使用 `fs.link(partPath, candidatePath)`（目标存在含 symlink 时原子报 `EEXIST`），
 * 仅在不支持硬链接的文件系统上降级为 `O_CREAT | O_EXCL | O_NOFOLLOW` 独占占位后重命名。
 */
async function finalizeWithoutOverwrite(
  realRoot: string,
  partPath: string,
  safeFilename: string,
): Promise<{ savedName: string; savedPath: string }> {
  for (let attempt = 0; attempt < MAX_COLLISION_ATTEMPTS; attempt++) {
    const savedName = formatCollisionFilename(safeFilename, attempt)
    const candidatePath = path.resolve(realRoot, savedName)
    if (!isStrictlyInsideRoot(realRoot, candidatePath)) {
      throw new InboxTransferError('io_error', 'Resolved destination path escaped inbox root')
    }
    try {
      await link(partPath, candidatePath)
      // 硬链接原子成功后，验证最终路径的真实父目录仍在收件箱内，再移除临时 `.part`
      const finalRealParent = await realpath(path.dirname(candidatePath))
      if (finalRealParent !== realRoot) {
        await rm(candidatePath, { force: true }).catch(() => {})
        throw new InboxTransferError('io_error', 'Destination parent escaped inbox root')
      }
      await rm(partPath, { force: true })
      return { savedName, savedPath: candidatePath }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') continue
      if (code === 'EPERM' || code === 'EXDEV' || code === 'ENOTSUP' || code === 'ENOSYS') {
        // 降级：独占创建占位避免覆盖已有文件或符号链接，随后原子覆盖该专属占位
        let placeholder: FileHandle | null = null
        try {
          placeholder = await open(
            candidatePath,
            fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW,
            FILE_MODE,
          )
        } catch (openErr) {
          if ((openErr as NodeJS.ErrnoException).code === 'EEXIST') continue
          throw openErr
        } finally {
          await placeholder?.close().catch(() => {})
        }
        try {
          await rename(partPath, candidatePath)
          return { savedName, savedPath: candidatePath }
        } catch (renameErr) {
          await rm(candidatePath, { force: true }).catch(() => {})
          throw renameErr
        }
      }
      throw error
    }
  }
  throw new InboxTransferError('io_error', 'Too many colliding filenames in inbox directory')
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

export type RequestInboxConfirmation = (
  offer: InboxOffer,
  device: PairedDevice,
  signal: AbortSignal,
) => Promise<boolean>

/**
 * Asks the user of this computer about `offer`. No answer in time or a failed question declines it,
 * and a sender that cancels withdraws the question.
 */
export async function askToReceive(
  requestConfirmation: RequestInboxConfirmation,
  offer: InboxOffer,
  device: PairedDevice,
  stream: MuxStream,
  timeoutMs: number,
): Promise<'accepted' | 'declined' | 'cancelled'> {
  // The sender may already have cancelled: do not ask about it.
  if (stream.closed) return 'cancelled'
  const asking = new AbortController()
  let confirmed: boolean
  try {
    confirmed = await waitWithTimeout(
      Promise.race([
        requestConfirmation(offer, device, asking.signal),
        stream.done.then(() => false),
      ]),
      timeoutMs,
      false,
    )
  } catch {
    confirmed = false
  } finally {
    asking.abort()
  }
  if (stream.closed) return 'cancelled'
  return confirmed ? 'accepted' : 'declined'
}

/**
 * 主机内置流式文件收件箱服务，挂载于 `DataLaneRouter` 的 `core:inbox` 路由。
 */
export class HostInboxService {
  private readonly activeTransfers = new Set<string>()
  private readonly concurrentByDevice = new Map<string, number>()
  private readonly recentItems: InboxRecentItem[] = []
  private readonly defaultInboxDir: () => string
  private readonly checkDiskFreeBytes: (dirPath: string) => Promise<number>
  private readonly confirmTimeoutMs: number
  private readonly maxConcurrentPerDevice: number

  constructor(private readonly options: HostInboxServiceOptions) {
    this.defaultInboxDir = options.defaultInboxDir ?? defaultInboxDirFn
    this.checkDiskFreeBytes = options.checkDiskFreeBytes ?? defaultCheckDiskFreeBytes
    this.confirmTimeoutMs = options.confirmTimeoutMs ?? INBOX_SEND_TIMEOUT_MS
    this.maxConcurrentPerDevice =
      options.maxConcurrentPerDevice ?? DEFAULT_MAX_CONCURRENT_PER_DEVICE
  }

  /** 注册 `core:inbox` 到数据面路由器，返回注销函数。 */
  register(router: DataLaneRouter): () => void {
    return router.registerCore('inbox', (request) => this.handleInbox(request))
  }

  /** 查询当前进行中的收件箱流式传输数量。 */
  get activeCount(): number {
    return this.activeTransfers.size
  }

  /** 返回当前已解析的收件箱落盘目录路径。 */
  getResolvedDir(): string {
    const config = this.options.getConfig() ?? DEFAULT_REMOTE_INBOX_SETTINGS
    return config.dir ?? this.defaultInboxDir()
  }

  /** 返回最近成功校验落盘的文件记录（最新在前）。 */
  listRecent(): InboxRecentItem[] {
    return this.recentItems.map((item) => ({ ...item }))
  }

  private async replyAndEnd(
    stream: MuxStream,
    frame: InboxOfferReply | InboxCompleteReply,
  ): Promise<void> {
    if (stream.closed || stream.localEnded) return
    try {
      await stream.write(encodeInboxControlFrame(frame))
      await stream.end()
    } catch {
      if (!stream.closed) void stream.cancel().catch(() => {})
    }
  }

  private async handleInbox(request: IncomingLaneRequest): Promise<void> {
    const deviceId = request.device.id
    const currentDeviceCount = this.concurrentByDevice.get(deviceId) ?? 0
    if (currentDeviceCount >= this.maxConcurrentPerDevice) {
      request.reject({
        code: 'busy',
        message: `Device exceeded maximum concurrent inbox transfers (${this.maxConcurrentPerDevice})`,
      })
      return
    }

    const stream = request.accept()
    this.concurrentByDevice.set(deviceId, currentDeviceCount + 1)

    let transferLockKey: string | null = null
    const releaseDeviceSlot = (): void => {
      const remaining = (this.concurrentByDevice.get(deviceId) ?? 1) - 1
      if (remaining > 0) this.concurrentByDevice.set(deviceId, remaining)
      else this.concurrentByDevice.delete(deviceId)
      if (transferLockKey) {
        this.activeTransfers.delete(transferLockKey)
        transferLockKey = null
      }
    }

    try {
      const parsedOffer = parseInboxOffer(request.meta)
      if (!parsedOffer.ok) {
        await this.replyAndEnd(stream, {
          ok: false,
          error: parsedOffer.error,
          message: parsedOffer.message,
        })
        return
      }
      const offer = parsedOffer.offer

      // 纵深防御：使用 Node `path.basename` 再次核实清洗后的文件名无目录成分
      if (path.basename(offer.filename) !== offer.filename) {
        await this.replyAndEnd(stream, {
          ok: false,
          error: 'invalid_filename',
          message: 'Inbox filename must not contain directory components',
        })
        return
      }

      const config = this.options.getConfig() ?? DEFAULT_REMOTE_INBOX_SETTINGS
      const configuredRoot = config.dir ?? this.defaultInboxDir()
      let realRoot: string
      try {
        await mkdir(configuredRoot, { recursive: true })
        realRoot = await realpath(configuredRoot)
        const rootStat = await stat(realRoot)
        if (!rootStat.isDirectory()) {
          throw new Error('Configured inbox path is not a directory')
        }
      } catch (error) {
        await this.replyAndEnd(stream, {
          ok: false,
          error: 'io_error',
          message:
            error instanceof Error && error.message
              ? error.message
              : 'Could not prepare inbox directory',
        })
        return
      }

      // 验证目标候选路径、临时 `.part` 与 sidecar 路径均严格位于 realRoot 内部
      const initialTarget = path.resolve(realRoot, offer.filename)
      const partName = `${INBOX_PART_PREFIX}${offer.transferId}${INBOX_PART_SUFFIX}`
      const metaName = `${INBOX_PART_PREFIX}${offer.transferId}${INBOX_META_SUFFIX}`
      const partPath = path.resolve(realRoot, partName)
      const metaPath = path.resolve(realRoot, metaName)

      if (
        !isStrictlyInsideRoot(realRoot, initialTarget) ||
        !isStrictlyInsideRoot(realRoot, partPath) ||
        !isStrictlyInsideRoot(realRoot, metaPath)
      ) {
        await this.replyAndEnd(stream, {
          ok: false,
          error: 'invalid_filename',
          message: 'Target path escaped inbox root directory',
        })
        return
      }

      transferLockKey = `${realRoot}\0${offer.transferId}`
      if (this.activeTransfers.has(transferLockKey)) {
        transferLockKey = null
        await this.replyAndEnd(stream, {
          ok: false,
          error: 'busy',
          message: `Transfer ${offer.transferId} is already in progress`,
        })
        return
      }
      this.activeTransfers.add(transferLockKey)

      // 防止预设符号链接覆盖收件箱外部文件
      let existingPartStat: Stats | null
      let existingMetaStat: Stats | null
      try {
        existingPartStat = await assertNotSymlink(partPath)
        existingMetaStat = await assertNotSymlink(metaPath)
      } catch (error) {
        await this.replyAndEnd(stream, {
          ok: false,
          error: 'io_error',
          message: error instanceof Error ? error.message : 'Symlink detected in inbox',
        })
        return
      }

      // 检查是否存在可安全续传的 `.part` 文件及匹配的 sidecar 元数据
      let resumeOffset = 0
      if (
        existingPartStat?.isFile() &&
        existingMetaStat?.isFile() &&
        existingMetaStat.size <= MAX_SIDECAR_BYTES
      ) {
        try {
          const rawSidecar = JSON.parse(await readFile(metaPath, 'utf8'))
          const sidecar = parseSidecar(rawSidecar)
          if (
            sidecar &&
            sidecar.transferId === offer.transferId &&
            sidecar.sizeBytes === offer.sizeBytes &&
            sidecar.sha256 === offer.sha256 &&
            sidecar.deviceId === deviceId &&
            existingPartStat.size > 0 &&
            existingPartStat.size <= offer.sizeBytes
          ) {
            resumeOffset = existingPartStat.size
          }
        } catch {
          resumeOffset = 0
        }
      }

      const remainingBytes = offer.sizeBytes - resumeOffset

      // 磁盘可用空间余量检查：必须满足 freeBytes - remainingBytes >= minFreeBytes
      let freeBytes: number
      try {
        freeBytes = await this.checkDiskFreeBytes(realRoot)
      } catch (error) {
        await this.replyAndEnd(stream, {
          ok: false,
          error: 'io_error',
          message:
            error instanceof Error && error.message
              ? error.message
              : 'Failed to check disk free space',
        })
        return
      }

      if (freeBytes < remainingBytes || freeBytes - remainingBytes < config.minFreeBytes) {
        await this.replyAndEnd(stream, {
          ok: false,
          error: 'disk_full',
          message: 'Insufficient disk space headroom in inbox directory',
        })
        return
      }

      // 若开启接收确认策略，则必须通过本机显式确认钩子（缺省或超时均 fail-closed 拒绝）
      if (config.requireConfirm) {
        if (!this.options.requestConfirmation) {
          await this.replyAndEnd(stream, {
            ok: false,
            error: 'declined',
            message: 'Host requires confirmation for inbox transfers',
          })
          return
        }
        const answer = await askToReceive(
          this.options.requestConfirmation,
          offer,
          request.device,
          stream,
          this.confirmTimeoutMs,
        )
        // A cancelled transfer frees its lock and slot now, even if the approval came with it.
        if (answer === 'cancelled') return
        if (answer === 'declined') {
          await this.replyAndEnd(stream, {
            ok: false,
            error: 'declined',
            message: 'Inbox transfer declined or timed out',
          })
          return
        }
      }

      // 如果无法复用旧 `.part`，先清理非符号链接的陈旧残片
      if (resumeOffset === 0) {
        if (existingPartStat) await rm(partPath, { force: true }).catch(() => {})
        if (existingMetaStat) await rm(metaPath, { force: true }).catch(() => {})
      }

      // 初始化全文件流式 SHA-256 哈希器：断点续传时先完整扫描已有前缀字节
      const hasher = createHash('sha256')
      if (resumeOffset > 0) {
        try {
          await hashExistingPrefix(partPath, resumeOffset, hasher)
        } catch (error) {
          await rm(partPath, { force: true }).catch(() => {})
          await rm(metaPath, { force: true }).catch(() => {})
          await this.replyAndEnd(stream, {
            ok: false,
            error: 'io_error',
            message:
              error instanceof Error && error.message
                ? error.message
                : 'Failed to read existing partial file',
          })
          return
        }
      }

      // 落盘/更新 sidecar 元数据，并打开 `.part` 文件准备流式追加写入
      let partHandle: FileHandle | null = null
      try {
        await writeSidecar(metaPath, {
          version: 1,
          transferId: offer.transferId,
          filename: offer.filename,
          sizeBytes: offer.sizeBytes,
          sha256: offer.sha256,
          deviceId,
          updatedAt: Date.now(),
        })
        const openFlags =
          resumeOffset > 0
            ? fsConstants.O_WRONLY | fsConstants.O_APPEND | O_NOFOLLOW
            : fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | O_NOFOLLOW
        partHandle = await open(partPath, openFlags, FILE_MODE)
      } catch (error) {
        await partHandle?.close().catch(() => {})
        await this.replyAndEnd(stream, {
          ok: false,
          error: 'io_error',
          message:
            error instanceof Error && error.message
              ? error.message
              : 'Failed to open inbox part file',
        })
        return
      }

      await this.receiveAndFinalize(
        stream,
        offer,
        request.device,
        realRoot,
        partPath,
        metaPath,
        partHandle,
        hasher,
        resumeOffset,
      )
    } finally {
      releaseDeviceSlot()
    }
  }

  private async receiveAndFinalize(
    stream: MuxStream,
    offer: InboxOffer,
    device: PairedDevice,
    realRoot: string,
    partPath: string,
    metaPath: string,
    partHandle: FileHandle,
    hasher: ReturnType<typeof createHash>,
    resumeOffset: number,
  ): Promise<void> {
    let bytesReceived = resumeOffset
    let bytesWritten = resumeOffset
    let writeError: InboxTransferError | null = null
    let aborted = false
    let remoteEnded = false
    let writeChain: Promise<void> = Promise.resolve()

    let resolveStreamDone!: () => void
    const streamDone = new Promise<void>((resolve) => {
      resolveStreamDone = resolve
    })

    // 先绑定数据与生命周期事件，再发回 `{ ok: true, resumeOffset }`，避免首块竞争
    stream.onData((chunk) => {
      if (aborted || writeError || chunk.length === 0) return
      bytesReceived += chunk.length
      if (bytesReceived > offer.sizeBytes) {
        writeError = new InboxTransferError(
          'size_overflow',
          `Incoming bytes (${bytesReceived}) exceeded declared sizeBytes (${offer.sizeBytes})`,
        )
        resolveStreamDone()
        return
      }
      const copy = chunk.slice()
      writeChain = writeChain.then(async () => {
        if (writeError) return
        try {
          await writeAll(partHandle, copy)
          hasher.update(copy)
          bytesWritten += copy.length
          // 落盘完成后才归还信用窗口，让大文件传输受本地磁盘吞吐真实背压
          stream.consume(copy.length)
        } catch (error) {
          const errno = (error as NodeJS.ErrnoException).code
          writeError = new InboxTransferError(
            errno === 'ENOSPC' ? 'disk_full' : 'io_error',
            error instanceof Error && error.message
              ? error.message
              : 'Failed to write chunk to disk',
          )
          resolveStreamDone()
        }
      })
    })

    stream.onEnd(() => {
      remoteEnded = true
      resolveStreamDone()
    })

    stream.onClose(() => {
      if (!remoteEnded) aborted = true
      resolveStreamDone()
    })

    try {
      await stream.write(encodeInboxControlFrame({ ok: true, resumeOffset }))
    } catch {
      aborted = true
      resolveStreamDone()
    }

    await streamDone
    await writeChain.catch(() => {})
    await partHandle.close().catch(() => {})

    // 1. 传输期间发生写错误（如溢出或磁盘满）
    if (writeError) {
      const err: InboxTransferError = writeError
      if (err.code === 'size_overflow') {
        // 越界属于协议违约，直接清除已污染的临时文件
        await rm(partPath, { force: true }).catch(() => {})
        await rm(metaPath, { force: true }).catch(() => {})
      }
      await this.replyAndEnd(stream, {
        done: false,
        error: err.code === 'size_overflow' || err.code === 'disk_full' ? err.code : 'io_error',
        message: err.message,
      })
      return
    }

    // 2. 流中途中断（尚未收到 EOF）：保留 `.part` 与 sidecar，以便发送端断线续传
    if (aborted || !remoteEnded) {
      this.options.log?.(
        'info',
        `Inbox transfer ${offer.transferId} interrupted at ${bytesWritten}/${offer.sizeBytes} bytes; partial file kept for resume`,
      )
      return
    }

    // 3. 发送端提前 EOF（字节数不足）：保留 `.part` 与 sidecar 供续传，返回 size_mismatch
    if (bytesWritten !== offer.sizeBytes) {
      await this.replyAndEnd(stream, {
        done: false,
        error: 'size_mismatch',
        message: `Expected ${offer.sizeBytes} bytes, received ${bytesWritten}`,
      })
      return
    }

    // 4. 校验全文件 SHA-256（涵盖断点续传前缀 + 本次新写入全部字节）
    const actualSha256 = hasher.digest('hex')
    if (actualSha256 !== offer.sha256) {
      await rm(partPath, { force: true }).catch(() => {})
      await rm(metaPath, { force: true }).catch(() => {})
      await this.replyAndEnd(stream, {
        done: false,
        error: 'hash_mismatch',
        message: 'SHA-256 verification failed for received inbox file',
      })
      return
    }

    // 5. 原子无覆盖落盘并清理 sidecar
    try {
      const { savedName, savedPath } = await finalizeWithoutOverwrite(
        realRoot,
        partPath,
        offer.filename,
      )
      await rm(metaPath, { force: true }).catch(() => {})
      await this.replyAndEnd(stream, {
        done: true,
        savedName,
        bytesWritten,
        sha256: actualSha256,
      })
      const receivedItem: InboxRecentItem = {
        transferId: offer.transferId,
        filename: savedName,
        savedPath,
        sizeBytes: bytesWritten,
        deviceId: device.id,
        deviceName: device.name || device.id,
        receivedAt: Date.now(),
        sha256Verified: true,
      }
      this.recentItems.unshift(receivedItem)
      if (this.recentItems.length > MAX_RECENT_INBOX_ITEMS) {
        this.recentItems.length = MAX_RECENT_INBOX_ITEMS
      }
      this.options.onReceived?.({
        device,
        offer,
        savedName,
        savedPath,
        bytesWritten,
      })
    } catch (error) {
      await this.replyAndEnd(stream, {
        done: false,
        error: 'io_error',
        message:
          error instanceof Error && error.message ? error.message : 'Failed to finalize inbox file',
      })
    }
  }
}

/** 面向 `MuxStream` 的轻量 NDJSON 行读取器，支持分片到达与粘包拆分，不丢失控制帧边界。 */
class MuxLineReader {
  private readonly chunks: Uint8Array[] = []
  private bufferedBytes = 0
  private readonly readyLines: string[] = []
  private readonly waiters: Array<{
    resolve: (line: string) => void
    reject: (error: Error) => void
  }> = []
  private ended = false
  private closedError: Error | null = null

  constructor(private readonly stream: MuxStream) {
    stream.onData((chunk) => this.push(chunk))
    stream.onEnd(() => {
      this.ended = true
      this.flushTailIfAny()
      this.failWaiters(new Error('Inbox control stream ended before reply'))
    })
    stream.onClose((error) => {
      this.ended = true
      const err = error
        ? new PortRequestError(error)
        : new Error('Inbox control stream closed before reply')
      this.closedError = err
      this.failWaiters(err)
    })
  }

  readLine(signal?: AbortSignal): Promise<string> {
    if (this.readyLines.length > 0) {
      return Promise.resolve(this.readyLines.shift()!)
    }
    if (this.closedError) return Promise.reject(this.closedError)
    if (this.ended) return Promise.reject(new Error('Inbox control stream ended before reply'))
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new Error('Inbox transfer aborted'),
      )
    }

    return new Promise<string>((resolve, reject) => {
      const waiter = {
        resolve: (line: string) => {
          cleanup()
          resolve(line)
        },
        reject: (err: Error) => {
          cleanup()
          reject(err)
        },
      }
      const onAbort = (): void => {
        const idx = this.waiters.indexOf(waiter)
        if (idx >= 0) this.waiters.splice(idx, 1)
        reject(
          signal?.reason instanceof Error ? signal.reason : new Error('Inbox transfer aborted'),
        )
      }
      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiters.push(waiter)
    })
  }

  private push(chunk: Uint8Array): void {
    this.stream.consume(chunk.length)
    let start = 0
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] === 0x0a) {
        const tail = chunk.subarray(start, i)
        if (this.bufferedBytes + tail.length > INBOX_MAX_CONTROL_FRAME_BYTES) {
          this.closedError = new Error('Inbox control frame exceeded maximum length')
          this.failWaiters(this.closedError)
          return
        }
        const combined = this.takeBuffered(tail)
        this.deliverLine(textDecoder.decode(combined))
        start = i + 1
      }
    }
    if (start < chunk.length) {
      const rest = chunk.subarray(start)
      if (this.bufferedBytes + rest.length > INBOX_MAX_CONTROL_FRAME_BYTES) {
        this.closedError = new Error('Inbox control frame exceeded maximum length')
        this.failWaiters(this.closedError)
        return
      }
      this.chunks.push(rest.slice())
      this.bufferedBytes += rest.length
    }
  }

  private flushTailIfAny(): void {
    if (this.bufferedBytes === 0) return
    const combined = this.takeBuffered(new Uint8Array(0))
    const text = textDecoder.decode(combined).trim()
    if (text) this.deliverLine(text)
  }

  private takeBuffered(tail: Uint8Array): Uint8Array {
    const out = new Uint8Array(this.bufferedBytes + tail.length)
    let offset = 0
    for (const part of this.chunks) {
      out.set(part, offset)
      offset += part.length
    }
    out.set(tail, offset)
    this.chunks.length = 0
    this.bufferedBytes = 0
    return out
  }

  private deliverLine(line: string): void {
    const waiter = this.waiters.shift()
    if (waiter) waiter.resolve(line)
    else this.readyLines.push(line)
  }

  private failWaiters(error: Error): void {
    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(error)
    }
  }
}

/** 流式计算本地文件的 SHA-256 十六进制摘要。 */
export async function computeFileSha256(filePath: string, signal?: AbortSignal): Promise<string> {
  const handle = await open(filePath, fsConstants.O_RDONLY)
  try {
    const hasher = createHash('sha256')
    const buf = Buffer.allocUnsafe(HASH_READ_CHUNK_BYTES)
    let pos = 0
    for (;;) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error('Aborted')
      }
      const { bytesRead } = await handle.read(buf, 0, buf.length, pos)
      if (bytesRead <= 0) break
      hasher.update(buf.subarray(0, bytesRead))
      pos += bytesRead
    }
    return hasher.digest('hex')
  } finally {
    await handle.close().catch(() => {})
  }
}

/** Computes the lowercase hex SHA-256 digest of an in-memory byte buffer. */
export function computeBytesSha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export interface InboxSendProgress {
  transferId: string
  sentBytes: number
  totalBytes: number
  resumeOffset: number
}

export interface SendFileToInboxOptions {
  /** 可选自定义传输 ID（断点续传重试时传入同一 ID）；缺省自动生成 UUID。 */
  transferId?: string
  /** 可选指定发送给对端的文件名；缺省取 `path.basename(filePath)`。 */
  filename?: string
  /** 可选 MIME 类型提示。 */
  mimeType?: string
  /** 可选预计算 SHA-256（避免大文件续传重试时重复扫描磁盘）。 */
  sha256?: string
  /** 单次流式读盘块大小（字节），默认 64 KiB。 */
  chunkBytes?: number
  /** 进度回调（每发送一块以及起始续传偏移时通知）。 */
  onProgress?: (progress: InboxSendProgress) => void
  /** 可选取消信号。 */
  signal?: AbortSignal
  /** 透传给 `openDataStream` 的选项（如 `initWindow`、`timeoutMs`）。 */
  streamOptions?: OpenDataStreamOptions
}

export interface SendBytesToInboxOptions {
  /** Destination filename sent in the inbox offer. */
  filename: string
  /** Optional transfer ID (generated automatically if omitted). */
  transferId?: string
  /** Optional MIME type hint. */
  mimeType?: string
  /** Optional precomputed SHA-256 hex digest. */
  sha256?: string
  /** Streaming write chunk size in bytes; defaults to 64 KiB. */
  chunkBytes?: number
  /** Progress callback invoked on resume offset and after each chunk write. */
  onProgress?: (progress: InboxSendProgress) => void
  /** Optional cancellation signal. */
  signal?: AbortSignal
  /** Options forwarded to `openDataStream`. */
  streamOptions?: OpenDataStreamOptions
}

export interface InboxSendResult {
  transferId: string
  savedName: string
  bytesWritten: number
  sha256: string
  resumedFrom: number
}

async function streamSourceToInbox(
  openDataStream: InboxOpenDataStreamFn,
  hostId: string,
  params: {
    transferId: string
    filename: string
    sizeBytes: number
    sha256: string
    mimeType?: string
    onProgress?: (progress: InboxSendProgress) => void
    signal?: AbortSignal
    streamOptions?: OpenDataStreamOptions
    writeFrom: (
      stream: MuxStream,
      resumeOffset: number,
      onSent: (sentBytes: number) => void,
    ) => Promise<void>
  },
): Promise<InboxSendResult> {
  const { signal, transferId, filename, sizeBytes, sha256 } = params
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Aborted')
  }

  const offer: InboxOffer = {
    transferId,
    filename,
    sizeBytes,
    sha256,
    ...(params.mimeType !== undefined ? { mimeType: params.mimeType } : {}),
  }

  const stream = await openDataStream(
    hostId,
    { kind: 'core', service: 'inbox' },
    offer as unknown as Record<string, unknown>,
    {
      ...params.streamOptions,
      ...(signal ? { signal } : {}),
    },
  )

  const reader = new MuxLineReader(stream)

  try {
    // 1. Wait for the host's OfferReply control frame.
    const offerLine = await reader.readLine(signal)
    let rawOfferReply: unknown
    try {
      rawOfferReply = JSON.parse(offerLine)
    } catch {
      throw new InboxTransferError('io_error', 'Host returned invalid JSON for inbox offer reply')
    }
    const offerReply = parseInboxOfferReply(rawOfferReply)
    if (!offerReply) {
      throw new InboxTransferError('io_error', 'Host returned malformed inbox offer reply')
    }
    if (!offerReply.ok) {
      throw new InboxTransferError(offerReply.error, offerReply.message)
    }

    const resumeOffset = offerReply.resumeOffset
    if (resumeOffset > sizeBytes) {
      throw new InboxTransferError(
        'size_overflow',
        `Host resumeOffset (${resumeOffset}) exceeded local file size (${sizeBytes})`,
      )
    }

    params.onProgress?.({
      transferId,
      sentBytes: resumeOffset,
      totalBytes: sizeBytes,
      resumeOffset,
    })

    // 2. Stream remaining payload bytes starting at resumeOffset.
    if (resumeOffset < sizeBytes) {
      await params.writeFrom(stream, resumeOffset, (sentBytes) => {
        params.onProgress?.({ transferId, sentBytes, totalBytes: sizeBytes, resumeOffset })
      })
    }

    // 3. Half-close the outbound stream so the host verifies SHA-256 and finalizes the file.
    await stream.end()

    // 4. Read the host's final CompleteReply frame.
    const completeLine = await reader.readLine(signal)
    let rawCompleteReply: unknown
    try {
      rawCompleteReply = JSON.parse(completeLine)
    } catch {
      throw new InboxTransferError('io_error', 'Host returned invalid JSON for inbox completion')
    }
    const completeReply = parseInboxCompleteReply(rawCompleteReply)
    if (!completeReply) {
      throw new InboxTransferError('io_error', 'Host returned malformed inbox completion reply')
    }
    if (!completeReply.done) {
      throw new InboxTransferError(completeReply.error, completeReply.message)
    }

    return {
      transferId,
      savedName: completeReply.savedName,
      bytesWritten: completeReply.bytesWritten,
      sha256: completeReply.sha256,
      resumedFrom: resumeOffset,
    }
  } catch (error) {
    if (!stream.closed) {
      await stream.cancel().catch(() => {})
    }
    throw error
  }
}

/**
 * Streams an in-memory bounded byte buffer directly to a paired host's `core:inbox` without
 * accessing any local filesystem path.
 */
export async function sendBytesToInbox(
  openDataStream: InboxOpenDataStreamFn,
  hostId: string,
  bytes: Uint8Array,
  options: SendBytesToInboxOptions,
): Promise<InboxSendResult> {
  const signal = options.signal
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Aborted')
  }
  if (!(bytes instanceof Uint8Array)) {
    throw new InboxTransferError('invalid_offer', 'Source payload must be a Uint8Array')
  }

  const sizeBytes = bytes.byteLength
  const transferId = options.transferId ?? randomUUID()
  const filename = options.filename
  const sha256 = options.sha256 ?? computeBytesSha256(bytes)
  const chunkBytes = Math.max(4096, options.chunkBytes ?? SEND_CHUNK_BYTES)

  return streamSourceToInbox(openDataStream, hostId, {
    transferId,
    filename,
    sizeBytes,
    sha256,
    ...(options.mimeType !== undefined ? { mimeType: options.mimeType } : {}),
    ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    ...(signal ? { signal } : {}),
    ...(options.streamOptions ? { streamOptions: options.streamOptions } : {}),
    writeFrom: async (stream, resumeOffset, onSent) => {
      let sentBytes = resumeOffset
      while (sentBytes < sizeBytes) {
        if (signal?.aborted) {
          throw signal.reason instanceof Error ? signal.reason : new Error('Aborted')
        }
        const nextEnd = Math.min(sizeBytes, sentBytes + chunkBytes)
        const chunkCopy = Uint8Array.from(bytes.subarray(sentBytes, nextEnd))
        await stream.write(chunkCopy, signal ? { signal } : undefined)
        sentBytes = nextEnd
        onSent(sentBytes)
      }
    },
  })
}

/**
 * 客户端流式文件投递助手：
 * 1. 预计算本地文件 SHA-256（支持外部传入缓存摘要）；
 * 2. 打开目标主机的 `core:inbox` 数据面逻辑流并提交 offer；
 * 3. 解析主机返回的 `{ ok, resumeOffset }`，从 `resumeOffset` 偏移直接流式读盘发送；
 * 4. 等待主机完成全文件 SHA-256 校验与无冲突原子落盘并返回最终保存结果。
 */
export async function sendFileToInbox(
  openDataStream: InboxOpenDataStreamFn,
  hostId: string,
  filePath: string,
  options: SendFileToInboxOptions = {},
): Promise<InboxSendResult> {
  const signal = options.signal
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Aborted')
  }

  const fileStat = await stat(filePath)
  if (!fileStat.isFile()) {
    throw new InboxTransferError('invalid_offer', `Source path is not a regular file: ${filePath}`)
  }

  const sizeBytes = fileStat.size
  const transferId = options.transferId ?? randomUUID()
  const rawFilename = options.filename ?? path.basename(filePath)
  // 若调用方显式指定了 filename（如安全测试构造畸形名），原样发送让主机验证；默认使用 basename
  const filename =
    options.filename !== undefined
      ? rawFilename
      : (sanitizeInboxFilename(rawFilename) ?? rawFilename)
  const sha256 = options.sha256 ?? (await computeFileSha256(filePath, signal))
  const chunkBytes = Math.max(4096, options.chunkBytes ?? SEND_CHUNK_BYTES)

  return streamSourceToInbox(openDataStream, hostId, {
    transferId,
    filename,
    sizeBytes,
    sha256,
    ...(options.mimeType !== undefined ? { mimeType: options.mimeType } : {}),
    ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    ...(signal ? { signal } : {}),
    ...(options.streamOptions ? { streamOptions: options.streamOptions } : {}),
    writeFrom: async (stream, resumeOffset, onSent) => {
      let fileHandle: FileHandle | null = null
      try {
        fileHandle = await open(filePath, fsConstants.O_RDONLY)
        const buf = Buffer.allocUnsafe(Math.min(chunkBytes, sizeBytes - resumeOffset))
        let sentBytes = resumeOffset
        while (sentBytes < sizeBytes) {
          if (signal?.aborted) {
            throw signal.reason instanceof Error ? signal.reason : new Error('Aborted')
          }
          const toRead = Math.min(buf.length, sizeBytes - sentBytes)
          const { bytesRead } = await fileHandle.read(buf, 0, toRead, sentBytes)
          if (bytesRead <= 0) {
            throw new InboxTransferError(
              'size_mismatch',
              'Source file changed size during transfer',
            )
          }
          // Pass an independent copy so the next read never overwrites bytes queued for encryption.
          const chunkCopy = Uint8Array.from(buf.subarray(0, bytesRead))
          await stream.write(chunkCopy, signal ? { signal } : undefined)
          sentBytes += bytesRead
          onSent(sentBytes)
        }
      } finally {
        await fileHandle?.close().catch(() => {})
      }
    },
  })
}
