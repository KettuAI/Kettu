// Zero-dependency streaming ZIP archive generator (STORE + Data Descriptor + UTF-8 flag).
// Streams files and directories straight from disk with constant memory overhead and supports
// immediate cancellation when the remote consumer aborts a download.

import type { Dirent, Stats } from 'node:fs'
import { lstat, open, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { t } from '@shared/hosts-text'

const CHUNK_BYTES = 64 * 1024
const MAX_ARCHIVE_ENTRIES = 100_000
const MAX_ARCHIVE_DEPTH = 64
const ZIP_VERSION_CLASSIC = 20
const ZIP_VERSION_64 = 45
const ZIP64_COUNT_LIMIT = 0xffff
const ZIP64_SIZE_LIMIT = 0xffffffff
const ZIP64_EXTRA_HEADER_ID = 0x0001
const ZIP64_EOCD_SIGNATURE = 0x06064b50
const ZIP64_EOCD_RECORD_SIZE = 44n
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50
const ZIP_EOCD_SIGNATURE = 0x06054b50
const UTF8_AND_DATA_DESCRIPTOR_FLAGS = 0x0800 | 0x0008
const UTF8_ONLY_FLAGS = 0x0800
const encoder = new TextEncoder()

/** Precomputed IEEE 802.3 CRC-32 lookup table. */
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

export function crc32Update(crc: number, chunk: Uint8Array): number {
  let c = crc ^ 0xffffffff
  for (let i = 0; i < chunk.length; i++) {
    c = CRC32_TABLE[(c ^ chunk[i]!) & 0xff]! ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

export interface ZipInputTarget {
  /** Absolute path on host disk. */
  fsPath: string
  /** Archive entry name or folder prefix (using `/` separators, no leading `/`). */
  archiveName: string
}

export interface ArchiveTargetSource {
  /** Canonical path on host disk to read from. */
  fsPath: string
  /** Logical resolved path used to preserve relative folder hierarchy across multi-selected items. */
  resolvedPath: string
}

export interface BuildZipInputTargetsOptions {
  pathApi?: typeof path.posix | typeof path.win32
  caseInsensitive?: boolean
}

export interface ResolvedZipEntry {
  archivePath: string
  fsPath: string | null // null for directory entries
  mtimeMs: number
  /** The file's size when it was collected, which picks its header; 0 for directory entries. */
  size: number
}

export interface ZipCollectFs {
  stat?: (fsPath: string) => Promise<Stats>
  lstat?: (fsPath: string) => Promise<Stats>
  readdir?: (fsPath: string, options: { withFileTypes: true }) => Promise<Dirent[]>
}

export interface CollectZipEntriesOptions {
  fs?: ZipCollectFs
}

export interface StreamZipOptions {
  /** The size from which a file takes ZIP64 fields, for tests. */
  sizeLimit?: number
}

export class ZipArchiveError extends Error {
  readonly code: string
  readonly archivePath: string

  constructor(message: string, options: { code: string; archivePath: string; cause?: unknown }) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'ZipArchiveError'
    this.code = options.code
    this.archivePath = options.archivePath
  }
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && code.length > 0) return code
  }
  return undefined
}

function isMissingEntryError(error: unknown): boolean {
  const code = errnoCode(error)
  return code === 'ENOENT' || code === 'ENOTDIR'
}

export function isZipPermissionError(error: unknown): boolean {
  const code = errnoCode(error)
  return code === 'EACCES' || code === 'EPERM'
}

export function isZipLimitError(error: unknown): boolean {
  if (!(error instanceof ZipArchiveError)) return false
  return error.code === 'DEPTH_LIMIT' || error.code === 'ENTRY_LIMIT'
}

/** Whether a file reached the ZIP64 limit while it was packed, after its header went out without. */
export function isZipGrownError(error: unknown): boolean {
  return error instanceof ZipArchiveError && error.code === 'FILE_GREW'
}

interface CentralDirRecord {
  nameBytes: Uint8Array
  flags: number
  dosTime: number
  dosDate: number
  crc32: number
  size: number
  localHeaderOffset: number
  isDir: boolean
  /** Whether the local header has the ZIP64 field, whatever size the file ended up with. */
  zip64?: boolean
}

function dosDateTime(mtimeMs: number): { dosTime: number; dosDate: number } {
  const d = new Date(Number.isFinite(mtimeMs) ? mtimeMs : Date.now())
  const year = Math.max(1980, Math.min(2107, d.getFullYear()))
  const dosTime =
    ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f)
  const dosDate =
    (((year - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f)
  return { dosTime, dosDate }
}

function sanitizeArchivePath(raw: string): string {
  const parts = raw
    .replace(/\\/g, '/')
    .split('/')
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
  return parts.join('/')
}

function normalizeResolvedForArchive(
  p: string,
  pathApi: typeof path.posix | typeof path.win32,
): string {
  const normalized = pathApi.normalize(p)
  const { root } = pathApi.parse(normalized)
  if (normalized.length <= root.length) return normalized
  return normalized.replace(/[\\/]+$/, '')
}

function splitPathForArchive(
  p: string,
  pathApi: typeof path.posix | typeof path.win32,
): { root: string; segments: string[] } {
  const { root } = pathApi.parse(p)
  const rest = p.slice(root.length)
  const segments = rest.split(/[\\/]+/).filter((seg) => seg.length > 0)
  return { root, segments }
}

function commonPrefixLength(
  lists: readonly (readonly string[])[],
  normKey: (segment: string) => string,
): number {
  if (lists.length === 0) return 0
  let commonLen = lists[0]!.length
  for (let i = 1; i < lists.length; i++) {
    const segs = lists[i]!
    commonLen = Math.min(commonLen, segs.length)
    for (let j = 0; j < commonLen; j++) {
      if (normKey(lists[0]![j]!) !== normKey(segs[j]!)) {
        commonLen = j
        break
      }
    }
  }
  return commonLen
}

function sanitizeRootLabel(root: string): string {
  const cleaned = sanitizeArchivePath(root.replace(/:/g, ''))
  return cleaned || 'root'
}

/**
 * Assigns archive entry names to one or more resolved host paths:
 * - Single selection or sibling selections in the same folder keep clean basenames.
 * - Multi-directory selections preserve paths relative to their lowest common ancestor directory
 *   so same-named items from different folders (e.g. `A/note.txt` and `B/note.txt`) stay distinct.
 * - Cross-root selections (e.g. Windows multi-drive) prefix each root group cleanly.
 */
export function buildZipInputTargets(
  sources: readonly ArchiveTargetSource[],
  options?: BuildZipInputTargetsOptions,
): ZipInputTarget[] {
  if (sources.length === 0) return []
  const pathApi = options?.pathApi ?? path
  const caseInsensitive = options?.caseInsensitive ?? pathApi === path.win32
  const normKey = (seg: string): string => (caseInsensitive ? seg.toLowerCase() : seg)

  const seenExact = new Set<string>()
  const unique: { fsPath: string; normalized: string }[] = []
  for (const source of sources) {
    const normalized = normalizeResolvedForArchive(source.resolvedPath, pathApi)
    const normalizedFs = normalizeResolvedForArchive(source.fsPath, pathApi)
    const key = `${normKey(normalized)}\0${normKey(normalizedFs)}`
    if (seenExact.has(key)) continue
    seenExact.add(key)
    unique.push({ fsPath: source.fsPath, normalized })
  }

  if (unique.length === 1) {
    const only = unique[0]!
    return [
      {
        fsPath: only.fsPath,
        archiveName: sanitizeArchivePath(pathApi.basename(only.normalized)),
      },
    ]
  }

  const parsed = unique.map((item) => {
    const full = splitPathForArchive(item.normalized, pathApi)
    const parent = splitPathForArchive(pathApi.dirname(item.normalized), pathApi)
    return {
      fsPath: item.fsPath,
      normalized: item.normalized,
      rootKey: normKey(full.root),
      root: full.root,
      fullSegments: full.segments,
      parentSegments: parent.segments,
    }
  })

  const rootKeys = new Set(parsed.map((item) => item.rootKey))
  if (rootKeys.size <= 1) {
    const commonLen = commonPrefixLength(
      parsed.map((item) => item.parentSegments),
      normKey,
    )
    return parsed.map((item) => {
      const rel = sanitizeArchivePath(item.fullSegments.slice(commonLen).join('/'))
      return {
        fsPath: item.fsPath,
        archiveName: rel || sanitizeArchivePath(pathApi.basename(item.normalized)),
      }
    })
  }

  // Cross-root selections (e.g. C:\... and D:\... on Windows): compute per-root LCA and prefix
  // with the sanitized root label so items from different roots never collide.
  const commonByRoot = new Map<string, number>()
  for (const rootKey of rootKeys) {
    const groupParents = parsed
      .filter((item) => item.rootKey === rootKey)
      .map((item) => item.parentSegments)
    commonByRoot.set(rootKey, commonPrefixLength(groupParents, normKey))
  }

  return parsed.map((item) => {
    const commonLen = commonByRoot.get(item.rootKey) ?? 0
    const rel = sanitizeArchivePath(item.fullSegments.slice(commonLen).join('/'))
    const leaf = rel || sanitizeArchivePath(pathApi.basename(item.normalized))
    const prefix = sanitizeRootLabel(item.root)
    return {
      fsPath: item.fsPath,
      archiveName: leaf ? `${prefix}/${leaf}` : prefix,
    }
  })
}

function disambiguateArchivePath(archivePath: string, taken: ReadonlyMap<string, string>): string {
  const isDir = archivePath.endsWith('/')
  if (isDir) {
    const base = archivePath.slice(0, -1)
    for (let n = 2; ; n++) {
      const candidate = `${base} (${n})/`
      if (!taken.has(candidate)) return candidate
    }
  }
  const slash = archivePath.lastIndexOf('/')
  const dirPrefix = slash >= 0 ? archivePath.slice(0, slash + 1) : ''
  const filename = slash >= 0 ? archivePath.slice(slash + 1) : archivePath
  const dot = filename.lastIndexOf('.')
  const stem = dot > 0 ? filename.slice(0, dot) : filename
  const ext = dot > 0 ? filename.slice(dot) : ''
  for (let n = 2; ; n++) {
    const candidate = `${dirPrefix}${stem} (${n})${ext}`
    if (!taken.has(candidate)) return candidate
  }
}

/**
 * Expands files and directories into flat archive entries without reading file contents.
 * Symlinks are skipped to avoid directory cycles and escaping out of requested roots.
 * Directory, depth-limit, and metadata read errors fail fast instead of silently truncating the archive.
 */
export async function collectZipEntries(
  targets: readonly ZipInputTarget[],
  signal?: AbortSignal,
  options?: CollectZipEntriesOptions,
): Promise<ResolvedZipEntry[]> {
  const statFn = options?.fs?.stat ?? stat
  const lstatFn = options?.fs?.lstat ?? lstat
  const readdirFn =
    options?.fs?.readdir ??
    ((fsPath: string, opts: { withFileTypes: true }) => readdir(fsPath, opts))
  const out: ResolvedZipEntry[] = []
  const seenEntries = new Map<string, string>()

  const sourceKeyOf = (fsPath: string): string => {
    const normalized = path.normalize(fsPath)
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized
  }

  const pushUnique = (entry: ResolvedZipEntry, sourceFsPath: string): void => {
    const sourceKey = sourceKeyOf(sourceFsPath)
    let archivePath = entry.archivePath
    const existingSource = seenEntries.get(archivePath)
    if (existingSource !== undefined) {
      if (existingSource === sourceKey) return
      archivePath = disambiguateArchivePath(archivePath, seenEntries)
    }
    if (out.length >= MAX_ARCHIVE_ENTRIES) {
      throw new ZipArchiveError(`Archive exceeds maximum entry limit (${MAX_ARCHIVE_ENTRIES})`, {
        code: 'ENTRY_LIMIT',
        archivePath,
      })
    }
    seenEntries.set(archivePath, sourceKey)
    out.push(archivePath === entry.archivePath ? entry : { ...entry, archivePath })
  }

  const walk = async (fsPath: string, archivePrefix: string, depth: number): Promise<void> => {
    if (signal?.aborted) throw new Error('Archive cancelled')
    const clean = sanitizeArchivePath(archivePrefix)
    if (depth > MAX_ARCHIVE_DEPTH) {
      const targetPath = clean || archivePrefix
      throw new ZipArchiveError(
        `Archive directory depth exceeds limit (${MAX_ARCHIVE_DEPTH}) at "${targetPath}"`,
        {
          code: 'DEPTH_LIMIT',
          archivePath: targetPath,
        },
      )
    }
    if (!clean) return
    let info: Stats
    try {
      info = await lstatFn(fsPath)
    } catch (error) {
      if (signal?.aborted) throw new Error('Archive cancelled', { cause: error })
      const code = errnoCode(error) ?? 'EIO'
      throw new ZipArchiveError(`Failed to inspect "${clean}" (${code})`, {
        code,
        archivePath: clean,
        cause: error,
      })
    }
    if (info.isSymbolicLink()) return

    if (info.isFile()) {
      pushUnique({ archivePath: clean, fsPath, mtimeMs: info.mtimeMs, size: info.size }, fsPath)
      return
    }
    if (!info.isDirectory()) return

    let children: Dirent[]
    try {
      children = await readdirFn(fsPath, { withFileTypes: true })
    } catch (error) {
      if (signal?.aborted) throw new Error('Archive cancelled', { cause: error })
      const code = errnoCode(error) ?? 'EIO'
      throw new ZipArchiveError(`Failed to read directory "${clean}" (${code})`, {
        code,
        archivePath: clean,
        cause: error,
      })
    }
    children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    if (children.length === 0) {
      pushUnique({ archivePath: `${clean}/`, fsPath: null, mtimeMs: info.mtimeMs, size: 0 }, fsPath)
      return
    }
    for (const child of children) {
      if (signal?.aborted) throw new Error('Archive cancelled')
      if (child.isSymbolicLink()) continue
      await walk(path.join(fsPath, child.name), `${clean}/${child.name}`, depth + 1)
    }
  }

  for (const target of targets) {
    if (signal?.aborted) throw new Error('Archive cancelled')
    const base = sanitizeArchivePath(target.archiveName || path.basename(target.fsPath))
    if (!base) continue
    // Top-level targets use stat() so a top-level symlink explicitly selected by user still works.
    let info: Stats
    try {
      info = await statFn(target.fsPath)
    } catch (error) {
      if (signal?.aborted) throw new Error('Archive cancelled', { cause: error })
      if (isMissingEntryError(error)) continue
      const code = errnoCode(error) ?? 'EIO'
      throw new ZipArchiveError(`Failed to inspect "${base}" (${code})`, {
        code,
        archivePath: base,
        cause: error,
      })
    }
    if (info.isFile()) {
      pushUnique(
        { archivePath: base, fsPath: target.fsPath, mtimeMs: info.mtimeMs, size: info.size },
        target.fsPath,
      )
    } else if (info.isDirectory()) {
      let children: Dirent[]
      try {
        children = await readdirFn(target.fsPath, { withFileTypes: true })
      } catch (error) {
        if (signal?.aborted) throw new Error('Archive cancelled', { cause: error })
        const code = errnoCode(error) ?? 'EIO'
        throw new ZipArchiveError(`Failed to read directory "${base}" (${code})`, {
          code,
          archivePath: base,
          cause: error,
        })
      }
      children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      if (children.length === 0) {
        pushUnique(
          { archivePath: `${base}/`, fsPath: null, mtimeMs: info.mtimeMs, size: 0 },
          target.fsPath,
        )
      } else {
        for (const child of children) {
          if (signal?.aborted) throw new Error('Archive cancelled')
          if (child.isSymbolicLink()) continue
          await walk(path.join(target.fsPath, child.name), `${base}/${child.name}`, 1)
        }
      }
    }
  }
  return out
}

function buildLocalHeader(
  nameBytes: Uint8Array,
  flags: number,
  dosTime: number,
  dosDate: number,
  zip64: boolean,
): Uint8Array {
  const extraLen = zip64 ? 20 : 0
  // The sizes follow in the data descriptor; with ZIP64 the sentinel points at the extra field,
  // which tells readers that go front to back that the descriptor's sizes take 8 bytes.
  const headerSize = zip64 ? ZIP64_SIZE_LIMIT : 0
  const buf = new Uint8Array(30 + nameBytes.length + extraLen)
  const view = new DataView(buf.buffer)
  view.setUint32(0, 0x04034b50, true) // local file header signature
  view.setUint16(4, zip64 ? ZIP_VERSION_64 : ZIP_VERSION_CLASSIC, true) // version needed
  view.setUint16(6, flags, true)
  view.setUint16(8, 0, true) // STORE (no compression)
  view.setUint16(10, dosTime, true)
  view.setUint16(12, dosDate, true)
  view.setUint32(14, 0, true) // crc32 in data descriptor
  view.setUint32(18, headerSize, true) // compressed size
  view.setUint32(22, headerSize, true) // uncompressed size
  view.setUint16(26, nameBytes.length, true)
  view.setUint16(28, extraLen, true)
  buf.set(nameBytes, 30)
  if (zip64) {
    view.setUint16(30 + nameBytes.length, ZIP64_EXTRA_HEADER_ID, true)
    view.setUint16(32 + nameBytes.length, 16, true) // two 8-byte sizes, left zero
  }
  return buf
}

/** `zip64` says whether the file's local header has the ZIP64 field, which sets the sizes' width. */
export function buildDataDescriptor(crc32: number, size: number, zip64: boolean): Uint8Array {
  if (zip64) {
    const buf = new Uint8Array(24)
    const view = new DataView(buf.buffer)
    view.setUint32(0, 0x08074b50, true) // data descriptor signature
    view.setUint32(4, crc32 >>> 0, true)
    view.setBigUint64(8, BigInt(size), true)
    view.setBigUint64(16, BigInt(size), true)
    return buf
  }
  const buf = new Uint8Array(16)
  const view = new DataView(buf.buffer)
  view.setUint32(0, 0x08074b50, true) // data descriptor signature
  view.setUint32(4, crc32 >>> 0, true)
  view.setUint32(8, size >>> 0, true)
  view.setUint32(12, size >>> 0, true)
  return buf
}

export function buildCentralHeader(rec: CentralDirRecord): Uint8Array {
  const needSize64 = rec.size >= ZIP64_SIZE_LIMIT
  const needOffset64 = rec.localHeaderOffset >= ZIP64_SIZE_LIMIT
  const needZip64 = needSize64 || needOffset64
  const extraDataLen = (needSize64 ? 16 : 0) + (needOffset64 ? 8 : 0)
  const extraLen = needZip64 ? 4 + extraDataLen : 0

  const buf = new Uint8Array(46 + rec.nameBytes.length + extraLen)
  const view = new DataView(buf.buffer)
  const version = needZip64 || rec.zip64 ? ZIP_VERSION_64 : ZIP_VERSION_CLASSIC
  view.setUint32(0, 0x02014b50, true) // central file header signature
  view.setUint16(4, version, true) // version made by
  view.setUint16(6, version, true) // version needed
  view.setUint16(8, rec.flags, true)
  view.setUint16(10, 0, true) // STORE
  view.setUint16(12, rec.dosTime, true)
  view.setUint16(14, rec.dosDate, true)
  view.setUint32(16, rec.crc32 >>> 0, true)
  view.setUint32(20, needSize64 ? ZIP64_SIZE_LIMIT : rec.size >>> 0, true)
  view.setUint32(24, needSize64 ? ZIP64_SIZE_LIMIT : rec.size >>> 0, true)
  view.setUint16(28, rec.nameBytes.length, true)
  view.setUint16(30, extraLen, true)
  view.setUint16(32, 0, true)
  view.setUint16(34, 0, true)
  view.setUint16(36, 0, true)
  view.setUint32(38, rec.isDir ? 0x10 : 0, true) // external file attributes
  view.setUint32(42, needOffset64 ? ZIP64_SIZE_LIMIT : rec.localHeaderOffset >>> 0, true)
  buf.set(rec.nameBytes, 46)

  if (needZip64) {
    let pos = 46 + rec.nameBytes.length
    view.setUint16(pos, ZIP64_EXTRA_HEADER_ID, true)
    view.setUint16(pos + 2, extraDataLen, true)
    pos += 4
    if (needSize64) {
      // APPNOTE 4.5.3 order: uncompressed size, compressed size, then local header offset.
      view.setBigUint64(pos, BigInt(rec.size), true)
      view.setBigUint64(pos + 8, BigInt(rec.size), true)
      pos += 16
    }
    if (needOffset64) {
      view.setBigUint64(pos, BigInt(rec.localHeaderOffset), true)
    }
  }
  return buf
}

export function buildZipEndRecords(
  entryCount: number,
  centralSize: number,
  centralOffset: number,
  forceZip64 = false,
): Uint8Array {
  const needZip64 =
    forceZip64 ||
    entryCount >= ZIP64_COUNT_LIMIT ||
    centralSize >= ZIP64_SIZE_LIMIT ||
    centralOffset >= ZIP64_SIZE_LIMIT

  if (!needZip64) {
    const buf = new Uint8Array(22)
    const view = new DataView(buf.buffer)
    view.setUint32(0, ZIP_EOCD_SIGNATURE, true)
    view.setUint16(4, 0, true)
    view.setUint16(6, 0, true)
    view.setUint16(8, entryCount, true)
    view.setUint16(10, entryCount, true)
    view.setUint32(12, centralSize >>> 0, true)
    view.setUint32(16, centralOffset >>> 0, true)
    view.setUint16(20, 0, true)
    return buf
  }

  // Emit ZIP64 EOCD (56 B) + ZIP64 EOCD Locator (20 B) + classic EOCD (22 B) with sentinels.
  const buf = new Uint8Array(56 + 20 + 22)
  const view = new DataView(buf.buffer)
  const zip64EocdOffset = BigInt(centralOffset) + BigInt(centralSize)

  // ZIP64 End of Central Directory Record (APPNOTE 4.3.14)
  view.setUint32(0, ZIP64_EOCD_SIGNATURE, true)
  view.setBigUint64(4, ZIP64_EOCD_RECORD_SIZE, true)
  view.setUint16(12, ZIP_VERSION_64, true) // version made by (4.5)
  view.setUint16(14, ZIP_VERSION_64, true) // version needed to extract (4.5)
  view.setUint32(16, 0, true) // number of this disk
  view.setUint32(20, 0, true) // disk where central directory starts
  view.setBigUint64(24, BigInt(entryCount), true) // entries on this disk
  view.setBigUint64(32, BigInt(entryCount), true) // total entries
  view.setBigUint64(40, BigInt(centralSize), true) // central directory size
  view.setBigUint64(48, BigInt(centralOffset), true) // central directory offset

  // ZIP64 End of Central Directory Locator (APPNOTE 4.3.15)
  view.setUint32(56, ZIP64_EOCD_LOCATOR_SIGNATURE, true)
  view.setUint32(60, 0, true) // disk with start of ZIP64 EOCD
  view.setBigUint64(64, zip64EocdOffset, true) // relative offset of ZIP64 EOCD
  view.setUint32(72, 1, true) // total number of disks

  // Classic End of Central Directory Record (APPNOTE 4.3.16)
  view.setUint32(76, ZIP_EOCD_SIGNATURE, true)
  view.setUint16(80, 0, true)
  view.setUint16(82, 0, true)
  view.setUint16(84, Math.min(entryCount, ZIP64_COUNT_LIMIT), true)
  view.setUint16(86, Math.min(entryCount, ZIP64_COUNT_LIMIT), true)
  view.setUint32(88, Math.min(centralSize, ZIP64_SIZE_LIMIT) >>> 0, true)
  view.setUint32(92, Math.min(centralOffset, ZIP64_SIZE_LIMIT) >>> 0, true)
  view.setUint16(96, 0, true)
  return buf
}

/**
 * Streams a ZIP archive for `entries` directly as Uint8Array chunks, automatically emitting ZIP64
 * records when entry counts, entry sizes, or archive offsets reach ZIP64 thresholds.
 */
export async function* streamZipEntries(
  entries: readonly ResolvedZipEntry[],
  signal?: AbortSignal,
  options?: StreamZipOptions,
): AsyncGenerator<Uint8Array> {
  const sizeLimit = options?.sizeLimit ?? ZIP64_SIZE_LIMIT
  const records: CentralDirRecord[] = []
  let offset = 0

  for (const entry of entries) {
    if (signal?.aborted) throw new Error('Archive cancelled')
    const nameBytes = encoder.encode(entry.archivePath)
    const { dosTime, dosDate } = dosDateTime(entry.mtimeMs)
    const isDir = entry.fsPath === null
    const flags = isDir ? UTF8_ONLY_FLAGS : UTF8_AND_DATA_DESCRIPTOR_FLAGS
    const localHeaderOffset = offset
    const zip64 = !isDir && entry.size >= sizeLimit

    let crc = 0
    let size = 0

    if (!isDir && entry.fsPath !== null) {
      let handle
      try {
        handle = await open(entry.fsPath, 'r')
      } catch (error) {
        if (signal?.aborted) throw new Error('Archive cancelled', { cause: error })
        const code = errnoCode(error) ?? 'EIO'
        throw new ZipArchiveError(`Failed to read file "${entry.archivePath}" (${code})`, {
          code,
          archivePath: entry.archivePath,
          cause: error,
        })
      }
      try {
        const header = buildLocalHeader(nameBytes, flags, dosTime, dosDate, zip64)
        offset += header.byteLength
        yield header

        const buffer = Buffer.allocUnsafe(CHUNK_BYTES)
        for (;;) {
          if (signal?.aborted) throw new Error('Archive cancelled')
          let bytesRead: number
          try {
            ;({ bytesRead } = await handle.read(buffer, 0, buffer.length, null))
          } catch (error) {
            if (signal?.aborted) throw new Error('Archive cancelled', { cause: error })
            const code = errnoCode(error) ?? 'EIO'
            throw new ZipArchiveError(`Failed to read file "${entry.archivePath}" (${code})`, {
              code,
              archivePath: entry.archivePath,
              cause: error,
            })
          }
          if (bytesRead === 0) break
          if (!zip64 && size + bytesRead >= sizeLimit) {
            throw new ZipArchiveError(t('remote.archiveFileGrew'), {
              code: 'FILE_GREW',
              archivePath: entry.archivePath,
            })
          }
          const slice = new Uint8Array(bytesRead)
          slice.set(buffer.subarray(0, bytesRead))
          crc = crc32Update(crc, slice)
          size += bytesRead
          offset += bytesRead
          yield slice
        }
      } finally {
        await handle.close().catch(() => {})
      }
      const desc = buildDataDescriptor(crc, size, zip64)
      offset += desc.byteLength
      yield desc
    } else {
      const header = buildLocalHeader(nameBytes, flags, dosTime, dosDate, zip64)
      offset += header.byteLength
      yield header
    }

    records.push({
      nameBytes,
      flags,
      dosTime,
      dosDate,
      crc32: crc,
      size,
      localHeaderOffset,
      isDir,
      zip64,
    })
  }

  const centralOffset = offset
  let centralSize = 0
  let usedZip64 = false
  for (const rec of records) {
    if (signal?.aborted) throw new Error('Archive cancelled')
    if (rec.size >= ZIP64_SIZE_LIMIT || rec.localHeaderOffset >= ZIP64_SIZE_LIMIT) {
      usedZip64 = true
    }
    const cd = buildCentralHeader(rec)
    centralSize += cd.byteLength
    yield cd
  }
  yield buildZipEndRecords(records.length, centralSize, centralOffset, usedZip64)
}
