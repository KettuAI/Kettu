// The sessions a Bot's webhook calls go on in: which one a call's `sessionKey` stands for, the calls
// waiting for it, and when a new session takes the key over. The manager owns the work itself; this
// decides, again for every call and from the webhook's settings of that moment, whether a session may
// still take one.

import { createHmac } from 'node:crypto'
import {
  BOT_QUEUE_EXPIRE_MS,
  BOT_TERMINAL_STATUSES,
  BOT_WEBHOOK_ID_RE,
  BOT_WEBHOOK_SESSIONS_MAX,
  isBotPrivate,
  type Bot,
  type BotGrantLevel,
  type BotRequest,
  type BotWebhook,
  type BotWorkSessionState,
} from '@shared/bots'
import { effectiveBotRequestLevel, grantLevelRank } from '@shared/bot-grants'
import { invalidParams } from '../errors'
import { outsideReason, outsideWorkError } from './outside-reasons'
import { isHostOutdated } from './webhook-fields'

/** The latest redelivery ids each key remembers, to take a repeated call once. */
const SEEN_KEPT = 50

/** A call that waits for its session, already rendered as the data the session gets. */
export interface WebhookWaitingCall {
  deliveryId: string
  at: number
  title: string
  data: string
  reset: boolean
  /** The sender's own id of the call, the same when it is delivered again. */
  repeatId: string | null
}

/** What one key of one webhook stands for. The key itself is never kept, only its hash. */
export interface WebhookKeySession {
  webhookId: string
  keyHash: string
  /** The work whose session the key's calls go on in; null before the first one started. */
  requestId: string | null
  /** The project, or the Bot's own space, that work was opened for. */
  place: string
  lastUsedAt: number
  waiting: WebhookWaitingCall[]
  seen: string[]
}

export interface WebhookSessionsState {
  sessions: WebhookKeySession[]
  /** Calls that went on in a session on the day of `at`; each counts as work of that day. */
  followUps: { at: number; count: number } | null
}

export interface WebhookCallOutcome {
  outcome?: 'opened' | 'joined' | 'repeat'
  requestId?: string
  /** Set when the call opened work that could not start. */
  error?: string
}

type SessionProbe =
  | { kind: 'found'; state: BotWorkSessionState }
  | { kind: 'missing' }
  | { kind: 'offline' | 'failed'; message: string }
  | { kind: 'unavailable' }

/** What the sessions need of the manager. */
export interface WebhookSessionsHost {
  now(): number
  disposed(): boolean
  log(level: 'info' | 'warn', message: string): void
  bot(botId: string): Bot | undefined
  request(requestId: string): BotRequest | undefined
  /** The work a call already led to, as after a restart in the middle of it. */
  requestOfCall(webhookId: string, deliveryId: string): BotRequest | undefined
  /** How far the webhook's work may go right now; null when its project's grant is gone. */
  allowedLevel(bot: Bot, hook: BotWebhook): BotGrantLevel | null
  /** Whether the end of the work's turn, or its start, is still being recorded. */
  settling(request: BotRequest): boolean
  worktreeGone(request: BotRequest): boolean
  probe(request: BotRequest): Promise<SessionProbe>
  /** Whether the work must wait for a free slot, or for other work in its folder. */
  mustWait(bot: Bot, request: BotRequest): boolean
  assertQuota(bot: Bot, request: BotRequest): Promise<void>
  open(
    bot: Bot,
    hook: BotWebhook,
    call: WebhookWaitingCall,
    repeatId: string | null,
  ): Promise<BotRequest>
  follow(
    bot: Bot,
    hook: BotWebhook,
    request: BotRequest,
    call: WebhookWaitingCall,
    repeatId: string | null,
  ): Promise<void>
  /** Lowers work that has not started yet. */
  lower(request: BotRequest, level: BotGrantLevel): Promise<void>
  /** Stops running work with everything it started. */
  stop(request: BotRequest): Promise<void>
  /** Puts away a session its key no longer leads to. */
  retire(request: BotRequest): Promise<void>
  /** What a call that had to wait led to, now that its turn came. */
  led(bot: Bot, call: WebhookWaitingCall, outcome: WebhookCallOutcome): void
  /** A call taken earlier that will not be worked on after all. */
  dropped(
    bot: Bot,
    webhookId: string,
    call: WebhookWaitingCall,
    status: 'failed' | 'expired',
    reason: string,
    error?: unknown,
  ): void
  sameDay(a: number, b: number): boolean
  changed(): void
  save(): Promise<void>
}

/** A key's hash, different for every Bot and webhook, so equal keys never meet. */
export function webhookKeyHash(botId: string, webhookId: string, key: string): string {
  return createHmac('sha256', webhookId).update(`${botId}\n${key}`).digest('hex')
}

function placeOf(hook: BotWebhook): string {
  return hook.project ? `${hook.project.hostId ?? ''}\n${hook.project.path}` : ''
}

function isOpen(request: BotRequest): boolean {
  return !BOT_TERMINAL_STATUSES.has(request.status) && request.archivedAt === null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseWaiting(raw: unknown): WebhookWaitingCall | null {
  if (!isRecord(raw)) return null
  const { deliveryId, at, title, data } = raw
  if (typeof deliveryId !== 'string' || !deliveryId || typeof at !== 'number') return null
  if (typeof title !== 'string' || typeof data !== 'string') return null
  return {
    deliveryId,
    at,
    title,
    data,
    reset: raw.reset === true,
    repeatId: typeof raw.repeatId === 'string' ? raw.repeatId : null,
  }
}

function parseSession(raw: unknown): WebhookKeySession | null {
  if (!isRecord(raw)) return null
  const { webhookId, keyHash, requestId, place, lastUsedAt } = raw
  if (typeof webhookId !== 'string' || !BOT_WEBHOOK_ID_RE.test(webhookId)) return null
  if (typeof keyHash !== 'string' || !/^[0-9a-f]{64}$/.test(keyHash)) return null
  if (typeof lastUsedAt !== 'number' || !Number.isFinite(lastUsedAt)) return null
  return {
    webhookId,
    keyHash,
    requestId: typeof requestId === 'string' ? requestId : null,
    place: typeof place === 'string' ? place : '',
    lastUsedAt,
    waiting: Array.isArray(raw.waiting)
      ? raw.waiting.map(parseWaiting).filter((call) => call !== null)
      : [],
    seen: Array.isArray(raw.seen)
      ? raw.seen.filter((id): id is string => typeof id === 'string').slice(-SEEN_KEPT)
      : [],
  }
}

/** One Bot's keys read from the runtime file; malformed ones are dropped. */
export function parseWebhookSessionsState(raw: unknown): WebhookSessionsState | null {
  if (!isRecord(raw)) return null
  const sessions = Array.isArray(raw.sessions)
    ? raw.sessions.map(parseSession).filter((session) => session !== null)
    : []
  const f = isRecord(raw.followUps) ? raw.followUps : null
  const followUps =
    f && typeof f.at === 'number' && typeof f.count === 'number' && f.count > 0
      ? { at: f.at, count: f.count }
      : null
  return sessions.length > 0 || followUps ? { sessions, followUps } : null
}

type Settle = {
  resolve: (outcome: WebhookCallOutcome) => void
  reject: (error: unknown) => void
}

export class WebhookSessions {
  private readonly bots = new Map<string, WebhookSessionsState>()
  /** One pass at a time per key; a call or change during it runs another. */
  private readonly passes = new Map<WebhookKeySession, Promise<void>>()
  private readonly again = new Set<WebhookKeySession>()
  /** The call being handed to a session now, which no longer waits. */
  private readonly starting = new Set<WebhookWaitingCall>()
  /** Callers still held for their answer. */
  private readonly callers = new Map<WebhookWaitingCall, Settle>()
  private readonly enforcing = new Map<string, Promise<void>>()

  constructor(private readonly host: WebhookSessionsHost) {}

  restore(state: Record<string, WebhookSessionsState>): void {
    this.bots.clear()
    for (const [botId, kept] of Object.entries(state)) {
      const hooks = new Set((this.host.bot(botId)?.webhooks ?? []).map((hook) => hook.id))
      const sessions = kept.sessions.filter((session) => hooks.has(session.webhookId))
      if (this.host.bot(botId)) this.bots.set(botId, { ...kept, sessions })
    }
  }

  snapshot(): Record<string, WebhookSessionsState> {
    return Object.fromEntries(
      [...this.bots]
        .filter(([, state]) => state.sessions.length > 0 || state.followUps)
        .map(([botId, state]) => [botId, structuredClone(state)]),
    )
  }

  /** Whether a key still leads to this work, whose session is then kept. */
  holds(request: BotRequest): boolean {
    return this.sessionOf(request) !== undefined
  }

  waitingCount(botId: string): number {
    let count = 0
    for (const session of this.bots.get(botId)?.sessions ?? []) {
      for (const call of session.waiting) if (!this.starting.has(call)) count++
    }
    return count
  }

  /** Calls of today that no work of their own stands for: gone on in a session, or waiting. */
  todayCount(botId: string): number {
    const state = this.bots.get(botId)
    if (!state) return 0
    const now = this.host.now()
    let count =
      state.followUps && this.host.sameDay(state.followUps.at, now) ? state.followUps.count : 0
    for (const session of state.sessions) {
      for (const call of session.waiting) {
        if (!this.starting.has(call) && this.host.sameDay(call.at, now)) count++
      }
    }
    return count
  }

  /** When the next waiting call expires, or null while none waits. */
  nextExpiry(): number | null {
    let soonest: number | null = null
    for (const { sessions } of this.bots.values()) {
      for (const { waiting } of sessions) {
        const due = waiting[0] ? waiting[0].at + BOT_QUEUE_EXPIRE_MS : null
        if (due !== null && (soonest === null || due < soonest)) soonest = due
      }
    }
    return soonest
  }

  /**
   * Takes a call for a key and tells what came of it. It is in line, and saved, before anything is
   * awaited that another call could overtake; a call still in line then has no outcome yet.
   */
  async accept(
    bot: Bot,
    hook: BotWebhook,
    key: string,
    call: WebhookWaitingCall,
  ): Promise<WebhookCallOutcome> {
    const state = this.bots.get(bot.id) ?? { sessions: [], followUps: null }
    this.bots.set(bot.id, state)
    const keyHash = webhookKeyHash(bot.id, hook.id, key)
    let session = state.sessions.find(
      (item) => item.webhookId === hook.id && item.keyHash === keyHash,
    )
    if (session && this.isRepeat(session, call)) return { outcome: 'repeat' }
    if (!session) {
      session = {
        webhookId: hook.id,
        keyHash,
        requestId: null,
        place: placeOf(hook),
        lastUsedAt: call.at,
        waiting: [],
        seen: [],
      }
      state.sessions.push(session)
    }
    session.waiting.push(call)
    if (call.repeatId) session.seen = [...session.seen, call.repeatId].slice(-SEEN_KEPT)
    const settled = new Promise<WebhookCallOutcome>((resolve, reject) => {
      this.callers.set(call, { resolve, reject })
    })
    // Turned down before anyone waits for it is still handled below.
    settled.catch(() => {})
    this.host.changed()
    await this.host.save()
    const inLine = this.run(bot.id, session).then(() => ({}))
    try {
      return await Promise.race([settled, inLine])
    } finally {
      this.callers.delete(call)
    }
  }

  /** Looks again at a request's key after its work, session or level changed. */
  wake(request: BotRequest): void {
    const session = this.sessionOf(request)
    if (session) void this.run(request.botId, session)
  }

  /** Looks again at every key with calls waiting, as when a slot or a computer is free again. */
  wakeWaiting(): void {
    for (const [botId, state] of this.bots) {
      for (const session of state.sessions) {
        if (session.waiting.length > 0) void this.run(botId, session)
      }
    }
  }

  /**
   * Applies a Bot's webhook settings to what its keys already lead to. Resolves once no session
   * above the allowed level can go on; what waits then carries on by itself.
   */
  async settingsChanged(botId: string): Promise<void> {
    const state = this.bots.get(botId)
    if (!state) return
    const bot = this.host.bot(botId)
    const hooks = new Map((bot?.webhooks ?? []).map((hook) => [hook.id, hook]))
    for (const session of [...state.sessions]) {
      const hook = hooks.get(session.webhookId)
      if (!bot || !hook) {
        for (const call of session.waiting.splice(0)) {
          this.callers.get(call)?.reject(invalidParams('The webhook was removed.'))
        }
        this.forget(botId, session)
        continue
      }
      if (session.requestId === null && session.waiting.length === 0) continue
      await this.enforce(botId, session)
      void this.run(botId, session)
    }
  }

  removeBot(botId: string): void {
    if (this.bots.delete(botId)) this.host.changed()
  }

  /** Resolves once no key is being worked on; for tests. */
  async settled(): Promise<void> {
    while (this.passes.size > 0) await Promise.all(this.passes.values())
  }

  private sessionOf(request: BotRequest): WebhookKeySession | undefined {
    return this.bots.get(request.botId)?.sessions.find((s) => s.requestId === request.id)
  }

  private isRepeat(session: WebhookKeySession, call: WebhookWaitingCall): boolean {
    if (!call.repeatId || !session.seen.includes(call.repeatId)) return false
    if (session.waiting.some((item) => item.repeatId === call.repeatId)) return true
    // A call whose work did not get done may be delivered again.
    const request = session.requestId ? this.host.request(session.requestId) : undefined
    return !(
      request?.dedupKey === this.repeatIdOf(session, call) &&
      BOT_TERMINAL_STATUSES.has(request.status) &&
      request.status !== 'delivered'
    )
  }

  /** Bound to the key, so one delivery id sent with two keys never leads to the same work. */
  private repeatIdOf(session: WebhookKeySession, call: WebhookWaitingCall): string | null {
    return call.repeatId
      ? `webhook:${session.webhookId}:${session.keyHash.slice(0, 16)}:${call.repeatId}`
      : null
  }

  private run(botId: string, session: WebhookKeySession): Promise<void> {
    const running = this.passes.get(session)
    if (running) {
      this.again.add(session)
      return running
    }
    const pass = (async () => {
      await Promise.resolve()
      try {
        do {
          this.again.delete(session)
          await this.pass(botId, session)
        } while (this.again.has(session) && !this.host.disposed())
      } catch (error) {
        this.host.log(
          'warn',
          `Webhook ${session.webhookId}: could not go on with a session: ${String(error)}`,
        )
      } finally {
        this.passes.delete(session)
        this.again.delete(session)
      }
    })()
    this.passes.set(session, pass)
    return pass
  }

  /** Hands over the calls waiting for a key, one turn at a time, until one has to wait. */
  private async pass(botId: string, session: WebhookKeySession): Promise<void> {
    await this.enforce(botId, session)
    while (!this.host.disposed()) {
      const call = session.waiting[0]
      if (!call) break
      const bot = this.host.bot(botId)
      const hook = bot?.webhooks?.find((item) => item.id === session.webhookId)
      if (!bot || !hook) return
      if (this.host.now() - call.at >= BOT_QUEUE_EXPIRE_MS) {
        this.drop(bot, session, call, 'expired', 'It waited a day without its turn.')
        continue
      }
      const allowed = this.host.allowedLevel(bot, hook)
      if (!hook.enabled || isBotPrivate(bot) || allowed === null) {
        this.drop(bot, session, call, 'failed', `${hook.name} takes no calls any more.`)
        continue
      }
      if (bot.paused) return
      const before = this.host.requestOfCall(hook.id, call.deliveryId)
      if (before) {
        session.requestId = before.id
        this.done(bot, session, call, { outcome: 'opened', requestId: before.id })
        continue
      }
      const request = session.requestId ? this.host.request(session.requestId) : undefined
      if (request) {
        if (isOpen(request) || this.host.settling(request)) return
        const next = await this.fit(bot, hook, allowed, session, request, call)
        if (this.host.disposed() || next === 'wait') return
        // What was read may be from before a change of the settings or of the work.
        if (this.host.bot(botId) !== bot) continue
        if (isOpen(request) || this.host.settling(request)) return
        if (next === 'same') {
          if (this.host.mustWait(bot, request)) return
          try {
            await this.host.assertQuota(bot, request)
          } catch (error) {
            this.refuse(bot, session, call, error)
            continue
          }
          if (this.host.bot(botId) !== bot || isOpen(request)) continue
          // Other work may have taken the free slot, or the folder, while the quota was read.
          if (this.host.mustWait(bot, request)) return
          if (await this.follow(bot, hook, session, request, call)) {
            await this.enforce(botId, session)
            continue
          }
        }
      }
      await this.open(bot, hook, session, request, call)
      await this.enforce(botId, session)
    }
    if (!this.host.disposed()) await this.trim(botId, session.webhookId)
  }

  /** Whether the key's session may take this call, must be waited for, or gives way to a new one. */
  private async fit(
    bot: Bot,
    hook: BotWebhook,
    allowed: BotGrantLevel,
    session: WebhookKeySession,
    request: BotRequest,
    call: WebhookWaitingCall,
  ): Promise<'same' | 'wait' | 'new'> {
    if (
      call.reset ||
      !request.sessionId ||
      request.agentId !== bot.agentId ||
      session.place !== placeOf(hook) ||
      grantLevelRank(effectiveBotRequestLevel(request)) > grantLevelRank(allowed) ||
      this.host.worktreeGone(request)
    ) {
      return 'new'
    }
    const idle = call.at - Math.max(session.lastUsedAt, request.endedAt ?? 0)
    if (hook.sessionIdleMinutes && idle > hook.sessionIdleMinutes * 60_000) return 'new'
    const probe = await this.host.probe(request)
    if (probe.kind === 'offline') return 'wait'
    if (probe.kind !== 'found') return 'new'
    const { state } = probe
    // `outsideOnly` is missing once the owner widened the session, and on a computer whose Kettu
    // cannot tell: neither may take what someone outside sends.
    if (
      (state.archivedAt ?? null) !== null ||
      state.agentId !== request.agentId ||
      state.outsideOnly !== true
    ) {
      return 'new'
    }
    const working =
      state.status === 'running' ||
      state.status === 'starting' ||
      state.status === 'awaiting_permission' ||
      state.permissionCount > 0 ||
      state.workPending
    return working ? 'wait' : 'same'
  }

  private async follow(
    bot: Bot,
    hook: BotWebhook,
    session: WebhookKeySession,
    request: BotRequest,
    call: WebhookWaitingCall,
  ): Promise<boolean> {
    this.starting.add(call)
    try {
      await this.host.follow(bot, hook, request, call, this.repeatIdOf(session, call))
    } catch (error) {
      if (isHostOutdated(error)) {
        this.refuse(bot, session, call, error)
        return true
      }
      this.host.log(
        'warn',
        `Webhook ${hook.id}: call ${call.deliveryId} opens a new session, the last one did not take it: ${String(error)}`,
      )
      return false
    } finally {
      this.starting.delete(call)
    }
    const now = this.host.now()
    const state = this.bots.get(bot.id)
    if (state) {
      const today = state.followUps && this.host.sameDay(state.followUps.at, now)
      state.followUps = { at: now, count: today ? state.followUps!.count + 1 : 1 }
    }
    this.done(bot, session, call, { outcome: 'joined', requestId: request.id })
    return true
  }

  private async open(
    bot: Bot,
    hook: BotWebhook,
    session: WebhookKeySession,
    previous: BotRequest | undefined,
    call: WebhookWaitingCall,
  ): Promise<void> {
    this.starting.add(call)
    let request: BotRequest
    try {
      request = await this.host.open(bot, hook, call, this.repeatIdOf(session, call))
    } catch (error) {
      this.refuse(bot, session, call, error)
      return
    } finally {
      this.starting.delete(call)
    }
    session.requestId = request.id
    session.place = placeOf(hook)
    this.done(bot, session, call, {
      outcome: 'opened',
      requestId: request.id,
      ...(request.status === 'failed'
        ? { error: outsideWorkError(request) ?? 'The work could not start.' }
        : {}),
    })
    if (previous && previous.id !== request.id) await this.putAway(previous)
  }

  private done(
    bot: Bot,
    session: WebhookKeySession,
    call: WebhookWaitingCall,
    outcome: WebhookCallOutcome,
  ): void {
    session.waiting = session.waiting.filter((item) => item !== call)
    session.lastUsedAt = this.host.now()
    const caller = this.callers.get(call)
    if (caller) caller.resolve(outcome)
    else this.host.led(bot, call, outcome)
    this.host.changed()
  }

  /** A call that cannot be worked on: its caller hears so, or its callback address does. */
  private refuse(bot: Bot, session: WebhookKeySession, call: WebhookWaitingCall, error: unknown) {
    const caller = this.callers.get(call)
    if (!caller) {
      this.drop(bot, session, call, 'failed', outsideReason(error), error)
      return
    }
    this.take(bot.id, session, call)
    caller.reject(error)
  }

  private drop(
    bot: Bot,
    session: WebhookKeySession,
    call: WebhookWaitingCall,
    status: 'failed' | 'expired',
    reason: string,
    error?: unknown,
  ): void {
    this.take(bot.id, session, call)
    const caller = this.callers.get(call)
    if (caller) caller.reject(invalidParams(reason))
    else this.host.dropped(bot, session.webhookId, call, status, reason, error)
  }

  /** Takes a call out as if it had never come, so the sender may deliver it again. */
  private take(botId: string, session: WebhookKeySession, call: WebhookWaitingCall): void {
    session.waiting = session.waiting.filter((item) => item !== call)
    session.seen = session.seen.filter((id) => id !== call.repeatId)
    if (session.requestId === null && session.waiting.length === 0) this.forget(botId, session)
    else this.host.changed()
  }

  private forget(botId: string, session: WebhookKeySession): void {
    const state = this.bots.get(botId)
    if (!state) return
    state.sessions = state.sessions.filter((item) => item !== session)
    this.host.changed()
  }

  /** Lets nothing a key leads to go further than its webhook may now. */
  private enforce(botId: string, session: WebhookKeySession): Promise<void> {
    const request = session.requestId ? this.host.request(session.requestId) : undefined
    const bot = this.host.bot(botId)
    const hook = bot?.webhooks?.find((item) => item.id === session.webhookId)
    if (!request || !bot || !hook) return Promise.resolve()
    const allowed = this.host.allowedLevel(bot, hook)
    if (
      allowed !== null &&
      grantLevelRank(effectiveBotRequestLevel(request)) <= grantLevelRank(allowed)
    ) {
      return Promise.resolve()
    }
    const running = this.enforcing.get(request.id)
    if (running) return running
    const change = (async () => {
      if (isOpen(request) && !request.sessionId) {
        // Work being started is looked at again once its session exists; work without its grant
        // is turned down when its turn comes.
        if (allowed !== null && !this.host.settling(request))
          await this.host.lower(request, allowed)
        return
      }
      session.requestId = null
      this.host.changed()
      const stopped = isOpen(request)
      if (stopped) await this.host.stop(request)
      await this.putAway(request, stopped)
    })().finally(() => this.enforcing.delete(request.id))
    this.enforcing.set(request.id, change)
    return change
  }

  /** Archives a session its key left, unless the owner made it theirs or is at work in it. */
  private async putAway(request: BotRequest, stopped = false): Promise<void> {
    if (!request.sessionId || this.holds(request)) return
    const probe = await this.host.probe(request).catch(() => null)
    if (probe?.kind !== 'found' || probe.state.outsideOnly !== true) return
    if ((probe.state.archivedAt ?? null) !== null) return
    if (!stopped && (probe.state.status === 'running' || probe.state.workPending)) return
    await this.host.retire(request)
  }

  /** Beyond the limit, the keys unused the longest are let go; ones at work stay until they end. */
  private async trim(botId: string, webhookId: string): Promise<void> {
    const state = this.bots.get(botId)
    if (!state) return
    const own = state.sessions.filter((session) => session.webhookId === webhookId)
    let over = own.length - BOT_WEBHOOK_SESSIONS_MAX
    if (over <= 0) return
    for (const session of own.sort((a, b) => a.lastUsedAt - b.lastUsedAt)) {
      if (over <= 0 || this.host.disposed()) return
      const request = session.requestId ? this.host.request(session.requestId) : undefined
      if (session.waiting.length > 0 || this.passes.has(session)) continue
      if (request && (isOpen(request) || this.host.settling(request))) continue
      this.forget(botId, session)
      over--
      if (request) await this.putAway(request)
    }
  }
}
