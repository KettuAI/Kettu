// The messages of a transcript with one JSON record per line, however large it is: what does not
// fit is left out at its start, so an import has the end of the conversation.

import { open } from 'node:fs/promises'
import type { ByteSource } from '../usage/lines'
import { MAX_REPLICA_FILE_BYTES } from './bounded-io'
import type { DiskReplicaTurn } from './reader-types'

const NEWLINE = 0x0a
const SEGMENT_BYTES = 1024 * 1024

type ParseLine = (
  line: string,
) => { role?: 'user' | 'assistant'; text?: string; at?: number } | null

export interface NewestTurnsOptions {
  /** The most bytes of lines read; one line alone may be no longer either. */
  maxBytes?: number
  /** Leaves out a message that repeats the one before it, for logs that record each twice. */
  skipRepeats?: boolean
}

/** The bytes of one line as they arrive in pieces, let go once they are more than `limit`. */
class LinePieces {
  length = 0
  private pieces: Buffer[] = []

  constructor(private readonly limit: number) {}

  add(piece: Buffer): void {
    this.length += piece.length
    if (this.length > this.limit) this.pieces = []
    else if (piece.length > 0) this.pieces.push(piece)
  }

  /** The line, or null when it was too long; the next one starts empty. */
  take(backwards: boolean): string | null {
    const pieces = backwards ? this.pieces.reverse() : this.pieces
    const line = this.length > this.limit ? null : Buffer.concat(pieces).toString('utf8')
    this.pieces = []
    this.length = 0
    return line
  }
}

function toTurn(line: string, parse: ParseLine): DiskReplicaTurn | null {
  if (!line.trim()) return null
  const parsed = parse(line)
  if (!parsed?.role || !parsed.text) return null
  return {
    role: parsed.role,
    text: parsed.text,
    ...(parsed.at !== undefined ? { at: parsed.at } : {}),
  }
}

const repeats = (a: DiskReplicaTurn, b: DiskReplicaTurn): boolean =>
  a.role === b.role && a.text === b.text

function marked(turns: DiskReplicaTurn[], olderOmitted: boolean): DiskReplicaTurn[] {
  if (olderOmitted && turns[0]) turns[0].olderOmitted = true
  return turns
}

/**
 * The newest messages of a plain file, read from its end in segments and no further than needed.
 * It reads on past the limit only while it has found no message at all, since an import without
 * any would look like a session that had none. An empty list when the file cannot be read.
 */
export async function readNewestTurns(
  file: string,
  parse: ParseLine,
  { maxBytes = MAX_REPLICA_FILE_BYTES, skipRepeats = false }: NewestTurnsOptions = {},
): Promise<DiskReplicaTurn[]> {
  let handle
  try {
    handle = await open(file, 'r')
    const info = await handle.stat()
    if (!info.isFile()) return []
    const newestFirst: DiskReplicaTurn[] = []
    const line = new LinePieces(maxBytes)
    let kept = 0
    // The text after the last newline, the first taken, has none of its own.
    let newline = 0
    let omitted = false
    /** Takes the line that is complete now; false once the older ones are to be left out. */
    const takeLine = (): boolean => {
      const bytes = line.length + newline
      newline = 1
      const text = line.take(true)
      if (text === null) {
        omitted = true
        return true
      }
      if (kept + bytes > maxBytes && newestFirst.length > 0) return false
      kept += bytes
      const turn = toTurn(text, parse)
      if (!turn) return true
      // Of two that repeat, the older one stays.
      const newer = newestFirst.at(-1)
      if (skipRepeats && newer && repeats(newer, turn)) newestFirst.pop()
      newestFirst.push(turn)
      return true
    }

    // What is appended from here on is left out, so the end stays where it was.
    let end = info.size
    while (end > 0) {
      const start = Math.max(0, end - SEGMENT_BYTES)
      const buffer = Buffer.allocUnsafe(end - start)
      let read = 0
      while (read < buffer.length) {
        const { bytesRead } = await handle.read(buffer, read, buffer.length - read, start + read)
        if (bytesRead === 0) break
        read += bytesRead
      }
      // The file was cut shorter meanwhile: what was read after this no longer belongs to it.
      if (read < buffer.length) line.take(true)
      let to = read
      while (to > 0) {
        const at = buffer.lastIndexOf(NEWLINE, to - 1)
        line.add(buffer.subarray(at + 1, to))
        if (at < 0) break
        if (!takeLine()) return marked(newestFirst.reverse(), true)
        to = at
      }
      end = start
    }
    const whole = takeLine()
    return marked(newestFirst.reverse(), omitted || !whole)
  } catch {
    return []
  } finally {
    await handle?.close().catch(() => {})
  }
}

/** The same messages of a source that can only be read from its start, as a compressed log. */
export async function streamNewestTurns(
  source: ByteSource,
  parse: ParseLine,
  { maxBytes = MAX_REPLICA_FILE_BYTES, skipRepeats = false }: NewestTurnsOptions = {},
): Promise<DiskReplicaTurn[]> {
  let found: { turn: DiskReplicaTurn; from: number }[] = []
  const line = new LinePieces(maxBytes)
  let total = 0
  let omitted = false
  const takeLine = (newline: number): void => {
    const bytes = line.length + newline
    const text = line.take(false)
    if (text === null) {
      omitted = true
      return
    }
    const from = total
    total += bytes
    const turn = toTurn(text, parse)
    if (!turn) return
    const last = found.at(-1)
    if (skipRepeats && last && repeats(last.turn, turn)) last.from = from
    else found.push({ turn, from })
  }
  const dropOld = (): void => {
    const first = found.findIndex(({ from }) => total - from <= maxBytes)
    if (first !== 0) found = found.slice(first < 0 ? -1 : first)
  }

  for await (const chunk of source.chunks(0)) {
    let from = 0
    for (;;) {
      const newline = chunk.indexOf(NEWLINE, from)
      line.add(chunk.subarray(from, newline < 0 ? undefined : newline))
      if (newline < 0) break
      takeLine(1)
      from = newline + 1
    }
    dropOld()
  }
  if (line.length > 0) takeLine(0)
  dropOld()
  return marked(
    found.map(({ turn }) => turn),
    omitted || total > maxBytes,
  )
}
