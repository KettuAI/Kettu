// Bounded incremental line forwarding for child process stdout/stderr streams.
// Scans only each incoming chunk for `\r` and `\n`, caps buffered line length at 64 KiB,
// discards the remainder of an oversized line until the next newline, and keeps pure `\r`
// progress updates bounded by replacing the current buffered frame in place.

export const DEFAULT_MAX_LINE_BYTES = 64 * 1024

export interface ForwardOutputOptions {
  /** Maximum UTF-8 bytes kept for a single line before truncating (default 64 KiB). */
  maxLineBytes?: number
}

export interface LineForwarder {
  /** Feeds one decoded chunk from the stream. */
  push(chunk: string): void
  /** Flushes any trailing line or discarded-bytes notice when the stream ends. */
  end(): void
  /** Current buffered UTF-8 byte count for the in-progress line. */
  readonly bufferedBytes: number
}

/**
 * Returns the longest prefix of `text` whose UTF-8 encoding fits within `maxBytes` without
 * splitting a multi-byte character or UTF-16 surrogate pair.
 */
function takeUtf8Prefix(text: string, maxBytes: number): { prefix: string; bytes: number } {
  if (maxBytes <= 0 || text.length === 0) return { prefix: '', bytes: 0 }
  let bytes = 0
  let index = 0
  while (index < text.length) {
    const code = text.charCodeAt(index)
    let charBytes: number
    let step: number
    if (code < 0x80) {
      charBytes = 1
      step = 1
    } else if (code < 0x800) {
      charBytes = 2
      step = 1
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        charBytes = 4
        step = 2
      } else {
        charBytes = 3
        step = 1
      }
    } else {
      charBytes = 3
      step = 1
    }
    if (bytes + charBytes > maxBytes) break
    bytes += charBytes
    index += step
  }
  return { prefix: text.slice(0, index), bytes }
}

/**
 * Creates a stateful line forwarder with a hard per-line byte ceiling and incremental scanning.
 */
export function createLineForwarder(
  write: (line: string) => void,
  options: ForwardOutputOptions = {},
): LineForwarder {
  const maxLineBytes = Math.max(1, options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES)
  let parts: string[] = []
  let buffered = 0
  let pendingCR = false
  let discarding = false
  let discardedBytes = 0
  let discardedTrailingCR = false

  const resetBuffer = (): void => {
    parts = []
    buffered = 0
  }

  const flushDiscarded = (): void => {
    if (!discarding) return
    const dropped = discardedBytes
    discarding = false
    discardedBytes = 0
    discardedTrailingCR = false
    if (dropped > 0) {
      write(
        `[output line truncated: discarded ${dropped} remaining ${dropped === 1 ? 'byte' : 'bytes'}]`,
      )
    }
  }

  const appendSegment = (segment: string): void => {
    if (segment.length === 0) return
    if (discarding) {
      discardedBytes += Buffer.byteLength(segment, 'utf8')
      discardedTrailingCR = false
      return
    }
    if (pendingCR) {
      // A standalone `\r` followed by new text overwrites the current line (progress output).
      resetBuffer()
      pendingCR = false
    }
    const segBytes = Buffer.byteLength(segment, 'utf8')
    if (buffered + segBytes <= maxLineBytes) {
      parts.push(segment)
      buffered += segBytes
      return
    }
    const remaining = maxLineBytes - buffered
    const { prefix, bytes: prefixBytes } = takeUtf8Prefix(segment, remaining)
    const line = parts.length === 0 ? prefix : `${parts.join('')}${prefix}`
    resetBuffer()
    write(`${line}... [line truncated at ${maxLineBytes} bytes]`)
    discarding = true
    discardedBytes = segBytes - prefixBytes
    discardedTrailingCR = false
  }

  const handleLF = (): void => {
    if (discarding) {
      // A `\r` immediately before `\n` is part of the CRLF line ending, not discarded content.
      if (discardedTrailingCR && discardedBytes > 0) discardedBytes -= 1
      flushDiscarded()
      pendingCR = false
      return
    }
    pendingCR = false
    if (buffered > 0) {
      const line = parts.length === 1 ? parts[0]! : parts.join('')
      resetBuffer()
      write(line)
    }
  }

  const handleCR = (): void => {
    if (discarding) {
      discardedBytes += 1
      discardedTrailingCR = true
      return
    }
    pendingCR = true
  }

  return {
    get bufferedBytes(): number {
      return buffered
    },
    push(chunk: string): void {
      if (chunk.length === 0) return
      let pos = 0
      let nextLF = chunk.indexOf('\n', 0)
      let nextCR = chunk.indexOf('\r', 0)

      while (pos < chunk.length) {
        if (nextLF !== -1 && nextLF < pos) nextLF = chunk.indexOf('\n', pos)
        if (nextCR !== -1 && nextCR < pos) nextCR = chunk.indexOf('\r', pos)

        if (nextLF === -1 && nextCR === -1) {
          appendSegment(pos === 0 ? chunk : chunk.slice(pos))
          break
        }
        const isLF = nextLF !== -1 && (nextCR === -1 || nextLF < nextCR)
        const breakPos = isLF ? nextLF : nextCR
        if (breakPos > pos) {
          appendSegment(chunk.slice(pos, breakPos))
        }
        if (isLF) {
          handleLF()
        } else {
          handleCR()
        }
        pos = breakPos + 1
      }
    },
    end(): void {
      if (discarding) {
        flushDiscarded()
        pendingCR = false
        return
      }
      pendingCR = false
      if (buffered > 0) {
        const line = parts.length === 1 ? parts[0]! : parts.join('')
        resetBuffer()
        write(line)
      }
    },
  }
}

/**
 * Attaches a bounded line forwarder to a child process `stdout` or `stderr` stream.
 */
export function forwardOutputLines(
  stream: NodeJS.ReadableStream | null,
  write: (line: string) => void,
  options?: ForwardOutputOptions,
): void {
  if (!stream) return
  const forwarder = createLineForwarder(write, options)
  stream.setEncoding('utf8')
  stream.on('data', (chunk: string | Buffer) => {
    forwarder.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
  })
  stream.on('end', () => {
    forwarder.end()
  })
}
