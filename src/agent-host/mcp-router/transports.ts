// The two ways an agent reaches the router besides a stateful HTTP session: the bridge's stream,
// newline-separated JSON-RPC both ways after the upgrade, and the stateless protocol's requests,
// each answered on its own HTTP response, as JSON or as an event stream when something comes
// before the result.

import type http from 'node:http'
import type { Duplex } from 'node:stream'
import type { Transport, TransportSendOptions } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import {
  isNotification,
  isRequest,
  isResponse,
  readMessage,
  type Id,
  type Message,
} from './jsonrpc'

/** The longest line the bridge may send, as the service's own requests. */
export const MAX_LINE_BYTES = 16 * 1024 * 1024

/** How long a half-closed bridge stream waits for accepted in-flight requests to reply. */
export const DEFAULT_DRAIN_TIMEOUT_MS = 60_000

const LF = 0x0a
const CR = 0x0d

export class LineTransport implements Transport {
  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: (message: JSONRPCMessage) => void
  /** Fired once the client has half-closed input and all buffered input lines were delivered. */
  oninputend?: () => void = undefined
  private chunks: Buffer[] = []
  private lineBytes = 0
  private inputEnded = false
  private draining = false
  private ended = false
  private readonly pending = new Map<Id, number>()
  private drainTimer: ReturnType<typeof setTimeout> | null = null
  private readonly drainTimeoutMs: number

  constructor(
    private readonly socket: Duplex,
    options: { drainTimeoutMs?: number } = {},
  ) {
    this.drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS
  }

  async start(): Promise<void> {
    if (this.socket.destroyed) {
      this.finish()
      return
    }
    this.socket.on('data', (chunk: Buffer | string) => {
      if (this.inputEnded || this.ended) return
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      if (buf.length > 0) this.read(buf)
    })
    this.socket.on('error', (error) => {
      this.onerror?.(error)
      this.finish()
    })
    this.socket.on('close', () => this.finish())
    // Half-open EOF: flush any trailing line, stop taking new input, and drain in-flight replies.
    this.socket.on('end', () => this.onEnd())
    if (this.socket.readableEnded) {
      queueMicrotask(() => this.onEnd())
    }
  }

  /** Bytes that came with the upgrade request, ahead of the stream. */
  push(head: Buffer): void {
    if (!this.inputEnded && !this.ended && head.length > 0) this.read(head)
  }

  private read(chunk: Buffer): void {
    let offset = 0
    while (offset < chunk.length) {
      const nl = chunk.indexOf(LF, offset)
      if (nl === -1) {
        const part = offset === 0 ? chunk : chunk.subarray(offset)
        this.lineBytes += part.length
        // Allow one trailing CR over the byte cap until LF or EOF decides whether it is CRLF.
        if (
          this.lineBytes > MAX_LINE_BYTES + 1 ||
          (this.lineBytes === MAX_LINE_BYTES + 1 && part[part.length - 1] !== CR)
        ) {
          this.failTooLarge()
          return
        }
        this.chunks.push(part)
        return
      }
      const partLen = nl - offset
      const total = this.lineBytes + partLen
      let lastByte = -1
      if (partLen > 0) {
        lastByte = chunk[nl - 1]!
      } else if (this.chunks.length > 0) {
        const last = this.chunks[this.chunks.length - 1]!
        lastByte = last[last.length - 1]!
      }
      const hasCr = total > 0 && lastByte === CR
      const byteLength = hasCr ? total - 1 : total
      if (byteLength > MAX_LINE_BYTES) {
        this.failTooLarge()
        return
      }
      let line: string
      if (this.chunks.length === 0) {
        line = chunk.toString('utf8', offset, hasCr ? nl - 1 : nl)
      } else {
        if (partLen > 0) this.chunks.push(chunk.subarray(offset, nl))
        const combined = Buffer.concat(this.chunks, total)
        this.chunks = []
        this.lineBytes = 0
        line = combined.toString('utf8', 0, byteLength)
      }
      offset = nl + 1
      if (line.trim() !== '') this.parse(line)
      if (this.ended) return
    }
  }

  private failTooLarge(): void {
    this.chunks = []
    this.lineBytes = 0
    this.onerror?.(new Error('A message is too large'))
    this.socket.destroy()
    this.finish()
  }

  private parse(line: string): void {
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      this.onerror?.(new Error('A line is not JSON'))
      return
    }
    const message = readMessage(value)
    if (!message || !this.onmessage) return
    if (isRequest(message)) {
      this.pending.set(message.id, (this.pending.get(message.id) ?? 0) + 1)
    } else if (isNotification(message) && message.method === 'notifications/cancelled') {
      const requestId = message.params?.requestId
      if (typeof requestId === 'string' || typeof requestId === 'number') {
        this.dropPending(requestId)
      }
    }
    this.onmessage(message as JSONRPCMessage)
  }

  private dropPending(id: Id): void {
    const count = this.pending.get(id)
    if (count === undefined) return
    if (count <= 1) this.pending.delete(id)
    else this.pending.set(id, count - 1)
  }

  private onEnd(): void {
    if (this.ended || this.inputEnded) return
    this.inputEnded = true
    if (this.lineBytes > 0) {
      const last = this.chunks[this.chunks.length - 1]!
      const hasCr = last.length > 0 && last[last.length - 1] === CR
      const byteLength = hasCr ? this.lineBytes - 1 : this.lineBytes
      if (byteLength > MAX_LINE_BYTES) {
        this.failTooLarge()
        return
      }
      const combined =
        this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.lineBytes)
      this.chunks = []
      this.lineBytes = 0
      const remaining = combined.toString('utf8', 0, byteLength)
      if (remaining.trim() !== '') this.parse(remaining)
    }
    if (this.ended) return
    this.oninputend?.()
    if (this.ended) return
    if (this.pending.size === 0) {
      void this.close()
      return
    }
    this.draining = true
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null
      void this.close()
    }, this.drainTimeoutMs)
    this.drainTimer.unref?.()
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (this.ended || this.socket.destroyed || this.socket.writableEnded) return
    this.socket.write(`${JSON.stringify(message)}\n`)
    const parsed = message as Message
    if (isResponse(parsed) && parsed.id !== null) {
      this.dropPending(parsed.id)
      if (this.draining && this.pending.size === 0) {
        void this.close()
      }
    }
  }

  async close(): Promise<void> {
    if (!this.ended && !this.socket.destroyed && !this.socket.writableEnded) this.socket.end()
    this.finish()
  }

  private finish(): void {
    if (this.ended) return
    this.ended = true
    this.draining = false
    this.chunks = []
    this.lineBytes = 0
    if (this.drainTimer) {
      clearTimeout(this.drainTimer)
      this.drainTimer = null
    }
    this.pending.clear()
    this.onclose?.()
  }
}

interface Waiting {
  res: http.ServerResponse
  streaming: boolean
  originalId: Id
}

/**
 * The stateless protocol's requests for one caller and server: no session, each request on an
 * HTTP request of its own, cancelled by closing it.
 */
export class StatelessTransport implements Transport {
  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: (message: JSONRPCMessage) => void
  private nextId = 1
  private readonly waiting = new Map<Id, Waiting>()

  async start(): Promise<void> {}

  /** One POST's message; a notification is accepted at once. */
  deliver(res: http.ServerResponse, message: Message): void {
    if (!isRequest(message)) {
      res.writeHead(202).end()
      if (isNotification(message) && message.method === 'notifications/cancelled') {
        const requestId = message.params?.requestId
        if (typeof requestId === 'string' || typeof requestId === 'number') {
          const matches: Id[] = []
          for (const [wireId, held] of this.waiting) {
            if (held.originalId === requestId) matches.push(wireId)
          }
          if (matches.length === 1) {
            this.onmessage?.({
              ...message,
              params: { ...message.params, requestId: matches[0]! },
            } as JSONRPCMessage)
          }
        }
        return
      }
      this.onmessage?.(message as JSONRPCMessage)
      return
    }
    if (res.writableEnded || res.destroyed) return
    // Assign a synthetic per-request wire id so concurrent stateless POSTs sharing a client id
    // (such as repeated `1` across requests or shared folder grants) never collide.
    const wireId = `s${this.nextId++}`
    this.waiting.set(wireId, { res, streaming: false, originalId: message.id })
    res.on('close', () => {
      if (this.waiting.get(wireId)?.res !== res) return
      this.waiting.delete(wireId)
      // Closing the response is how the stateless protocol cancels over HTTP.
      this.onmessage?.({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: wireId, reason: 'The request was closed' },
      } as JSONRPCMessage)
    })
    this.onmessage?.({ ...message, id: wireId } as JSONRPCMessage)
  }

  async send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
    const read = message as Message
    const id = isResponse(read) ? read.id : options?.relatedRequestId
    if (id === undefined || id === null) return
    const held = this.waiting.get(id)
    if (!held) return
    const { res } = held
    if (res.writableEnded || res.destroyed) {
      this.waiting.delete(id)
      return
    }
    if (isResponse(read)) {
      this.waiting.delete(id)
      const out = { ...read, id: held.originalId }
      if (held.streaming) {
        res.end(`event: message\ndata: ${JSON.stringify(out)}\n\n`)
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(out))
      }
      return
    }
    if (!held.streaming) {
      held.streaming = true
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'X-Accel-Buffering': 'no',
      })
    }
    res.write(`event: message\ndata: ${JSON.stringify(read)}\n\n`)
  }

  async close(): Promise<void> {
    const responses = [...this.waiting.values()]
    this.waiting.clear()
    for (const { res } of responses) res.destroy()
    this.onclose?.()
  }
}
