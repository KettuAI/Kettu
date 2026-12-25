// The lines written to a log from now on, for `kettu logs --follow`. The file stays open, so what
// is written to it before a rotation (src/shared/log/rotating-file.ts) is still read after it was
// renamed or removed; the files that came after it are read whole.

import { promises as fs, type BigIntStats } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'

const READ_BYTES = 256 * 1024

interface OpenFile {
  handle: fs.FileHandle
  stat: BigIntStats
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
  async readAll(rotations: number, onLine: (line: string) => void): Promise<void> {
    const found: OpenFile[] = []
    // Rotation shifts files to higher indexes, so scanning upward meets every file without
    // missing one that rotates while scanning.
    for (let index = 0; ; index++) {
      const file = await this.open(index)
      if (!file) {
        if (index > rotations + 1) break
        continue
      }
      if (found.some(({ stat }) => same(stat, file.stat))) {
        await file.handle.close().catch(() => undefined)
      } else {
        found.push(file)
      }
    }
    const ordered = found.reverse()
    let taken = 0
    try {
      for (const entry of ordered) {
        if (this.handle !== null) {
          if (this.rest !== '') onLine(this.rest)
          await this.close()
        }
        this.handle = entry.handle
        taken++
        await this.drain(onLine)
      }
    } catch (error) {
      for (let i = taken; i < ordered.length; i++) {
        await ordered[i]!.handle.close().catch(() => undefined)
      }
      throw error
    }
  }

  /** The whole lines written since the last call; `rotations` is the highest index there is. */
  async read(rotations: number): Promise<string[]> {
    const lines: string[] = []
    const push = (line: string): void => void lines.push(line)
    const newer = await this.newer(rotations)
    // Only now, as the file is written to no more once there are newer ones.
    await this.drain(push)
    for (const { handle } of newer.reverse()) {
      if (this.rest !== '') lines.push(this.rest)
      await this.close()
      this.handle = handle
      await this.drain(push)
    }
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

  private async open(index: number): Promise<OpenFile | null> {
    const handle = await fs.open(this.fileAt(index), 'r').catch(() => null)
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
    const found: (OpenFile & { index: number })[] = []
    // One more than was listed, as another rotation may have happened since.
    for (let index = 0; index <= rotations + 1; index++) {
      const file = await this.open(index)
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

  /** Reads the open file to its end. */
  private async drain(onLine: (line: string) => void): Promise<void> {
    const { handle } = this
    if (!handle) return
    const size = (await handle.stat().catch(() => null))?.size ?? 0
    // Emptied in place.
    if (size < this.offset) this.restart()
    const buffer = Buffer.alloc(Math.min(READ_BYTES, Math.max(0, size - this.offset)))
    while (buffer.length > 0) {
      const { bytesRead } = await handle
        .read(buffer, 0, buffer.length, this.offset)
        .catch(() => ({ bytesRead: 0 }))
      if (bytesRead === 0) return
      this.offset += bytesRead
      const parts = (this.rest + this.decoder.write(buffer.subarray(0, bytesRead))).split('\n')
      this.rest = parts.pop()!
      for (const part of parts) onLine(part)
    }
  }
}
