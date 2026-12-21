// JSONL framing over stdio: records are cut at LF alone, wherever a chunk falls.

import { EventEmitter } from 'node:events'
import { PassThrough, Readable, Writable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { jsonLineReader, jsonLineWriter, readJsonLines } from './jsonl'

function reader(maxBytes?: number) {
  const records: unknown[] = []
  const garbage: string[] = []
  const feed = jsonLineReader(
    { record: (value) => records.push(value), garbage: (line) => garbage.push(line) },
    maxBytes,
  )
  return {
    records,
    garbage,
    feed: (text: string | Buffer) => feed(Buffer.from(text)),
    flush: () => feed.flush(),
  }
}

describe('reading JSON lines', () => {
  it('takes one record per line, with or without a carriage return', () => {
    const { records, feed } = reader()
    feed('{"a":1}\n{"b":2}\r\n\n{"c":3}\n')
    expect(records).toEqual([{ a: 1 }, { b: 2 }, { c: 3 }])
  })

  it('joins a record that arrives in pieces, and waits for its line to end', () => {
    const { records, feed } = reader()
    feed('{"type":"mess')
    feed('age","te')
    expect(records).toEqual([])
    feed('xt":"hi"}\n{"next"')
    expect(records).toEqual([{ type: 'message', text: 'hi' }])
    feed(':true}\n')
    expect(records).toEqual([{ type: 'message', text: 'hi' }, { next: true }])
  })

  it('keeps a character whose bytes two chunks share', () => {
    const { records, feed } = reader()
    const bytes = Buffer.from('{"text":"狐狸"}\n')
    feed(bytes.subarray(0, 11))
    feed(bytes.subarray(11))
    expect(records).toEqual([{ text: '狐狸' }])
  })

  it('does not cut a record at a Unicode line or paragraph separator', () => {
    const { records, feed } = reader()
    feed(`${JSON.stringify({ text: 'a b c' })}\n`)
    // JSON.stringify leaves both as they are, which a generic line reader would split at.
    expect(records).toEqual([{ text: 'a b c' }])
  })

  it('hands on a line that is no JSON, and goes on', () => {
    const { records, garbage, feed } = reader()
    feed('Loading extensions...\n{"ok":true}\n')
    expect(garbage).toEqual(['Loading extensions...'])
    expect(records).toEqual([{ ok: true }])
  })

  it('drops a record that outgrows the limit, up to its end', () => {
    const { records, garbage, feed } = reader(16)
    feed('{"big":"0123456789')
    feed('0123456789')
    feed('0123456789"}\n{"ok":1}\n')
    expect(records).toEqual([{ ok: 1 }])
    expect(garbage).toHaveLength(1)
  })

  it('settles once the stream ends', async () => {
    const stream = new PassThrough()
    const records: unknown[] = []
    const done = readJsonLines(stream, {
      record: (value) => records.push(value),
      garbage: () => {},
    })
    stream.write('{"a":1}\n')
    stream.end()
    await done
    expect(records).toEqual([{ a: 1 }])
  })

  it('flushes a trailing record at EOF when the stream ends without a newline', async () => {
    const records: unknown[] = []
    const garbage: string[] = []
    const stream = Readable.from(['{"type":"response","id":"k1","success":true}'])
    await readJsonLines(stream, {
      record: (value) => records.push(value),
      garbage: (line) => garbage.push(line),
    })
    expect(records).toEqual([{ type: 'response', id: 'k1', success: true }])
    expect(garbage).toEqual([])
  })

  it('strips a trailing carriage return at EOF and ignores empty trailing lines', async () => {
    const withCr: unknown[] = []
    const withCrGarbage: string[] = []
    await readJsonLines(Readable.from(['{"a":1}\r\n{"b":2}\r']), {
      record: (value) => withCr.push(value),
      garbage: (line) => withCrGarbage.push(line),
    })
    expect(withCr).toEqual([{ a: 1 }, { b: 2 }])
    expect(withCrGarbage).toEqual([])

    const trailingEmpty: unknown[] = []
    const trailingEmptyGarbage: string[] = []
    await readJsonLines(Readable.from(['{"a":1}\r\n', '\r']), {
      record: (value) => trailingEmpty.push(value),
      garbage: (line) => trailingEmptyGarbage.push(line),
    })
    expect(trailingEmpty).toEqual([{ a: 1 }])
    expect(trailingEmptyGarbage).toEqual([])
  })

  it('flushes split UTF-8 records and trailing garbage at EOF without a newline', async () => {
    const records: unknown[] = []
    const garbage: string[] = []
    const bytes = Buffer.from('{"text":"狐狸"}')
    const stream = new PassThrough()
    const done = readJsonLines(stream, {
      record: (value) => records.push(value),
      garbage: (line) => garbage.push(line),
    })
    stream.write(bytes.subarray(0, 11))
    stream.end(bytes.subarray(11))
    await done
    expect(records).toEqual([{ text: '狐狸' }])
    expect(garbage).toEqual([])

    const trailingGarbage: string[] = []
    await readJsonLines(Readable.from(['fatal error without newline']), {
      record: () => {},
      garbage: (line) => trailingGarbage.push(line),
    })
    expect(trailingGarbage).toEqual(['fatal error without newline'])
  })

  it('does not emit an oversized trailing record when flushed at EOF', () => {
    const { records, garbage, feed, flush } = reader(16)
    feed('{"big":"01234567890123456789')
    flush()
    expect(records).toEqual([])
    expect(garbage).toHaveLength(1)
  })

  it('does not flush a partial trailing record on abrupt destroy or stream error', async () => {
    const destroyedRecords: unknown[] = []
    const destroyedGarbage: string[] = []
    const destroyed = new PassThrough()
    const doneDestroyed = readJsonLines(destroyed, {
      record: (value) => destroyedRecords.push(value),
      garbage: (line) => destroyedGarbage.push(line),
    })
    destroyed.write('{"partial":true}')
    destroyed.destroy()
    await doneDestroyed
    expect(destroyedRecords).toEqual([])
    expect(destroyedGarbage).toEqual([])

    const erroredRecords: unknown[] = []
    const erroredGarbage: string[] = []
    const errored = new PassThrough()
    const doneErrored = readJsonLines(errored, {
      record: (value) => erroredRecords.push(value),
      garbage: (line) => erroredGarbage.push(line),
    })
    errored.write('{"partial":true}')
    errored.destroy(new Error('read ECONNRESET'))
    await doneErrored
    expect(erroredRecords).toEqual([])
    expect(erroredGarbage).toEqual([])
  })

  it('resolves immediately for an already-ended or destroyed stream', async () => {
    const ended = Readable.from([])
    await new Promise<void>((resolve) => {
      ended.once('end', resolve)
      ended.resume()
    })
    await readJsonLines(ended, { record: () => {}, garbage: () => {} })

    const destroyed = new PassThrough()
    destroyed.destroy()
    await readJsonLines(destroyed, { record: () => {}, garbage: () => {} })
  })
})

describe('writing JSON lines', () => {
  it('writes each record on a line of its own, in order', async () => {
    const stream = new PassThrough()
    const written: Buffer[] = []
    stream.on('data', (chunk: Buffer) => written.push(chunk))
    const writer = jsonLineWriter(stream)
    await Promise.all([writer.write({ a: 'x\ny' }), writer.write({ b: 2 })])
    expect(Buffer.concat(written).toString()).toBe('{"a":"x\\ny"}\n{"b":2}\n')
  })

  it('waits for a full stream to drain before the next record', async () => {
    const taken: string[] = []
    let release: (() => void) | null = null
    const slow = new Writable({
      highWaterMark: 1,
      write(chunk: Buffer, _encoding, callback) {
        taken.push(chunk.toString())
        release = callback
      },
    })
    const writer = jsonLineWriter(slow)
    const first = writer.write({ n: 1 })
    const second = writer.write({ n: 2 })
    await new Promise((resolve) => setImmediate(resolve))
    expect(taken).toEqual(['{"n":1}\n'])
    release!()
    await first
    await new Promise((resolve) => setImmediate(resolve))
    expect(taken).toEqual(['{"n":1}\n', '{"n":2}\n'])
    release!()
    await second
  })

  it('rejects a record written after the stream closed', async () => {
    const stream = new PassThrough()
    const writer = jsonLineWriter(stream)
    stream.destroy()
    await expect(writer.write({ late: true })).rejects.toThrow()
  })

  it('rejects a backpressured write and unblocks queued writes when the stream closes', async () => {
    const stream = new PassThrough({ highWaterMark: 16 })
    const writer = jsonLineWriter(stream)
    const first = writer.write({ payload: 'x'.repeat(64) })
    const second = writer.write({ followUp: true })
    writer.end()
    await new Promise((resolve) => setImmediate(resolve))
    stream.destroy()
    await expect(first).rejects.toThrow('The stream is closed')
    await expect(second).rejects.toThrow('The stream is closed')
  })

  it('rejects a backpressured write with the stream error when destroyed with an error', async () => {
    const stream = new PassThrough({ highWaterMark: 16 })
    const writer = jsonLineWriter(stream)
    const first = writer.write({ payload: 'x'.repeat(64) })
    const second = writer.write({ followUp: true })
    await new Promise((resolve) => setImmediate(resolve))
    stream.destroy(new Error('write EPIPE'))
    await expect(first).rejects.toThrow('write EPIPE')
    await expect(second).rejects.toThrow('write EPIPE')
  })

  it('settles a backpressured write when finish fires instead of drain on external end', async () => {
    let release: (() => void) | null = null
    const slow = new Writable({
      highWaterMark: 1,
      autoDestroy: false,
      write(_chunk: Buffer, _encoding, callback) {
        release = callback
      },
    })
    const writer = jsonLineWriter(slow)
    const first = writer.write({ n: 1 })
    await new Promise((resolve) => setImmediate(resolve))
    slow.end()
    release!()
    await expect(first).resolves.toBeUndefined()
    await expect(writer.write({ n: 2 })).rejects.toThrow('The stream is closed')
  })

  it('handles a synchronous write callback when write returns true without TDZ errors', async () => {
    const lines: string[] = []
    class SyncWritable extends EventEmitter {
      destroyed = false
      writableEnded = false
      writable = true
      write(chunk: string, cb?: (error?: Error | null) => void): boolean {
        lines.push(chunk)
        cb?.(null)
        return true
      }
      end(): this {
        this.writableEnded = true
        return this
      }
    }
    const stream = new SyncWritable()
    const writer = jsonLineWriter(stream as unknown as Writable)
    await writer.write({ a: 1 })
    await writer.write({ b: 2 })
    expect(lines).toEqual(['{"a":1}\n', '{"b":2}\n'])
    expect(stream.listenerCount('drain')).toBe(0)
    expect(stream.listenerCount('finish')).toBe(0)
    expect(stream.listenerCount('error')).toBe(1)
    expect(stream.listenerCount('close')).toBe(1)
  })

  it('handles a synchronous write callback when write returns false and waits for drain or close', async () => {
    class SyncBackpressureWritable extends EventEmitter {
      destroyed = false
      writableEnded = false
      writable = true
      write(_chunk: string, cb?: (error?: Error | null) => void): boolean {
        cb?.(null)
        return false
      }
      end(): this {
        this.writableEnded = true
        return this
      }
    }
    const stream = new SyncBackpressureWritable()
    const writer = jsonLineWriter(stream as unknown as Writable)

    let firstSettled = false
    const first = writer.write({ a: 1 }).then(() => {
      firstSettled = true
    })
    await new Promise((resolve) => setImmediate(resolve))
    expect(firstSettled).toBe(false)
    stream.emit('drain')
    await first
    expect(firstSettled).toBe(true)

    const second = writer.write({ b: 2 })
    await new Promise((resolve) => setImmediate(resolve))
    stream.destroyed = true
    stream.emit('close')
    await expect(second).rejects.toThrow('The stream is closed')
  })

  it('rejects cleanly when a synchronous write callback errors or write throws synchronously', async () => {
    class SyncErrorWritable extends EventEmitter {
      destroyed = false
      writableEnded = false
      writable = true
      write(_chunk: string, cb?: (error?: Error | null) => void): boolean {
        cb?.(new Error('sync write failure'))
        return false
      }
      end(): this {
        this.writableEnded = true
        return this
      }
    }
    const errStream = new SyncErrorWritable()
    const errWriter = jsonLineWriter(errStream as unknown as Writable)
    await expect(errWriter.write({ a: 1 })).rejects.toThrow('sync write failure')

    class SyncThrowWritable extends EventEmitter {
      destroyed = false
      writableEnded = false
      writable = true
      write(): boolean {
        throw new Error('sync throw failure')
      }
      end(): this {
        this.writableEnded = true
        return this
      }
    }
    const throwStream = new SyncThrowWritable()
    const throwWriter = jsonLineWriter(throwStream as unknown as Writable)
    await expect(throwWriter.write({ a: 1 })).rejects.toThrow('sync throw failure')
  })
})
