// Messages of a shared app that came while the work they go on in was still busy with an earlier
// one. Each is handed over only once that turn is done, so an answer always belongs to the message
// its turn was for, and every turn runs at its own sender's level. They are kept over a restart.

import {
  BOT_QUEUE_EXPIRE_MS,
  BOT_TERMINAL_STATUSES,
  isBotGrantLevel,
  type BotGrantLevel,
  type BotRequest,
  type BotWorkSessionState,
} from '@shared/bots'
import type { LogFn } from '../storage'
import { isRecord, parseAsk } from './channels/inbound-fields'
import type { ChannelInboundMessage } from './channels/types'
import {
  DEFAULT_WORK_STALL_NOTICE_MS,
  WAITING_LOOK_MAX_MS,
  WAITING_LOOK_MS,
} from './manager-timings'
import type { RequestLedger } from './request-ledger'

/** A message in line, its files already kept and named in its text. */
export interface ChannelWaitingMessage {
  /** The work it goes on in. */
  requestId: string
  at: number
  /** What it might have done when it came; its level is looked at again when its turn comes. */
  level: BotGrantLevel
  message: ChannelInboundMessage
  /** Its sender was told why it takes so long, which is said once. */
  told?: true
}

/**
 * What became of handing a message over: `handed` when it is done with, taken or turned down;
 * `wait` when its turn is not here after all; `stopped` when the end of the app came first.
 */
export type Handover = 'handed' | 'wait' | 'stopped'

/** Why the session of a work cannot be looked at: its computer is offline, or did not tell. */
export type Unseen = 'offline' | 'unchecked'

/** `unknown` for work on another computer, which only that computer could tell. */
export type MessageState = 'cut' | 'taken' | 'unknown' | null

export type WorkProbe =
  | { kind: 'found'; state: BotWorkSessionState }
  | { kind: 'missing' | 'offline' | 'failed' | 'unavailable' }

export interface ChannelWaitingHost {
  readonly requests: RequestLedger
  now(): number
  disposed(): boolean
  log: LogFn
  /** Whether the start or the end of the work's turn is still being recorded. */
  settling(request: BotRequest): boolean
  /** Whether other work changes the folder that the work would change at `level`. */
  folderTaken(request: BotRequest, level: BotGrantLevel): boolean
  /** Whether the owner's chat is about to be told how the work's last turn went. */
  reporting(request: BotRequest): boolean
  probe(request: BotRequest): Promise<WorkProbe>
  /** Ends open work whose session no longer exists. */
  gone(request: BotRequest): Promise<void>
  /** Hands a message over in its conversation's order. */
  hand(item: ChannelWaitingMessage): Promise<Handover>
  /** Tells a message's sender why it still waits. */
  late(item: ChannelWaitingMessage, why: Unseen): void
  expired(item: ChannelWaitingMessage): Promise<void>
  /** Work nothing waits for any more. */
  over(request: BotRequest): void
  changed(): void
  /** Resolves once the line is on disk, also while the app ends. */
  save(): Promise<void>
}

/** Work whose session cannot be looked at now, and when it is looked at again. */
interface Watch {
  since: number
  nextAt: number
  tries: number
  timer: ReturnType<typeof setTimeout> | null
}

export function isWorkOpen(request: BotRequest): boolean {
  return !BOT_TERMINAL_STATUSES.has(request.status)
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null
}

/** A message read from the runtime file; null when who sent it, or what it goes on in, is unclear. */
export function parseChannelWaiting(raw: unknown): ChannelWaitingMessage | null {
  if (!isRecord(raw) || !isRecord(raw.message)) return null
  const { at, level, message: kept } = raw
  const requestId = text(raw.requestId)
  const [botId, channelKey, role] = [text(kept.botId), text(kept.channelKey), text(kept.role)]
  if (!requestId || !botId || !channelKey || !role) return null
  if (typeof at !== 'number' || !Number.isFinite(at) || !isBotGrantLevel(level)) return null
  let fields: ReturnType<typeof parseAsk>
  try {
    fields = parseAsk(kept)
  } catch {
    return null
  }
  if (!fields) return null
  const cleanFields = { ...fields }
  delete cleanFields.textTruncated
  delete cleanFields.droppedFiles
  return {
    requestId,
    at,
    level,
    ...(raw.told === true ? { told: true as const } : {}),
    message: {
      ...cleanFields,
      // Whole, as the files kept for it are named at its end.
      text: kept.text as string,
      botId,
      channelKey,
      connectionId: null,
      channelTitle: text(kept.channelTitle) ?? channelKey,
      channelShortLabel: text(kept.channelShortLabel) ?? '',
      capabilities: {},
      role,
      access: kept.access === 'act' ? 'act' : 'ask',
    },
  }
}

export class ChannelWaiting {
  /** By Bot, in the order they came. */
  private readonly bots = new Map<string, ChannelWaitingMessage[]>()
  /** One pass at a time for each work; a change during it runs another. */
  private readonly passes = new Map<string, Promise<void>>()
  private readonly again = new Set<string>()
  private readonly watches = new Map<string, Watch>()
  /** The session each work had when it turned out to be gone. */
  private readonly lost = new Map<string, string>()

  constructor(private readonly host: ChannelWaitingHost) {}

  restore(state: Record<string, ChannelWaitingMessage[]>, hasBot: (botId: string) => boolean) {
    this.bots.clear()
    for (const [botId, items] of Object.entries(state)) {
      const own = items.filter((item) => item.message.botId === botId)
      if (hasBot(botId) && own.length > 0) this.bots.set(botId, own)
    }
  }

  snapshot(): Record<string, ChannelWaitingMessage[]> {
    return Object.fromEntries([...this.bots].map(([botId, items]) => [botId, [...items]]))
  }

  lineOf(request: Pick<BotRequest, 'id' | 'botId'>): ChannelWaitingMessage[] {
    return (this.bots.get(request.botId) ?? []).filter((item) => item.requestId === request.id)
  }

  /** Whether messages wait to go on in this work, whose session is then kept. */
  holds(request: Pick<BotRequest, 'id' | 'botId'>): boolean {
    return this.lineOf(request).length > 0
  }

  /** When the next message expires, or null while none waits. */
  nextExpiry(): number | null {
    const first = Math.min(...[...this.bots.values()].flat().map((item) => item.at))
    return Number.isFinite(first) ? first + BOT_QUEUE_EXPIRE_MS : null
  }

  /** Whether the message is in the work's line, or the one it took last. */
  has(request: BotRequest, id: string): boolean {
    if (request.sessionId && request.source.inboundId === id) return true
    return this.lineOf(request).some((item) => item.message.dedupId === id)
  }

  /**
   * Settles the message each work took last, whose handover the end of the app may have cut short:
   * one its session has leaves the line, any other stays to be handed over. The answer is the work
   * its session was at although it is not recorded as running.
   */
  settleLast(stateOf: (request: BotRequest, id: string) => MessageState): BotRequest[] {
    const cut: BotRequest[] = []
    for (const request of this.host.requests.values()) {
      const id = request.source.inboundId
      if (!id || !request.sessionId || request.archivedAt !== null) continue
      const item = this.lineOf(request).find((other) => other.message.dedupId === id)
      const state = stateOf(request, id)
      if (state === null) {
        delete request.source.inboundId
        continue
      }
      if (item) this.take(request.botId, item)
      const known = request.status === 'running' || request.status === 'queued'
      if (!known && (state === 'cut' || (state === 'unknown' && item))) cut.push(request)
    }
    return cut
  }

  /** Puts a message in line; it is saved once this resolves. */
  async add(item: ChannelWaitingMessage): Promise<void> {
    const { botId } = item.message
    this.bots.set(botId, [...(this.bots.get(botId) ?? []), item])
    this.host.changed()
    await this.host.save()
    // The work may have ended while it was saved.
    void this.run(botId, item.requestId)
  }

  removeBot(botId: string): void {
    if (this.bots.delete(botId)) this.host.changed()
  }

  /** Looks again at what waits for a request after its work or session changed. */
  wake(request: BotRequest): void {
    if (this.holds(request)) void this.run(request.botId, request.id)
  }

  wakeAll(): void {
    for (const [botId, items] of this.bots) {
      for (const id of new Set(items.map((item) => item.requestId))) void this.run(botId, id)
    }
  }

  /** Resolves once nothing is being handed over. */
  async settled(): Promise<void> {
    while (this.passes.size > 0) await Promise.all(this.passes.values())
  }

  /** Stops looking again; what waits is looked at after the next start. */
  stop(): void {
    for (const id of [...this.watches.keys()]) this.unwatch(id)
  }

  /** Whether the work's session turned out to be gone, so nothing can go on in it. */
  isLost(request: BotRequest): boolean {
    return request.sessionId !== null && this.lost.get(request.id) === request.sessionId
  }

  /**
   * Whether a turn is under way in the work's session, or its end is still being recorded; or why
   * that cannot be told of open work. Open work whose session is gone ends here.
   */
  async look(request: BotRequest): Promise<'free' | 'busy' | Unseen> {
    const { sessionId } = request
    if (this.isTurnOpen(request) && !this.isCut(request)) return 'busy'
    // Open work without a session is still to get one.
    if (!sessionId) return isWorkOpen(request) ? 'busy' : 'free'
    const probe = await this.host.probe(request)
    if (request.sessionId !== sessionId) return 'busy'
    if (this.isTurnOpen(request) && !this.isCut(request)) return 'busy'
    if (probe.kind === 'missing') {
      this.lost.set(request.id, sessionId)
      if (isWorkOpen(request)) await this.host.gone(request)
      return 'free'
    }
    if (probe.kind !== 'found') {
      if (!isWorkOpen(request)) return 'free'
      return probe.kind === 'offline' ? 'offline' : 'unchecked'
    }
    this.lost.delete(request.id)
    const { status, permissionCount, workPending } = probe.state
    const busy =
      status === 'running' ||
      status === 'starting' ||
      status === 'awaiting_permission' ||
      permissionCount > 0 ||
      workPending ||
      this.isTurnOpen(request)
    return busy ? 'busy' : 'free'
  }

  /** Whether other work changes its folder, unless its session is gone and new work starts anyway. */
  isFolderTaken(request: BotRequest, level: BotGrantLevel): boolean {
    return !this.isLost(request) && this.host.folderTaken(request, level)
  }

  /** As far as the work itself tells. Work that waits for the user may have an idle session. */
  isTurnOpen(request: BotRequest): boolean {
    return this.host.settling(request) || (isWorkOpen(request) && request.status !== 'waiting_user')
  }

  /** Whether its computer went away during its turn, which counts as open until that is settled. */
  private isCut(request: BotRequest): boolean {
    return (
      request.cutAt !== undefined && request.targetHostId !== null && !this.host.settling(request)
    )
  }

  private run(botId: string, requestId: string): Promise<void> {
    const running = this.passes.get(requestId)
    if (running) {
      this.again.add(requestId)
      return running
    }
    const pass = (async () => {
      await Promise.resolve()
      try {
        do {
          this.again.delete(requestId)
          await this.pass(botId, requestId)
        } while (this.again.has(requestId) && !this.host.disposed())
      } catch (error) {
        this.host.log('warn', `Messages for work ${requestId} still wait: ${String(error)}`)
      } finally {
        this.passes.delete(requestId)
        this.again.delete(requestId)
      }
    })()
    this.passes.set(requestId, pass)
    return pass
  }

  /** Hands over what waits for a work, one turn at a time, until one has to wait. */
  private async pass(botId: string, requestId: string): Promise<void> {
    while (!this.host.disposed()) {
      const [item] = this.lineOf({ id: requestId, botId })
      if (!item) {
        this.unwatch(requestId)
        return
      }
      const request = this.host.requests.get(requestId)
      if (this.host.now() - item.at >= BOT_QUEUE_EXPIRE_MS) {
        this.take(botId, item)
        await this.host.expired(item)
      } else {
        if (request && request.archivedAt === null) {
          if (this.host.reporting(request)) return
          const state = await this.look(request)
          if (this.host.disposed()) return
          if (state === 'offline' || state === 'unchecked') {
            await this.watch(request, state)
            return
          }
          this.unwatch(requestId)
          if (state === 'busy' || this.isFolderTaken(request, item.level)) return
        }
        // Cut short by the app's end, it is handed over after the next start.
        if ((await this.host.hand(item)) !== 'handed') return
        // Even while the app ends, or the next start would hand it over again.
        this.take(botId, item)
      }
      await this.host.save()
      if (this.host.disposed()) return
      if (request && !this.holds(request)) this.host.over(request)
    }
  }

  /**
   * Looks again later at work whose session cannot be looked at now, each time after a longer wait,
   * and tells who waits why once it takes long. Anything that wakes the line looks at once.
   */
  private async watch(request: BotRequest, why: Unseen): Promise<void> {
    const now = this.host.now()
    const watch = this.watches.get(request.id) ?? { since: now, nextAt: now, tries: 0, timer: null }
    this.watches.set(request.id, watch)
    if (now >= watch.nextAt) {
      watch.nextAt = now + Math.min(WAITING_LOOK_MS * 2 ** watch.tries++, WAITING_LOOK_MAX_MS)
    }
    const dueOf = (item: ChannelWaitingMessage) =>
      Math.max(watch.since, item.at) + DEFAULT_WORK_STALL_NOTICE_MS
    const line = this.lineOf(request)
    const late = line.filter((item) => !item.told && now >= dueOf(item))
    const heard = new Set(line.filter((item) => item.told).map((item) => item.message.senderId))
    const tells: ChannelWaitingMessage[] = []
    for (const item of late) {
      item.told = true
      // Several messages of one person wait for the same reason.
      if (!heard.has(item.message.senderId)) tells.push(item)
      heard.add(item.message.senderId)
    }
    const dues = line.filter((item) => !item.told).map(dueOf)
    if (watch.timer) clearTimeout(watch.timer)
    watch.timer = setTimeout(
      () => {
        watch.timer = null
        void this.run(request.botId, request.id)
      },
      Math.min(watch.nextAt, ...dues) - now,
    )
    watch.timer.unref?.()
    if (late.length === 0) return
    // Noted first, so that a restart does not say it again.
    this.host.changed()
    await this.host.save()
    if (this.host.disposed()) return
    for (const item of tells) this.host.late(item, why)
  }

  private unwatch(requestId: string): void {
    const timer = this.watches.get(requestId)?.timer
    if (timer) clearTimeout(timer)
    this.watches.delete(requestId)
  }

  private take(botId: string, item: ChannelWaitingMessage): void {
    const left = (this.bots.get(botId) ?? []).filter((other) => other !== item)
    if (left.length > 0) this.bots.set(botId, left)
    else this.bots.delete(botId)
    this.host.changed()
  }
}
