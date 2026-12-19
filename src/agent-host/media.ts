// Grants for the media files a thread names or the Files pane opens, which main then serves on
// the media scheme, and the same files found for a device's remote host to stream.

import { addLogSecret } from '@shared/log/process-log'
import { createHash, randomBytes } from 'node:crypto'
import type { Stats } from 'node:fs'
import { open, realpath, stat, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DOCX_TYPE,
  MEDIA_DOCUMENT_NAME,
  mediaKindOfName,
  mediaUrl,
  type MediaAudioType,
  type MediaAuthorization,
  type MediaDocumentType,
  type MediaFile,
  type MediaGrant,
  type MediaGrantRecord,
  type MediaImageType,
  type MediaOpenResult,
  type MediaVideoType,
  XLS_TYPE,
  XLSX_TYPE,
  PPTX_TYPE,
} from '@shared/media'
import type { Platform } from '@shared/platform'
import { readBytes } from './files'
import { isAbsolutePath, pathKey } from './paths'

/** Enough for any signature, and for a JPEG's frame header behind its metadata. */
const HEAD_BYTES = 64 * 1024
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567'

export interface MediaServiceDeps {
  platform: Platform
  homeDir: string
  /** Whether an agent or user entry of the session's thread holds this text. */
  names(sessionId: string, text: string): Promise<boolean>
  /** Hands main a grant to serve. */
  grant(record: MediaGrantRecord): void
  /** For tests. */
  random?: (size: number) => Buffer
  /** Maximum concurrent `open`/`authorize` filesystem and mention checks. */
  maxConcurrent?: number
}

/** 128 random bits in base32, lowercase, so the token survives as a URL's host. */
export function mediaToken(bytes: Buffer): string {
  let out = ''
  let bits = 0
  let value = 0
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31]
  return out
}

/** A picture's format by its signature, not its name; null when it is none of these. */
export function imageType(bytes: Buffer): Exclude<MediaImageType, 'image/svg+xml'> | null {
  const ascii = (start: number, end: number) => bytes.toString('latin1', start, end)
  if (bytes[0] === 0x89 && ascii(1, 8) === 'PNG\r\n\x1a\n') return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return 'image/gif'
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp'
  if (ascii(4, 8) === 'ftyp' && ['avif', 'avis'].includes(ascii(8, 12))) return 'image/avif'
  if (ascii(0, 2) === 'BM') return 'image/bmp'
  if (ascii(0, 4) === '\0\0\x01\0') return 'image/x-icon'
  return null
}

// After an optional BOM, XML declaration, comments and doctype, the first element is `<svg`.
const SVG_START =
  /^\uFEFF?\s*(?:<\?xml[^>]*\?>\s*)?(?:(?:<!--[\s\S]*?-->|<!DOCTYPE[^>[]*(?:\[[\s\S]*?\])?\s*>)\s*)*<svg[\s/>]/i

export function isSvg(head: Buffer): boolean {
  return SVG_START.test(head.toString('utf8', 0, Math.min(head.length, 4096)))
}

export interface PixelSize {
  width: number
  height: number
}

function size(width: number, height: number): PixelSize | null {
  return width > 0 && height > 0 ? { width, height } : null
}

function webpSize(b: Buffer): PixelSize | null {
  if (b.length < 30) return null
  const chunk = b.toString('latin1', 12, 16)
  if (chunk === 'VP8 ') return size(b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff)
  if (chunk === 'VP8L' && b[20] === 0x2f) {
    const bits = b.readUInt32LE(21)
    return size((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1)
  }
  if (chunk === 'VP8X') return size(b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1)
  return null
}

/** The Exif orientation in an APP1 segment's body, 1 when it has none. */
function exifOrientation(b: Buffer, start: number, end: number): number {
  if (b.toString('latin1', start, start + 6) !== 'Exif\0\0') return 1
  const tiff = start + 6
  const little = b.toString('latin1', tiff, tiff + 2) === 'II'
  const u16 = (at: number) => (little ? b.readUInt16LE(at) : b.readUInt16BE(at))
  const u32 = (at: number) => (little ? b.readUInt32LE(at) : b.readUInt32BE(at))
  if (tiff + 8 > end) return 1
  const ifd = tiff + u32(tiff + 4)
  if (ifd + 2 > end) return 1
  const count = u16(ifd)
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12
    if (entry + 12 > end) return 1
    if (u16(entry) === 0x0112) return u16(entry + 8)
  }
  return 1
}

function jpegSize(b: Buffer): PixelSize | null {
  let orientation = 1
  let at = 2
  while (at + 4 <= b.length) {
    if (b[at] !== 0xff) return null
    const marker = b[at + 1]!
    if (marker === 0xff) {
      at += 1
      continue
    }
    // End of image or start of scan: past the headers with no frame among them.
    if (marker === 0xd9 || marker === 0xda) return null
    // Markers without a length: the restart markers, start of image and TEM.
    if ((marker >= 0xd0 && marker <= 0xd8) || marker === 0x01) {
      at += 2
      continue
    }
    const length = b.readUInt16BE(at + 2)
    if (marker === 0xe1)
      orientation = exifOrientation(b, at + 4, Math.min(b.length, at + 2 + length))
    const frame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)
    if (frame) {
      if (at + 9 > b.length) return null
      const height = b.readUInt16BE(at + 5)
      const width = b.readUInt16BE(at + 7)
      // Orientations 5 to 8 turn the picture a quarter, and Chromium draws it turned.
      return orientation >= 5 && orientation <= 8 ? size(height, width) : size(width, height)
    }
    at += 2 + length
  }
  return null
}

/** The picture's size as its header gives it, or null when the header does not hold it here. */
export function pixelSize(mimeType: MediaImageType, b: Buffer): PixelSize | null {
  switch (mimeType) {
    case 'image/png':
      return b.length >= 24 ? size(b.readUInt32BE(16), b.readUInt32BE(20)) : null
    case 'image/gif':
      return b.length >= 10 ? size(b.readUInt16LE(6), b.readUInt16LE(8)) : null
    case 'image/bmp':
      return b.length >= 26 ? size(Math.abs(b.readInt32LE(18)), Math.abs(b.readInt32LE(22))) : null
    case 'image/webp':
      return webpSize(b)
    case 'image/jpeg':
      return jpegSize(b)
    default:
      return null
  }
}

export type AvType =
  { kind: 'audio'; mimeType: MediaAudioType } | { kind: 'video'; mimeType: MediaVideoType }

const audio = (mimeType: MediaAudioType): AvType => ({ kind: 'audio', mimeType })
const video = (mimeType: MediaVideoType): AvType => ({ kind: 'video', mimeType })

// ISO base media brands that hold pictures, not sound or video.
const IMAGE_BRANDS = new Set(['avif', 'avis', 'heic', 'heix', 'hevc', 'mif1', 'msf1'])

/** An EBML element's size or ID, a variable-length integer; null when cut or too long. */
function vint(b: Buffer, at: number): { value: number; length: number } | null {
  const first = b[at]
  if (first === undefined || first === 0) return null
  const length = Math.clz32(first) - 23
  if (length > 8 || at + length > b.length) return null
  let value = first & (0xff >> length)
  for (let i = 1; i < length; i++) value = value * 256 + b[at + i]!
  return { value, length }
}

/** The DocType of an EBML header, `webm` or `matroska`, read from its first element. */
function ebmlDocType(b: Buffer): string | null {
  const header = vint(b, 4)
  if (!header) return null
  const end = Math.min(b.length, 4 + header.length + header.value)
  let at = 4 + header.length
  while (at + 2 < end) {
    const id = b.readUInt16BE(at)
    const size = vint(b, at + 2)
    if (!size) return null
    const start = at + 2 + size.length
    if (id === 0x4282) return b.toString('latin1', start, Math.min(end, start + size.value))
    at = start + size.value
  }
  return null
}

/**
 * Audio or video by the container's first bytes, never the name. The name settles only what the
 * bytes leave open: an MP4 or WebM container holds either, and an ID3 tag fronts MP3 or AAC.
 */
export function avType(b: Buffer, name: string): AvType | null {
  const ascii = (start: number, end: number) => b.toString('latin1', start, end)
  const named = mediaKindOfName(name)
  if (ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12)
    if (IMAGE_BRANDS.has(brand)) return null
    if (brand === 'qt  ') return video('video/quicktime')
    if (/^M4[ABP] $/.test(brand) || named === 'audio') return audio('audio/mp4')
    return video('video/mp4')
  }
  if (b.length >= 4 && b.readUInt32BE(0) === 0x1a45dfa3) {
    const docType = ebmlDocType(b)
    if (docType === 'webm') return named === 'audio' ? audio('audio/webm') : video('video/webm')
    return docType === 'matroska' ? video('video/x-matroska') : null
  }
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return audio('audio/wav')
  if (ascii(0, 4) === 'OggS') return audio('audio/ogg')
  if (ascii(0, 4) === 'fLaC') return audio('audio/flac')
  if (ascii(0, 3) === 'ID3') return audio(/\.aac$/i.test(name) ? 'audio/aac' : 'audio/mpeg')
  if (b.length >= 3 && b[0] === 0xff) {
    // ADTS: sync, MPEG version, layer 0.
    if ((b[1]! & 0xf6) === 0xf0) return audio('audio/aac')
    // An MPEG audio frame: sync, a version and a layer that are not reserved, a valid bitrate.
    const frame =
      (b[1]! & 0xe0) === 0xe0 &&
      ((b[1]! >> 3) & 3) !== 1 &&
      ((b[1]! >> 1) & 3) !== 0 &&
      b[2]! >> 4 !== 15
    if (frame) return audio('audio/mpeg')
  }
  return null
}

/** A PDF reader looks for `%PDF-` within the first kilobyte, so a header may precede it. */
const PDF_SIGNATURE_BYTES = 1024

const ZIP_LOCAL_HEADER = Buffer.from('PK\x03\x04', 'latin1')
const ZIP_END_RECORD = Buffer.from('PK\x05\x06', 'latin1')
const ZIP_DIRECTORY_ENTRY = Buffer.from('PK\x01\x02', 'latin1')
/** Password-protected and legacy Office files are OLE2 containers, not archives. */
const OLE2_SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
/** The end record is 22 bytes and is followed by a comment of at most 65535. */
const ZIP_END_SEARCH_BYTES = 22 + 0xffff
/** The most of a central directory read; an Office file lists far fewer entries than this holds. */
const ZIP_DIRECTORY_MAX_BYTES = 1024 * 1024

/** The entry that makes an archive a Word, Excel or PowerPoint file, for the names nominating it. */
const OFFICE_ENTRY = {
  docx: { name: /\.docx$/i, mimeType: DOCX_TYPE, entry: 'word/document.xml' },
  xlsx: { name: /\.xlsx$/i, mimeType: XLSX_TYPE, entry: 'xl/workbook.xml' },
  pptx: { name: /\.pptx$/i, mimeType: PPTX_TYPE, entry: 'ppt/presentation.xml' },
} as const

/** The names of the entries in the archive at `file`, by its central directory; null if unreadable. */
async function zipEntryNames(file: string, size: number): Promise<Set<string> | null> {
  const handle = await open(file, 'r')
  try {
    const tailLength = Math.min(size, ZIP_END_SEARCH_BYTES)
    const tail = await readAt(handle, size - tailLength, tailLength)
    // The end record is the last one whose comment length reaches exactly the end of the file.
    let end = tail.lastIndexOf(ZIP_END_RECORD)
    while (
      end >= 0 &&
      (end + 22 > tail.length || end + 22 + tail.readUInt16LE(end + 20) !== tail.length)
    ) {
      end = end === 0 ? -1 : tail.lastIndexOf(ZIP_END_RECORD, end - 1)
    }
    if (end < 0) return null
    const count = tail.readUInt16LE(end + 10)
    const length = tail.readUInt32LE(end + 12)
    const offset = tail.readUInt32LE(end + 16)
    // ZIP64 marks these with all ones; an Office file this small never needs it.
    if (count === 0xffff || length === 0xffffffff || offset === 0xffffffff) return null
    if (length > ZIP_DIRECTORY_MAX_BYTES || offset + length > size) return null
    const directory = await readAt(handle, offset, length)
    const names = new Set<string>()
    for (let entry = 0, at = 0; entry < count; entry++) {
      if (
        at + 46 > directory.length ||
        !directory.subarray(at, at + 4).equals(ZIP_DIRECTORY_ENTRY)
      ) {
        return null
      }
      const nameLength = directory.readUInt16LE(at + 28)
      const next =
        at + 46 + nameLength + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32)
      if (next > directory.length) return null
      names.add(directory.toString('utf8', at + 46, at + 46 + nameLength))
      at = next
    }
    return names
  } finally {
    await handle.close()
  }
}

/**
 * A document's format by its first bytes and its name; null when it is none the pane shows. A
 * Word or Excel archive is confirmed by its central directory, which lists the entry that makes
 * it one, so a `.docx` that is some other archive is refused.
 */
export async function documentType(
  file: string,
  size: number,
  head: Buffer,
  name: string,
): Promise<{ kind: 'document'; mimeType: MediaDocumentType } | null> {
  if (/\.pdf$/i.test(name)) {
    return head.subarray(0, PDF_SIGNATURE_BYTES).includes('%PDF-', 0, 'latin1')
      ? { kind: 'document', mimeType: 'application/pdf' }
      : null
  }
  const ole2 = head.subarray(0, OLE2_SIGNATURE.length).equals(OLE2_SIGNATURE)
  if (/\.xls$/i.test(name)) {
    return ole2 ? { kind: 'document', mimeType: XLS_TYPE } : null
  }
  for (const office of Object.values(OFFICE_ENTRY)) {
    if (!office.name.test(name)) continue
    if (ole2) return { kind: 'document', mimeType: office.mimeType }
    if (!head.subarray(0, ZIP_LOCAL_HEADER.length).equals(ZIP_LOCAL_HEADER)) return null
    const names = await zipEntryNames(file, size)
    return names?.has(office.entry) ? { kind: 'document', mimeType: office.mimeType } : null
  }
  return null
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** 后端会话提及正缓存容量上限：按会话 LRU 淘汰，避免同会话重复 `media.open` 反复穿透 SQLite `mentions()`。 */
const NAMED_CACHE_MAX_SESSIONS = 64
const NAMED_CACHE_MAX_PER_SESSION = 256
/** Caps concurrent `media.open`/`media.authorize` work so bursts do not saturate libuv or SQLite. */
export const DEFAULT_MAX_CONCURRENT_MEDIA = 4

export class MediaService {
  private readonly paths: path.PlatformPath
  private readonly maxConcurrent: number
  /** 仅缓存已确认被会话提及的 `(sessionId -> Set<text>)`，在会话历史裁剪/删除时通过 `forgetSession` 清除。 */
  private readonly namedCache = new Map<string, Set<string>>()
  /** Monotonic per-session epoch bumped on `forgetSession` so stale in-flight lookups never repopulate `namedCache`. */
  private readonly sessionEpochs = new Map<string, number>()
  /** 并发同 `(sessionId, text)` 查询单飞去重，避免单秒突发多图打开重复扫描同一路径或目录。 */
  private readonly inFlightNamed = new Map<string, Promise<boolean>>()
  /** Single-flight deduplication for identical concurrent `open(root, written, sessionId)` calls. */
  private readonly inFlightOpen = new Map<string, Promise<MediaOpenResult>>()
  private activeOps = 0
  private readonly waitQueue: (() => void)[] = []

  constructor(private readonly deps: MediaServiceDeps) {
    this.paths = deps.platform === 'win32' ? path.win32 : path.posix
    const configured = deps.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_MEDIA
    this.maxConcurrent = Number.isFinite(configured)
      ? Math.max(1, Math.floor(configured))
      : DEFAULT_MAX_CONCURRENT_MEDIA
  }

  /** 会话被删除、截断或重写时清理其已缓存的媒体路径提及授权记录。 */
  forgetSession(sessionId: string): void {
    this.sessionEpochs.set(sessionId, (this.sessionEpochs.get(sessionId) ?? 0) + 1)
    this.namedCache.delete(sessionId)
    const prefix = `${sessionId}\0`
    for (const key of this.inFlightNamed.keys()) {
      if (key.startsWith(prefix)) this.inFlightNamed.delete(key)
    }
    for (const key of this.inFlightOpen.keys()) {
      if (key.startsWith(prefix)) this.inFlightOpen.delete(key)
    }
  }

  private async withSlot<T>(run: () => Promise<T>): Promise<T> {
    if (this.activeOps < this.maxConcurrent) {
      this.activeOps++
    } else {
      await new Promise<void>((resolve) => {
        this.waitQueue.push(resolve)
      })
    }
    try {
      return await run()
    } finally {
      const next = this.waitQueue.shift()
      if (next) {
        next()
      } else {
        this.activeOps--
      }
    }
  }

  /**
   * A grant for the media file `written` names, as a thread writes it. `root` is the session's
   * canonical folder; a file outside it needs `sessionId`'s thread to name it, and is not
   * looked at until it does.
   */
  open(root: string, written: string, sessionId: string): Promise<MediaOpenResult> {
    const flightKey = `${sessionId}\0${root}\0${written}`
    const existing = this.inFlightOpen.get(flightKey)
    if (existing) return existing
    const pending = this.withSlot(async (): Promise<MediaOpenResult> => {
      const found = await this.find(root, written, sessionId)
      if (found.kind !== 'found') return found
      const grant = await this.grantFile(found.real, found.info, sessionId)
      return grant ? { kind: 'granted', grant } : { kind: 'not_media' }
    }).finally(() => {
      if (this.inFlightOpen.get(flightKey) === pending) {
        this.inFlightOpen.delete(flightKey)
      }
    })
    this.inFlightOpen.set(flightKey, pending)
    return pending
  }

  /**
   * The file `open` would grant, checked the same way, with its real path for a device's remote
   * host to stream; main is granted nothing. Without a session only a file inside `root` is.
   */
  authorize(root: string, written: string, sessionId: string | null): Promise<MediaAuthorization> {
    return this.withSlot(async () => {
      const found = await this.find(root, written, sessionId)
      if (found.kind !== 'found') return found
      // Without a session the read is the Files pane's, which alone shows documents.
      const file = await this.describe(found.real, found.info, sessionId === null)
      return file ? { kind: 'granted', file: { path: found.real, ...file } } : { kind: 'not_media' }
    })
  }

  /**
   * A grant for the regular file at `real`, a real path the caller has allowed, when its name
   * nominates it as media and its first bytes say which kind; null when it is no media. The
   * Files pane's grants have no session, and only they may be for `documents`.
   */
  async grantFile(
    real: string,
    info: Stats,
    sessionId: string | null,
    documents = false,
  ): Promise<MediaGrant | null> {
    const file = await this.describe(real, info, documents)
    if (!file) return null
    const { name, ...grant } = file
    const token = mediaToken((this.deps.random ?? randomBytes)(16))
    addLogSecret(token)
    this.deps.grant({ token, path: real, mimeType: grant.mimeType, sessionId })
    return { url: mediaUrl(token, name, info.mtimeMs), ...grant }
  }

  /** The regular file `written` names when the session may see it, or why there is none. */
  private async find(
    root: string,
    written: string,
    sessionId: string | null,
  ): Promise<{ kind: 'found'; real: string; info: Stats } | { kind: 'forbidden' | 'not_found' }> {
    let named: boolean | undefined
    const allowed = async (file: string) =>
      this.inside(root, file) ||
      (sessionId !== null && (named ??= await this.named(sessionId, written)))
    const candidates = this.candidates(root, written)
    let real: string | null = null
    let refused = candidates.length === 0
    for (const candidate of candidates) {
      if (!(await allowed(candidate))) {
        refused = true
        continue
      }
      try {
        real = await realpath(candidate)
        break
      } catch (error) {
        if (!isMissing(error)) throw error
      }
    }
    if (real === null) return { kind: refused ? 'forbidden' : 'not_found' }
    // A link inside the folder can lead out of it.
    if (!(await allowed(real))) return { kind: 'forbidden' }
    const info = await stat(real)
    if (!info.isFile()) return { kind: 'not_found' }
    return { kind: 'found', real, info }
  }

  private hasNamedCached(sessionId: string, text: string): boolean {
    const cached = this.namedCache.get(sessionId)
    if (!cached?.has(text)) return false
    this.namedCache.delete(sessionId)
    this.namedCache.set(sessionId, cached)
    return true
  }

  /** 带会话正缓存与并发单飞去重的底层提及查询。 */
  private checkNames(sessionId: string, text: string): Promise<boolean> {
    if (this.hasNamedCached(sessionId, text)) {
      return Promise.resolve(true)
    }
    const flightKey = `${sessionId}\0${text}`
    const existing = this.inFlightNamed.get(flightKey)
    if (existing) return existing
    const epoch = this.sessionEpochs.get(sessionId) ?? 0
    const pending = this.deps.names(sessionId, text).then(
      (hit) => {
        if (this.inFlightNamed.get(flightKey) === pending) {
          this.inFlightNamed.delete(flightKey)
        }
        if (hit && (this.sessionEpochs.get(sessionId) ?? 0) === epoch) {
          this.rememberNamed(sessionId, text)
        }
        return hit
      },
      (error) => {
        if (this.inFlightNamed.get(flightKey) === pending) {
          this.inFlightNamed.delete(flightKey)
        }
        throw error
      },
    )
    this.inFlightNamed.set(flightKey, pending)
    return pending
  }

  private rememberNamed(sessionId: string, text: string): void {
    let set = this.namedCache.get(sessionId)
    if (set) {
      this.namedCache.delete(sessionId)
    } else {
      set = new Set()
    }
    set.add(text)
    if (set.size > NAMED_CACHE_MAX_PER_SESSION) {
      const oldest = set.values().next().value
      if (oldest !== undefined) set.delete(oldest)
    }
    this.namedCache.set(sessionId, set)
    if (this.namedCache.size > NAMED_CACHE_MAX_SESSIONS) {
      const oldestSession = this.namedCache.keys().next().value
      if (oldestSession !== undefined) this.namedCache.delete(oldestSession)
    }
  }

  /**
   * Whether the session's thread names `written`: in full, or as a folder, written with its
   * closing separator, and the file's name apart, as in "saved in `/tmp/shots/`: `a.png`".
   */
  private async named(sessionId: string, written: string): Promise<boolean> {
    if (this.hasNamedCached(sessionId, written)) return true
    const epoch = this.sessionEpochs.get(sessionId) ?? 0
    let folder = ''
    let name = ''
    if (!/^file:/i.test(written)) {
      const windows = this.deps.platform === 'win32'
      const cut = Math.max(written.lastIndexOf('/'), windows ? written.lastIndexOf('\\') : -1) + 1
      folder = written.slice(0, cut)
      name = written.slice(cut)
    }
    // A lone separator is in every thread.
    const canSplit = folder.length >= 2 && name !== ''
    // When the folder is already positively cached, check the shorter filename first to avoid
    // repeated full-thread miss scans for `written` across sibling files in the same directory.
    if (canSplit && this.hasNamedCached(sessionId, folder)) {
      if (await this.checkNames(sessionId, name)) {
        if ((this.sessionEpochs.get(sessionId) ?? 0) === epoch) {
          this.rememberNamed(sessionId, written)
        }
        return true
      }
      return this.checkNames(sessionId, written)
    }
    if (await this.checkNames(sessionId, written)) return true
    if (!canSplit) return false
    const matched =
      (await this.checkNames(sessionId, folder)) && (await this.checkNames(sessionId, name))
    if (matched && (this.sessionEpochs.get(sessionId) ?? 0) === epoch) {
      this.rememberNamed(sessionId, written)
    }
    return matched
  }

  /**
   * The regular file at `real`, a real path the caller has allowed, as media, by its name and its
   * first bytes; null when it is none. Nothing is granted. A document is one only for the Files
   * pane, which asks for `documents`; a thread never names one.
   */
  async describe(
    real: string,
    info: Stats,
    documents = false,
  ): Promise<Omit<MediaFile, 'path'> | null> {
    const name = this.paths.basename(real)
    const nominated = mediaKindOfName(name)
    if (!nominated && !(documents && MEDIA_DOCUMENT_NAME.test(name))) return null
    const head = await readHead(real, Math.min(info.size, HEAD_BYTES))
    let type
    if (nominated === 'image') type = imageOf(head)
    else if (nominated) type = avType(head, name)
    else type = await documentType(real, info.size, head, name)
    if (!type) return null
    const headHash = createHash('sha256').update(head).digest('hex').slice(0, 16)
    const version = `${info.size}:${info.mtimeMs}:${info.ctimeMs}:${headHash}`
    return {
      name,
      ...type,
      size: info.size,
      mtimeMs: info.mtimeMs,
      version,
      ...(type.kind === 'image' ? (pixelSize(type.mimeType, head) ?? {}) : {}),
    }
  }

  /**
   * Where `written` may lie: as written, then percent-decoded, as some agents write spaces.
   * Network and device paths are never tried, since opening one would reach out to its host.
   */
  private candidates(root: string, written: string): string[] {
    const windows = this.deps.platform === 'win32'
    const local = (value: string) => (windows && /^[\\/]{2}/.test(value) ? null : value)
    const resolve = (value: string): string | null => {
      if (/^file:/i.test(value)) {
        // The URL parser turns `localhost` into no host.
        const url = URL.parse(value)
        if (!url || url.hostname !== '') return null
        try {
          return local(fileURLToPath(url, { windows }))
        } catch {
          return null
        }
      }
      const home = /^~[\\/]/.test(value) && (windows || value[1] === '/')
      if (home) return this.paths.join(this.deps.homeDir, value.slice(2))
      if (isAbsolutePath(value, this.deps.platform)) return local(value)
      // On Windows `\x` and `C:x` depend on the host's current drive and folder.
      if (windows && /^(?:[\\/]|[a-z]:)/i.test(value)) return null
      return this.paths.resolve(root, value)
    }
    const found = [resolve(written)]
    if (written.includes('%') && !/^file:/i.test(written)) {
      try {
        found.push(resolve(decodeURI(written)))
      } catch {
        // Not valid percent-encoding, so only the path as written.
      }
    }
    return found.filter((value): value is string => value !== null)
  }

  private inside(root: string, real: string): boolean {
    const rootKey = pathKey(root, this.deps.platform)
    const prefix = rootKey.endsWith(this.paths.sep) ? rootKey : rootKey + this.paths.sep
    return pathKey(real, this.deps.platform).startsWith(prefix)
  }
}

function imageOf(head: Buffer): { kind: 'image'; mimeType: MediaImageType } | null {
  const mimeType = imageType(head) ?? (isSvg(head) ? 'image/svg+xml' : null)
  return mimeType ? { kind: 'image', mimeType } : null
}

async function readAt(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length)
  let filled = 0
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled)
    if (bytesRead === 0) break
    filled += bytesRead
  }
  return buffer.subarray(0, filled)
}

async function readHead(file: string, length: number): Promise<Buffer> {
  const handle = await open(file, 'r')
  try {
    return await readBytes(handle, length)
  } finally {
    await handle.close()
  }
}
