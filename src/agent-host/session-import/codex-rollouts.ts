// Read-only access to Codex rollouts, plain (`.jsonl`) or compressed by Codex (`.jsonl.zst`).
// A compressed one is inflated in memory as it is read, never onto the disk.

import { open, stat } from 'node:fs/promises'
import { MAX_INFLATED, zstdSource } from '../usage/lines'
import {
  MAX_REPLICA_FILE_BYTES,
  readBoundedHeadTail,
  readTextBounded,
  type HeadTailSlice,
} from './bounded-io'

const ZSTD_MAGIC = 0xfd2fb528
/** Skippable frames have any of the 16 magics that start with these 28 bits. */
const SKIPPABLE_MAGIC = 0x184d2a50
/** The most one block of a zstd frame inflates to. */
const MAX_BLOCK_BYTES = 128 * 1024
const WINDOW_BYTES = 256 * 1024

export function isCompressedRollout(file: string): boolean {
  return file.endsWith('.zst')
}

export type CompressedState = 'ok' | 'too_large' | 'unreadable'

interface FrameWalk {
  /** False for a file that is damaged or ends before its last frame does. */
  complete: boolean
  /** The most the frames can inflate to; the walk ends once it passes the limit. */
  mostBytes: number
}

/** Steps through the block headers of a zstd file, which needs no inflating. */
async function walkFrames(file: string, limit: number): Promise<FrameWalk> {
  const handle = await open(file, 'r')
  try {
    const { size } = await handle.stat()
    let buffer: Buffer = Buffer.alloc(0)
    let bufferAt = 0
    const bytes = async (position: number, length: number): Promise<Buffer | null> => {
      if (position + length > size) return null
      if (position < bufferAt || position + length > bufferAt + buffer.length) {
        const next = Buffer.allocUnsafe(Math.min(WINDOW_BYTES, size - position))
        const { bytesRead } = await handle.read(next, 0, next.length, position)
        buffer = next.subarray(0, bytesRead)
        bufferAt = position
        if (bytesRead < length) return null
      }
      return buffer.subarray(position - bufferAt, position - bufferAt + length)
    }

    let position = 0
    let mostBytes = 0
    const damaged = (): FrameWalk => ({ complete: false, mostBytes })
    while (position < size) {
      const magic = (await bytes(position, 4))?.readUInt32LE(0)
      if (magic === undefined) return damaged()
      position += 4
      if ((magic & 0xfffffff0) >>> 0 === SKIPPABLE_MAGIC) {
        const length = (await bytes(position, 4))?.readUInt32LE(0)
        if (length === undefined || position + 4 + length > size) return damaged()
        position += 4 + length
        continue
      }
      const descriptor = magic === ZSTD_MAGIC ? (await bytes(position, 1))?.[0] : undefined
      if (descriptor === undefined) return damaged()
      const singleSegment = (descriptor & 0x20) !== 0
      const sizeFlag = descriptor >> 6
      const sizeBytes = sizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << sizeFlag
      const dictionaryBytes = [0, 1, 2, 4][descriptor & 3]!
      position += 1 + (singleSegment ? 0 : 1) + dictionaryBytes + sizeBytes
      for (;;) {
        const block = (await bytes(position, 3))?.readUIntLE(0, 3)
        const type = block === undefined ? 3 : (block >> 1) & 3
        if (block === undefined || type === 3) return damaged()
        const length = block >> 3
        // A repeated byte is stored once; a compressed block does not tell what it inflates to.
        position += 3 + (type === 1 ? 1 : length)
        mostBytes += type === 2 ? MAX_BLOCK_BYTES : length
        if (mostBytes > limit) return { complete: true, mostBytes }
        if ((block & 1) !== 0) break
      }
      if ((descriptor & 4) !== 0) position += 4
      if (position > size) return damaged()
    }
    return { complete: mostBytes > 0, mostBytes }
  } finally {
    await handle.close()
  }
}

/**
 * Whether a compressed rollout can be read, by its block headers alone unless those allow for
 * more than `limit`: then it is inflated, up to the limit and keeping nothing.
 */
export async function checkCompressedRollout(
  file: string,
  limit = MAX_INFLATED,
): Promise<CompressedState> {
  try {
    const { complete, mostBytes } = await walkFrames(file, limit)
    if (!complete) return 'unreadable'
    if (mostBytes <= limit) return 'ok'
    let inflated = 0
    // The source has a limit of its own, whose error could not be told from a damaged file's.
    for await (const chunk of zstdSource(file, Infinity).chunks(0)) {
      inflated += chunk.length
      if (inflated > limit) return 'too_large'
    }
    return 'ok'
  } catch {
    return 'unreadable'
  }
}

/** The first `headBytes` of a rollout. A compressed one's tail stays empty: it is not looked for. */
export async function readRolloutHead(
  file: string,
  headBytes: number,
): Promise<HeadTailSlice | null> {
  if (!isCompressedRollout(file)) return readBoundedHeadTail(file, headBytes, 0)
  try {
    const { size, mtimeMs, birthtimeMs } = await stat(file)
    const bytes = await zstdSource(file).read(0, headBytes + 1)
    const whole = bytes.length <= headBytes
    const head = bytes.subarray(0, headBytes).toString('utf8')
    return {
      size,
      mtimeMs,
      birthtimeMs: birthtimeMs > 0 ? birthtimeMs : mtimeMs,
      head,
      tail: whole ? head : '',
      whole,
    }
  } catch {
    return null
  }
}

/**
 * The start and the end of a rollout. A compressed one is inflated whole for its end, and has
 * none when it turns out too large or damaged on the way.
 */
export async function readRolloutHeadTail(
  file: string,
  headBytes: number,
  tailBytes: number,
  limit = MAX_INFLATED,
): Promise<HeadTailSlice | null> {
  if (!isCompressedRollout(file)) return readBoundedHeadTail(file, headBytes, tailBytes)
  const slice = await readRolloutHead(file, headBytes)
  if (!slice || slice.whole) return slice
  try {
    const kept: Buffer[] = []
    let keptBytes = 0
    for await (const chunk of zstdSource(file, limit).chunks(0)) {
      kept.push(chunk)
      keptBytes += chunk.length
      while (keptBytes - kept[0]!.length >= tailBytes) keptBytes -= kept.shift()!.length
    }
    const end = Buffer.concat(kept)
    return { ...slice, tail: end.subarray(Math.max(0, end.length - tailBytes)).toString('utf8') }
  } catch {
    return slice
  }
}

/** The first `maxBytes` of a rollout as text; null when it cannot be read that far. */
export async function readRolloutText(
  file: string,
  maxBytes = MAX_REPLICA_FILE_BYTES,
): Promise<string | null> {
  if (!isCompressedRollout(file)) return readTextBounded(file, maxBytes)
  try {
    return (await zstdSource(file).read(0, maxBytes)).toString('utf8')
  } catch {
    return null
  }
}

/** The rollout of `files` that was written last, the plain one of two that Codex keeps in step. */
export async function newestRollout(files: readonly string[]): Promise<string | undefined> {
  if (files.length < 2) return files[0]
  const times = await Promise.all(
    files.map(async (file) => ({
      file,
      mtimeMs: await stat(file).then(
        (info) => info.mtimeMs,
        () => -1,
      ),
    })),
  )
  return times.reduce((a, b) => (isNewerRollout(b, a) ? b : a)).file
}

export function isNewerRollout(
  a: { file: string; mtimeMs: number },
  b: { file: string; mtimeMs: number },
): boolean {
  if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs > b.mtimeMs
  return !isCompressedRollout(a.file) && isCompressedRollout(b.file)
}
