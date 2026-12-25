// Bodies in parts: what a script reads and writes piece by piece because it is too large for one
// message, or never ends. The connection stays on the host behind a handle, which only the plugin
// it was given to can use and which ends when the plugin's script does.

import { randomBytes } from 'node:crypto'
import type { Readable, Writable } from 'node:stream'
import { options, oneOf, type Args } from './args'
import type { PluginApiCall, PluginCallContext } from './call'
import { base64Bytes } from './network'

/** The most one `network.read` gives and one `network.write` takes. */
export const STREAM_PART_BYTES = 512 * 1024
/** Past this much unread, the other side is made to wait. */
const BUFFER_BYTES = 1024 * 1024
/** How long a call waits for the other side, which is less than a call may take. */
const WAIT_MS = 25_000
/** A part as JSON, with room for the rest of the answer it is in. */
export const PART_JSON_CHARS = 1_000_000

export type PartEncoding = 'text' | 'base64'
const ENCODINGS: readonly PartEncoding[] = ['text', 'base64']

export interface BodyPart {
  data: string
  /** Nothing comes after this part. */
  done: boolean
}

/** How many of the bytes are whole UTF-8 characters: all but one cut off at the end. */
function wholeCharacters(bytes: Buffer): number {
  const end = bytes.length
  for (let back = 1; back <= Math.min(4, end); back++) {
    const byte = bytes[end - back]!
    if (byte < 0x80) return end
    if (byte < 0xc0) continue
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2
    return length > back ? end - back : end
  }
  return end
}

export interface StreamTimers {
  set(callback: () => void, ms: number): ReturnType<typeof setTimeout>
  clear(timer: ReturnType<typeof setTimeout>): void
}

const DEFAULT_TIMERS: StreamTimers = {
  set: (callback, ms) => setTimeout(callback, ms),
  clear: (timer) => clearTimeout(timer),
}

/** The calls that wait for something to happen on the other side. */
class Waiting {
  private readonly calls = new Set<() => void>()

  constructor(private readonly timers: StreamTimers = DEFAULT_TIMERS) {}

  /** Settles once something happened, or after `ms`. */
  next(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const settle = (): void => {
        this.timers.clear(timer)
        this.calls.delete(settle)
        resolve()
      }
      const timer = this.timers.set(settle, ms)
      this.calls.add(settle)
    })
  }

  happened(): void {
    for (const settle of [...this.calls]) settle()
  }
}

/** The script asked for a part before it had the last one; the body itself is fine. */
class StillReading extends Error {
  constructor() {
    super('A part of this body is still being read; await it before you ask for the next')
  }
}

/** Reads a stream as it comes in, holding a little and letting the other side wait past that. */
export class BodyReader {
  private readonly chunks: Buffer[]
  private size = 0
  private ended = false
  private error: Error | null = null
  private readonly waiting: Waiting
  private busy = false

  constructor(
    private readonly stream: Readable,
    explain: (error: unknown) => Error,
    /** What was read of it already. */
    first: Buffer[] = [],
    timers: StreamTimers = DEFAULT_TIMERS,
  ) {
    this.waiting = new Waiting(timers)
    this.chunks = [...first]
    for (const chunk of first) this.size += chunk.length
    const fail = (error: unknown): void => {
      if (!this.ended) this.error ??= explain(error)
      this.waiting.happened()
    }
    stream.on('data', (chunk: Buffer) => {
      this.chunks.push(chunk)
      this.size += chunk.length
      if (this.size >= BUFFER_BYTES) stream.pause()
      this.waiting.happened()
    })
    stream.on('end', () => {
      this.ended = true
      this.waiting.happened()
    })
    stream.on('error', fail)
    stream.on('close', () => fail(new Error('The connection was cut off')))
    if (stream.readableEnded) this.ended = true
    else if (stream.destroyed) fail(new Error('The connection was cut off'))
    else if (this.size < BUFFER_BYTES) stream.resume()
  }

  /** The next part; an empty one that is not `done` when nothing came for a while. */
  async read(encoding: PartEncoding, waitMs = WAIT_MS): Promise<BodyPart & { bytes: number }> {
    if (this.busy) throw new StillReading()
    this.busy = true
    try {
      const until = Date.now() + waitMs
      for (;;) {
        const part = this.next(encoding)
        if (part) return part
        const left = until - Date.now()
        if (left <= 0) return { data: '', done: false, bytes: 0 }
        await this.waiting.next(left)
      }
    } finally {
      this.busy = false
    }
  }

  /** Everything up to the end, into another stream, without the script seeing it. */
  async pipeTo(out: BodyWriter): Promise<number> {
    if (this.busy) throw new StillReading()
    this.busy = true
    // While nothing comes in, only this tells that nobody takes it any more.
    out.settled = () => this.waiting.happened()
    try {
      let total = 0
      for (;;) {
        const failure = out.failure()
        if (failure) throw failure
        if (this.size > 0) {
          const bytes = this.take(this.size)
          total += bytes.length
          await out.write(bytes, Infinity)
        } else if (this.ended) return total
        else if (this.error) throw this.error
        else await this.waiting.next(WAIT_MS)
      }
    } finally {
      out.settled = null
      this.busy = false
    }
  }

  private next(encoding: PartEncoding): (BodyPart & { bytes: number }) | null {
    if (this.size === 0) {
      if (this.ended) return { data: '', done: true, bytes: 0 }
      if (this.error) throw this.error
      return null
    }
    const bytes = this.peek(STREAM_PART_BYTES)
    if (encoding === 'base64') {
      this.take(bytes.length)
      return this.part(bytes.toString('base64'), bytes.length)
    }
    const last = (this.ended || this.error !== null) && bytes.length === this.size
    let cut = last ? bytes.length : wholeCharacters(bytes)
    if (cut === 0) return null
    let text = bytes.toString('utf8', 0, cut)
    // Characters JSON escapes take up to six in the message.
    while (JSON.stringify(text).length > PART_JSON_CHARS) {
      cut = wholeCharacters(bytes.subarray(0, cut >> 1))
      text = bytes.toString('utf8', 0, cut)
    }
    this.take(cut)
    return this.part(text, cut)
  }

  private part(data: string, bytes: number): BodyPart & { bytes: number } {
    return { data, done: this.ended && this.size === 0, bytes }
  }

  private peek(max: number): Buffer {
    let size = 0
    let count = 0
    while (count < this.chunks.length && size < max) size += this.chunks[count++]!.length
    return Buffer.concat(this.chunks.slice(0, count)).subarray(0, max)
  }

  private take(length: number): Buffer {
    const all = Buffer.concat(this.chunks)
    this.chunks.length = 0
    if (length < all.length) this.chunks.push(all.subarray(length))
    this.size -= length
    if (this.size < BUFFER_BYTES && this.stream.isPaused()) this.stream.resume()
    return all.subarray(0, length)
  }
}

/** Writes a stream part by part, waiting while the other side has not taken the last one. */
export class BodyWriter {
  private full = false
  private ended = false
  private written = 0
  private error: Error | null
  private readonly waiting: Waiting
  /** Called when the other side took what was written, or will take nothing more. */
  settled: (() => void) | null = null

  constructor(
    private readonly out: Writable,
    /** What the other side did that ends the writing; null while it goes on. */
    private readonly closed: () => string | null,
    /** The size the other side was told; null when it was told none. */
    private readonly size: number | null = null,
    timers: StreamTimers = DEFAULT_TIMERS,
  ) {
    this.waiting = new Waiting(timers)
    this.error = out.errored ?? null
    const settle = (): void => {
      this.full = false
      this.waiting.happened()
      this.settled?.()
    }
    out.on('drain', settle)
    out.on('close', settle)
    // A stream may fail without closing, which would leave a part waiting for good.
    out.on('error', (error) => {
      this.error ??= error
      settle()
    })
  }

  /** Why nothing more can be written; null while it can. */
  failure(): Error | null {
    const why = this.closed() ?? (this.ended ? 'It is finished already' : null)
    if (why !== null) return new Error(why)
    return this.error ?? (this.out.destroyed ? new Error('The connection was cut off') : null)
  }

  async write(bytes: Uint8Array, waitMs = WAIT_MS): Promise<void> {
    const until = Date.now() + waitMs
    while (this.full) {
      const left = until - Date.now()
      if (left <= 0) {
        throw new Error('The other side has not taken the last part yet; send this one again')
      }
      await this.waiting.next(Math.min(left, WAIT_MS))
    }
    const failure = this.failure()
    if (failure) throw failure
    if (this.size !== null && this.written + bytes.length > this.size) {
      throw new Error(`This part goes past the size of ${this.size} bytes the request named`)
    }
    this.written += bytes.length
    if (bytes.length > 0) this.full = !this.out.write(bytes)
  }

  /** Nothing more comes; what was written still goes out. */
  end(): void {
    if (this.ended) throw new Error('It is finished already')
    if (this.size !== null && this.written < this.size) {
      throw new Error(`${this.written} of the ${this.size} bytes the request named were written`)
    }
    this.ended = true
    this.out.end()
  }
}

export interface HeldStream {
  /** What the activity calls it, and under what. */
  kind: 'network' | 'listen'
  target: string
  reader?: BodyReader
  writer?: BodyWriter
  /** Settles once `writer` may be used. */
  ready?: Promise<unknown>
  /** What `network.finish` does; it gives what the call answers. */
  finish?(context: PluginCallContext, handle: string, given: Args): Promise<unknown>
  /** Ends the connection behind it, at once. */
  close(): void | Promise<void>
}

export class PluginStreams {
  private readonly held = new Map<string, { pluginId: string; stream: HeldStream }>()

  hold(pluginId: string, stream: HeldStream): string {
    const handle = `io_${randomBytes(24).toString('base64url')}`
    this.held.set(handle, { pluginId, stream })
    return handle
  }

  /** What a handle stands for; a handle of another plugin's is as unknown as a made-up one. */
  get(pluginId: string, handle: unknown): HeldStream {
    const held = typeof handle === 'string' ? this.held.get(handle) : undefined
    if (!held || held.pluginId !== pluginId) {
      throw new Error('The handle is unknown, or what it stood for has ended')
    }
    return held.stream
  }

  /** Puts something else behind a handle, as the answer in place of the request it was for. */
  replace(pluginId: string, handle: string, stream: HeldStream): void {
    this.get(pluginId, handle)
    this.held.set(handle, { pluginId, stream })
  }

  /** Forgets a handle whose connection has come to its end. */
  forget(handle: string): void {
    this.held.delete(handle)
  }

  /** Ends everything a plugin holds. */
  end(pluginId: string): void {
    for (const [handle, held] of [...this.held]) {
      if (held.pluginId !== pluginId) continue
      this.held.delete(handle)
      void held.stream.close()
    }
  }

  dispose(): void {
    for (const held of this.held.values()) void held.stream.close()
    this.held.clear()
  }

  /** The calls that take a handle. They need no permission of their own: one is only ever given
   * by a call that did, to the plugin that made it. */
  calls(): Record<string, PluginApiCall> {
    return {
      'network.read': {
        permission: null,
        run: async (context, [handle, given]) => {
          const o = options(given, ['encoding'])
          const encoding = oneOf(o, 'encoding', ENCODINGS) ?? 'text'
          const held = this.get(context.pluginId, handle)
          if (!held.reader) throw new Error('There is nothing to read behind this handle')
          let part: BodyPart & { bytes: number }
          try {
            part = await held.reader.read(encoding)
          } catch (error) {
            if (!(error instanceof StillReading)) this.forget(handle as string)
            throw error
          }
          if (part.bytes > 0) {
            context.record?.({ ...factOf(held), count: 0, received: part.bytes })
          }
          if (part.done) this.forget(handle as string)
          return { data: part.data, done: part.done }
        },
      },
      'network.write': {
        permission: null,
        run: async (context, [handle, data, given]) => {
          const o = options(given, ['encoding'])
          const encoding = oneOf(o, 'encoding', ENCODINGS) ?? 'text'
          const bytes = encoding === 'base64' ? base64Bytes(data, 'data') : textBytes(data)
          if (bytes.length > STREAM_PART_BYTES) {
            throw new Error(`One part is at most ${STREAM_PART_BYTES / 1024} KB`)
          }
          const held = this.get(context.pluginId, handle)
          await held.ready
          if (!held.writer) throw new Error('There is nothing to write to behind this handle')
          await held.writer.write(bytes)
          context.record?.({ ...factOf(held), count: 0, sent: bytes.length })
          return null
        },
      },
      'network.finish': {
        permission: null,
        run: async (context, [handle, given]) => {
          const held = this.get(context.pluginId, handle)
          if (!held.finish) throw new Error('There is nothing to finish behind this handle')
          return held.finish(context, handle as string, options(given, ['timeoutMs']))
        },
      },
      'network.close': {
        permission: null,
        run: async ({ pluginId }, [handle]) => {
          if (typeof handle !== 'string') throw new Error('The handle must be text')
          const held = this.held.get(handle)
          // Closed already, by itself or by the other side, is as good as closed now.
          if (!held || held.pluginId !== pluginId) return null
          this.held.delete(handle)
          await held.stream.close()
          return null
        },
      },
    }
  }
}

function factOf(held: HeldStream): { kind: 'network' | 'listen'; target: string } {
  return { kind: held.kind, target: held.target }
}

function textBytes(data: unknown): Uint8Array {
  if (typeof data !== 'string') throw new Error('data must be text')
  return Buffer.from(data, 'utf8')
}
