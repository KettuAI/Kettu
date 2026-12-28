// Whether the dot works on something right now, which its room's history does not say. ChatGPT
// tells it over a socket, once a stream of the room is open. Opening one sends no message. The
// protocol follows terminal-openai-dot (MIT, Copyright (c) 2026 HanryYu),
// https://github.com/HanryYu/terminal-openai-dot/blob/main/src/cloud-live.ts

import type WebSocket from 'ws'
import { list, record, text, type Json } from '../types'
import type { DotsCredentials } from './sign-in'

const RETRY_MS = 2000
const RETRY_MOST_MS = 30_000
const QUIET_MS = 30_000
const MAX_EVENT = 256 * 1024
const ENDED: ReadonlySet<unknown> = new Set(['completed', 'failed', 'interrupted'])

export type LiveSocket = Pick<WebSocket, 'on' | 'send' | 'terminate'>

export interface DotLiveOptions {
  room: string
  credentials(): Promise<DotsCredentials>
  fetch: typeof globalThis.fetch
  socket(url: string): Promise<LiveSocket>
  /** Another address instead of ChatGPT's, only for development and tests. */
  origin?: string | null
}

/** The socket's address. The ticket in it signs the socket in, so it goes nowhere else. */
export function liveAddress(value: unknown, development = false): string {
  const url = URL.parse(text(value) ?? '')
  const ours =
    url?.protocol === 'wss:' &&
    url.hostname === 'ws.chatgpt.com' &&
    !url.port &&
    !url.username &&
    !url.password
  if (!url || !(ours || development)) throw new Error('Not an address of ChatGPT')
  return url.href
}

/** What the threads of a room say; null when they do not settle it. */
export function roomWorks(threads: readonly Json[]): boolean | null {
  if (threads.some((one) => text(one.turn_id) && one.turn_status === 'in_progress')) return true
  const over = threads.every((one) => one.stream_state === 'attached' && ENDED.has(one.turn_status))
  return threads.length > 0 && over ? false : null
}

export class DotLive {
  private round = 0
  private stopped = false
  private failures = 0
  private socket: LiveSocket | null = null
  private abort: AbortController | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private subscription: string | null = null
  private revision = -1
  /** States that came before the stream said which subscription is ours. */
  private readonly early = new Map<string, Json>()
  private works: boolean | null = null

  constructor(private readonly options: DotLiveOptions) {
    void this.connect()
  }

  get working(): boolean | null {
    return this.works
  }

  close(): void {
    this.stopped = true
    this.reset()
  }

  private reset(): void {
    this.round++
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.abort?.abort()
    this.abort = null
    safeTerminate(this.socket)
    this.socket = null
    this.subscription = null
    this.revision = -1
    this.early.clear()
    this.works = null
  }

  private again(): void {
    if (this.stopped) return
    this.reset()
    const wait = Math.min(RETRY_MS * 2 ** this.failures++, RETRY_MOST_MS)
    this.timer = setTimeout(() => void this.connect(), wait)
    this.timer.unref()
  }

  private async connect(): Promise<void> {
    const round = ++this.round
    const current = (): boolean => !this.stopped && this.round === round
    const abort = new AbortController()
    this.abort = abort
    this.timer = setTimeout(() => current() && this.again(), QUIET_MS)
    this.timer.unref()
    try {
      const { token, accountId, origin } = await this.options.credentials()
      if (!current()) return
      const headers = { authorization: `Bearer ${token}`, 'ChatGPT-Account-ID': accountId }
      const response = await this.options.fetch(new URL('/backend-api/celsius/ws/user', origin), {
        headers,
        redirect: 'error',
        signal: abort.signal,
      })
      if (!response.ok) throw new Error(`Status ${response.status}`)
      const ticket = record(await response.json())
      if (!current()) return
      const socket = await this.options.socket(
        liveAddress(ticket.websocket_url, !!this.options.origin),
      )
      // Attach error and close handlers before checking whether this round was superseded:
      // terminating a connecting ws.WebSocket emits an asynchronous 'error' event that would
      // otherwise crash the host process as an unhandled EventEmitter error.
      socket.on('error', () => {
        if (current()) this.again()
      })
      socket.on('close', () => {
        if (current()) this.again()
      })
      if (!current()) {
        safeTerminate(socket)
        return
      }
      this.socket = socket
      const topic = `calpico-room-live:${this.options.room}`
      let streaming = false
      socket.on('open', () => {
        if (!current()) {
          safeTerminate(socket)
          return
        }
        try {
          socket.send(
            JSON.stringify([
              {
                id: 1,
                command: { type: 'connect', presence: { state: 'foreground', type: 'presence' } },
              },
              { id: 2, command: { type: 'subscribe', topic_id: topic } },
            ]),
          )
        } catch {
          if (current()) this.again()
        }
      })
      socket.on('message', (data) => {
        if (!current()) return
        for (const frame of framesOf(String(data))) {
          const reply = record(frame.reply)
          if (frame.id === 2 && reply.type === 'subscribe' && reply.topic_id === topic) {
            if (!streaming) void this.stream(origin, headers, abort.signal, current)
            streaming = true
          } else if (frame.type === 'message' && frame.topic_id === topic) {
            this.take(record(frame.payload))
          }
        }
      })
    } catch {
      if (current()) this.again()
    }
  }

  /** Keeps the room's stream open, whose first event names the subscription its states carry. */
  private async stream(
    origin: string,
    headers: Record<string, string>,
    signal: AbortSignal,
    current: () => boolean,
  ): Promise<void> {
    try {
      const room = encodeURIComponent(this.options.room)
      const response = await this.options.fetch(
        new URL(`/backend-api/messaging/rooms/${room}/live`, origin),
        {
          method: 'POST',
          headers: { ...headers, accept: 'text/event-stream' },
          redirect: 'error',
          signal,
        },
      )
      if (!response.ok || !response.body) throw new Error(`Status ${response.status}`)
      const decoder = new TextDecoder()
      let buffer = ''
      for await (const chunk of response.body) {
        if (!current()) return
        buffer += decoder.decode(chunk, { stream: true })
        if (buffer.length > MAX_EVENT) throw new Error('The event is too large')
        const events = buffer.split(/\r?\n\r?\n/)
        buffer = events.pop() ?? ''
        for (const event of events) this.ready(event)
      }
    } catch {
      // Opened again below.
    }
    if (current()) this.again()
  }

  private ready(event: string): void {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n')
    const said = framesOf(`[${data}]`)[0] ?? {}
    const id = text(said.subscription_id)
    if (said.type !== 'calpico-room-live-ready' || said.version !== 1 || !id) return
    if (said.room_id !== this.options.room) return
    if (this.subscription && this.subscription !== id) return this.again()
    this.subscription = id
    const early = this.early.get(id)
    this.early.clear()
    if (early) this.apply(early)
  }

  private take(message: Json): void {
    const state = record(message.payload)
    const id = text(state.subscription_id)
    if (message.type !== 'calpico-room-live' || state.version !== 1 || !id) return
    if (state.room_id !== this.options.room || typeof state.revision !== 'number') return
    if (this.subscription) {
      if (id === this.subscription) this.apply(state)
      return
    }
    const before = this.early.get(id)
    if (!before || state.revision > (before.revision as number)) this.early.set(id, state)
    if (this.early.size > 4) this.early.delete(this.early.keys().next().value!)
  }

  private apply(state: Json): void {
    if ((state.revision as number) <= this.revision) return
    if (state.type === 'calpico-room-live-error') return this.again()
    if (state.type !== 'calpico-room-live-state' || !Array.isArray(state.threads)) return
    this.revision = state.revision as number
    this.failures = 0
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.works = roomWorks(list(state.threads))
  }
}

function safeTerminate(socket: LiveSocket | null): void {
  if (!socket) return
  try {
    socket.terminate()
  } catch {
    // Ignore teardown errors from an already-closing or late socket.
  }
}

function framesOf(data: string): Json[] {
  try {
    return list(JSON.parse(data))
  } catch {
    return []
  }
}
