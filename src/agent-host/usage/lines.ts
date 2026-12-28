// Reading the complete lines a log gained since its cursor, from a plain file or a zstd one.
// A last line without its newline is left for the next scan, since the agent may still be
// writing it.

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { pipeline } from 'node:stream'
import { createZstdDecompress } from 'node:zlib'
import type { FileCursor } from './model'

/** The bytes before a cursor's offset that must still match for the file to count as appended. */
export const TAIL_BYTES = 4096
const NEWLINE = 0x0a
/** How far a zstd log may inflate; a larger one is left unread, as a damaged one is. */
export const MAX_INFLATED = 2 ** 30
/** Maximum bytes retained for a single line; longer lines are skipped until the next newline. */
export const MAX_LINE_BYTES = 16 * 1024 * 1024
/** A compressed log goes on past `limit`; reading it again ends the same way until it changes. */
export class TooLargeError extends Error {
  constructor(limit: number) {
    super(`it inflates to more than ${limit} bytes`)
  }
}

/** The inflated chunk size: the line loop yields to the worker's requests between chunks. */
const ZSTD_CHUNK = 1 << 18

/** A log's bytes: a plain file read in place, or a compressed one inflated as it is read. */
export interface ByteSource {
  /** The byte count; null for a zstd log until it has been inflated to its end. */
  readonly length: number | null
  /** Whether a zstd log was inflated only up to its limit, with more after it. */
  readonly cut?: boolean
  /** Up to `length` bytes from `position`, fewer past the end. */
  read(position: number, length: number): Promise<Buffer>
  chunks(start: number, signal?: AbortSignal): AsyncIterable<Buffer>
}

export function fileSource(path: string, length: number): ByteSource {
  return {
    length,
    async read(position, size) {
      const handle = await open(path, 'r')
      try {
        const buffer = Buffer.alloc(size)
        const { bytesRead } = await handle.read(buffer, 0, size, position)
        return buffer.subarray(0, bytesRead)
      } finally {
        await handle.close()
      }
    },
    chunks(start, signal) {
      if (start >= length) return emptyChunks()
      // `end` is inclusive; bytes appended after `stat` are left for the next scan.
      return createReadStream(path, { start, end: length - 1, highWaterMark: 1 << 20, signal })
    },
  }
}

export function bufferSource(buffer: Buffer): ByteSource {
  return {
    length: buffer.length,
    read: (position, size) => Promise.resolve(buffer.subarray(position, position + size)),
    async *chunks(start) {
      if (start < buffer.length) yield buffer.subarray(start)
    },
  }
}

async function* emptyChunks(): AsyncIterable<Buffer> {}

/**
 * A zstd log, inflated from its start at each pass and never held whole. The last two chunks of
 * the latest pass are kept, so the tail hash and a last line after a read need no other pass.
 * One that inflates past `limit` throws there, or ends there with `cutAtLimit`.
 */
export function zstdSource(path: string, limit = MAX_INFLATED, cutAtLimit = false): ByteSource {
  let length: number | null = null
  let cut = false
  let kept: { at: number; chunk: Buffer }[] = []

  async function* inflate(signal?: AbortSignal): AsyncGenerator<{ at: number; chunk: Buffer }> {
    const input = createReadStream(path, signal ? { signal } : {})
    // Errors reach the loop below through the output stream.
    const output = pipeline(input, createZstdDecompress({ chunkSize: ZSTD_CHUNK }), () => {})
    let at = 0
    kept = []
    try {
      for await (const whole of output as AsyncIterable<Buffer>) {
        const over = at + whole.length > limit
        if (over && !cutAtLimit) throw new TooLargeError(limit)
        const chunk = over ? whole.subarray(0, limit - at) : whole
        kept = [...kept.slice(-1), { at, chunk }]
        yield { at, chunk }
        at += chunk.length
        cut = over
        if (over) break
      }
      length = at
    } finally {
      output.destroy()
    }
  }

  const fromKept = (position: number, end: number): Buffer | null => {
    const first = kept[0]
    const last = kept.at(-1)
    if (!first || !last) return null
    const keptEnd = last.at + last.chunk.length
    const stop = length === keptEnd ? Math.min(end, keptEnd) : end
    if (position < first.at || stop > keptEnd) return null
    return Buffer.concat(
      kept.map(({ at, chunk }) =>
        chunk.subarray(Math.max(position - at, 0), Math.max(Math.min(stop - at, chunk.length), 0)),
      ),
    )
  }

  return {
    get length() {
      return length
    },
    get cut() {
      return cut
    },
    async read(position, size) {
      const end = position + size
      const ready = fromKept(position, end)
      if (ready) return ready
      const parts: Buffer[] = []
      for await (const { at, chunk } of inflate()) {
        const from = Math.max(position - at, 0)
        const to = Math.min(end - at, chunk.length)
        if (to > from) parts.push(chunk.subarray(from, to))
        if (at + chunk.length >= end) break
      }
      return Buffer.concat(parts)
    },
    async *chunks(start, signal) {
      for await (const { at, chunk } of inflate(signal)) {
        if (at + chunk.length <= start) continue
        yield at >= start ? chunk : chunk.subarray(start - at)
      }
    },
  }
}

export interface OpenedLog {
  source: ByteSource
  size: number
  mtimeNs: bigint
}

export interface OpenLogOptions {
  /** How far a zstd log may inflate. */
  limit?: number
  /** Ends a zstd log at the limit, with `cut` set, instead of failing there. */
  cutAtLimit?: boolean
}

/** Opens a log for reading; a `.zst` file is inflated as it is read, and its size is the compressed one. */
export async function openLog(path: string, options: OpenLogOptions = {}): Promise<OpenedLog> {
  const info = await stat(path, { bigint: true })
  const size = Number(info.size)
  const source = path.endsWith('.zst')
    ? zstdSource(path, options.limit, options.cutAtLimit)
    : fileSource(path, size)
  return { source, size, mtimeNs: info.mtimeNs }
}

/** Whether the file is exactly as its cursor saw it; time alone misses an append in one tick. */
export function unchanged(cursor: FileCursor | null, size: number, mtimeNs: bigint): boolean {
  return cursor !== null && cursor.size === size && cursor.mtimeNs === mtimeNs
}

/** 32 bits of a hash of the `TAIL_BYTES` before `offset`; null at the start of the file. */
export async function tailHash(source: ByteSource, offset: number): Promise<number | null> {
  return (await tailBytes(source, offset))?.hash ?? null
}

async function tailBytes(
  source: ByteSource,
  offset: number,
): Promise<{ hash: number; whole: boolean } | null> {
  if (offset <= 0) return null
  const start = Math.max(0, offset - TAIL_BYTES)
  const bytes = await source.read(start, offset - start)
  const hash = createHash('sha1').update(bytes).digest().readUInt32BE(0)
  return { hash, whole: bytes.length === offset - start }
}

/**
 * Where reading resumes: the cursor's offset while the bytes before it are unchanged, else 0,
 * since a shorter file or a different tail means it was rewritten.
 */
export async function resumeOffset(
  source: ByteSource,
  cursor: Pick<FileCursor, 'offset' | 'tail'> | null,
): Promise<number> {
  if (!cursor || cursor.offset <= 0) return 0
  if (source.length !== null && cursor.offset > source.length) return 0
  const tail = await tailBytes(source, cursor.offset)
  return tail?.whole && tail.hash === cursor.tail ? cursor.offset : 0
}

export interface EachLineOptions {
  /** Only lines holding one of these are decoded and passed on; the rest are skipped unread. */
  contains?: string | readonly string[]
  /** Maximum bytes buffered for one line before switching to skipping mode until the next newline. */
  maxLineBytes?: number
  signal?: AbortSignal
}

/**
 * Calls `line` with every complete line from `start`, without its newline, and the offset just
 * past it. Resolves with the offset after the last complete line (or skipped oversized bytes).
 */
export async function eachLine(
  source: ByteSource,
  start: number,
  line: (text: string, end: number) => void,
  options: EachLineOptions = {},
): Promise<number> {
  const wanted = typeof options.contains === 'string' ? [options.contains] : options.contains
  const needles = wanted?.length ? wanted.map((text) => Buffer.from(text)) : null
  const holdsNeedle = (bytes: Buffer): boolean =>
    needles === null || needles.some((needle) => bytes.indexOf(needle) >= 0)
  const overlapLen = Math.max(0, ...(needles ?? []).map((needle) => needle.length - 1))
  const maxLineBytes =
    options.maxLineBytes !== undefined && Number.isFinite(options.maxLineBytes)
      ? Math.max(0, Math.floor(options.maxLineBytes))
      : MAX_LINE_BYTES
  let carryParts: Buffer[] = []
  let carryLen = 0
  let carryMatched = false
  let carryTail: Buffer | null = null
  let skipping = false
  let offset = start

  const checkPieceMatchesNeedle = (piece: Buffer): boolean => {
    if (!needles) return true
    if (carryMatched) return true
    if (piece.length === 0) return false
    if (holdsNeedle(piece)) return true
    if (carryTail && overlapLen > 0) {
      const head = piece.subarray(0, Math.min(piece.length, overlapLen))
      if (holdsNeedle(Buffer.concat([carryTail, head], carryTail.length + head.length))) return true
    }
    return false
  }

  const updateCarryTail = (piece: Buffer): void => {
    if (overlapLen === 0 || carryMatched || piece.length === 0) return
    if (piece.length >= overlapLen) {
      carryTail = Buffer.from(piece.subarray(piece.length - overlapLen))
    } else if (carryTail) {
      const joined = Buffer.concat([carryTail, piece], carryTail.length + piece.length)
      carryTail =
        joined.length > overlapLen
          ? Buffer.from(joined.subarray(joined.length - overlapLen))
          : joined
    } else {
      carryTail = Buffer.from(piece)
    }
  }

  for await (const rawChunk of source.chunks(start, options.signal)) {
    options.signal?.throwIfAborted()
    const chunk = rawChunk as Buffer
    let from = 0
    for (;;) {
      const newline = chunk.indexOf(NEWLINE, from)
      if (newline < 0) {
        if (from < chunk.length) {
          if (skipping) {
            offset += chunk.length - from
          } else {
            const piece = from === 0 ? chunk : chunk.subarray(from)
            if (carryLen + piece.length > maxLineBytes) {
              // Drop buffered slices immediately and advance `offset` across the oversized line
              // so later polls do not re-read an unterminated giant line from the beginning.
              offset += carryLen + piece.length
              carryParts = []
              carryLen = 0
              carryMatched = false
              carryTail = null
              skipping = true
            } else {
              if (needles && !carryMatched) {
                if (checkPieceMatchesNeedle(piece)) {
                  carryMatched = true
                  carryTail = null
                } else {
                  updateCarryTail(piece)
                }
              }
              // Only retain unfinished slices while within `maxLineBytes`. Concatenating once at
              // the delimiter keeps copies O(n) linear.
              carryParts.push(piece)
              carryLen += piece.length
            }
          }
        }
        break
      }
      if (skipping) {
        offset += newline - from + 1
        skipping = false
        from = newline + 1
        continue
      }
      const piece = chunk.subarray(from, newline)
      if (carryParts.length > 0) {
        const totalLen = carryLen + piece.length
        const end = offset + totalLen + 1
        if (totalLen > 0 && totalLen <= maxLineBytes) {
          const matched = carryMatched || checkPieceMatchesNeedle(piece)
          if (matched) {
            if (piece.length > 0) carryParts.push(piece)
            const joined = Buffer.concat(carryParts, totalLen)
            line(joined.toString('utf8').replace(/\r$/, ''), end)
          }
        }
        carryParts = []
        carryLen = 0
        carryMatched = false
        carryTail = null
        offset = end
      } else {
        const end = offset + piece.length + 1
        if (piece.length > 0 && piece.length <= maxLineBytes && holdsNeedle(piece)) {
          line(piece.toString('utf8').replace(/\r$/, ''), end)
        }
        offset = end
      }
      from = newline + 1
    }
  }
  return offset
}
