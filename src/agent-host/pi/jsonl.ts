// Strict JSONL over a process's stdio: one JSON value per record, each ended by LF. Records are
// split on LF alone, never by a generic line reader: U+2028 and U+2029 are valid inside JSON
// strings, and Node.js `readline` would cut a record at them.

import type { Readable, Writable } from 'node:stream'

/** A record longer than this is dropped, so a stream that never ends a line cannot fill memory. */
export const MAX_RECORD_BYTES = 256 * 1024 * 1024

const LF = 0x0a
const CR = 0x0d

export interface JsonLineHandlers {
  record(value: unknown): void
  /** A line that is no JSON, such as what a program prints before its protocol starts. */
  garbage(line: string): void
}

export interface JsonLineFeed {
  (chunk: Buffer): void
  /** Delivers a buffered trailing record at EOF when the stream ends without a final LF. */
  flush(): void
}

/**
 * Feeds the records of a byte stream to `handlers` as its chunks arrive, wherever a chunk cuts a
 * record or a character. Returns a feed function with `flush()` for EOF without a trailing LF.
 */
export function jsonLineReader(
  handlers: JsonLineHandlers,
  maxBytes = MAX_RECORD_BYTES,
): JsonLineFeed {
  let held: Buffer[] = []
  let heldBytes = 0
  /** The rest of an oversized record is skipped up to its LF. */
  let skipping = false
  const take = (line: Buffer): void => {
    const end = line.length > 0 && line[line.length - 1] === CR ? line.length - 1 : line.length
    if (end === 0) return
    const text = line.toString('utf8', 0, end)
    let value: unknown
    try {
      value = JSON.parse(text)
    } catch {
      handlers.garbage(text)
      return
    }
    handlers.record(value)
  }
  const feed = ((chunk: Buffer): void => {
    let start = 0
    for (;;) {
      const at = chunk.indexOf(LF, start)
      if (at === -1) break
      const piece = chunk.subarray(start, at)
      start = at + 1
      if (skipping) {
        skipping = false
        continue
      }
      const line = held.length > 0 ? Buffer.concat([...held, piece]) : piece
      held = []
      heldBytes = 0
      take(line)
    }
    if (start >= chunk.length || skipping) return
    const rest = chunk.subarray(start)
    if (heldBytes + rest.length > maxBytes) {
      held = []
      heldBytes = 0
      skipping = true
      handlers.garbage(`a record of more than ${maxBytes} bytes`)
      return
    }
    held.push(rest)
    heldBytes += rest.length
  }) as JsonLineFeed
  feed.flush = (): void => {
    if (skipping) {
      skipping = false
      held = []
      heldBytes = 0
      return
    }
    if (held.length === 0) return
    const tail = held.length === 1 ? held[0]! : Buffer.concat(held)
    held = []
    heldBytes = 0
    take(tail)
  }
  return feed
}

export interface JsonLineWriter {
  /** Writes one record, after the ones before it; resolves once the stream took it. */
  write(record: unknown): Promise<void>
  /** Ends the stream once what was written went out, which asks the reader to finish. */
  end(): void
}

/** Writes records to a stream one after another, waiting for it to drain when it is full. */
export function jsonLineWriter(output: Writable): JsonLineWriter {
  let last: Promise<void> = Promise.resolve()
  let failure: Error | null = null
  const streamClosed = (): Error => new Error('The stream is closed')
  // A write after the reader went rejects through `write`; the stream's own event has no taker.
  output.on('error', (error: Error) => {
    failure ??= error
  })
  output.once('close', () => {
    failure ??= streamClosed()
  })
  const send = (line: string): Promise<void> =>
    new Promise((resolve, reject) => {
      if (failure || output.destroyed || output.writableEnded || output.writable === false) {
        reject(failure ?? streamClosed())
        return
      }
      let settled = false
      let writeReturned = false
      let callbackDone = false
      let sawDrain = false
      let sawFinish = false
      let drained = true

      const cleanup = (): void => {
        output.off('drain', onDrain)
        output.off('finish', onFinish)
        output.off('error', onError)
        output.off('close', onClose)
      }
      const finish = (error?: Error | null): void => {
        if (settled) return
        settled = true
        cleanup()
        if (error) {
          failure ??= error
          reject(error)
        } else {
          resolve()
        }
      }
      const onDrain = (): void => {
        if (writeReturned) {
          if (!drained) finish()
        } else {
          sawDrain = true
        }
      }
      const onFinish = (): void => {
        if (writeReturned) {
          if (!drained) finish(callbackDone ? null : streamClosed())
        } else {
          sawFinish = true
        }
      }
      const onError = (error: Error): void => finish(error)
      const onClose = (): void => finish(failure ?? streamClosed())

      output.once('drain', onDrain)
      output.once('finish', onFinish)
      output.once('error', onError)
      output.once('close', onClose)

      try {
        drained = output.write(line, (error) => {
          if (error) {
            finish(error)
            return
          }
          callbackDone = true
          if (writeReturned && drained) finish()
        })
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)))
        return
      }
      writeReturned = true
      if (settled) return
      if (drained) {
        if (callbackDone) finish()
      } else if (sawDrain) {
        finish()
      } else if (sawFinish) {
        finish(callbackDone ? null : streamClosed())
      }
    })
  return {
    write(record) {
      let serialized: string | undefined
      try {
        serialized = JSON.stringify(record)
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)))
      }
      if (serialized === undefined) {
        return Promise.reject(new TypeError('JSONL record cannot be serialized'))
      }
      const line = `${serialized}\n`
      const sent = last.then(
        () => send(line),
        () => send(line),
      )
      last = sent.catch(() => {})
      return sent
    },
    end() {
      void last.then(() => {
        if (!output.destroyed && !output.writableEnded && output.writable !== false) output.end()
      })
    },
  }
}

/** Reads the records `input` carries until it ends; settles once it has ended or failed. */
export function readJsonLines(input: Readable, handlers: JsonLineHandlers): Promise<void> {
  if (input.destroyed || input.readableEnded) return Promise.resolve()
  const feed = jsonLineReader(handlers)
  return new Promise((resolve) => {
    let settled = false
    const finish = (flush: boolean): void => {
      if (settled) return
      settled = true
      input.off('data', onData)
      input.off('end', onEnd)
      input.off('close', onClose)
      input.off('error', onError)
      try {
        if (flush) feed.flush()
      } finally {
        resolve()
      }
    }
    const onData = (chunk: Buffer | Uint8Array | string): void => {
      if (settled) return
      feed(
        Buffer.isBuffer(chunk)
          ? chunk
          : typeof chunk === 'string'
            ? Buffer.from(chunk, 'utf8')
            : Buffer.from(chunk),
      )
    }
    const onEnd = (): void => finish(true)
    const onClose = (): void => finish(false)
    const onError = (): void => finish(false)
    input.on('data', onData)
    input.once('end', onEnd)
    input.once('close', onClose)
    input.once('error', onError)
  })
}
