// Kettu's own `opencode serve`: one process for all of an agent's sessions, on a loopback port
// OpenCode picks, behind a password made for this run. It is not the background service the
// user's terminal talks to, so what Kettu adds to a folder there never reaches a terminal session.

import type { ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { addLogSecret, removeLogSecret } from '@shared/log/process-log'
import type { HostedContext } from '../driver'
import { t } from '../i18n'
import { loopbackFetch } from '../network'
import type { ServerEvent, ServerInfo } from './protocol'

const START_TIMEOUT_MS = 20_000
/** How long a server that failed to start gets to exit by itself before its process is stopped. */
const FAILED_EXIT_MS = 500
const REQUEST_TIMEOUT_MS = 60_000
/** OpenCode sends a heartbeat comment every 15 s; a stream quiet for three has stalled. */
const QUIET_STREAM_MS = 45_000
const USER = 'opencode'
const LF = 0x0a
const CR = 0x0d
const BOM = 0xfeff

/** A request the server refused, with the `_tag` its error body names. */
export class ServerError extends Error {
  constructor(
    readonly status: number,
    readonly tag: string | null,
    message: string,
  ) {
    super(message)
    this.name = 'ServerError'
  }
}

export interface ServerApi {
  /** Resolves with the response's JSON, or undefined for an empty one. */
  request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T>
  /**
   * Reads the event stream, which carries live events only, until it ends or `signal` aborts.
   * Rejects when it cannot open, fails or goes quiet.
   */
  events(onEvent: (event: ServerEvent) => void, signal: AbortSignal): Promise<void>
}

export interface RunningServer {
  api: ServerApi
  version: string
  /** Settles once the process has exited. */
  exited: Promise<void>
  stop(): void
}

export type StartServer = (context: HostedContext, signal?: AbortSignal) => Promise<RunningServer>

/** The `data` of each event a server-sent event stream completes, chunk by chunk. */
export class SseParser {
  private lineBuffer = ''
  private dataLines: string[] = []
  private trailingCr = false
  private started = false

  private processLine(line: string, events: string[]): void {
    if (line === '') {
      if (this.dataLines.length > 0) {
        events.push(this.dataLines.join('\n'))
        this.dataLines = []
      }
      return
    }
    if (line.startsWith(':')) return
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    if (field !== 'data') return
    let value = colon < 0 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    this.dataLines.push(value)
  }

  push(chunk: string): string[] {
    if (chunk === '') return []
    const events: string[] = []
    let start = 0
    if (!this.started) {
      this.started = true
      if (chunk.charCodeAt(0) === BOM) start = 1
    } else if (this.trailingCr) {
      this.trailingCr = false
      // Drop the LF half of a CRLF pair split across the previous chunk boundary.
      if (chunk.charCodeAt(0) === LF) start = 1
    }
    for (let i = start; i < chunk.length; i++) {
      const code = chunk.charCodeAt(i)
      if (code === CR || code === LF) {
        const segment = chunk.slice(start, i)
        const line = this.lineBuffer === '' ? segment : this.lineBuffer + segment
        this.lineBuffer = ''
        this.processLine(line, events)
        if (code === CR) {
          if (i + 1 < chunk.length) {
            if (chunk.charCodeAt(i + 1) === LF) i++
          } else {
            this.trailingCr = true
          }
        }
        start = i + 1
      }
    }
    if (start < chunk.length) {
      this.lineBuffer += chunk.slice(start)
    }
    return events
  }

  /** Emits any remaining buffered event block when the stream closes without a trailing blank line. */
  flush(): string[] {
    const events: string[] = []
    this.trailingCr = false
    this.started = false
    if (this.lineBuffer !== '') {
      this.processLine(this.lineBuffer, events)
      this.lineBuffer = ''
    }
    if (this.dataLines.length > 0) {
      events.push(this.dataLines.join('\n'))
      this.dataLines = []
    }
    return events
  }
}

/** A query string that names a folder as OpenCode's `location` parameter takes it. */
export function locationQuery(directory: string): string {
  return `location%5Bdirectory%5D=${encodeURIComponent(directory)}`
}

function errorOf(status: number, text: string): ServerError {
  let tag: string | null = null
  let message = text.slice(0, 500)
  try {
    const body = JSON.parse(text) as { _tag?: unknown; message?: unknown }
    if (typeof body._tag === 'string') tag = body._tag
    if (typeof body.message === 'string') message = body.message
  } catch {
    // Not JSON: the text is the message.
  }
  return new ServerError(status, tag, message || t('opencode.answered', { status }))
}

export function httpApi(
  url: string,
  password: string,
  fetcher: typeof fetch = loopbackFetch,
): ServerApi {
  const authorization = `Basic ${Buffer.from(`${USER}:${password}`).toString('base64')}`
  return {
    async request<T>(
      method: string,
      path: string,
      body?: unknown,
      signal?: AbortSignal,
    ): Promise<T> {
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      const response = await fetcher(url + path, {
        method,
        headers: {
          authorization,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
      const text = await response.text()
      if (!response.ok) throw errorOf(response.status, text)
      return (text === '' ? undefined : JSON.parse(text)) as T
    },

    async events(onEvent, signal): Promise<void> {
      const quiet = new AbortController()
      const response = await fetcher(`${url}/api/event`, {
        headers: { authorization, accept: 'text/event-stream' },
        signal: AbortSignal.any([signal, quiet.signal]),
      })
      if (!response.ok || !response.body) {
        throw errorOf(response.status, await response.text().catch(() => ''))
      }
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      const parser = new SseParser()
      let timer: ReturnType<typeof setTimeout> | null = null
      const watch = (): void => {
        if (timer) clearTimeout(timer)
        timer = setTimeout(
          () => quiet.abort(new Error('The event stream went quiet')),
          QUIET_STREAM_MS,
        )
        timer.unref?.()
      }
      const emit = (items: readonly string[]): void => {
        for (const data of items) {
          let event: ServerEvent
          try {
            event = JSON.parse(data) as ServerEvent
          } catch {
            continue
          }
          if (typeof event?.type === 'string') onEvent(event)
        }
      }
      try {
        watch()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) {
            const tail = decoder.decode()
            if (tail) emit(parser.push(tail))
            emit(parser.flush())
            return
          }
          watch()
          emit(parser.push(decoder.decode(value, { stream: true })))
        }
      } finally {
        if (timer) clearTimeout(timer)
      }
    },
  }
}

/** The address `opencode serve --stdio` prints once it listens: one line of JSON. */
export function listeningUrl(line: string): string | null {
  try {
    const url = (JSON.parse(line) as { url?: unknown }).url
    return typeof url === 'string' && /^http:\/\/127\.0\.0\.1:\d+$/.test(url) ? url : null
  } catch {
    return null
  }
}

type ServerLaunch = Pick<HostedContext, 'def' | 'spec' | 'env' | 'spawn'>

export const startServer: StartServer = (context, signal) => launch(context, signal, false)

/** An account operation has no session to stop its process if it ignores EOF. */
export function startAccountServer(
  context: ServerLaunch,
  signal?: AbortSignal,
): Promise<RunningServer> {
  return launch(context, signal, true)
}

/**
 * Starts the server with the user's own `opencode`. `--stdio` ties it to this process: it prints
 * its address and exits once its stdin closes, so it never outlives the agent host.
 */
async function launch(
  context: ServerLaunch,
  signal: AbortSignal | undefined,
  temporary: boolean,
): Promise<RunningServer> {
  signal?.throwIfAborted()
  const { spec, env } = context
  const password = randomBytes(32).toString('base64url')
  addLogSecret(password)
  const launchArgs = context.def.launch.kind === 'binary' ? context.def.launch.args : []
  const at = spec.args.length - launchArgs.length
  const prefix =
    at > 0 && launchArgs.every((word, index) => spec.args[at + index] === word)
      ? spec.args.slice(0, at)
      : []
  const abandoned = new AbortController()
  let child: ChildProcess
  try {
    child = context.spawn({
      command: spec.command,
      args: [...prefix, 'serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'],
      env: { ...env, ...spec.env, OPENCODE_PASSWORD: password },
      // The manager stops account children itself and waits for their process trees.
      signal: signal && !temporary ? AbortSignal.any([signal, abandoned.signal]) : abandoned.signal,
    })
  } catch (error) {
    removeLogSecret(password)
    throw error
  }
  // Release each refresh's password after stderr drains so it cannot displace live secrets.
  if (temporary) child.once('close', () => removeLogSecret(password))
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  const stop = (): void => {
    child.stdin?.end()
  }
  // An aborted process no longer reports how it exited, so one that crashed gets to do so first.
  const abandon = (): void => {
    stop()
    const timer = setTimeout(() => abandoned.abort(), FAILED_EXIT_MS)
    timer.unref?.()
    void exited.then(() => clearTimeout(timer))
  }
  const url = await new Promise<string>((resolve, reject) => {
    let buffer = ''
    const timer = setTimeout(
      () => settle(new Error('OpenCode did not start its server')),
      START_TIMEOUT_MS,
    )
    const settle = (result: string | Error): void => {
      clearTimeout(timer)
      child.stdout?.off('data', read)
      signal?.removeEventListener('abort', onAbort)
      if (typeof result === 'string') resolve(result)
      else reject(result)
    }
    const onAbort = (): void =>
      settle(
        signal?.reason instanceof Error ? signal.reason : new Error('OpenCode startup cancelled'),
      )
    const read = (chunk: Buffer | string): void => {
      buffer += chunk.toString()
      let end: number
      while ((end = buffer.indexOf('\n')) >= 0) {
        const found = listeningUrl(buffer.slice(0, end).trim())
        buffer = buffer.slice(end + 1)
        if (found) return settle(found)
      }
    }
    child.stdout?.on('data', read)
    void exited.then(() => settle(new Error('OpenCode exited before its server listened')))
    child.once('error', (error) => {
      // A failed spawn has no stderr to drain. A live child can still log after an error.
      if (temporary && !child.pid) removeLogSecret(password)
      settle(error)
    })
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
  }).catch((error: unknown) => {
    abandon()
    throw error
  })
  // Whatever it prints later is not read, and must not fill the pipe.
  child.stdout?.resume()
  const api = httpApi(url, password)
  try {
    const info = await api.request<ServerInfo>('GET', '/api/info', undefined, signal)
    if (typeof info?.version !== 'string') throw new Error('OpenCode did not name its version')
    return { api, version: info.version, exited, stop: temporary ? abandon : stop }
  } catch (error) {
    abandon()
    throw error
  }
}
