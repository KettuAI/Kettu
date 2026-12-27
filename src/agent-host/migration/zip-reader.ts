// Bounded reader for offline Bot `.zip` archives. Every limit is enforced on what is actually
// read: the sizes and counts an archive declares about itself are never trusted.

import { readFile, stat } from 'node:fs/promises'
import { crc32 } from 'node:zlib'
import type JSZip from 'jszip'

export interface ZipLimits {
  fileBytes: number
  /** Most files; folder entries only count towards `records`. */
  entries: number
  /** Most directory records of any kind, checked before the archive is parsed. */
  records: number
  entryBytes: number
  totalBytes: number
}

export const BOT_ZIP_LIMITS: ZipLimits = {
  fileBytes: 32 * 1024 * 1024,
  entries: 500,
  records: 2_000,
  entryBytes: 2 * 1024 * 1024,
  totalBytes: 16 * 1024 * 1024,
}

const END_RECORD = Buffer.from([0x50, 0x4b, 0x05, 0x06])
const END_RECORD_BYTES = 22
const CENTRAL_RECORD = 0x02014b50
const CENTRAL_RECORD_BYTES = 46

export class ZipLimitError extends Error {
  constructor(
    readonly limit: 'file' | 'entries' | 'entry' | 'total',
    message: string,
  ) {
    super(message)
    this.name = 'ZipLimitError'
  }
}

function megabytes(bytes: number): string {
  return `${Math.round((bytes / 1024 / 1024) * 10) / 10} MB`
}

// What JSZip read from the central directory for an entry; its typings omit `_data` and
// `internalStream`. For 0-byte entries JSZip replaces the CompressedObject with a Promise,
// leaving both `uncompressedSize` and `crc32` undefined.
interface DeclaredZipEntry {
  _data?: { uncompressedSize?: number; crc32?: number }
  internalStream(type: 'uint8array'): JSZip.JSZipStreamHelper<Uint8Array>
}

/** Uncompressed byte size declared in the ZIP central directory, or undefined when unavailable. */
export function declaredZipEntrySize(entry: JSZip.JSZipObject): number | undefined {
  const size = (entry as unknown as DeclaredZipEntry)._data?.uncompressedSize
  return typeof size === 'number' && Number.isFinite(size) && size >= 0 ? size : undefined
}

/** Walks the central directory, since parsing a huge one already costs far more than its bytes. */
function assertRecordCount(bytes: Buffer, maxRecords: number): void {
  const end = bytes.lastIndexOf(END_RECORD)
  if (end < 0 || end + END_RECORD_BYTES > bytes.length) throw new Error('Not a valid .zip archive')
  const directoryBytes = bytes.readUInt32LE(end + 12)
  // Only an archive past the limits here needs ZIP64, whose real directory is somewhere else.
  if (
    bytes.readUInt16LE(end + 8) === 0xffff ||
    bytes.readUInt16LE(end + 10) === 0xffff ||
    directoryBytes === 0xffffffff ||
    bytes.readUInt32LE(end + 16) === 0xffffffff
  ) {
    throw new ZipLimitError('entries', 'ZIP64 archives are not supported')
  }
  let at = end - directoryBytes
  let records = 0
  while (at >= 0 && at + CENTRAL_RECORD_BYTES <= end && bytes.readUInt32LE(at) === CENTRAL_RECORD) {
    records += 1
    if (records > maxRecords) {
      throw new ZipLimitError('entries', `Archive contains more than ${maxRecords} entries`)
    }
    const recordCrc = bytes.readUInt32LE(at + 16)
    const recordUncompressed = bytes.readUInt32LE(at + 24)
    const nameLen = bytes.readUInt16LE(at + 28)
    if (recordUncompressed === 0 && recordCrc !== 0) {
      const name = bytes.subarray(at + CENTRAL_RECORD_BYTES, at + CENTRAL_RECORD_BYTES + nameLen)
      throw new Error(
        `Archive entry "${name.toString('utf8')}" failed CRC32 check (corrupted archive)`,
      )
    }
    at += CENTRAL_RECORD_BYTES + nameLen + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32)
  }
}

export interface ZipReader {
  /** The archive's files, without its folder entries. */
  entries: JSZip.JSZipObject[]
  /** The names of its folder entries, which many archives leave out. */
  folders: string[]
  /** Inflates one entry, checking its CRC32 and stopping as soon as any size limit is passed. */
  read(entry: JSZip.JSZipObject): Promise<Buffer>
  /** Streams one entry without buffering it, checking size limits and CRC32; returns byte count. */
  verify(entry: JSZip.JSZipObject): Promise<number>
  /** Bytes inflated so far, those of entries given up on included. */
  inflatedBytes(): number
}

export async function openZip(
  zipPath: string,
  limits: ZipLimits = BOT_ZIP_LIMITS,
): Promise<ZipReader> {
  const info = await stat(zipPath)
  if (!info.isFile() || info.size > limits.fileBytes) {
    throw new ZipLimitError(
      'file',
      `Archive exceeds maximum allowed size (${megabytes(limits.fileBytes)})`,
    )
  }
  const bytes = await readFile(zipPath)
  assertRecordCount(bytes, limits.records)
  const { default: JSZip } = await import('jszip')
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: false })
  const entries = Object.values(zip.files).filter((entry) => !entry.dir)
  const folders = Object.values(zip.files).flatMap((entry) => (entry.dir ? [entry.name] : []))
  if (entries.length > limits.entries) {
    throw new ZipLimitError('entries', `Archive contains more than ${limits.entries} entries`)
  }

  let inflated = 0
  const streamEntry = (
    entry: JSZip.JSZipObject,
    collect: boolean,
  ): Promise<{ bytes: number; buffer: Buffer | null }> =>
    new Promise((resolve, reject) => {
      const expectedCrc = (entry as unknown as DeclaredZipEntry)._data?.crc32
      const chunks: Uint8Array[] = []
      let entryBytes = 0
      let crc = 0
      let settled = false
      // JSZip's typings leave this out. Unlike `nodeStream`, it buffers nothing after a pause.
      const stream = (entry as unknown as DeclaredZipEntry).internalStream('uint8array')
      const stop = (error: Error): void => {
        settled = true
        chunks.length = 0
        stream.pause()
        reject(error)
      }
      stream.on('data', (chunk) => {
        // One compressed chunk can still inflate to many of these after the pause.
        if (settled) return
        entryBytes += chunk.byteLength
        inflated += chunk.byteLength
        if (entryBytes > limits.entryBytes) {
          stop(
            new ZipLimitError(
              'entry',
              `Archive entry "${entry.name}" exceeds maximum size (${megabytes(limits.entryBytes)})`,
            ),
          )
        } else if (inflated > limits.totalBytes) {
          stop(
            new ZipLimitError(
              'total',
              `Archive uncompressed size exceeds maximum limit (${megabytes(limits.totalBytes)})`,
            ),
          )
        } else {
          crc = crc32(chunk, crc)
          if (collect) chunks.push(chunk)
        }
      })
      stream.on('error', (error) => {
        if (!settled) stop(error)
      })
      stream.on('end', () => {
        if (settled) return
        // JSZip omits `_data.crc32` for 0-byte entries because it replaces their CompressedObject.
        const validCrc =
          typeof expectedCrc === 'number'
            ? expectedCrc >>> 0 === crc >>> 0
            : expectedCrc === undefined && entryBytes === 0
        if (!validCrc) {
          stop(new Error(`Archive entry "${entry.name}" failed CRC32 check (corrupted archive)`))
          return
        }
        settled = true
        resolve({ bytes: entryBytes, buffer: collect ? Buffer.concat(chunks, entryBytes) : null })
      })
      stream.resume()
    })

  const read = (entry: JSZip.JSZipObject): Promise<Buffer> =>
    streamEntry(entry, true).then((result) => result.buffer!)

  const verify = (entry: JSZip.JSZipObject): Promise<number> =>
    streamEntry(entry, false).then((result) => result.bytes)

  return { entries, folders, read, verify, inflatedBytes: () => inflated }
}
