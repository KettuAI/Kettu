// Bounded reader for offline Bot `.zip` archives. Every limit is enforced on what is actually
// read: the sizes and counts an archive declares about itself are never trusted.

import { readFile, stat } from 'node:fs/promises'
import JSZip from 'jszip'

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
    at +=
      CENTRAL_RECORD_BYTES +
      bytes.readUInt16LE(at + 28) +
      bytes.readUInt16LE(at + 30) +
      bytes.readUInt16LE(at + 32)
  }
}

export interface ZipReader {
  /** The archive's files, without its folder entries. */
  entries: JSZip.JSZipObject[]
  /** The names of its folder entries, which many archives leave out. */
  folders: string[]
  /** Inflates one entry, stopping as soon as it or the archive as a whole passes its limit. */
  read(entry: JSZip.JSZipObject): Promise<Buffer>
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
  const zip = await JSZip.loadAsync(bytes)
  const entries = Object.values(zip.files).filter((entry) => !entry.dir)
  const folders = Object.values(zip.files).flatMap((entry) => (entry.dir ? [entry.name] : []))
  if (entries.length > limits.entries) {
    throw new ZipLimitError('entries', `Archive contains more than ${limits.entries} entries`)
  }

  let inflated = 0
  const read = (entry: JSZip.JSZipObject): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      const chunks: Uint8Array[] = []
      let entryBytes = 0
      let settled = false
      // JSZip's typings leave this out. Unlike `nodeStream`, it buffers nothing after a pause.
      const stream = (
        entry as unknown as {
          internalStream(type: 'uint8array'): JSZip.JSZipStreamHelper<Uint8Array>
        }
      ).internalStream('uint8array')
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
          chunks.push(chunk)
        }
      })
      stream.on('error', (error) => {
        if (!settled) stop(error)
      })
      stream.on('end', () => {
        if (settled) return
        settled = true
        resolve(Buffer.concat(chunks))
      })
      stream.resume()
    })

  return { entries, folders, read, inflatedBytes: () => inflated }
}
