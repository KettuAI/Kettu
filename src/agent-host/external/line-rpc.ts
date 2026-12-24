// JSON-RPC over the stdio of a program an external account runs on, one message on each line:
// `mused mcp` and `codex app-server` both speak it.

import type { ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { ExternalError, record, text, type Json } from './types'

/** The longest line taken: a history with long messages stays well below it. */
const MAX_LINE = 32 * 1024 * 1024

export class LineRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message)
    this.name = 'LineRpcError'
  }
}

interface Waiting {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
}

export class LineRpc {
  private next = 1
  private buffer = ''
  private ended = false
  private readonly decoder = new StringDecoder('utf8')
  private readonly waiting = new Map<number, Waiting>()
  private readonly listeners = new Set<(method: string, params: Json) => void>()
  readonly closed: Promise<void>
  private settle!: () => void

  constructor(private readonly child: ChildProcess) {
    this.closed = new Promise((resolve) => (this.settle = resolve))
    child.stdout?.on('data', (chunk: Buffer) => this.take(chunk))
    child.stdin?.on('error', () => this.end())
    child.once('error', () => this.end())
    child.once('exit', () => this.end())
  }

  get isClosed(): boolean {
    return this.ended
  }

  on(listener: (method: string, params: Json) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  notify(method: string, params: Json = {}): void {
    this.write({ jsonrpc: '2.0', method, params })
  }

  request(method: string, params: Json, timeoutMs: number): Promise<unknown> {
    if (this.ended) {
      return Promise.reject(new ExternalError('unreachable', 'The program has stopped'))
    }
    const id = this.next++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id)
        reject(new ExternalError('unreachable', `${method} did not answer in time`))
      }, timeoutMs)
      this.waiting.set(id, { resolve, reject, timer })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  /** Lets the program end by itself; whoever spawned it stops it when it does not. */
  close(): void {
    this.child.stdin?.end()
    this.end()
  }

  private write(message: Json): void {
    if (this.ended) return
    this.child.stdin?.write(`${JSON.stringify(message)}\n`)
  }

  private take(chunk: Buffer): void {
    if (this.ended) return
    this.buffer += this.decoder.write(chunk)
    for (let at = this.buffer.indexOf('\n'); at >= 0; at = this.buffer.indexOf('\n')) {
      const line = this.buffer.slice(0, at).trim()
      this.buffer = this.buffer.slice(at + 1)
      if (line) this.read(line)
    }
    if (this.buffer.length > MAX_LINE) this.end()
  }

  private read(line: string): void {
    let message: Json
    try {
      message = record(JSON.parse(line))
    } catch {
      return
    }
    const { id, method } = message
    if (typeof method === 'string') {
      // A request of the program's own asks for something only a full client has.
      if (typeof id === 'number' || typeof id === 'string') {
        const error = { code: -32601, message: 'Method not found' }
        this.write({ jsonrpc: '2.0', id, error })
        return
      }
      for (const listener of [...this.listeners]) listener(method, record(message.params))
      return
    }
    const waiting = typeof id === 'number' ? this.waiting.get(id) : undefined
    if (!waiting) return
    this.waiting.delete(id as number)
    clearTimeout(waiting.timer)
    if (message.error !== undefined && message.error !== null) {
      const error = record(message.error)
      const code = typeof error.code === 'number' ? error.code : 0
      waiting.reject(new LineRpcError(code, text(error.message) ?? 'The request failed'))
      return
    }
    waiting.resolve(message.result)
  }

  private end(): void {
    if (this.ended) return
    this.ended = true
    for (const waiting of this.waiting.values()) {
      clearTimeout(waiting.timer)
      waiting.reject(new ExternalError('unreachable', 'The program has stopped'))
    }
    this.waiting.clear()
    this.settle()
  }
}
