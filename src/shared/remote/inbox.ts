// 主机内置流式文件收件箱（core:inbox）的共享协议契约、文件名安全清洗与控制帧校验器。
// 独立于聊天附件上传限额，支持多 GB 大文件直接流式落盘与断点续传；不依赖任何 Node.js 专属 API。

import { wholeJson } from '../whole-text'

/** `transferId` 合法格式：字母数字开头，仅允许安全标识符字符且禁止 `..`。 */
export const INBOX_TRANSFER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/

/** 64 位十六进制 SHA-256 摘要格式。 */
export const INBOX_SHA256_RE = /^[0-9a-fA-F]{64}$/

/**
 * How long a sender waits for a transfer, the receiving user's answer included. The receiver lets
 * an unanswered request go after the same time, since nobody waits for the file any more.
 */
export const INBOX_SEND_TIMEOUT_MS = 120_000

/** 单个文件名允许的最大 UTF-8 字节数与字符数上限。 */
export const INBOX_MAX_FILENAME_BYTES = 255

/** 可选 MIME 类型字符串最大长度。 */
export const INBOX_MAX_MIME_CHARS = 128

/** 流上单条 JSON 控制帧（NDJSON）的最大字节数上限（16 KiB）。 */
export const INBOX_MAX_CONTROL_FRAME_BYTES = 16 * 1024

/** 收件箱临时断点文件与元数据 sidecar 前后缀约定。 */
export const INBOX_PART_PREFIX = '.kettu-drop-'
export const INBOX_PART_SUFFIX = '.part'
export const INBOX_META_SUFFIX = '.part.json'

/** Windows 系统保留设备名（无论是否带扩展名均禁止作为落盘文件名）。 */
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i

/** 双向文字覆盖控制字符（防止利用 RLO 欺骗文件扩展名）。 */
const BIDI_CONTROL_RE = /[\u202a-\u202e\u2066-\u2069\u200e\u200f]/

/** MIME 类型基础格式校验（无控制字符与换行）。 */
const MIME_TYPE_RE =
  /^[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]{0,63}\/[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]{0,63}$/

const textEncoder = new TextEncoder()

/** 发送端打开 `core:inbox` 流时在 `lane.open.meta` 中提交的文件投递要约。 */
export interface InboxOffer {
  transferId: string
  filename: string
  sizeBytes: number
  sha256: string
  mimeType?: string
}

/** An offer that waits for the user of the receiving computer to take or decline it. */
export interface InboxAsk {
  askId: string
  filename: string
  sizeBytes: number
  deviceName: string
}

/** 握手阶段主机可能返回的结构化拒收错误码。 */
export type InboxOfferErrorCode =
  'invalid_offer' | 'invalid_filename' | 'disk_full' | 'declined' | 'busy' | 'io_error'

/** 接收与落盘完成阶段主机可能返回的结构化错误码。 */
export type InboxCompleteErrorCode =
  'size_overflow' | 'size_mismatch' | 'hash_mismatch' | 'disk_full' | 'io_error'

export type InboxErrorCode = InboxOfferErrorCode | InboxCompleteErrorCode

/** 主机校验 offer 与续传状态后发回的首条 JSON 控制帧。 */
export type InboxOfferReply =
  { ok: true; resumeOffset: number } | { ok: false; error: InboxOfferErrorCode; message?: string }

/** 主机写完并完成全文件 SHA-256 校验与原子无覆盖落盘后发回的终帧。 */
export type InboxCompleteReply =
  | { done: true; savedName: string; bytesWritten: number; sha256: string }
  | { done: false; error: InboxCompleteErrorCode; message?: string }

/** 主机收件箱最近完成落盘并校验通过的文件摘要。 */
export interface InboxRecentItem {
  transferId: string
  filename: string
  savedPath: string
  sizeBytes: number
  deviceId: string
  deviceName: string
  receivedAt: number
  sha256Verified: boolean
}

/** 主机侧流式文件收件箱实时状态快照（供设置页展示目录、余量与最近接收记录）。 */
export interface HostInboxStatus {
  resolvedDir: string
  defaultDir: string
  isCustomDir: boolean
  freeBytes: number | null
  requireConfirm: boolean
  /**
   * Whether this host can ask its user about an offer; false under the daemon, which declines every
   * offer while `requireConfirm` is on. Absent from older hosts.
   */
  canAsk?: boolean
  minFreeBytes: number
  activeTransfers: number
  recent: InboxRecentItem[]
}

export type ParsedInboxOffer =
  | { ok: true; offer: InboxOffer }
  | { ok: false; error: 'invalid_offer' | 'invalid_filename'; message: string }

const OFFER_ERROR_CODES: ReadonlySet<string> = new Set<InboxOfferErrorCode>([
  'invalid_offer',
  'invalid_filename',
  'disk_full',
  'declined',
  'busy',
  'io_error',
])

const COMPLETE_ERROR_CODES: ReadonlySet<string> = new Set<InboxCompleteErrorCode>([
  'size_overflow',
  'size_mismatch',
  'hash_mismatch',
  'disk_full',
  'io_error',
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasControlChars(text: string): boolean {
  for (const ch of text) {
    const code = ch.charCodeAt(0)
    if (code < 0x20 || code === 0x7f) return true
  }
  return BIDI_CONTROL_RE.test(text)
}

/** 校验 `transferId` 是否合法（禁止路径穿越片段与分隔符）。 */
export function isValidInboxTransferId(value: unknown): value is string {
  return typeof value === 'string' && INBOX_TRANSFER_ID_RE.test(value) && !value.includes('..')
}

/**
 * 严格清洗并校验收件箱文件名：
 * - 拒绝路径穿越（`..`、`.`）、目录分隔符（`/`、`\`）、驱动器前缀、控制字符与 RLO 伪装；
 * - 拒绝 Windows 保留设备名、尾部空格或点、收件箱内部 `.kettu-drop-` 临时前缀及超长文件名。
 */
export function sanitizeInboxFilename(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  if (raw.length === 0 || hasControlChars(raw)) return null
  // 显式拦截任何路径分隔符或驱动器盘符，防止路径遍历与绝对路径注入
  if (raw.includes('/') || raw.includes('\\') || /^[a-zA-Z]:/.test(raw)) return null
  // 再次剥离任何潜在目录成分（纵深防御）并剔除首尾不可见空白
  const candidate = raw.trim()
  if (candidate.length === 0 || candidate !== raw) return null
  if (candidate === '.' || candidate === '..') return null
  // 禁止 Windows 静默吞掉的尾部点号、冒号（ADS 备用数据流）或非法文件名字符
  if (candidate.endsWith('.') || /[<>:"|?*]/.test(candidate)) return null
  if (WINDOWS_RESERVED_NAME_RE.test(candidate)) return null
  // 禁止伪装成收件箱内部断点临时文件
  if (candidate.startsWith(INBOX_PART_PREFIX)) return null
  if (textEncoder.encode(candidate).length > INBOX_MAX_FILENAME_BYTES) return null
  return candidate
}

/** 解析并严格校验 `core:inbox` 的 `lane.open.meta` 投递要约。 */
export function parseInboxOffer(meta: unknown): ParsedInboxOffer {
  if (!isPlainObject(meta)) {
    return { ok: false, error: 'invalid_offer', message: 'Inbox offer metadata must be an object' }
  }
  const { transferId, filename, sizeBytes, sha256, mimeType } = meta
  if (!isValidInboxTransferId(transferId)) {
    return {
      ok: false,
      error: 'invalid_offer',
      message: 'Inbox offer has an invalid transferId',
    }
  }
  const safeFilename = sanitizeInboxFilename(filename)
  if (!safeFilename) {
    return {
      ok: false,
      error: 'invalid_filename',
      message: 'Inbox offer filename is invalid or unsafe',
    }
  }
  if (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
    return {
      ok: false,
      error: 'invalid_offer',
      message: 'Inbox offer sizeBytes must be a non-negative safe integer',
    }
  }
  if (typeof sha256 !== 'string' || !INBOX_SHA256_RE.test(sha256)) {
    return {
      ok: false,
      error: 'invalid_offer',
      message: 'Inbox offer sha256 must be a 64-character hex digest',
    }
  }
  let normalizedMime: string | undefined
  if (mimeType !== undefined) {
    if (
      typeof mimeType !== 'string' ||
      mimeType.length > INBOX_MAX_MIME_CHARS ||
      !MIME_TYPE_RE.test(mimeType)
    ) {
      return {
        ok: false,
        error: 'invalid_offer',
        message: 'Inbox offer mimeType is invalid',
      }
    }
    normalizedMime = mimeType
  }
  return {
    ok: true,
    offer: {
      transferId,
      filename: safeFilename,
      sizeBytes,
      sha256: sha256.toLowerCase(),
      ...(normalizedMime !== undefined ? { mimeType: normalizedMime } : {}),
    },
  }
}

/**
 * 生成无冲突递增文件名：`foo.ext` -> `foo (1).ext`、`foo (2).ext`，
 * 同时保证追加编号后总 UTF-8 字节数不超过 255 字节且绝不破坏扩展名。
 */
export function formatCollisionFilename(safeName: string, index: number): string {
  if (index <= 0) return safeName
  const suffix = ` (${index})`
  const lastDot = safeName.lastIndexOf('.')
  const hasExt = lastDot > 0 && lastDot < safeName.length - 1
  const stem = hasExt ? safeName.slice(0, lastDot) : safeName
  const ext = hasExt ? safeName.slice(lastDot) : ''
  const full = `${stem}${suffix}${ext}`
  if (textEncoder.encode(full).length <= INBOX_MAX_FILENAME_BYTES) return full

  const reserve = textEncoder.encode(`${suffix}${ext}`).length
  const maxStemBytes = Math.max(1, INBOX_MAX_FILENAME_BYTES - reserve)
  let truncated = ''
  let used = 0
  for (const ch of stem) {
    const len = textEncoder.encode(ch).length
    if (used + len > maxStemBytes) break
    truncated += ch
    used += len
  }
  return `${truncated || 'file'}${suffix}${ext}`
}

/** 将一条收件箱控制帧编码为以换行符 `\n` 结尾的 UTF-8 字节序列（NDJSON）。 */
export function encodeInboxControlFrame(
  frame: InboxOfferReply | InboxCompleteReply,
): Uint8Array<ArrayBuffer> {
  return textEncoder.encode(`${wholeJson(JSON.stringify(frame))}\n`)
}

/** 校验来自主机的握手控制帧 `InboxOfferReply`。 */
export function parseInboxOfferReply(value: unknown): InboxOfferReply | null {
  if (!isPlainObject(value) || typeof value.ok !== 'boolean') return null
  if (value.ok) {
    if (
      typeof value.resumeOffset !== 'number' ||
      !Number.isSafeInteger(value.resumeOffset) ||
      value.resumeOffset < 0
    ) {
      return null
    }
    return { ok: true, resumeOffset: value.resumeOffset }
  }
  if (typeof value.error !== 'string' || !OFFER_ERROR_CODES.has(value.error)) return null
  const message =
    typeof value.message === 'string' && value.message.length <= 1024 ? value.message : undefined
  return {
    ok: false,
    error: value.error as InboxOfferErrorCode,
    ...(message !== undefined ? { message } : {}),
  }
}

/** 校验来自主机的完成控制帧 `InboxCompleteReply`。 */
export function parseInboxCompleteReply(value: unknown): InboxCompleteReply | null {
  if (!isPlainObject(value) || typeof value.done !== 'boolean') return null
  if (value.done) {
    if (
      typeof value.savedName !== 'string' ||
      value.savedName.length === 0 ||
      typeof value.bytesWritten !== 'number' ||
      !Number.isSafeInteger(value.bytesWritten) ||
      value.bytesWritten < 0 ||
      typeof value.sha256 !== 'string' ||
      !INBOX_SHA256_RE.test(value.sha256)
    ) {
      return null
    }
    return {
      done: true,
      savedName: value.savedName,
      bytesWritten: value.bytesWritten,
      sha256: value.sha256.toLowerCase(),
    }
  }
  if (typeof value.error !== 'string' || !COMPLETE_ERROR_CODES.has(value.error)) return null
  const message =
    typeof value.message === 'string' && value.message.length <= 1024 ? value.message : undefined
  return {
    done: false,
    error: value.error as InboxCompleteErrorCode,
    ...(message !== undefined ? { message } : {}),
  }
}
