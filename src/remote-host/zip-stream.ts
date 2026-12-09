// Zero-dependency streaming ZIP archive generator (STORE + Data Descriptor + UTF-8 flag).
// Streams files and directories straight from disk with constant memory overhead and supports
// immediate cancellation when the remote consumer aborts a download.

import { lstat, open, readdir, stat } from 'node:fs/promises'
import path from 'node:path'

const CHUNK_BYTES = 64 * 1024
const MAX_ARCHIVE_ENTRIES = 100_000
const MAX_ARCHIVE_DEPTH = 64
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

interface ResolvedZipEntry {
  archivePath: string
  fsPath: string | null // null for directory entries
  mtimeMs: number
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

/**
 * Expands files and directories into flat archive entries without reading file contents.
 * Symlinks are skipped to avoid directory cycles and escaping out of requested roots.
 */
export async function collectZipEntries(
  targets: readonly ZipInputTarget[],
  signal?: AbortSignal,
): Promise<ResolvedZipEntry[]> {
  const out: ResolvedZipEntry[] = []
  const seenNames = new Set<string>()

  const pushUnique = (entry: ResolvedZipEntry): void => {
    if (out.length >= MAX_ARCHIVE_ENTRIES) {
      throw new Error(`Archive exceeds maximum entry limit (${MAX_ARCHIVE_ENTRIES})`)
    }
    if (seenNames.has(entry.archivePath)) return
    seenNames.add(entry.archivePath)
    out.push(entry)
  }

  const walk = async (fsPath: string, archivePrefix: string, depth: number): Promise<void> => {
    if (signal?.aborted) throw new Error('Archive cancelled')
    if (depth > MAX_ARCHIVE_DEPTH) return
    const info = await lstat(fsPath).catch(() => null)
    if (!info || info.isSymbolicLink()) return
    const clean = sanitizeArchivePath(archivePrefix)
    if (!clean) return

    if (info.isFile()) {
      pushUnique({ archivePath: clean, fsPath, mtimeMs: info.mtimeMs })
      return
    }
    if (!info.isDirectory()) return

    const children = await readdir(fsPath, { withFileTypes: true }).catch(() => null)
    if (!children) return
    children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    if (children.length === 0) {
      pushUnique({ archivePath: `${clean}/`, fsPath: null, mtimeMs: info.mtimeMs })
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
    // Top-level targets use stat() so a top-level symlink explicitly selected by user still works.
    const info = await stat(target.fsPath).catch(() => null)
    if (!info) continue
    const base = sanitizeArchivePath(target.archiveName || path.basename(target.fsPath))
    if (!base) continue
    if (info.isFile()) {
      pushUnique({ archivePath: base, fsPath: target.fsPath, mtimeMs: info.mtimeMs })
    } else if (info.isDirectory()) {
      const children = await readdir(target.fsPath, { withFileTypes: true }).catch(() => [])
      children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      if (children.length === 0) {
        pushUnique({ archivePath: `${base}/`, fsPath: null, mtimeMs: info.mtimeMs })
      } else {
        for (const child of children) {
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
): Uint8Array {
  const buf = new Uint8Array(30 + nameBytes.length)
  const view = new DataView(buf.buffer)
  view.setUint32(0, 0x04034b50, true) // local file header signature
  view.setUint16(4, 20, true) // version needed (2.0)
  view.setUint16(6, flags, true)
  view.setUint16(8, 0, true) // STORE (no compression)
  view.setUint16(10, dosTime, true)
  view.setUint16(12, dosDate, true)
  view.setUint32(14, 0, true) // crc32 in data descriptor
  view.setUint32(18, 0, true) // compressed size in data descriptor
  view.setUint32(22, 0, true) // uncompressed size in data descriptor
  view.setUint16(26, nameBytes.length, true)
  view.setUint16(28, 0, true)
  buf.set(nameBytes, 30)
  return buf
}

function buildDataDescriptor(crc32: number, size: number): Uint8Array {
  const buf = new Uint8Array(16)
  const view = new DataView(buf.buffer)
  view.setUint32(0, 0x08074b50, true) // data descriptor signature
  view.setUint32(4, crc32 >>> 0, true)
  view.setUint32(8, size >>> 0, true)
  view.setUint32(12, size >>> 0, true)
  return buf
}

function buildCentralHeader(rec: CentralDirRecord): Uint8Array {
  const buf = new Uint8Array(46 + rec.nameBytes.length)
  const view = new DataView(buf.buffer)
  view.setUint32(0, 0x02014b50, true) // central file header signature
  view.setUint16(4, 20, true) // version made by
  view.setUint16(6, 20, true) // version needed
  view.setUint16(8, rec.flags, true)
  view.setUint16(10, 0, true) // STORE
  view.setUint16(12, rec.dosTime, true)
  view.setUint16(14, rec.dosDate, true)
  view.setUint32(16, rec.crc32 >>> 0, true)
  view.setUint32(20, rec.size >>> 0, true)
  view.setUint32(24, rec.size >>> 0, true)
  view.setUint16(28, rec.nameBytes.length, true)
  view.setUint16(30, 0, true)
  view.setUint16(32, 0, true)
  view.setUint16(34, 0, true)
  view.setUint16(36, 0, true)
  view.setUint32(38, rec.isDir ? 0x10 : 0, true) // external file attributes
  view.setUint32(42, rec.localHeaderOffset >>> 0, true)
  buf.set(rec.nameBytes, 46)
  return buf
}

function buildEndOfCentralDirectory(
  entryCount: number,
  centralSize: number,
  centralOffset: number,
): Uint8Array {
  const buf = new Uint8Array(22)
  const view = new DataView(buf.buffer)
  view.setUint32(0, 0x06054b50, true)
  view.setUint16(4, 0, true)
  view.setUint16(6, 0, true)
  view.setUint16(8, entryCount & 0xffff, true)
  view.setUint16(10, entryCount & 0xffff, true)
  view.setUint32(12, centralSize >>> 0, true)
  view.setUint32(16, centralOffset >>> 0, true)
  view.setUint16(20, 0, true)
  return buf
}

/**
 * Streams a standard ZIP archive for `entries` directly as Uint8Array chunks.
 * Note: uses 32-bit ZIP offsets/sizes (up to 4 GiB per archive); larger files should be downloaded
 * individually via `pull-file` / `file.read`.
 */
export async function* streamZipEntries(
  entries: readonly ResolvedZipEntry[],
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const records: CentralDirRecord[] = []
  let offset = 0

  for (const entry of entries) {
    if (signal?.aborted) throw new Error('Archive cancelled')
    const nameBytes = encoder.encode(entry.archivePath)
    const { dosTime, dosDate } = dosDateTime(entry.mtimeMs)
    const isDir = entry.fsPath === null
    const flags = isDir ? UTF8_ONLY_FLAGS : UTF8_AND_DATA_DESCRIPTOR_FLAGS
    const localHeaderOffset = offset

    const header = buildLocalHeader(nameBytes, flags, dosTime, dosDate)
    offset += header.byteLength
    yield header

    let crc = 0
    let size = 0

    if (!isDir && entry.fsPath !== null) {
      const handle = await open(entry.fsPath, 'r')
      try {
        const buffer = Buffer.allocUnsafe(CHUNK_BYTES)
        for (;;) {
          if (signal?.aborted) throw new Error('Archive cancelled')
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
          if (bytesRead === 0) break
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
      const desc = buildDataDescriptor(crc, size)
      offset += desc.byteLength
      yield desc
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
    })
  }

  const centralOffset = offset
  let centralSize = 0
  for (const rec of records) {
    if (signal?.aborted) throw new Error('Archive cancelled')
    const cd = buildCentralHeader(rec)
    centralSize += cd.byteLength
    yield cd
  }
  yield buildEndOfCentralDirectory(records.length, centralSize, centralOffset)
}
