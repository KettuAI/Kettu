// The requests the host works with: the open and recent ones. Older ones stay in the database and
// come back when something names them, so what a Bot did years ago costs nothing until it is asked
// for.

import {
  BOT_LIST_DAY_REQUESTS,
  BOT_LIST_REQUESTS,
  botPageOf,
  botRequestCursor,
  compareBotCursors,
  type BotPageCursor,
} from '@shared/bot-paging'
import type { BotRequest } from '@shared/bots'
import { BOT_REQUESTS_LOADED, isOpenBotRequest, requestStart } from './bot-records'
import type { BotRequestStart } from './records/calls'

/** Where requests out of memory are read from. */
export interface RequestSource {
  readRequests(ids: readonly string[]): Promise<BotRequest[]>
  readRequestsOfSession(sessionId: string): Promise<BotRequest[]>
  readRequestsOfThread(botId: string, threadId: string): Promise<BotRequest[]>
  /** Every attempt of the tasks these are of, and what ran in the same sessions. */
  readRelated(ids: readonly string[]): Promise<BotRequest[]>
  /** Requests only to be shown, which memory does not take on. */
  requestsToShow(ids: readonly string[]): Promise<BotRequest[]>
  requestPage(
    botId: string,
    before: BotPageCursor | null,
    limit: number,
  ): Promise<{ requests: BotRequest[]; before: BotPageCursor | null } | null>
  /** The requests of a Bot still on its task list. */
  readUnarchived(botId: string): Promise<BotRequest[]>
  forgetRequest(id: string): void
}

/** Requests memory may hold past what a start loads before older ones leave it again. */
const EVICT_SLACK = 500
/** How long a request stays in memory after it last changed. */
const SETTLED_MS = 48 * 60 * 60_000
const DAY_MS = 24 * 60 * 60_000
const CLOCK_SET_BACK_MS = 1000

export class RequestLedger extends Map<string, BotRequest> {
  /** Where each Bot's loaded requests end when the database has older ones. */
  private readonly tails = new Map<string, BotPageCursor>()
  private readonly deleted = new Set<string>()
  /** Asked for and in no database, so not asked for again. */
  private readonly absent = new Set<string>()
  /**
   * Where the requests out of memory came from. What a session may do depends on it and is asked
   * without time to read the database.
   */
  private readonly starts = new Map<string, BotRequestStart>()
  private readonly startOfSession = new Map<string, BotRequestStart>()
  private sizeKept = 0
  private lastMade = 0

  constructor(private readonly source: () => RequestSource) {
    super()
  }

  restore(
    requests: readonly BotRequest[],
    tails: Readonly<Record<string, BotPageCursor>>,
    starts: readonly BotRequestStart[],
  ): void {
    super.clear()
    this.tails.clear()
    this.deleted.clear()
    this.absent.clear()
    this.starts.clear()
    this.startOfSession.clear()
    for (const request of requests) super.set(request.id, request)
    for (const start of starts) this.keepStart(start)
    for (const [botId, tail] of Object.entries(tails)) this.tails.set(botId, tail)
    this.sizeKept = this.size
  }

  /**
   * The time new work is noted with: later than the work made before it, also within one
   * millisecond, so that every list of it, here or in an app, keeps the order it was made in.
   */
  madeAt(now: number): number {
    const ahead = this.lastMade - now
    // Far ahead means the clock was set back.
    this.lastMade = ahead >= 0 && ahead < CLOCK_SET_BACK_MS ? this.lastMade + 1 : now
    return this.lastMade
  }

  private keepStart(start: BotRequestStart): void {
    this.starts.set(start.id, start)
    if (start.hostId === null && start.sessionId) this.startOfSession.set(start.sessionId, start)
  }

  /** Where a request came from, then the ones it is part of. */
  lineOf(id: string): BotRequestStart[] {
    const line = new Map<string, BotRequestStart>()
    let next: string | null = id
    while (next && !line.has(next)) {
      const request = this.get(next)
      const start: BotRequestStart | undefined = request
        ? requestStart(request)
        : this.deleted.has(next)
          ? undefined
          : this.starts.get(next)
      if (!start) break
      line.set(next, start)
      next = start.parentId
    }
    return [...line.values()]
  }

  /** The request out of memory that a session of this computer ran, the last of several. */
  awayOfSession(sessionId: string): string | null {
    const id = this.startOfSession.get(sessionId)?.id
    return id !== undefined && this.isAway(id) ? id : null
  }

  /** Adds a request, also one deleted before, such as when its Bot moves back here. */
  override set(id: string, request: BotRequest): this {
    this.deleted.delete(id)
    this.absent.delete(id)
    return super.set(id, request)
  }

  /** Deletes a request for good; one that only leaves memory goes through `evict`. */
  override delete(id: string): boolean {
    const had = super.delete(id)
    if (had) this.deleted.add(id)
    this.starts.delete(id)
    return had
  }

  /** The requests deleted since the last save, which takes them from the database. */
  get removed(): readonly string[] {
    return [...this.deleted]
  }

  removalsSaved(ids: readonly string[]): void {
    // One added again while that was saved is not gone.
    for (const id of ids) if (this.deleted.delete(id)) this.absent.add(id)
  }

  /** Whether a request may still be in the database although memory does not have it. */
  isAway(id: string): boolean {
    return !this.has(id) && !this.deleted.has(id) && !this.absent.has(id)
  }

  /** Brings requests back into memory, with those they came from, wait for or gave way to. */
  async recall(ids: readonly (string | null | undefined)[]): Promise<void> {
    let missing = this.missing(ids)
    while (missing.length > 0) {
      const found = await this.source().readRequests(missing)
      const names = new Set(found.map((request) => request.id))
      for (const id of missing) if (!names.has(id)) this.absent.add(id)
      missing = this.takeIn(found)
    }
  }

  /** As `recall`, for the requests a session ran. */
  async recallSession(sessionId: string): Promise<void> {
    const found = await this.source().readRequestsOfSession(sessionId)
    await this.recall(this.takeIn(found))
  }

  /** As `recall`, for the requests of a channel's thread still on the task list. */
  async recallThread(botId: string, threadId: string): Promise<void> {
    await this.recall(this.takeIn(await this.source().readRequestsOfThread(botId, threadId)))
  }

  /** As `recall`, with every attempt of the same tasks and what ran in the same sessions. */
  async recallFamily(ids: readonly string[]): Promise<void> {
    await this.recall(ids)
    const asked = new Set<string>()
    let next = ids.filter((id) => this.has(id))
    while (next.length > 0) {
      for (const id of next) asked.add(id)
      const found = await this.source().readRelated(next)
      await this.recall(this.takeIn(found))
      next = found.map((request) => request.id).filter((id) => !asked.has(id))
    }
  }

  async recallUnarchived(botId: string): Promise<void> {
    await this.recall(this.takeIn(await this.source().readUnarchived(botId)))
  }

  private missing(ids: readonly (string | null | undefined)[]): string[] {
    const out = new Set<string>()
    for (const id of ids) {
      if (id && this.isAway(id)) out.add(id)
    }
    return [...out]
  }

  private takeIn(found: readonly BotRequest[]): string[] {
    const linked: (string | undefined)[] = []
    for (const request of found) {
      if (this.has(request.id) || this.deleted.has(request.id)) continue
      super.set(request.id, request)
      linked.push(request.parentRequestId, request.waitsFor, request.supersededBy)
    }
    return this.missing(linked)
  }

  private byBot(): Map<string, BotRequest[]> {
    const out = new Map<string, BotRequest[]>()
    for (const request of this.values()) {
      const list = out.get(request.botId)
      if (list) list.push(request)
      else out.set(request.botId, [request])
    }
    return out
  }

  /** A Bot's newest requests with none between them missing, and where older ones go on. */
  private newest(
    botId: string,
    requests: readonly BotRequest[],
    limit: number,
  ): { items: BotRequest[]; before: BotPageCursor | null } {
    const tail = this.tails.get(botId)
    const whole = tail
      ? requests.filter((request) => compareBotCursors(botRequestCursor(request), tail) <= 0)
      : requests
    const page = botPageOf(whole, botRequestCursor, null, limit)
    return { items: page.items, before: page.before ?? tail ?? null }
  }

  /** Requests by their ids without taking them into memory. */
  async read(ids: readonly (string | undefined)[]): Promise<BotRequest[]> {
    const wanted = [...new Set(ids)].filter((id) => id !== undefined)
    const held = wanted.flatMap((id) => this.get(id) ?? [])
    const away = wanted.filter((id) => this.isAway(id))
    return [...held, ...(await this.source().requestsToShow(away))]
  }

  /** The requests a session ran, without taking them into memory. */
  async ofSession(sessionId: string): Promise<BotRequest[]> {
    const found = await this.source().readRequestsOfSession(sessionId)
    const held = [...this.values()].filter((request) => request.sessionId === sessionId)
    return [...held, ...found.filter((request) => this.isAway(request.id))]
  }

  /** A request with the other attempts of its task, without taking them into memory. */
  async withAttempts(id: string): Promise<BotRequest[]> {
    const out = new Map((await this.read([id])).map((request) => [request.id, request]))
    for (const { id: other } of out.size > 0 ? await this.source().readRelated([id]) : []) {
      if (!out.has(other)) for (const request of await this.read([other])) out.set(other, request)
    }
    return [...out.values()]
  }

  /** One page of a Bot's requests, the newest first, as they are in memory where they are there. */
  async page(
    botId: string,
    before: BotPageCursor | null,
    limit: number,
  ): Promise<{ requests: BotRequest[]; before: BotPageCursor | null }> {
    const page = await this.source().requestPage(botId, before, limit)
    if (page) {
      return {
        requests: page.requests
          .filter((request) => !this.deleted.has(request.id))
          .map((request) => this.get(request.id) ?? request),
        before: page.before,
      }
    }
    const held = [...this.values()].filter((request) => request.botId === botId)
    const part = botPageOf(held, botRequestCursor, before, limit)
    return { requests: part.items, before: part.before }
  }

  /** What a client is sent of the requests, and where the older ones of each Bot go on. */
  listed(now: number): { requests: BotRequest[]; older: Record<string, BotPageCursor> } {
    const requests: BotRequest[] = []
    const older: Record<string, BotPageCursor> = {}
    for (const [botId, all] of this.byBot()) {
      const today = all.filter((request) => now - request.createdAt < DAY_MS).length
      const limit = Math.max(BOT_LIST_REQUESTS, Math.min(today, BOT_LIST_DAY_REQUESTS))
      const { items, before } = this.newest(botId, all, limit)
      const sent = new Set(items)
      for (const request of all) if (isOpenBotRequest(request)) sent.add(request)
      requests.push(...sent)
      if (before) older[botId] = before
    }
    requests.sort((a, b) => b.createdAt - a.createdAt)
    return { requests, older }
  }

  /**
   * Lets settled requests go once memory holds many more than a start loads. `inUse` names those
   * something still refers to; `canGo` says whether the database has a request as it is and
   * nothing else needs it here.
   */
  evict(now: number, inUse: ReadonlySet<string>, canGo: (request: BotRequest) => boolean): void {
    if (this.size <= this.sizeKept + EVICT_SLACK) return
    const kept = new Set<string>(inUse)
    const pages = [...this.byBot()].map(
      ([botId, all]) => [botId, this.newest(botId, all, BOT_REQUESTS_LOADED)] as const,
    )
    for (const [, page] of pages) for (const request of page.items) kept.add(request.id)
    for (const request of this.values()) {
      if (
        isOpenBotRequest(request) ||
        now - Math.max(request.createdAt, request.updatedAt) < SETTLED_MS ||
        !canGo(request)
      ) {
        kept.add(request.id)
      }
    }
    for (const id of kept) {
      const request = this.get(id)
      for (const linked of [request?.parentRequestId, request?.waitsFor, request?.supersededBy]) {
        if (linked) kept.add(linked)
      }
    }
    for (const [id, request] of [...this]) {
      if (kept.has(id)) continue
      this.keepStart(requestStart(request))
      super.delete(id)
      this.source().forgetRequest(id)
    }
    for (const [botId, page] of pages) if (page.before) this.tails.set(botId, page.before)
    this.sizeKept = this.size
  }
}
