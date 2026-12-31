// The sessions a Bot's webhook calls go on in: which one a call's key stands for, the calls waiting
// for it, and when a new session takes the key over. The manager owns the work itself; this decides,
// again for every call and from the webhook's settings of that moment, whether a session may still
// take one.

import { createHmac } from 'node:crypto'
import {
  BOT_QUEUE_EXPIRE_MS,
  BOT_TERMINAL_STATUSES,
  BOT_WEBHOOK_ID_RE,
  isBotPrivate,
  type Bot,
  type BotGrantLevel,
  type BotRequest,
  type BotWebhook,
  type BotWorkSessionState,
} from '@shared/bots'
import { effectiveBotRequestLevel, grantLevelRank } from '@shared/bot-grants'
import type { BotWebhookCause } from '@shared/bot-webhook-answers'
import { HostError } from '../errors'
import { t } from '../i18n'
import { isFolderBusy } from './folder-busy'
import { outsideReason, outsideWorkError, webhookRemoved } from './outside-reasons'
import { headerToken, isHostOutdated, queryToken, webhookRefusal } from './webhook-fields'
import { webhookBodyKey, type WebhookCall, type WebhookKeyAsk } from './webhooks'
import { lacksOwnCopy } from './work-levels'

/** The latest redelivery ids each key remembers, to take a repeated call once. */
const SEEN_KEPT = 200

/** The key a call names its session with: `X-Kettu-Key`, then `kettu_key`, then its body's. */
export function webhookKeyOf(call: Pick<WebhookCall, 'headers' | 'query' | 'body'>): WebhookKeyAsk {
  const key = headerToken(call.headers['x-kettu-key']) ?? queryToken(call.query, 'kettu_key')
  const body = webhookBodyKey(call)
  return key ? { ...(body.kind === 'key' ? body : {}), kind: 'key', key } : body
}

/** Whether work ended before it got a session, so the call that opened it may be sent again. */
export function neverStarted(request: BotRequest): boolean {
  return request.sessionId === null && (request.status === 'failed' || request.status === 'expired')
}

/** A call that waits for its session, already rendered as the data the session gets. */
export interface WebhookWaitingCall {
  deliveryId: string
  at: number
  title: string
  data: string
  /** The key as the caller gave it, which the callback names; gone once the call was handed over. */
  key: string | null
  /** It asked for a new session, whatever its key's one could still take. */
  reset?: true
  /** The sender's own id of the call, the same when it is delivered again. */
  repeatId: string | null
}

/** What one key of one webhook stands for, by the key's hash. */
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
  /** The latest work a key opened before its session was kept here. */
  requestOfKey(webhookId: string, key: string): BotRequest | undefined
  /** How far the webhook's work may go right now; null when its project's grant is gone. */
  allowedLevel(bot: Bot, hook: BotWebhook): BotGrantLevel | null
  /** Whether the end of the work's turn, or its start, is still being recorded. */
  settling(request: BotRequest): boolean
  worktreeGone(request: BotRequest): boolean
  probe(request: BotRequest): Promise<SessionProbe>
  /** Whether work at `level` must wait for a free slot, or for other work in its folder. */
  mustWait(bot: Bot, request: BotRequest, level: BotGrantLevel): boolean
  assertQuota(bot: Bot, request: BotRequest): Promise<void>
  open(
    bot: Bot,
    hook: BotWebhook,
    call: WebhookWaitingCall,
    repeatId: string | null,
  ): Promise<BotRequest>
  /** Hands the call to the work's session, whose turn for it runs at `level`. */
  follow(
    bot: Bot,
    hook: BotWebhook,
    request: BotRequest,
    call: WebhookWaitingCall,
    repeatId: string | null,
    level: BotGrantLevel,
  ): Promise<void>
  /** Lowers work that has not started yet. */
  lower(request: BotRequest, level: BotGrantLevel): Promise<void>
  /** Stops running work with everything it started. */
  stop(request: BotRequest): Promise<void>
  /** Puts away a session its key no longer leads to. */
  retire(request: BotRequest): Promise<void>
  /** What a call that had to wait led to, now that its turn came. */
  led(bot: Bot, webhookId: string, call: WebhookWaitingCall, outcome: WebhookCallOutcome): void
  /** A call taken earlier that will not be worked on after all. */
  dropped(
    bot: Bot,
    webhookId: string,
    call: WebhookWaitingCall,
    status: 'failed' | 'expired',
    cause: BotWebhookCause,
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

function placeOfWork(request: BotRequest): string {
  return request.workspace ? '' : `${request.targetHostId ?? ''}\n${request.projectPath}`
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
    key: typeof raw.key === 'string' ? raw.key : null,
    ...(raw.reset === true ? { reset: true } : {}),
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

/** What became of handing a call to its key's session. */
type Fit = 'wait' | 'new' | { level: BotGrantLevel }

export class WebhookSessions {
  private readonly bots = new Map<string, WebhookSessionsState>()
  private readonly byRequest = new Map<string, WebhookKeySession>()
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
    this.byRequest.clear()
    for (const [botId, kept] of Object.entries(state)) {
      if (!this.host.bot(botId)) continue
      const hooks = new Set((this.host.bot(botId)?.webhooks ?? []).map((hook) => hook.id))
      const sessions = kept.sessions.filter((session) => hooks.has(session.webhookId))
      this.bots.set(botId, { ...kept, sessions })
      for (const session of sessions) {
        if (session.requestId) this.byRequest.set(session.requestId, session)
      }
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
    call: WebhookWaitingCall & { key: string },
  ): Promise<WebhookCallOutcome> {
    const state = this.bots.get(bot.id) ?? { sessions: [], followUps: null }
    this.bots.set(bot.id, state)
    const keyHash = webhookKeyHash(bot.id, hook.id, call.key)
    let session = state.sessions.find(
      (item) => item.webhookId === hook.id && item.keyHash === keyHash,
    )
    if (session && this.isRepeat(session, call)) return { outcome: 'repeat' }
    if (!session) {
      const earlier = this.host.requestOfKey(hook.id, call.key)
      session = {
        webhookId: hook.id,
        keyHash,
        requestId: null,
        place: earlier ? placeOfWork(earlier) : placeOf(hook),
        lastUsedAt: call.at,
        waiting: [],
        seen: [],
      }
      state.sessions.push(session)
      if (earlier) this.lead(session, earlier.id)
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
   * Applies a Bot's webhook settings to what its keys already lead to. Resolves once no work above
   * the allowed level goes on; what waits then carries on by itself.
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
          this.callers.get(call)?.reject(webhookRemoved())
        }
        this.forget(botId, session)
        continue
      }
      await this.enforce(botId, session)
      if (session.waiting.length > 0) void this.run(botId, session)
    }
  }

  removeBot(botId: string): void {
    for (const session of this.bots.get(botId)?.sessions ?? []) this.lead(session, null)
    if (this.bots.delete(botId)) this.host.changed()
  }

  /** Resolves once no key is being worked on; for tests. */
  async settled(): Promise<void> {
    while (this.passes.size > 0) await Promise.all(this.passes.values())
  }

  private sessionOf(request: BotRequest): WebhookKeySession | undefined {
    return this.byRequest.get(request.id)
  }

  /** Whether the session's webhook, or its Bot, was removed while something was awaited. */
  private isGone(botId: string, session: WebhookKeySession): boolean {
    const hooks = this.host.bot(botId)?.webhooks ?? []
    return (
      !this.bots.get(botId)?.sessions.includes(session) ||
      !hooks.some((hook) => hook.id === session.webhookId)
    )
  }

  private lead(session: WebhookKeySession, requestId: string | null): void {
    if (session.requestId) this.byRequest.delete(session.requestId)
    session.requestId = requestId
    if (requestId) this.byRequest.set(requestId, session)
  }

  private isRepeat(session: WebhookKeySession, call: WebhookWaitingCall): boolean {
    if (!call.repeatId || !session.seen.includes(call.repeatId)) return false
    if (session.waiting.some((item) => item.repeatId === call.repeatId)) return true
    const request = session.requestId ? this.host.request(session.requestId) : undefined
    return !(
      request &&
      request.dedupKey === this.repeatIdOf(session, call) &&
      neverStarted(request)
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
        this.drop(bot, session, call, 'expired', 'expired', 'It waited a day without its turn.')
        continue
      }
      const allowed = this.host.allowedLevel(bot, hook)
      if (!hook.enabled || isBotPrivate(bot) || allowed === null) {
        const cause = !hook.enabled ? 'off' : isBotPrivate(bot) ? 'private' : 'grant_gone'
        this.drop(bot, session, call, 'failed', cause, t('bot.webhook.notTaken'))
        continue
      }
      if (bot.paused) return
      const before = this.host.requestOfCall(hook.id, call.deliveryId)
      if (before) {
        this.lead(session, before.id)
        this.done(bot, session, call, { outcome: 'opened', requestId: before.id })
        continue
      }
      const request = session.requestId ? this.host.request(session.requestId) : undefined
      if (request) {
        if (isOpen(request) || this.host.settling(request)) return
        const fit = await this.fit(bot, hook, allowed, session, request, call)
        if (this.host.disposed() || fit === 'wait') return
        // What was read may be from before a change of the settings or of the work.
        if (this.host.bot(botId) !== bot) continue
        if (isOpen(request) || this.host.settling(request)) return
        if (fit !== 'new') {
          if (this.host.mustWait(bot, request, fit.level)) return
          try {
            await this.host.assertQuota(bot, request)
          } catch (error) {
            this.refuse(bot, session, call, error)
            continue
          }
          if (this.host.bot(botId) !== bot || isOpen(request)) continue
          // Other work may have taken the free slot, or the folder, while the quota was read.
          if (this.host.mustWait(bot, request, fit.level)) return
          const taken = await this.follow(bot, hook, session, request, call, fit.level)
          if (taken === 'wait') return
          if (taken === 'yes') {
            await this.enforce(botId, session)
            continue
          }
          // Not taken while the app ends: it waits for the next start.
          if (this.host.disposed()) return
        }
      }
      await this.open(bot, hook, session, request, call)
      await this.enforce(botId, session)
    }
  }

  /**
   * Whether the key's session takes its next call, and at which level; must be waited for; or gives
   * way to a new one: once it ended, is for another agent or project, or was idle for longer than
   * the webhook allows, and when the call asks for one.
   */
  private async fit(
    bot: Bot,
    hook: BotWebhook,
    allowed: BotGrantLevel,
    session: WebhookKeySession,
    request: BotRequest,
    call: WebhookWaitingCall,
  ): Promise<Fit> {
    if (
      call.reset ||
      !request.sessionId ||
      request.agentId !== (hook.start?.agentId ?? bot.agentId) ||
      session.place !== placeOf(hook) ||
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
    if ((state.archivedAt ?? null) !== null || state.agentId !== request.agentId) return 'new'
    let level = allowed
    if (state.outsideTurns !== true) {
      // Its computer would run the call at the session's own permission: only one the owner never
      // widened, and no higher than the webhook may go now, takes what someone outside sends.
      level = effectiveBotRequestLevel(request)
      if (state.outsideOnly !== true || grantLevelRank(level) > grantLevelRank(allowed)) {
        return 'new'
      }
    } else if (lacksOwnCopy(request, allowed)) {
      return 'new'
    }
    const working =
      state.status === 'running' ||
      state.status === 'starting' ||
      state.status === 'awaiting_permission' ||
      state.permissionCount > 0 ||
      state.workPending
    return working ? 'wait' : { level }
  }

  private async follow(
    bot: Bot,
    hook: BotWebhook,
    session: WebhookKeySession,
    request: BotRequest,
    call: WebhookWaitingCall,
    level: BotGrantLevel,
  ): Promise<'yes' | 'no' | 'wait'> {
    this.starting.add(call)
    try {
      await this.host.follow(bot, hook, request, call, this.repeatIdOf(session, call), level)
    } catch (error) {
      if (isHostOutdated(error) || this.isGone(bot.id, session)) {
        this.refuse(bot, session, call, error)
        return 'yes'
      }
      if (webhookRefusal(error) === 'host_offline' || isFolderBusy(error)) return 'wait'
      this.host.log(
        'warn',
        `Webhook ${hook.id}: call ${call.deliveryId} opens a new session, the last one did not take it: ${String(error)}`,
      )
      return 'no'
    } finally {
      this.starting.delete(call)
    }
    if (this.isGone(bot.id, session)) {
      this.callers.get(call)?.reject(webhookRemoved())
      return 'yes'
    }
    const now = this.host.now()
    const state = this.bots.get(bot.id)
    if (state) {
      const today = state.followUps && this.host.sameDay(state.followUps.at, now)
      state.followUps = { at: now, count: today ? state.followUps!.count + 1 : 1 }
    }
    this.done(bot, session, call, { outcome: 'joined', requestId: request.id })
    return 'yes'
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
    // The work goes on, but nothing leads to it from a webhook that is gone.
    if (this.isGone(bot.id, session)) {
      this.callers.get(call)?.reject(webhookRemoved())
      return
    }
    this.lead(session, request.id)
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
    else this.host.led(bot, session.webhookId, call, outcome)
    this.host.changed()
  }

  /** A call that cannot be worked on: its caller hears so, or its callback address does. */
  private refuse(bot: Bot, session: WebhookKeySession, call: WebhookWaitingCall, error: unknown) {
    const caller = this.callers.get(call)
    if (this.isGone(bot.id, session)) {
      caller?.reject(webhookRemoved())
      return
    }
    if (!caller) {
      const cause = webhookRefusal(error) ?? 'start_failed'
      this.drop(bot, session, call, 'failed', cause, outsideReason(error), error)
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
    cause: BotWebhookCause,
    reason: string,
    error?: unknown,
  ): void {
    this.take(bot.id, session, call)
    const caller = this.callers.get(call)
    if (caller) caller.reject(new HostError('restricted', reason, { reason: cause }))
    else this.host.dropped(bot, session.webhookId, call, status, cause, reason, error)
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
    this.lead(session, null)
    state.sessions = state.sessions.filter((item) => item !== session)
    this.host.changed()
  }

  /**
   * Lets no work a key leads to go further than its webhook may now. Its session stays the key's:
   * the next call runs there at what is allowed by then.
   */
  private enforce(botId: string, session: WebhookKeySession): Promise<void> {
    const request = session.requestId ? this.host.request(session.requestId) : undefined
    const bot = this.host.bot(botId)
    const hook = bot?.webhooks?.find((item) => item.id === session.webhookId)
    if (!request || !bot || !hook || !isOpen(request)) return Promise.resolve()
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
      if (request.sessionId) {
        await this.host.stop(request)
        return
      }
      // Work being started is looked at again once its session exists; work without its grant is
      // turned down when its turn comes.
      if (allowed !== null && !this.host.settling(request)) await this.host.lower(request, allowed)
    })().finally(() => this.enforcing.delete(request.id))
    this.enforcing.set(request.id, change)
    return change
  }

  /** Archives a session its key left, unless the owner made it theirs or is at work in it. */
  private async putAway(request: BotRequest): Promise<void> {
    if (!request.sessionId || this.holds(request)) return
    const probe = await this.host.probe(request).catch(() => null)
    if (probe?.kind !== 'found' || probe.state.outsideOnly !== true) return
    if ((probe.state.archivedAt ?? null) !== null) return
    if (probe.state.status === 'running' || probe.state.workPending) return
    await this.host.retire(request)
  }
}
