// An account at dots: the one conversation with the account's own dot, read and written through
// the interface chatgpt.com's own pages use. It takes text only. The requests follow
// terminal-openai-dot (MIT, Copyright (c) 2026 HanryYu),
// https://github.com/HanryYu/terminal-openai-dot/blob/main/src/cloud-history.ts

import { randomUUID } from 'node:crypto'
import { EXTERNAL_ABILITIES, type ExternalConversation } from '@shared/external-bots'
import {
  ExternalError,
  list,
  MAIN_CONVERSATION,
  record,
  text,
  time,
  type ExternalAccountInfo,
  type ExternalClient,
  type ExternalMessage,
  type ExternalRead,
  type ExternalSend,
  type ExternalSent,
  type Json,
} from '../types'
import { DotLive, type LiveSocket } from './live'
import type { CodexSignIn } from './sign-in'

const TIMEOUT_MS = 20_000
/** The most messages one page of a room has. */
const PAGE = 32
const PAGES = 40

export interface DotsClientOptions {
  signIn: CodexSignIn
  fetch: typeof globalThis.fetch
  socket(url: string): Promise<LiveSocket>
  origin?: string | null
}

interface Room {
  id: string
  /** The user's own id in the room; everything else there is the dot's. */
  self: string
  dots: ReadonlySet<string>
}

export function dotsError(status: number): ExternalError {
  const message = `ChatGPT answered with status ${status}`
  if (status === 401 || status === 403) return new ExternalError('signed_out', message)
  if (status === 404) return new ExternalError('not_found', message)
  if (status === 429) return new ExternalError('rate_limited', message)
  if (status >= 400 && status < 500 && status !== 408) return new ExternalError('refused', message)
  return new ExternalError('unreachable', message)
}

const hidden = (item: Json): boolean => {
  const meta = record(item.metadata)
  const kept = (place: Json): boolean =>
    !!(place.hidden || place.is_hidden || place.is_visually_hidden_from_conversation)
  return kept(item) || kept(meta) || !!(item.deleted || item.is_deleted || item.deleted_at)
}

const channelOf = (item: Json): string | null =>
  text(item.channel) ?? text(record(item.metadata).channel)

/** The text of a part of an answer the user is meant to read; empty for the rest. */
function answerText(raw: Json): string {
  if (hidden(raw) || record(raw.author).role !== 'assistant') return ''
  const channel = channelOf(raw)
  if (channel && channel !== 'final' && channel !== 'commentary') return ''
  if (text(raw.recipient) && raw.recipient !== 'all') return ''
  const content = record(raw.content)
  if (content.content_type !== 'text' && content.content_type !== 'multimodal_text') return ''
  if (typeof content.text === 'string') return content.text
  const parts = Array.isArray(content.parts) ? content.parts : []
  return parts.filter((part): part is string => typeof part === 'string').join('\n')
}

/** One item of a room as a message, or null for what is not shown. */
export function readRoomItem(
  item: Json,
  room: Pick<Room, 'self' | 'dots'>,
): ExternalMessage | null {
  const id = text(item.id)
  if (!id || hidden(item)) return null
  const channel = channelOf(item)
  if (channel && channel !== 'final' && channel !== 'commentary') return null
  if (text(item.recipient) && item.recipient !== 'all') return null
  const at = time(item.created_at)
  const raw = Array.isArray(item.raw_messages) ? list(item.raw_messages) : null
  const content = record(item.content)
  const words = raw
    ? raw.map(answerText).filter(Boolean).join('\n\n')
    : typeof content.text === 'string'
      ? content.text
      : ''
  const attached = raw ? [] : list(content.attachments ?? item.attachments)
  const files = attached.map((one) => ({
    name: text(one.name) ?? text(one.filename) ?? 'file',
    mimeType: text(one.mime_type) ?? 'application/octet-stream',
    source: null,
  }))
  if (!words.trim() && files.length === 0) return null
  // Messages of both sides have the role `user`; who sent one tells them apart.
  const sender = text(item.account_user_id)
  if (!raw && sender === room.self) {
    return { id, at, kind: 'user', text: words, files, ref: text(item.request_id) }
  }
  if (!raw && !(sender && room.dots.has(sender))) return null
  if (channel === 'commentary') return { id, at, kind: 'thought', text: words.trim() }
  const streaming = item.status === 'in_progress'
  return { id, at, kind: 'agent', text: words.trim(), files, streaming, proactive: false }
}

export class DotsClient implements ExternalClient {
  readonly provider = 'dots' as const
  readonly abilities = EXTERNAL_ABILITIES.dots
  readonly turnPollMs = 2000
  readonly idlePollMs = 45_000
  private room: Promise<Room> | null = null
  private live: DotLive | null = null
  private watching = false
  private closed = false
  private watchSeq = 0

  constructor(private readonly options: DotsClientOptions) {}

  account(): Promise<ExternalAccountInfo> {
    return this.options.signIn.account()
  }

  conversations(): Promise<ExternalConversation[]> {
    return Promise.resolve([])
  }

  async read(_conversation: string, limit: number): Promise<ExternalRead> {
    const room = await this.findRoom()
    const items = new Map<string, Json>()
    let before: string | null = null
    for (let page = 0; page < PAGES && items.size < limit; page++) {
      const size = Math.min(PAGE, limit - items.size)
      const query = new URLSearchParams({ limit: String(size), ...(before ? { before } : {}) })
      const answer = await this.get(`${roomPath(room.id)}/messages?${query}`)
      const found = list(answer.items)
      const known = items.size
      for (const item of found) if (text(item.id)) items.set(item.id as string, item)
      const next: string | null = text(answer.prev_cursor) ?? text(found[0]?.id)
      if (items.size === known || found.length < size || !next || next === before) break
      before = next
    }
    const messages = [...items.values()]
      .map((item, index) => ({ message: readRoomItem(item, room), index }))
      .flatMap(({ message, index }) => (message ? [{ message, index }] : []))
      .sort((a, b) => (a.message.at ?? 0) - (b.message.at ?? 0) || a.index - b.index)
      .map(({ message }) => message)
    return { messages, working: this.live?.working ?? null, asks: [] }
  }

  async send(_conversation: string | null, message: ExternalSend): Promise<ExternalSent> {
    if (message.images.length > 0) throw new ExternalError('refused', 'dots takes text only')
    const room = await this.findRoom()
    const ref = randomUUID()
    const sent = await this.request(`${roomPath(room.id)}/messages`, {
      content: { text: message.text.replace(/\r\n?/g, '\n') },
      request_id: ref,
      idempotency_token: ref,
      timezone_offset_min: new Date().getTimezoneOffset(),
    }).catch((error: unknown) => {
      // It may have arrived, and it must not be sent twice.
      if (error instanceof ExternalError && error.kind === 'unreachable') {
        throw new ExternalError('unknown_outcome', error.message)
      }
      throw error
    })
    return { conversation: MAIN_CONVERSATION, messageId: text(sent.id), ref }
  }

  watch(on: boolean): void {
    if (!on || this.closed) {
      this.watching = false
      this.watchSeq++
      this.live?.close()
      this.live = null
      return
    }
    if (this.watching) return
    this.watching = true
    const seq = ++this.watchSeq
    void this.findRoom()
      .then((room) => {
        if (this.closed || !this.watching || this.watchSeq !== seq) return
        this.live ??= new DotLive({
          room: room.id,
          credentials: () => this.options.signIn.credentials(),
          fetch: this.options.fetch,
          socket: this.options.socket,
          origin: this.options.origin ?? null,
        })
      })
      .catch(() => {
        if (this.watchSeq === seq) this.watching = false
      })
  }

  close(): void {
    this.closed = true
    this.watch(false)
    this.options.signIn.close()
  }

  private findRoom(): Promise<Room> {
    this.room ??= this.lookUpRoom().catch((error: unknown) => {
      this.room = null
      throw error
    })
    return this.room
  }

  private async lookUpRoom(): Promise<Room> {
    const dot = await this.primaryDot()
    const dotId = text(dot?.id) ?? text(dot?.tbo_id)
    const id = text(dot?.messaging_room_id)
    if (!dotId || !id) throw new ExternalError('not_found', 'This account has no dot')
    const [me, room] = await Promise.all([this.get('/backend-api/me'), this.get(roomPath(id))])
    const self = text(me.id)
    if (!self || room.id !== id || room.aeon_id !== dotId) {
      throw new ExternalError('unreachable', 'ChatGPT did not say whose conversation this is')
    }
    const dots = list(room.members).flatMap((member) => {
      const sender = text(member.account_user_id)
      return member.aeon_id === dotId && sender && sender !== self ? [sender] : []
    })
    return { id, self, dots: new Set(dots) }
  }

  private async primaryDot(): Promise<Json | null> {
    let cursor: string | null = null
    for (let page = 0; page < PAGES; page++) {
      const query = new URLSearchParams({
        limit: '25',
        include_room_preview: 'false',
        ...(cursor ? { cursor } : {}),
      })
      const answer = await this.get(`/backend-api/tbo?${query}`)
      const found = list(answer.items).find((item) => item.is_primary === true)
      if (found) return found
      const next: string | null =
        text(answer.cursor) ?? text(answer.next_cursor) ?? text(answer.nextCursor)
      if (!next || next === cursor) return null
      cursor = next
    }
    return null
  }

  private get(path: string): Promise<Json> {
    return this.request(path)
  }

  /** Asks ChatGPT; one that no longer takes the token is asked once more with a new one. */
  private async request(path: string, body?: Json): Promise<Json> {
    for (let attempt = 0; ; attempt++) {
      const { token, accountId, origin } = await this.options.signIn.credentials()
      let response: Response
      try {
        response = await this.options.fetch(new URL(path, origin), {
          method: body ? 'POST' : 'GET',
          // The token must not follow a redirect to another host.
          redirect: 'error',
          signal: AbortSignal.timeout(TIMEOUT_MS),
          headers: {
            authorization: `Bearer ${token}`,
            'ChatGPT-Account-ID': accountId,
            accept: 'application/json',
            ...(body ? { 'content-type': 'application/json' } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        })
      } catch (error) {
        throw new ExternalError('unreachable', (error as Error).message)
      }
      if (response.status === 401 && attempt === 0) {
        this.options.signIn.forget()
        continue
      }
      if (!response.ok) throw dotsError(response.status)
      return response.json().then(record, () => {
        throw new ExternalError('unreachable', 'ChatGPT answered with something else than data')
      })
    }
  }
}

const roomPath = (id: string): string => `/backend-api/messaging/rooms/${encodeURIComponent(id)}`
