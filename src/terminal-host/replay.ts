import { TERMINAL_FLOW } from '@shared/terminal-host'

const COMPACT_AFTER = 512
// How far into a trimmed replay to look for a line start, so it does not open mid-sequence.
const LINE_START_SEARCH = 4096

/** The last `limit` bytes (UTF-8) of a terminal's output, to refill a screen after a reload. */
export class ReplayBuffer {
  private readonly limit: number
  private chunks: Buffer[] = []
  private bytes = 0
  private startsAtLine = true // false once trimming cut into the middle of a line

  constructor(limit: number = TERMINAL_FLOW.replayBytes) {
    this.limit = Math.max(0, limit)
  }

  get size(): number {
    return this.bytes
  }

  append(data: string): void {
    if (data.length === 0) return
    const chunk = Buffer.from(data, 'utf8')
    if (this.limit === 0) {
      this.chunks = []
      this.bytes = 0
      this.startsAtLine = chunk[chunk.length - 1] === 0x0a
      return
    }
    this.chunks.push(chunk)
    this.bytes += chunk.length
    // Drop whole leading chunks only while removing them does not over-trim past `limit`.
    while (this.chunks.length > 0 && this.bytes - this.chunks[0]!.length >= this.limit) {
      const dropped = this.chunks.shift()!
      this.bytes -= dropped.length
      this.startsAtLine = dropped[dropped.length - 1] === 0x0a
    }
    // Trim only the excess prefix from the remaining front chunk, respecting UTF-8 boundaries.
    if (this.bytes > this.limit && this.chunks.length > 0) {
      const first = this.chunks[0]!
      let start = this.bytes - this.limit
      // Skip UTF-8 continuation bytes so the cut lands on the first byte of a character.
      while (start < first.length && (first[start]! & 0xc0) === 0x80) start++
      this.startsAtLine = first[start - 1] === 0x0a
      if (start >= first.length) {
        this.chunks.shift()
        this.bytes -= first.length
      } else {
        const tail = first.subarray(start)
        // Avoid pinning a much larger backing ArrayBuffer after a single oversized append.
        this.chunks[0] =
          tail.buffer.byteLength > Math.max(this.limit * 2, Buffer.poolSize)
            ? Buffer.from(tail)
            : tail
        this.bytes -= start
      }
    }
    if (this.chunks.length > COMPACT_AFTER) {
      this.chunks = [Buffer.concat(this.chunks, this.bytes)]
    }
  }

  snapshot(): string {
    const text =
      this.chunks.length === 0
        ? ''
        : this.chunks.length === 1
          ? this.chunks[0]!.toString('utf8')
          : Buffer.concat(this.chunks, this.bytes).toString('utf8')
    if (this.startsAtLine) return text
    const newline = text.indexOf('\n')
    return newline >= 0 && newline < LINE_START_SEARCH ? text.slice(newline + 1) : text
  }
}
