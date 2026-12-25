// The connection of an external Bot: what the user writes goes to a conversation of the account as
// it is, and what that conversation gains comes back into the thread, also while nobody asked.
// The conversation lives at the service, so each session here is a copy of one of them, which is
// read again and joined by the ids of its messages.

import { randomUUID } from 'node:crypto'
import type { ExternalConversation, ExternalState } from '@shared/external-bots'
import type { ConfigOption, FromSession, Patch, ThreadState } from '@shared/thread'
import {
  AgentRequestError,
  optionAnswer,
  type AgentConnection,
  type AgentInit,
  type ConnectionHooks,
  type ListedSession,
  type OpenedSession,
  type PromptBlock,
  type PromptResult,
  type SessionSetup,
  type SessionTarget,
} from '../connection'
import type { MapperOutput } from '../session-updates'
import { PENDING_ECHO_MS, type ExternalChat, type ExternalChats, type PendingEcho } from './chats'
import { entryIdOf, externalChanges, externalEntry } from './entries'
import { holds, lastSent, lostMessages } from './lost-entries'
import {
  ExternalError,
  externalErrorKind,
  IMAGE_TYPES,
  onceOptions,
  type ExternalAsk,
  type ExternalClient,
  type ExternalImage,
  type ExternalMessage,
  type ExternalRead,
} from './types'

/** How much of a conversation is read the first time, and each time after. */
const FIRST_READ = 200
const NEXT_READ = 50
/** Files of the older messages are named, not fetched, when a conversation is read first. */
const FIRST_FILES = 12
/** An answer is over once nothing was added for this long, where the service does not say. */
const QUIET_MS = 6000
/** Before the service noticed the message, it still says that the last answer is over. */
const NOTICE_MS = 20_000
/** A message of which nothing was heard after this long did not arrive. */
const ARRIVE_MS = 60_000
/** The turn ends here when nothing happened for this long; what comes later is still shown. */
const STALL_MS = 30 * 60_000
/** Where the service does not say whether it works, an answer that never starts ends sooner. */
const SILENT_MS = 10 * 60_000
const FAIL_MS = 2 * 60_000
/** After this long, an answer is looked for less often. */
const LONG_MS = 3 * 60_000
/** How many conversations besides the main one are looked at while nobody asks. */
const WATCHED = 5
const WATCHED_MS = 14 * 24 * 60 * 60_000
const BACKOFF_FIRST_MS = 10_000
const BACKOFF_MOST_MS = 5 * 60_000

export interface ExternalConnectionOptions {
  client: ExternalClient
  chats: ExternalChats
  /** Settles once `chats` holds what was kept of them. */
  loaded?: Promise<void>
  hooks: ConnectionHooks
  /**
   * The conversation a session of Kettu's stands for: null for a new one, which its first message
   * makes, undefined while nothing says which.
   */
  conversationOf(sessionId: string): string | null | undefined
  /** The first message made the conversation of this session. */
  started(sessionId: string, conversation: string): void
  /** Something new was said in a conversation whose session is not open; `id` is the agent's. */
  wake(id: string): void
  state(state: ExternalState, detail: string | null): void
  /** Whether what the assistant sends on its own is wanted. */
  receives(): boolean
  /** The conversation was read while no turn of Kettu's ran in it, and holds something new. */
  heard?(sessionId: string, since: HeardSince): void
  /** The job these words were sent for, when the thread lost their entry. */
  sentFor?(sessionId: string, text: string): FromSession | null
  /** Whether what is asked in the session now gets no answer that holds for good. */
  onceOnly?(sessionId: string): boolean
  /** The account the Bot belongs to, so that another one signed in is not taken for it. */
  accountId: string | null
  now?: () => number
  /** Runs everything this many times faster, only for tests. */
  speed?: number
}

export interface HeardSince {
  /** What the assistant said in full, up to where the user went on in the service's own app. */
  words: string[]
  user: boolean
  /** The assistant is still at it. */
  working: boolean
}

interface Turn {
  readonly abort: AbortController
  readonly at: number
  cancelled: boolean
  /** The service has the message, as it was read back or an answer to it came. */
  arrived: boolean
  replied: boolean
  /** The time something of the turn last changed. */
  changedAt: number
  streaming: boolean
}

interface Open {
  target: SessionTarget
  turn: Turn | null
  /** Ends each request the user has not answered once the service no longer waits for it. */
  asks: Map<string, AbortController>
  /** What was asked since the session opened, so nothing is asked twice. */
  asked: Set<string>
  /** One read at a time is put into the thread. */
  reading: Promise<unknown>
  /** An answer still written, whose message may get another id once it is whole. */
  written: { messageId: string; entryId: string } | null
  /** `heard` was told that nothing is under way, as is not known of a session just opened. */
  settled: boolean
  /** The thread was compared with what `chats` says it holds. */
  compared: boolean
  changedAt: number
}

interface Added {
  replied: boolean
  streaming: boolean
  changed: boolean
  echoed: boolean
  /** What the assistant said in full, up to what the user wrote in the app. */
  words: string[]
  user: boolean
}

const unsupported = (): Promise<never> =>
  Promise.reject(new AgentRequestError('agent_error', 'An external account does not do this'))

const plain = (text: string): string => text.replace(/\s+/g, ' ').trim()

type FirstReadItem = { kind: 'patch'; patch: Patch } | { kind: 'existing'; entryId: string }

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason as Error)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/**
 * Places a conversation's initial history ahead of entries already added locally in the thread
 * while keeping any recognized local entry at its spot in the history so it appears once and
 * later replies follow it. Returns patches for one atomic `target.apply` batch.
 */
function mergeFirstReadPatches(thread: ThreadState, items: readonly FirstReadItem[]): Patch[] {
  const existingOrder = thread.order
  if (existingOrder.length === 0) {
    return items.flatMap((item) => (item.kind === 'patch' ? [item.patch] : []))
  }
  const existingIndex = new Map<string, number>()
  for (let i = 0; i < existingOrder.length; i++) existingIndex.set(existingOrder[i]!, i)

  const merged: ({ kind: 'kept'; id: string } | { kind: 'patch'; patch: Patch })[] = []
  let cursor = 0
  const emitKeptThrough = (idx: number): void => {
    while (cursor <= idx) {
      merged.push({ kind: 'kept', id: existingOrder[cursor++]! })
    }
  }
  for (const item of items) {
    if (item.kind === 'existing') {
      const idx = existingIndex.get(item.entryId)
      if (idx !== undefined && idx >= cursor) emitKeptThrough(idx)
      continue
    }
    if (item.patch.op === 'entry.add') {
      const idx = existingIndex.get(item.patch.entry.id)
      if (idx !== undefined) {
        if (idx >= cursor) emitKeptThrough(idx)
        continue
      }
    }
    merged.push({ kind: 'patch', patch: item.patch })
  }
  emitKeptThrough(existingOrder.length - 1)

  let matchedPrefix = 0
  while (
    matchedPrefix < existingOrder.length &&
    matchedPrefix < merged.length &&
    merged[matchedPrefix]!.kind === 'kept' &&
    (merged[matchedPrefix] as { kind: 'kept'; id: string }).id === existingOrder[matchedPrefix]
  ) {
    matchedPrefix++
  }

  const rest = merged.slice(matchedPrefix)
  if (matchedPrefix === existingOrder.length) {
    return rest.flatMap((item) => (item.kind === 'patch' ? [item.patch] : []))
  }

  const patches: Patch[] = [{ op: 'thread.truncate', id: existingOrder[matchedPrefix]! }]
  for (const item of rest) {
    if (item.kind === 'patch') {
      patches.push(item.patch)
    } else {
      const entry = thread.byId[item.id]
      if (entry) patches.push({ op: 'entry.add', entry })
    }
  }
  return patches
}

export class ExternalConnection implements AgentConnection {
  readonly closed: Promise<void>
  readonly hiddenSessions = false
  readonly unpromptedSessions = false
  private settle!: () => void
  private ended = false
  private readonly open = new Map<string, Open>()
  private readonly now: () => number
  private readonly speed: number
  private timer: ReturnType<typeof setTimeout> | null = null
  private failures = 0
  /** When all conversations were last looked at. */
  private lookedAt = 0
  /** When the service last answered. */
  reachedAt: number | null = null
  private current: ExternalState | null = null
  private identified: Promise<void> | null = null

  constructor(private readonly options: ExternalConnectionOptions) {
    this.closed = new Promise((resolve) => (this.settle = resolve))
    this.now = options.now ?? Date.now
    this.speed = options.speed ?? 1
  }

  get isClosed(): boolean {
    return this.ended
  }

  close(): void {
    if (this.ended) return
    this.ended = true
    if (this.timer) clearTimeout(this.timer)
    for (const { turn, asks } of this.open.values()) {
      turn?.abort.abort()
      for (const ask of asks.values()) ask.abort()
    }
    this.open.clear()
    this.options.client.close()
    this.settle()
  }

  /** Works offline: whether the account answers is the Bot's state, not a failed start. */
  initialize(): Promise<AgentInit> {
    this.schedule(0)
    const { abilities, provider } = this.options.client
    return Promise.resolve({
      name: provider,
      version: null,
      capabilities: {
        loadSession: false,
        listSessions: false,
        resumeSession: true,
        closeSession: true,
        deleteSession: false,
        forkSession: false,
        forkAtMessage: false,
        ownTitles: 'sent',
        logout: false,
        steering: false,
        mcpHttp: false,
        mcpSse: false,
        mcpStdio: false,
        prompt: { image: abilities.images, audio: false, embeddedContext: false },
      },
      authMethods: [],
      raw: { provider, abilities },
    })
  }

  newSession(): Promise<OpenedSession> {
    return Promise.resolve({ sessionId: randomUUID(), config: [] })
  }

  resumeSession(): Promise<SessionSetup> {
    return Promise.resolve({ config: [] })
  }

  closeSession(sessionId: string): Promise<void> {
    this.unregister(sessionId)
    return Promise.resolve()
  }

  /** The conversation itself is never deleted, only Kettu's copy of it. */
  deleteSession(sessionId: string): Promise<void> {
    this.unregister(sessionId)
    this.options.chats.forget(sessionId)
    return Promise.resolve()
  }

  register(sessionId: string, target: SessionTarget): void {
    this.open.set(sessionId, {
      target,
      turn: null,
      asks: new Map(),
      asked: new Set(),
      reading: Promise.resolve(),
      written: null,
      settled: false,
      compared: false,
      changedAt: this.now(),
    })
    this.refresh(sessionId)
  }

  unregister(sessionId: string, target?: SessionTarget): void {
    const open = this.open.get(sessionId)
    if (!open || (target && open.target !== target)) return
    this.open.delete(sessionId)
    open.turn?.abort.abort()
    for (const ask of open.asks.values()) ask.abort()
  }

  reopen(): void {}

  rootOf(id: string): string {
    return id
  }

  conversations(): Promise<ExternalConversation[]> {
    return this.heard(this.options.client.conversations())
  }

  /** Reads an open conversation again now, such as one the user just turned to. */
  refresh(sessionId: string): void {
    const open = this.open.get(sessionId)
    if (!open || open.turn || this.ended) return
    void this.sync(sessionId, open, null).catch((error: unknown) => this.failed(error))
  }

  /** Tries again now what would only be tried later. */
  retry(): void {
    this.failures = 0
    this.lookedAt = 0
    this.identified = null
    this.schedule(0)
    for (const id of this.open.keys()) this.refresh(id)
  }

  async prompt(sessionId: string, prompt: readonly PromptBlock[]): Promise<PromptResult> {
    const open = this.open.get(sessionId)
    if (!open || this.ended) throw new AgentRequestError('closed', 'The session is not open')
    const { text, images } = messageOf(prompt)
    const { client } = this.options
    if (images.length > 0 && !client.abilities.images) {
      throw new AgentRequestError('agent_error', 'This account takes text only')
    }
    const now = this.now()
    const turn: Turn = {
      abort: new AbortController(),
      at: now,
      cancelled: false,
      arrived: false,
      replied: false,
      changedAt: now,
      streaming: false,
    }
    open.turn = turn
    const entryId = lastSent(open.target.context().thread)
    client.watch?.(true)
    try {
      await raceAbort(this.identify(), turn.abort.signal)
      const wanted = this.conversationFor(sessionId, open)
      if (wanted === undefined) throw new ExternalError('refused', 'It has no conversation yet')
      if (wanted !== null) {
        // What was said over there meanwhile comes first, so that it is not taken for an answer.
        await raceAbort(
          this.sync(sessionId, open, null, turn.abort.signal).catch((error: unknown) => {
            if (externalErrorKind(error) === 'signed_out') throw error
          }),
          turn.abort.signal,
        )
      }
      turn.abort.signal.throwIfAborted()
      await this.send(sessionId, open, turn, wanted, { text, images }, entryId)
      return await this.follow(sessionId, open, turn)
    } catch (error) {
      if (turn.cancelled || turn.abort.signal.aborted) return over('cancelled')
      this.failed(error)
      throw new AgentRequestError('agent_error', (error as Error).message)
    } finally {
      if (open.turn === turn) open.turn = null
      const chat = this.options.chats.get(sessionId)
      if (chat?.asking && !this.ended) {
        chat.asking = false
        this.options.chats.save()
      }
      for (const ask of open.asks.values()) ask.abort()
      open.asks.clear()
      if (![...this.open.values()].some((one) => one.turn)) client.watch?.(false)
      this.schedule()
    }
  }

  async cancel(sessionId: string): Promise<void> {
    const open = this.open.get(sessionId)
    const turn = open?.turn
    if (!turn) return
    turn.cancelled = true
    const conversation = this.options.chats.get(sessionId)?.conversation
    const { client } = this.options
    if (conversation && client.cancel) {
      await client.cancel(conversation).catch((error: unknown) => {
        this.options.hooks.log('warn', `Could not stop the answer: ${(error as Error).message}`)
      })
    }
    turn.abort.abort()
  }

  authenticate = unsupported
  logout = unsupported
  loadSession = unsupported
  forkSession = unsupported
  collect = unsupported
  setMode = unsupported

  setConfigOption(): Promise<ConfigOption[]> {
    return Promise.resolve([])
  }

  steer(): Promise<'promptRequired'> {
    return Promise.resolve('promptRequired')
  }

  listSessions(): Promise<{ sessions: ListedSession[]; nextCursor: null }> {
    return Promise.resolve({ sessions: [], nextCursor: null })
  }

  removeHidden(): Promise<void> {
    return Promise.resolve()
  }

  /** The chat's conversation, found the first time through the session it belongs to. */
  private conversationFor(sessionId: string, open: Open): string | null | undefined {
    const known = this.options.chats.get(sessionId)
    if (known) return known.conversation
    const kettu = open.target.context().sessionIdFor(sessionId)
    const conversation = kettu ? this.options.conversationOf(kettu) : undefined
    if (conversation) this.options.chats.open(sessionId, conversation)
    return conversation
  }

  private async send(
    sessionId: string,
    open: Open,
    turn: Turn,
    conversation: string | null,
    message: { text: string; images: ExternalImage[] },
    entryId: string | undefined,
  ): Promise<void> {
    const { chats, client } = this.options
    const echo: PendingEcho = {
      text: plain(message.text),
      ref: null,
      at: turn.at,
      ...(entryId ? { entryId } : {}),
    }
    let chat = chats.get(sessionId)
    if (chat) chats.expect(chat, echo)
    try {
      const sent = await client.send(conversation, message)
      if (!chat) {
        chat = chats.open(sessionId, sent.conversation)
        chat.imported = true
        chats.expect(chat, echo)
        const kettu = open.target.context().sessionIdFor(sessionId)
        if (kettu) this.options.started(kettu, sent.conversation)
      }
      chat.asking = true
      echo.ref = sent.ref
      if (sent.messageId) {
        chats.see(chat, sent.messageId, entryId)
        chat.pending = chat.pending.filter((one) => one !== echo)
        turn.arrived = true
      }
      chat.usedAt = this.now()
      chats.save()
    } catch (error) {
      // It may have arrived, which reading the conversation shows; it is never sent again.
      if (externalErrorKind(error) === 'unknown_outcome' && chat) return
      if (chat) {
        chat.pending = chat.pending.filter((one) => one !== echo)
        chats.save()
      }
      throw error
    }
  }

  /** Reads the conversation until the answer is whole. */
  private async follow(sessionId: string, open: Open, turn: Turn): Promise<PromptResult> {
    const { client } = this.options
    let worked = false
    let idle = 0
    let failing: number | null = null
    for (;;) {
      const age = this.now() - turn.at
      await this.wait(client.turnPollMs * (age > LONG_MS ? 3 : 1), turn.abort.signal)
      let read: ExternalRead
      try {
        read = await this.sync(sessionId, open, turn)
        failing = null
      } catch (error) {
        const kind = externalErrorKind(error)
        failing ??= this.now()
        const passing = kind === 'unreachable' || kind === 'rate_limited'
        if (!passing || this.now() - failing > this.scaled(FAIL_MS)) throw error
        this.failed(error)
        await this.wait(client.turnPollMs * 3, turn.abort.signal)
        continue
      }
      turn.abort.signal.throwIfAborted()
      const now = this.now()
      if (!turn.arrived && now - turn.at > this.scaled(ARRIVE_MS)) {
        throw new ExternalError('unknown_outcome', 'The message may not have arrived')
      }
      if (read.working) {
        worked = true
        idle = 0
      } else if (read.working === false) {
        idle++
        const settled = turn.replied || worked || now - turn.at > this.scaled(NOTICE_MS)
        if (settled && turn.arrived && idle >= 2) return over('end_turn')
      }
      const quiet = now - turn.changedAt
      if (read.working === null) {
        if (turn.replied && !turn.streaming && quiet > this.scaled(QUIET_MS)) {
          return over('end_turn')
        }
        if (quiet > this.scaled(SILENT_MS)) return over('end_turn')
      }
      if (open.asks.size === 0 && quiet > this.scaled(STALL_MS)) return over('end_turn')
    }
  }

  /** Reads a conversation and puts what is new into its thread. */
  private sync(
    sessionId: string,
    open: Open,
    turn: Turn | null,
    signal?: AbortSignal,
  ): Promise<ExternalRead> {
    const run = async (): Promise<ExternalRead> => {
      const none: ExternalRead = { messages: [], working: null, asks: [] }
      if (signal?.aborted) return none
      await this.identify()
      if (signal?.aborted) return none
      if (!this.conversationFor(sessionId, open)) return none
      const chat = this.options.chats.get(sessionId)
      if (!chat) return none
      const { client } = this.options
      const { imported } = chat
      // Nothing of it was written before Kettu ended, so it is read as if for the first time.
      if (!open.compared && open.target.context().thread.order.length === 0) chat.imported = false
      let read = await client.read(chat.conversation, chat.imported ? NEXT_READ : FIRST_READ)
      if (chat.imported && this.missesSome(chat, read)) {
        read = await client.read(chat.conversation, FIRST_READ)
      }
      this.reached()
      if (this.open.get(sessionId) !== open) return read
      const kettu = open.target.context().sessionIdFor(sessionId)
      const added = await this.take(sessionId, open, chat, read, turn, kettu)
      if (added.changed) open.changedAt = this.now()
      if (turn) {
        if (added.changed) turn.changedAt = this.now()
        if (added.replied) turn.replied = true
        if (added.replied || added.echoed) turn.arrived = true
        turn.streaming = added.streaming
        open.settled = true
      } else if (kettu && imported && (added.changed || !open.settled)) {
        const working = read.working ?? added.streaming
        open.settled = !working
        if (working) this.schedule()
        this.options.heard?.(kettu, { words: added.words, user: added.user, working })
      }
      const once = kettu !== null && (this.options.onceOnly?.(kettu) ?? false)
      this.ask(open, chat, read.asks, { idle: turn === null, once })
      return read
    }
    const next = open.reading.then(run, run)
    open.reading = next.catch(() => {})
    return next
  }

  /** More was said since the last read than this one holds. */
  private missesSome(chat: ExternalChat, read: ExternalRead): boolean {
    return (
      read.messages.length >= NEXT_READ / 2 &&
      chat.seen.size > 0 &&
      !read.messages.some((message) => chat.seen.has(message.id))
    )
  }

  private async take(
    sessionId: string,
    open: Open,
    chat: ExternalChat,
    read: ExternalRead,
    turn: Turn | null,
    kettu: string | null,
  ): Promise<Added> {
    const { chats, client } = this.options
    const { target } = open
    const added: Added = {
      replied: false,
      streaming: false,
      changed: false,
      echoed: false,
      words: [],
      user: false,
    }
    const first = !chat.imported
    const fresh = first && chat.seen.size === 0
    const known = new Set(chat.seen)
    if (!open.compared) for (const id of lostMessages(target, chat, read)) known.delete(id)
    open.compared = true
    const ids = new Set(read.messages.map((message) => message.id))
    const out: MapperOutput = { patches: [], effects: [] }
    const items: FirstReadItem[] = []
    let proactive = false
    // Whether the user's latest message up to here had an answer before this read.
    let answered = false
    // On a first read recovered during an active turn (after an earlier read failed), replies
    // before the sent message appeared in history belong to older turns, not the active one.
    const hasLocalUser = first && turn !== null && lastSent(target.context().thread) !== undefined
    let passedLocalUser = false
    let files = read.messages.length - (first ? FIRST_FILES : Infinity)
    for (const message of read.messages) {
      files--
      const seen = known.has(message.id)
      if (message.kind === 'user') answered = false
      let sent = false
      if (message.kind === 'user' && !seen) {
        const echo = this.recognize(chat, message)
        if (echo) added.echoed = true
        if (echo && (!echo.entryId || holds(target, echo.entryId, true))) {
          chats.see(chat, message.id, echo.entryId)
          if (first && echo.entryId) {
            items.push({ kind: 'existing', entryId: echo.entryId })
            passedLocalUser = true
          }
          continue
        }
        sent = echo !== null || chat.entries.has(message.id)
      } else if (first && message.kind === 'user' && seen) {
        const existingId = chat.entries.get(message.id)
        if (existingId && holds(target, existingId, true)) {
          items.push({ kind: 'existing', entryId: existingId })
          passedLocalUser = true
        }
      }
      const context = target.context()
      const entryId = this.entryFor(open, chat, message, ids)
      const entry = context.thread.byId[entryId]
      if (message.kind === 'user' && !seen && !entry && !sent) added.user = true
      const unsaid = entry ? entry.kind === 'agent' && entry.streaming : !seen
      if (message.kind === 'agent' && !message.streaming && unsaid && !added.user) {
        if (message.text.trim()) added.words.push(message.text.trim())
      }
      if (entry) {
        if (first) items.push({ kind: 'existing', entryId })
        const changes = externalChanges(entry, message)
        if (changes) {
          const patch: Patch = { op: 'entry.update', id: entryId, changes }
          if (first) items.push({ kind: 'patch', patch })
          else out.patches.push(patch)
          added.changed = true
          if (message.kind === 'agent' && (!hasLocalUser || passedLocalUser)) added.replied = true
        }
      } else if (!seen && !context.hasEntry?.(entryId)) {
        const own =
          message.kind === 'agent' &&
          (message.proactive || (answered && !turn && !first && !chat.asking))
        const patch: Patch = {
          op: 'entry.add',
          entry: await externalEntry(client, client.provider, message, {
            now: this.now(),
            proactive: own,
            readFiles: files < 0,
            ...(sent && message.kind === 'user'
              ? { sent: { from: this.options.sentFor?.(kettu ?? '', message.text) ?? null } }
              : {}),
          }),
        }
        if (first) items.push({ kind: 'patch', patch })
        else out.patches.push(patch)
        added.changed = true
        if (
          (message.kind === 'agent' || message.kind === 'error') &&
          (!hasLocalUser || passedLocalUser)
        ) {
          added.replied = true
        }
        if (own) proactive = true
      }
      if (message.kind === 'agent') {
        if (message.streaming) {
          added.streaming = true
          open.written = { messageId: message.id, entryId }
        } else if (open.written?.entryId === entryId) open.written = null
        if (seen) answered = true
      }
      if (sent) chat.entries.set(message.id, entryId)
      chats.see(chat, message.id, entryId === entryIdOf(message.id) ? undefined : entryId)
    }
    if (this.ended || this.open.get(sessionId) !== open) return added
    if (first) {
      out.patches = mergeFirstReadPatches(target.context().thread, items)
    }
    // One the assistant sent on its own is a turn of its own, which marks it unread and tells the
    // user as the Bot's notifications say; so does an answer whose turn ended with Kettu. While
    // that answer is still waited for, a word in between ends nothing.
    const done = !(read.working ?? added.streaming)
    const ends = chat.asking ? added.replied && done : proactive && this.options.receives()
    const announce = !turn && !fresh && ends
    if (!turn && done) chat.asking = false
    chat.imported = true
    if (added.changed || first) {
      if (!fresh) chat.usedAt = this.now()
      chats.save()
    }
    if (out.patches.length === 0) return added
    if (announce) {
      target.apply({ patches: [], effects: [{ kind: 'agentTurn', phase: 'started' }] })
    }
    target.apply(out)
    if (announce) {
      const effects = [
        { kind: 'agentTurn' as const, phase: 'ended' as const, result: over('end_turn') },
      ]
      target.apply({ patches: [], effects })
    }
    return added
  }

  /** The entry a message is; one that was still written may come back whole under another id. */
  private entryFor(
    open: Open,
    chat: ExternalChat,
    message: ExternalMessage,
    ids: ReadonlySet<string>,
  ): string {
    const id = entryIdOf(message.id)
    const other = message.kind === 'user' ? undefined : chat.entries.get(message.id)
    if (other) return other
    const { written } = open
    if (!written || message.kind !== 'agent') return id
    if (written.messageId === message.id) return written.entryId
    const thread = open.target.context().thread
    const entry = thread.byId[written.entryId]
    if (ids.has(written.messageId) || entry?.kind !== 'agent' || thread.byId[id]) return id
    const before = plain(entry.markdown)
    return before !== '' && plain(message.text).startsWith(before) ? written.entryId : id
  }

  /** Whether this is a message sent from here, read back. */
  private recognize(
    chat: ExternalChat,
    message: ExternalMessage & { kind: 'user' },
  ): PendingEcho | null {
    const cutoff = this.now() - PENDING_ECHO_MS
    const active = chat.pending.filter((one) => one.at > cutoff)
    if (active.length !== chat.pending.length) {
      chat.pending = active
      this.options.chats.save()
    }
    const said = plain(message.text)
    const index = active.findIndex((one) =>
      one.ref && message.ref ? one.ref === message.ref : one.text === said,
    )
    const echo = active[index]
    if (!echo) return null
    chat.pending = active.filter((one) => one !== echo)
    return echo
  }

  /** Asks the user what the assistant waits for, and takes back what is no longer waited for. */
  private ask(
    open: Open,
    chat: ExternalChat,
    asks: readonly ExternalAsk[],
    { idle, once }: { idle: boolean; once: boolean },
  ): void {
    const waiting = new Set(asks.map((ask) => ask.id))
    for (const [id, abort] of open.asks) {
      if (waiting.has(id)) continue
      open.asks.delete(id)
      abort.abort(new Error('Answered elsewhere'))
    }
    const { client } = this.options
    const { target } = open
    for (const ask of asks) {
      if (open.asked.has(ask.id)) continue
      const entryId = this.askEntry(target, ask.id)
      if (!entryId) continue
      open.asked.add(ask.id)
      const options = once ? onceOptions(ask.options) : ask.options
      if (options.length === 0) {
        const answerThere = { provider: client.provider }
        target.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'notice',
                id: entryId,
                severity: 'warning',
                title: ask.title,
                answerThere,
              },
            },
          ],
          effects: [],
        })
        continue
      }
      const abort = new AbortController()
      open.asks.set(ask.id, abort)
      const settle = (status: 'completed' | 'cancelled'): void => {
        if (target.context().thread.byId[entryId]?.kind !== 'tool') return
        target.apply({
          patches: [{ op: 'entry.update', id: entryId, changes: { status } }],
          effects: [],
        })
      }
      target
        .requestPermission(
          {
            toolCallId: ask.id,
            toolEntryId: entryId,
            output: {
              patches: [
                {
                  op: 'entry.add',
                  entry: {
                    kind: 'tool',
                    id: entryId,
                    title: ask.title,
                    toolKind: 'other',
                    status: 'pending',
                    content: ask.detail ? [{ type: 'markdown', markdown: ask.detail }] : [],
                    locations: [],
                    permission: null,
                    permissionResult: null,
                  },
                },
              ],
              effects: [],
            },
            options: options.map((option) => ({
              id: option.id,
              name: option.name ?? OPTION_NAMES[option.kind],
              kind: option.kind,
            })),
            // The account's own rules asked, which no rule of Kettu's answers for the user.
            mustAsk: true,
            ...(idle ? { nonBlocking: true as const } : {}),
          },
          abort.signal,
        )
        .then(async (answer) => {
          const picked = optionAnswer(answer)
          if (picked === 'cancelled' || abort.signal.aborted) return settle('cancelled')
          await client.answer?.(chat.conversation, ask.id, picked.optionId)
          settle('completed')
        })
        .catch((error: unknown) => {
          settle('cancelled')
          if (abort.signal.aborted) return
          this.options.hooks.log('warn', `The answer did not go: ${(error as Error).message}`)
          // Asked again, since it still waits.
          open.asks.delete(ask.id)
          open.asked.delete(ask.id)
        })
    }
  }

  /**
   * The entry to ask in; null for what the thread shows as answered. One that was cut short, as by
   * a restart of Kettu, is asked in a new one.
   */
  private askEntry(target: SessionTarget, askId: string): string | null {
    const context = target.context()
    for (let n = 1; n < 10; n++) {
      const id = `x:ask:${askId}${n > 1 ? `#${n}` : ''}`
      const entry = context.thread.byId[id]
      if (!entry) return context.hasEntry?.(id) ? null : id
      if (entry.kind !== 'tool' || entry.status !== 'cancelled') return null
      const result = entry.permissionResult
      if (result && typeof result === 'object') return null
    }
    return null
  }

  /** Once per start: whether the account signed in is still the Bot's. */
  private identify(): Promise<void> {
    this.identified ??= (async () => {
      const { accountId, client, loaded } = this.options
      await loaded
      const account = await client.account()
      if (accountId !== null && account.id !== accountId) {
        throw new ExternalError('signed_out', 'Another account is signed in now')
      }
    })().catch((error: unknown) => {
      this.identified = null
      throw error
    })
    return this.identified
  }

  private async heard<T>(answer: Promise<T>): Promise<T> {
    try {
      const value = await answer
      this.reached()
      return value
    } catch (error) {
      this.failed(error)
      throw error
    }
  }

  private reached(): void {
    this.failures = 0
    this.reachedAt = this.now()
    this.tell('ready', null)
  }

  private failed(error: unknown): void {
    const kind = externalErrorKind(error)
    if (kind === 'signed_out') this.tell('signed_out', (error as Error).message)
    else if (kind === 'unreachable') this.tell('unreachable', (error as Error).message)
  }

  private tell(state: ExternalState, detail: string | null): void {
    if (this.current === state && state === 'ready') return
    this.current = state
    this.options.state(state, detail)
  }

  /** Looks at the conversations now and then while nobody asks. */
  private schedule(ms?: number): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.ended) return
    const { idlePollMs, turnPollMs } = this.options.client
    const working = [...this.open.values()].some((one) => this.works(one))
    const pace =
      this.failures > 0
        ? Math.min(BACKOFF_FIRST_MS * 2 ** (this.failures - 1), BACKOFF_MOST_MS)
        : working
          ? turnPollMs * 3
          : idlePollMs
    this.timer = setTimeout(() => void this.look(), this.scaled(ms ?? pace))
    this.timer.unref()
  }

  /** An answer nobody waits for here, such as one whose turn a restart cut off. */
  private works(open: Open): boolean {
    const quiet = this.now() - open.changedAt
    return !open.turn && !open.settled && quiet < this.scaled(SILENT_MS)
  }

  private async look(): Promise<void> {
    try {
      await this.identify()
      const { client, chats } = this.options
      const from = this.now() - WATCHED_MS
      const watched = chats
        .latest()
        .filter(([id, chat]) => this.open.has(id) || chat.usedAt > from)
        .slice(0, WATCHED + 1)
      // Reading would only wake what sleeps, and nothing is said meanwhile.
      const asleep = this.current === 'ready' && ((await client.asleep?.()) ?? false)
      const all = this.now() - this.lookedAt >= this.scaled(client.idlePollMs)
      if (all) this.lookedAt = this.now()
      for (const [id, chat] of asleep ? [] : watched) {
        const open = this.open.get(id)
        if (open?.turn || (!all && !(open && this.works(open)))) continue
        if (open) await this.sync(id, open, null)
        else if (this.options.receives()) await this.peek(id, chat)
        if (this.ended) return
      }
      this.reached()
    } catch (error) {
      if (this.ended) return
      this.failures++
      this.failed(error)
    }
    this.schedule()
  }

  /** Looks at a conversation whose session is closed, which is opened for something new. */
  private async peek(id: string, chat: ExternalChat): Promise<void> {
    if (!chat.imported) return
    const read = await this.options.client.read(chat.conversation, NEXT_READ)
    if (read.messages.some((one) => one.kind === 'agent' && !chat.seen.has(one.id))) {
      this.options.wake(id)
    }
  }

  private scaled(ms: number): number {
    return ms / this.speed
  }

  private wait(ms: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    return new Promise((resolve, reject) => {
      const done = (): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        if (signal.aborted) reject(signal.reason as Error)
        else resolve()
      }
      const timer = setTimeout(done, this.scaled(ms))
      signal.addEventListener('abort', done, { once: true })
    })
  }
}

const OPTION_NAMES = {
  allow_once: 'Allow once',
  allow_always: 'Always allow',
  reject_once: 'Reject',
  reject_always: 'Always reject',
} as const

const over = (stopReason: 'end_turn' | 'cancelled'): PromptResult => ({
  stopReason,
  tokens: null,
  models: [],
})

/** The user's words and images, which is all that is sent. */
export function messageOf(prompt: readonly PromptBlock[]): {
  text: string
  images: ExternalImage[]
} {
  const words: string[] = []
  const images: ExternalImage[] = []
  for (const block of prompt) {
    if (block.type === 'text') words.push(block.text)
    else if (block.type === 'image' && block.mimeType in IMAGE_TYPES) {
      images.push({ mimeType: block.mimeType, data: Buffer.from(block.data, 'base64') })
    } else {
      throw new AgentRequestError('agent_error', 'Only text and images can be sent to this account')
    }
  }
  return { text: words.join('\n\n'), images }
}
