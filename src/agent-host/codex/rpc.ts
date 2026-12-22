// JSON-RPC 2.0 between Kettu and `codex app-server`, one message per line. Codex sends its own
// messages without the `jsonrpc` field; both forms are read.

import type { AgentTransport } from '../driver'
import { t } from '../i18n'
import type { RequestId } from './protocol'

export interface MessageStream {
  readable: ReadableStream<unknown>
  writable: WritableStream<unknown>
}

interface RpcChannel {
  readonly broken?: boolean
  write(message: unknown): Promise<void>
  read(onMessage: (message: unknown) => void): Promise<void>
  close(): void
}

export type RpcStream = MessageStream | RpcChannel

/** An error answer to a request. */
export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message)
    this.name = 'RpcError'
  }
}

/** The connection closed before the answer came. */
export class RpcClosed extends Error {
  constructor() {
    super('The Codex app-server connection closed')
    this.name = 'RpcClosed'
  }
}

export interface RpcHandlers {
  notification(method: string, params: unknown): void
  /** Answers a request of the server's; `signal` aborts once the server withdraws it. */
  request(method: string, params: unknown, id: RequestId, signal: AbortSignal): Promise<unknown>
  traffic(direction: 'in' | 'out', message: unknown): void
  log(level: 'warn', message: string): void
}

const METHOD_NOT_FOUND = -32601
const INTERNAL_ERROR = -32603
const MAX_LINE_BYTES = 256 * 1024 * 1024
const LF = 0x0a
const CR = 0x0d

interface Pending {
  resolve(value: unknown): void
  reject(error: Error): void
  cleanup?(): void
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('The Codex RPC request was aborted')
}

function isRpcChannel(stream: RpcStream): stream is RpcChannel {
  return (
    typeof stream === 'object' &&
    stream !== null &&
    typeof (stream as RpcChannel).write === 'function' &&
    typeof (stream as RpcChannel).read === 'function'
  )
}

function closedChannel(): RpcChannel {
  return {
    broken: true,
    write: () => Promise.reject(new RpcClosed()),
    read: () => Promise.resolve(),
    close: () => {},
  }
}

/**
 * Direct newline-delimited JSON channel over Node.js stdio streams, avoiding `Writable.toWeb` /
 * `Readable.toWeb` adapter races and WebStreams writer state bugs.
 */
function stdioChannel(
  stdin: NodeJS.WritableStream | null | undefined,
  stdout: NodeJS.ReadableStream | null | undefined,
): RpcChannel {
  if (!stdin || !stdout) return closedChannel()
  const writable = stdin as NodeJS.WritableStream & {
    destroyed?: boolean
    writableEnded?: boolean
    writable?: boolean
  }
  const readable = stdout as NodeJS.ReadableStream & {
    destroyed?: boolean
    readableEnded?: boolean
  }
  let closed = false
  let readFailed = false
  let failure: Error | null = null
  let lastWrite: Promise<void> = Promise.resolve()
  let stopRead: (() => void) | null = null

  const onStdinError = (error: Error): void => {
    failure ??= error
  }
  const onStdinClose = (): void => {
    failure ??= new RpcClosed()
    writable.off('error', onStdinError)
  }
  const onStdoutError = (): void => {
    readFailed = true
    stopRead?.()
  }
  const onStdoutClose = (): void => {
    readFailed = true
    stopRead?.()
    readable.off('error', onStdoutError)
  }
  writable.on('error', onStdinError)
  writable.once('close', onStdinClose)
  readable.on('error', onStdoutError)
  readable.once('close', onStdoutClose)

  const writeLine = (line: string): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (
        closed ||
        failure ||
        writable.destroyed ||
        writable.writableEnded ||
        writable.writable === false
      ) {
        reject(failure ?? new RpcClosed())
        return
      }
      let settled = false
      let writeReturned = false
      let callbackDone = false
      let sawDrain = false
      let drained = true

      const cleanup = (): void => {
        writable.off('drain', onDrain)
        writable.off('error', onError)
        writable.off('close', onClose)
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
      const onError = (error: Error): void => finish(error)
      const onClose = (): void => finish(new RpcClosed())

      writable.once('drain', onDrain)
      writable.once('error', onError)
      writable.once('close', onClose)

      try {
        drained = writable.write(line, (error) => {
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
      }
    })

  return {
    write(message: unknown): Promise<void> {
      if (
        closed ||
        failure ||
        writable.destroyed ||
        writable.writableEnded ||
        writable.writable === false
      ) {
        return Promise.reject(failure ?? new RpcClosed())
      }
      let serialized: string | undefined
      try {
        serialized = JSON.stringify(message)
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)))
      }
      if (serialized === undefined) {
        return Promise.reject(new TypeError('JSON-RPC message cannot be serialized'))
      }
      const line = `${serialized}\n`
      const sent = lastWrite.then(
        () => writeLine(line),
        () => writeLine(line),
      )
      lastWrite = sent.catch(() => {})
      return sent
    },

    read(onMessage: (message: unknown) => void): Promise<void> {
      if (closed || readFailed || readable.destroyed || readable.readableEnded) {
        return Promise.resolve()
      }
      return new Promise<void>((resolve) => {
        let held: Buffer[] = []
        let heldBytes = 0
        let skipping = false
        let done = false

        const deliver = (line: Buffer): void => {
          const end =
            line.length > 0 && line[line.length - 1] === CR ? line.length - 1 : line.length
          if (end === 0) return
          let parsed: unknown
          try {
            parsed = JSON.parse(line.toString('utf8', 0, end))
          } catch {
            return
          }
          try {
            onMessage(parsed)
          } catch {
            finishRead()
          }
        }

        const finishRead = (): void => {
          if (done) return
          done = true
          stopRead = null
          readable.off('data', onData)
          readable.off('end', onEnd)
          readable.off('close', onClose)
          held = []
          heldBytes = 0
          resolve()
        }

        const onData = (chunk: Buffer | string): void => {
          if (done || closed) return
          const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
          let start = 0
          for (;;) {
            const at = buf.indexOf(LF, start)
            if (at === -1) break
            const piece = buf.subarray(start, at)
            start = at + 1
            if (skipping) {
              skipping = false
              continue
            }
            const line = held.length > 0 ? Buffer.concat([...held, piece]) : piece
            held = []
            heldBytes = 0
            deliver(line)
            if (done || closed) return
          }
          if (start >= buf.length || skipping) return
          const rest = buf.subarray(start)
          if (heldBytes + rest.length > MAX_LINE_BYTES) {
            held = []
            heldBytes = 0
            skipping = true
            return
          }
          held.push(rest)
          heldBytes += rest.length
        }

        const onEnd = (): void => {
          if (!done && !closed && !skipping && held.length > 0) {
            const tail = held.length === 1 ? held[0]! : Buffer.concat(held)
            held = []
            heldBytes = 0
            deliver(tail)
          }
          finishRead()
        }

        const onClose = (): void => finishRead()

        stopRead = finishRead
        readable.on('data', onData)
        readable.once('end', onEnd)
        readable.once('close', onClose)
      })
    },

    close(): void {
      if (closed) return
      closed = true
      stopRead?.()
    },
  }
}

function webStreamChannel(stream: MessageStream): RpcChannel {
  let writer: WritableStreamDefaultWriter<unknown> | null = null
  let closed = false
  try {
    writer = stream?.writable?.getWriter() ?? null
  } catch {
    writer = null
  }
  if (!writer) return closedChannel()

  return {
    write(message: unknown): Promise<void> {
      if (closed || !writer) return Promise.reject(new RpcClosed())
      // Let synchronous writer errors propagate to `RpcPeer.send` so the peer closes immediately.
      const result = writer.write(message)
      return Promise.resolve(result)
    },

    async read(onMessage: (message: unknown) => void): Promise<void> {
      if (closed) return
      let reader: ReadableStreamDefaultReader<unknown> | null = null
      try {
        reader = stream?.readable?.getReader() ?? null
        if (!reader) return
        for (;;) {
          const { value, done } = await reader.read()
          if (done || closed) break
          onMessage(value)
        }
      } catch {
        // A stream that failed ends the connection like one that closed.
      } finally {
        try {
          reader?.releaseLock()
        } catch {
          // Already released.
        }
      }
    },

    close(): void {
      if (closed) return
      closed = true
      const current = writer
      writer = null
      if (!current) return
      try {
        void Promise.resolve(current.close()).catch(() => {})
      } catch {
        // Already closed or errored.
      }
    },
  }
}

/** The message stream over what the launcher gave the driver. */
export function messageStream(transport: AgentTransport): { stream: RpcStream; close(): void } {
  if (transport.kind === 'stdio') {
    const stream = stdioChannel(transport.stdin, transport.stdout)
    return { stream, close: () => stream.close() }
  }
  return { stream: transport.stream, close: () => transport.close() }
}

export class RpcPeer {
  private readonly pending = new Map<RequestId, Pending>()
  private readonly served = new Map<string, AbortController>()
  private readonly channel: RpcChannel
  private nextId = 1
  private ended = false
  private readonly done: Promise<void>
  private markDone!: () => void

  constructor(
    stream: RpcStream,
    private readonly handlers: RpcHandlers,
    private readonly onClose: () => void = () => {},
  ) {
    this.done = new Promise((resolve) => (this.markDone = resolve))
    this.channel = isRpcChannel(stream) ? stream : webStreamChannel(stream)
    if (this.channel.broken) {
      this.finish()
      return
    }
    void this.read()
  }

  get closed(): Promise<void> {
    return this.done
  }

  get isClosed(): boolean {
    return this.ended
  }

  request<T>(
    method: string,
    params?: unknown,
    onId?: (id: RequestId) => void,
    signal?: AbortSignal,
  ): Promise<T> {
    if (this.ended) return Promise.reject(new RpcClosed())
    if (signal?.aborted) return Promise.reject(abortError(signal))
    const id = this.nextId++
    onId?.(id)
    return new Promise<T>((resolve, reject) => {
      let onAbort: (() => void) | null = null
      const cleanup = (): void => {
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort)
          onAbort = null
        }
      }
      if (signal) {
        onAbort = () => {
          const entry = this.pending.get(id)
          if (!entry) return
          this.pending.delete(id)
          cleanup()
          reject(abortError(signal))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        cleanup,
      })
      try {
        this.send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
      } catch (error) {
        this.pending.delete(id)
        cleanup()
        reject(error)
      }
    })
  }

  notify(method: string, params?: unknown): void {
    if (this.ended) return
    this.send({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })
  }

  /** Aborts the server's request `id`, which it no longer waits for. */
  withdraw(id: RequestId): boolean {
    const served = this.served.get(String(id))
    if (!served) return false
    served.abort(new Error('The request was withdrawn'))
    return true
  }

  close(): void {
    if (this.ended) return
    this.finish()
  }

  private send(message: unknown): void {
    if (this.ended) return
    this.handlers.traffic('out', message)
    try {
      const pending = this.channel.write(message)
      void Promise.resolve(pending).catch(() => this.finish())
    } catch {
      this.finish()
    }
  }

  private async read(): Promise<void> {
    try {
      await this.channel.read((value) => {
        if (!this.ended) this.receive(value)
      })
    } catch {
      // A stream that failed ends the connection like one that closed.
    } finally {
      this.finish()
    }
  }

  private receive(message: unknown): void {
    this.handlers.traffic('in', message)
    if (typeof message !== 'object' || message === null || Array.isArray(message)) return
    const { id, method, params, result, error } = message as {
      id?: RequestId
      method?: unknown
      params?: unknown
      result?: unknown
      error?: { code?: unknown; message?: unknown; data?: unknown }
    }
    if (typeof method === 'string') {
      if (id === undefined || id === null) this.handlers.notification(method, params)
      else void this.serve(id, method, params)
      return
    }
    if (id === undefined || id === null) return
    const pending = this.pending.get(id)
    if (!pending) return
    this.pending.delete(id)
    pending.cleanup?.()
    if (error) {
      pending.reject(
        new RpcError(
          typeof error.code === 'number' ? error.code : INTERNAL_ERROR,
          typeof error.message === 'string' ? error.message : t('codex.unknownError'),
          error.data,
        ),
      )
    } else {
      pending.resolve(result)
    }
  }

  private async serve(id: RequestId, method: string, params: unknown): Promise<void> {
    const abort = new AbortController()
    this.served.set(String(id), abort)
    try {
      const result = await this.handlers.request(method, params, id, abort.signal)
      if (!abort.signal.aborted) this.send({ jsonrpc: '2.0', id, result })
    } catch (error) {
      if (abort.signal.aborted || this.ended) return
      const code = error instanceof RpcError ? error.code : INTERNAL_ERROR
      if (!(error instanceof RpcError)) {
        this.handlers.log('warn', `Codex request ${method} failed: ${(error as Error).message}`)
      }
      this.send({ jsonrpc: '2.0', id, error: { code, message: (error as Error).message } })
    } finally {
      this.served.delete(String(id))
    }
  }

  private finish(): void {
    if (this.ended) return
    this.ended = true
    for (const pending of this.pending.values()) {
      pending.cleanup?.()
      pending.reject(new RpcClosed())
    }
    this.pending.clear()
    for (const served of this.served.values()) served.abort(new RpcClosed())
    this.served.clear()
    this.channel.close()
    this.onClose()
    this.markDone()
  }
}

export function methodNotFound(method: string): RpcError {
  return new RpcError(METHOD_NOT_FOUND, `Kettu does not handle ${method}`)
}

/** A request of the agent's app-server. */
export type CodexRequest = <T>(method: string, params?: unknown) => Promise<T>
