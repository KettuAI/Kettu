// The Bots' requests on disk: each is a row of the Bots' database, and the file they were all in
// before is moved there, takes what the database cannot, and is left behind for older versions.

import { readFile, rm } from 'node:fs/promises'
import type { BotPageCursor } from '@shared/bot-paging'
import { BOT_TERMINAL_STATUSES, type BotRequest } from '@shared/bots'
import { writeFileAtomic, type LogFn } from '../storage'
import type { UnreadableEntries, UnreadableEntry } from '../unreadable'
import type { BotRecords } from './bot-records'
import type { BotRequestStart } from './records/calls'
import { BOT_RECORDS_FILE } from './records/db'
import type { RequestSource } from './request-ledger'

/** The most requests the file left for older versions holds, which is what those keep. */
const OLDER_REQUESTS = 500

/** The requests in memory from the start, and what memory knows of the older ones. */
export interface LoadedRequests {
  requests: BotRequest[]
  /** Where each Bot with older ones goes on. */
  tails: Record<string, BotPageCursor>
  starts: BotRequestStart[]
}

interface RequestsEnvelope {
  version: 1
  requests: BotRequest[]
}

/** `request` with the texts an older version cut short put back as the database has them. */
function unclipped(request: BotRequest, before: BotRequest): BotRequest {
  const whole = <T extends string | null | undefined>(text: T, full: T): T =>
    text && full && text.endsWith('\u2026') && full.startsWith(text.slice(0, -1)) ? full : text
  return {
    ...request,
    prompt: whole(request.prompt, before.prompt),
    summary: whole(request.summary, before.summary),
    error: whole(request.error, before.error),
    source: { ...request.source, asked: whole(request.source.asked, before.source.asked) },
  }
}

export class RequestStore implements RequestSource {
  /** The file holds requests the database does not have. */
  private inFile = false
  /** The file did not read whole and could not be copied, so it stays as it is. */
  private stuck = false
  private windowRead = false

  constructor(
    private readonly file: string,
    private readonly records: BotRecords,
    private readonly log: LogFn,
    private readonly unreadable: UnreadableEntries,
    private readonly parse: (raw: unknown) => BotRequest | null,
  ) {}

  /** Whether memory started with all the open work there is, as far as can be told. */
  get readWhole(): boolean {
    return this.windowRead && !this.stuck && !this.unreadable.any
  }

  /** What memory starts with, once the requests in the file have moved to the database. */
  async load(): Promise<LoadedRequests> {
    const held = await this.readFile()
    const moved = held === null || (await this.moveIn(held.requests))
    if (held && moved) {
      await this.dropFile()
      await held.finish()
    }
    // Only what stays in memory is compared from here on.
    for (const { id } of held?.requests ?? []) this.records.forgetRequest(id)
    const window = await this.records.requestWindow()
    this.windowRead = window !== null
    await this.unreadable.noteDatabase(BOT_RECORDS_FILE, 'botRecords')
    this.inFile = !moved
    if (moved) return window ?? { requests: [], tails: {}, starts: [] }
    const ids = new Set(held.requests.map((request) => request.id))
    const others = (window?.requests ?? []).filter((request) => !ids.has(request.id))
    return {
      requests: [...held.requests, ...others],
      tails: window?.tails ?? {},
      starts: window?.starts ?? [],
    }
  }

  /** Saves the file's requests that are new to the database or changed since it had them. */
  private async moveIn(requests: readonly BotRequest[]): Promise<boolean> {
    const known = await this.records.lookUpRequests(requests.map((request) => request.id))
    if (!known) return false
    const saved = new Map(known.map((request) => [request.id, request]))
    return this.records.saveRequests(
      requests.flatMap((request) => {
        const before = saved.get(request.id)
        if (!before) return request
        return request.updatedAt > before.updatedAt ? unclipped(request, before) : []
      }),
    )
  }

  /**
   * The requests of the file, with those an earlier start could not read; null without either.
   * `finish` is to be called once they are saved.
   */
  private async readFile(): Promise<{
    requests: BotRequest[]
    finish: () => Promise<void>
  } | null> {
    await this.unreadable.load()
    let text: string | null = null
    try {
      text = await readFile(this.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (text === null && !this.unreadable.any) return null
    let found: unknown = []
    try {
      if (text !== null) found = (JSON.parse(text) as Partial<RequestsEnvelope>).requests
    } catch (error) {
      found = null
      this.log('warn', `Could not read bot requests ledger: ${(error as Error).message}`)
    }
    const whole = Array.isArray(found)
    const requests: BotRequest[] = []
    const left: UnreadableEntry[] = []
    for (const value of this.unreadable.join({ requests: whole ? found : [] })
      .requests as unknown[]) {
      const request = this.parse(value)
      if (request) requests.push(request)
      else left.push({ list: 'requests', value })
    }
    try {
      if (!whole) await this.unreadable.lose()
      const { finish } = await this.unreadable.settle(left)
      return { requests, finish }
    } catch (error) {
      this.stuck = true
      this.log('error', `Could not keep ${this.file}, so it is not written: ${String(error)}`)
      return { requests, finish: () => Promise.resolve() }
    }
  }

  private async dropFile(): Promise<void> {
    if (!this.stuck) await rm(this.file, { force: true })
  }

  /**
   * Saves the requests that changed and removes those deleted. While the database takes none, the
   * file holds every request in memory; false then.
   */
  async save(requests: readonly BotRequest[], removed: readonly string[] = []): Promise<boolean> {
    const saved = await this.records.saveRequests(requests, removed)
    if (!saved) await this.writeFile(requests)
    else if (this.inFile) await this.dropFile()
    this.inFile = !saved
    return saved
  }

  private async writeFile(requests: readonly BotRequest[]): Promise<void> {
    if (this.stuck) return
    const payload: RequestsEnvelope = { version: 1, requests: [...requests] }
    await writeFileAtomic(this.file, `${JSON.stringify(payload)}\n`)
  }

  /**
   * Leaves the open and newest requests in the file, for a version from before the database. The
   * next start moves them back, so they also stand in for a database damaged by then.
   */
  async leaveForOlder(
    requests: readonly BotRequest[],
    pinned: ReadonlySet<string>,
    compact: (request: BotRequest, pinned: boolean) => BotRequest,
  ): Promise<void> {
    if (this.inFile) return
    const open = requests.filter(
      (item) => !BOT_TERMINAL_STATUSES.has(item.status) || pinned.has(item.id),
    )
    const ids = new Set(open.map((item) => item.id))
    const recent = (await this.records.recentRequests(OLDER_REQUESTS)).filter(
      (item) => !ids.has(item.id),
    )
    const kept = [...open, ...recent.slice(0, Math.max(0, OLDER_REQUESTS - open.length))]
    if (kept.length > 0) await this.writeFile(kept.map((r) => compact(r, pinned.has(r.id))))
  }

  readRequests(ids: readonly string[]): Promise<BotRequest[]> {
    return this.records.requests(ids)
  }

  readRequestsOfSession(sessionId: string): Promise<BotRequest[]> {
    return this.records.requestsOfSession(sessionId)
  }

  readRelated(ids: readonly string[]): Promise<BotRequest[]> {
    return this.records.relatedRequests(ids)
  }

  readRequestsOfThread(botId: string, threadId: string): Promise<BotRequest[]> {
    return this.records.requestsOfThread(botId, threadId)
  }

  readUnarchived(botId: string): Promise<BotRequest[]> {
    return this.records.unarchivedRequests(botId)
  }

  requestsToShow(ids: readonly string[]): Promise<BotRequest[]> {
    return this.records.requestsToShow(ids)
  }

  requestPage(
    botId: string,
    before: BotPageCursor | null,
    limit: number,
  ): Promise<{ requests: BotRequest[]; before: BotPageCursor | null } | null> {
    return this.records.requestPage(botId, before, limit)
  }

  forgetRequest(id: string): void {
    this.records.forgetRequest(id)
  }
}
