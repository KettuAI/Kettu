import type { Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'

export interface LineReader {
  close(): void
}

/**
 * Splits a UTF-8 readable stream strictly on `\n` (stripping a preceding `\r`),
 * preserving Unicode line/paragraph separators (`U+2028` / `U+2029`) intact for NDJSON.
 */
export function readLines(
  stream: Readable,
  onLine: (line: string) => void,
  onClose?: () => void,
): LineReader {
  const decoder = new StringDecoder('utf8')
  let buffer = ''
  let closed = false

  const emitLine = (raw: string): void => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    onLine(line)
  }

  const drain = (text: string): void => {
    if (text === '' || closed) return
    buffer += text
    let start = 0
    for (;;) {
      if (closed) return
      const nl = buffer.indexOf('\n', start)
      if (nl === -1) break
      emitLine(buffer.slice(start, nl))
      start = nl + 1
    }
    if (start > 0) buffer = buffer.slice(start)
  }

  const cleanup = (): void => {
    stream.off('data', onData)
    stream.off('end', onEnd)
    stream.off('close', onStreamClose)
  }

  const finish = (): void => {
    if (closed) return
    closed = true
    const tail = decoder.end()
    if (tail) {
      buffer += tail
      let start = 0
      for (;;) {
        const nl = buffer.indexOf('\n', start)
        if (nl === -1) break
        emitLine(buffer.slice(start, nl))
        start = nl + 1
      }
      if (start > 0) buffer = buffer.slice(start)
    }
    if (buffer.length > 0) {
      const remaining = buffer
      buffer = ''
      emitLine(remaining)
    }
    cleanup()
    onClose?.()
  }

  const onData = (chunk: Buffer | string): void => {
    if (closed) return
    drain(typeof chunk === 'string' ? chunk : decoder.write(chunk))
  }

  const onEnd = (): void => {
    finish()
  }

  const onStreamClose = (): void => {
    finish()
  }

  stream.on('data', onData)
  stream.on('end', onEnd)
  stream.on('close', onStreamClose)

  return {
    close(): void {
      if (closed) return
      closed = true
      cleanup()
      stream.pause()
    },
  }
}

/** Escapes U+2028/U+2029 when writing NDJSON so downstream adapters using readline stay intact. */
export function serializeJsonLine(message: unknown): string {
  return `${JSON.stringify(message)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')}\n`
}

export function parseJson(
  line: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(line) as unknown }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
