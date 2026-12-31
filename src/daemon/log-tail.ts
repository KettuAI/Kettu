// The lines written to a log from now on, for `kettu logs --follow`. The file stays open, so what
// is written to it before a rotation (src/shared/log/rotating-file.ts) is still read after it was
// renamed or removed; the files that came after it are read whole.

import { promises as fs, type BigIntStats } from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { LOG_LIMITS } from '@shared/log/process-log'

const READ_BYTES = 64 * 1024
/** Default byte cap per `read()` / `readBatch()` call so large backlogs emit incrementally. */
export const DEFAULT_MAX_READ_BYTES = 1024 * 1024
/** Default complete-line cap per `read()` / `readBatch()` call, checked between chunks. */
export const DEFAULT_MAX_READ_LINES = 4096

export interface LogTailReadOptions {
  /** Stops draining between read chunks once aborted. */
  signal?: AbortSignal
  /** Maximum bytes to read in this call (defaults to `DEFAULT_MAX_READ_BYTES`). */
  maxBytes?: number
  /** Maximum complete lines to emit in this call, checked between chunks. */
  maxLines?: number
}

interface OpenFile {
  handle: fs.FileHandle
  stat: BigIntStats
}

interface DrainBudget {
  maxBytes: number
  maxLines: number
  bytesRead: number
  linesEmitted: number
  signal?: AbortSignal
}

interface DrainResult {
  finished: boolean
  hasMore: boolean
  aborted: boolean
}

const same = (a: BigIntStats, b: BigIntStats): boolean => a.ino === b.ino && a.dev === b.dev

export class LogTail {
  private handle: fs.FileHandle | null = null
  private offset = 0
  private decoder = new StringDecoder('utf8')
  private rest = ''
  /** Rotated files last written before this are older than what was read. */
  private since: bigint

  /** `fileAt(0)` is the log, and `fileAt(1)` and up its rotations, the newest first. */
  constructor(
    private readonly fileAt: (index: number) => string,
    since = BigInt(Date.now()) * 1_000_000n,
  ) {
    this.since = since
  }

  /** Leaves out what the log holds already. */
  async start(): Promise<void> {
    const file = await this.open(0)
    if (!file) return
    this.handle = file.handle
    this.offset = Number(file.stat.size)
  }

  /**
   * Reads every existing rotation and the active log from its start, oldest first, and keeps the
   * newest file open at the exact byte offset read so later `read()` calls continue without gap
   * or duplication.
   */
  async readAll(
    rotations: number,
    onLine: (line: string) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const found: OpenFile[] = []
    // Rotation shifts files to higher indexes, so scanning upward meets every file without
    // missing one that rotates while scanning.
    for (const index of await this.candidates(rotations, LOG_LIMITS.files + 2)) {
      const file = await this.open(index)
      if (!file) {
        if (typeof index === 'number' && index > rotations + 1) break
        continue
      }
      if (found.some(({ stat }) => same(stat, file.stat))) {
        await file.handle.close().catch(() => undefined)
      } else {
        found.push(file)
      }
    }
    if (!this.handle && found.length === 0) this.since = 0n
    const ordered = found.reverse()
    let taken = 0
    try {
      for (let i = 0; i < ordered.length; i++) {
        if (signal?.aborted) break
        if (this.handle !== null) {
          this.flushTail(onLine)
          await this.close()
        }
        this.handle = ordered[i]!.handle
        taken = i + 1
        const isLast = i === ordered.length - 1
        const result = await this.drain(onLine, !isLast, {
          maxBytes: Infinity,
          maxLines: Infinity,
          bytesRead: 0,
          linesEmitted: 0,
          signal,
        })
        if (result.aborted) break
      }
    } finally {
      for (let i = taken; i < ordered.length; i++) {
        await ordered[i]!.handle.close().catch(() => undefined)
      }
    }
  }

  /**
   * Streams whole lines written since the last call to `onLine`, bounded by the active file's
   * initial snapshot size and the batch byte/line caps. Returns `true` when more unread data
   * remains ready in the current snapshot or rotations for an immediate follow-up batch.
   */
  async readBatch(
    rotations: number,
    onLine: (line: string) => void,
    options?: LogTailReadOptions,
  ): Promise<boolean> {
    const budget: DrainBudget = {
      maxBytes: options?.maxBytes ?? DEFAULT_MAX_READ_BYTES,
      maxLines: options?.maxLines ?? DEFAULT_MAX_READ_LINES,
      bytesRead: 0,
      linesEmitted: 0,
      signal: options?.signal,
    }
    if (budget.signal?.aborted) return false
    const newer = (await this.newer(rotations)).reverse()
    let taken = 0
    try {
      // When newer files exist, the open file has already rotated away and is written to no more,
      // so drain it to true EOF before switching; otherwise stop at the initial snapshot size.
      const first = await this.drain(onLine, newer.length > 0, budget)
      if (first.aborted) return false
      if (!first.finished) return first.hasMore

      for (let i = 0; i < newer.length; i++) {
        if (budget.signal?.aborted) return false
        if (this.handle !== null) {
          this.flushTail(onLine)
          await this.close()
        }
        this.handle = newer[i]!.handle
        taken = i + 1
        const isLast = i === newer.length - 1
        const result = await this.drain(onLine, !isLast, budget)
        if (result.aborted) return false
        if (!result.finished) return result.hasMore
      }
      return false
    } finally {
      for (let i = taken; i < newer.length; i++) {
        await newer[i]!.handle.close().catch(() => undefined)
      }
    }
  }

  /** The whole lines written since the last call; `rotations` is the highest index there is. */
  async read(rotations: number, options?: LogTailReadOptions): Promise<string[]> {
    const lines: string[] = []
    await this.readBatch(rotations, (line) => void lines.push(line), options)
    return lines
  }

  async close(): Promise<void> {
    const { handle } = this
    this.handle = null
    this.restart()
    await handle?.close().catch(() => undefined)
  }

  private restart(): void {
    this.offset = 0
    this.decoder = new StringDecoder('utf8')
    this.rest = ''
  }

  private flushTail(onLine: (line: string) => void): void {
    const tail = this.rest + this.decoder.end()
    this.rest = ''
    if (tail !== '') onLine(tail)
  }

  private async candidates(rotations: number, limit = rotations + 2): Promise<(number | string)[]> {
    if (rotations < LOG_LIMITS.files) return [...Array(limit).keys()]
    const slots = [...Array(LOG_LIMITS.files).keys()]

    const { dir, base } = path.parse(this.fileAt(1))
    const second = path.basename(this.fileAt(2))
    const offset = base.split('').findIndex((char, i) => char !== second[i])
    const prefix = base.slice(0, offset)
    const suffix = base.slice(offset + 1)
    const format = (i: number | bigint) => path.join(dir, `${prefix}${i}${suffix}`)
    if (![1, 10, rotations].every((i) => format(i) === path.normalize(this.fileAt(i)))) return slots

    const list = () => fs.readdir(dir || '.')
    const onError = (e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? null : Promise.reject(e))
    const names = await list().catch(list).catch(onError)
    if (!names) return []
    const indexes = new Set(slots.map(BigInt))
    for (const file of names) {
      if (!file.startsWith(prefix) || !file.endsWith(suffix)) continue
      const digits = file.slice(offset, file.length - suffix.length)
      if (!/^[1-9]\d*$/.test(digits)) continue
      const index = BigInt(digits)
      indexes.add(index)
      indexes.add(index + 1n)
    }
    const sorted = [...indexes].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    const exact = (i: bigint, n = Number(i)) => String(n) === String(i) && BigInt(n) === i
    return sorted.map((i) => (exact(i) ? this.fileAt(Number(i)) : format(i)))
  }

  private async open(index: number | string): Promise<OpenFile | null> {
    const file = typeof index === 'number' ? this.fileAt(index) : index
    const handle = await fs.open(file, 'r').catch(() => null)
    const stat = await handle?.stat({ bigint: true }).catch(() => null)
    if (handle && stat) return { handle, stat }
    await handle?.close().catch(() => undefined)
    return null
  }

  /**
   * The files that came after the open one, the newest first. A rotation moves files to a higher
   * index, so going up meets each of them, some twice, even while one is under way.
   */
  private async newer(rotations: number): Promise<OpenFile[]> {
    const own = (await this.handle?.stat({ bigint: true }).catch(() => null)) ?? null
    if (own && rotations >= LOG_LIMITS.files) {
      const active = await fs.stat(this.fileAt(0), { bigint: true }).catch(() => null)
      if (active && same(active, own)) return []
    }
    const found: (OpenFile & { index: number })[] = []
    // One more than was listed, as another rotation may have happened since.
    for (const [index, candidate] of (await this.candidates(rotations)).entries()) {
      const file = await this.open(candidate)
      if (!file) continue
      if (own !== null && same(file.stat, own)) {
        await file.handle.close().catch(() => undefined)
        return found
      }
      if (found.some(({ stat }) => same(stat, file.stat))) {
        await file.handle.close().catch(() => undefined)
      } else {
        found.push({ ...file, index })
      }
    }
    // Without the open file in sight, its rotations being gone, older ones are told by time. Files
    // written at once may have the same one, which leaves none out.
    const since = own?.mtimeNs ?? this.since
    const newer: OpenFile[] = []
    for (const file of found) {
      if (file.index === 0 || file.stat.mtimeNs >= since) newer.push(file)
      else await file.handle.close().catch(() => undefined)
    }
    return newer
  }

  /**
   * Reads the open file up to its true EOF (for rotated files that are no longer written to) or
   * up to the snapshot size measured at entry (for the active log), respecting batch caps and
   * checking `signal` between chunks.
   */
  private async drain(
    onLine: (line: string) => void,
    toEof: boolean,
    budget: DrainBudget,
  ): Promise<DrainResult> {
    const { handle } = this
    if (!handle) return { finished: true, hasMore: false, aborted: false }
    if (budget.signal?.aborted) return { finished: false, hasMore: false, aborted: true }
    const size = (await handle.stat().catch(() => null))?.size ?? 0
    // Emptied in place.
    if (size < this.offset) this.restart()

    if (!toEof) {
      const snapshotEnd = size
      if (this.offset >= snapshotEnd) return { finished: true, hasMore: false, aborted: false }
      const remainingBytes = budget.maxBytes - budget.bytesRead
      if (remainingBytes <= 0 || budget.linesEmitted >= budget.maxLines) {
        return { finished: false, hasMore: true, aborted: false }
      }
      const limit = Number.isFinite(remainingBytes)
        ? Math.min(snapshotEnd, this.offset + remainingBytes)
        : snapshotEnd
      const buffer = Buffer.allocUnsafe(Math.min(READ_BYTES, limit - this.offset))
      while (this.offset < limit) {
        if (budget.signal?.aborted) return { finished: false, hasMore: false, aborted: true }
        const want = Math.min(buffer.length, limit - this.offset)
        const { bytesRead } = await handle
          .read(buffer, 0, want, this.offset)
          .catch(() => ({ bytesRead: 0 }))
        if (bytesRead === 0) return { finished: true, hasMore: false, aborted: false }
        this.offset += bytesRead
        budget.bytesRead += bytesRead
        const parts = (this.rest + this.decoder.write(buffer.subarray(0, bytesRead))).split('\n')
        this.rest = parts.pop()!
        for (const part of parts) {
          onLine(part)
          budget.linesEmitted++
        }
        if (budget.signal?.aborted) return { finished: false, hasMore: false, aborted: true }
        if (budget.linesEmitted >= budget.maxLines) {
          const hasMore = this.offset < snapshotEnd
          return { finished: !hasMore, hasMore, aborted: false }
        }
      }
      const hasMore = this.offset < snapshotEnd
      return { finished: !hasMore, hasMore, aborted: false }
    }

    const initialRemaining = budget.maxBytes - budget.bytesRead
    if (initialRemaining <= 0 || budget.linesEmitted >= budget.maxLines) {
      return { finished: false, hasMore: true, aborted: false }
    }
    const buffer = Buffer.allocUnsafe(
      Number.isFinite(initialRemaining) ? Math.min(READ_BYTES, initialRemaining) : READ_BYTES,
    )
    for (;;) {
      if (budget.signal?.aborted) return { finished: false, hasMore: false, aborted: true }
      const remainingBytes = budget.maxBytes - budget.bytesRead
      if (remainingBytes <= 0 || budget.linesEmitted >= budget.maxLines) {
        return { finished: false, hasMore: true, aborted: false }
      }
      const want = Number.isFinite(remainingBytes)
        ? Math.min(buffer.length, remainingBytes)
        : buffer.length
      const { bytesRead } = await handle
        .read(buffer, 0, want, this.offset)
        .catch(() => ({ bytesRead: 0 }))
      if (bytesRead === 0) return { finished: true, hasMore: false, aborted: false }
      this.offset += bytesRead
      budget.bytesRead += bytesRead
      const parts = (this.rest + this.decoder.write(buffer.subarray(0, bytesRead))).split('\n')
      this.rest = parts.pop()!
      for (const part of parts) {
        onLine(part)
        budget.linesEmitted++
      }
      if (budget.signal?.aborted) return { finished: false, hasMore: false, aborted: true }
      if (budget.linesEmitted >= budget.maxLines) {
        return { finished: false, hasMore: true, aborted: false }
      }
    }
  }
}
