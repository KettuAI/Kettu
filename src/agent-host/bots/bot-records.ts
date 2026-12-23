// The host's side of the Bots' database: what of memory is saved there already, so a change writes
// only its own row, and what could not be saved, which the JSON files keep until it can.

import path from 'node:path'
import type { BotPageCursor } from '@shared/bot-paging'
import {
  BOT_TERMINAL_STATUSES,
  botTaskIdOf,
  normalizeBotWebhookDeliveries,
  type BotRequest,
  type BotWebhookDelivery,
} from '@shared/bots'
import { botDeliveryWaits } from '@shared/bot-delivery'
import type { LogFn } from '../storage'
import type {
  BotListKind,
  BotListRow,
  BotRecordCallName,
  BotRecordCalls,
  BotRecordStore,
  BotRequestPage,
  BotRequestRow,
  BotRequestStart,
} from './records/calls'
import { BOT_RECORDS_FILE, BotRecordsDb } from './records/db'
import { isUnseenFailure } from './unseen-failures'

/** Requests the host starts with for each Bot, besides the open ones and those of today. */
export const BOT_REQUESTS_LOADED = 100
/** Covers the local calendar day in every time zone, for the daily limit. */
const RECENT_REQUESTS_MS = 48 * 60 * 60_000
/** Webhook calls of each entry the host keeps at hand. */
export const BOT_WEBHOOK_CALLS_LOADED = 50

/** A database in this process, for tests and a host without the thread worker. */
export function localBotRecords(userDataPath: string, log: LogFn): BotRecordStore {
  const file = path.join(userDataPath, 'state', BOT_RECORDS_FILE)
  let db: BotRecordsDb | null = null
  return {
    call: async (name, params) => {
      db ??= BotRecordsDb.open(file, log)
      return db.run({ name, params })
    },
    close: async () => {
      db?.close()
      db = null
    },
  }
}

export interface BotListEntry<T extends object> {
  id: string
  at: number
  value: T
}

/** A request the host needs in memory whatever its age. */
export function isOpenBotRequest(request: BotRequest): boolean {
  return (
    !BOT_TERMINAL_STATUSES.has(request.status) ||
    isUnseenFailure(request) ||
    (request.archivedAt === null && !request.supersededBy && botDeliveryWaits(request.delivery))
  )
}

/** What a request looked like when it was saved; the host changes requests in place. */
interface SavedRequest {
  fields: Record<string, unknown>
  nested: string
}

function snapshotOf(request: BotRequest): SavedRequest {
  const nested: unknown[] = []
  for (const value of Object.values(request)) {
    if (typeof value === 'object' && value !== null) nested.push(value)
  }
  return { fields: { ...request }, nested: JSON.stringify(nested) }
}

function isSaved(saved: SavedRequest | undefined, request: BotRequest): boolean {
  if (!saved) return false
  const fields = request as unknown as Record<string, unknown>
  const nested: unknown[] = []
  for (const key in fields) {
    const value = fields[key]
    if (typeof value === 'object' && value !== null) nested.push(value)
    else if (saved.fields[key] !== value) return false
  }
  for (const key in saved.fields) {
    if (saved.fields[key] !== undefined && fields[key] === undefined) return false
  }
  return saved.nested === JSON.stringify(nested)
}

export function requestStart(request: BotRequest): BotRequestStart {
  const { kind, hostId, sessionId } = request.source
  return {
    id: request.id,
    botId: request.botId,
    hostId: request.targetHostId,
    sessionId: request.sessionId,
    parentId: request.parentRequestId ?? null,
    sourceSessionId: sessionId ?? null,
    outside:
      kind === 'channel' ||
      kind === 'webhook' ||
      request.source.outside === true ||
      request.handoffOrigin === 'outside' ||
      Boolean(hostId) ||
      request.fromChannel === true,
  }
}

function requestRow(request: BotRequest): BotRequestRow {
  return {
    ...requestStart(request),
    threadId: request.source.key ?? request.source.threadId ?? null,
    taskId: botTaskIdOf(request),
    open: isOpenBotRequest(request),
    archived: request.archivedAt !== null,
    createdAt: request.createdAt,
    updatedAt: request.updatedAt,
    json: JSON.stringify(request),
  }
}

function parsedRows<T>(rows: readonly string[], parse: (raw: unknown) => T | null): T[] {
  const out: T[] = []
  for (const row of rows) {
    try {
      const value = parse(JSON.parse(row))
      if (value !== null) out.push(value)
    } catch {
      // One row that does not parse never costs the others.
    }
  }
  return out
}

export class BotRecords {
  private readonly lists = new Map<string, Map<string, { value: object; json: string }>>()
  private readonly savedRequests = new Map<string, SavedRequest>()
  private failing = false

  constructor(
    private readonly store: BotRecordStore,
    private readonly log: LogFn,
    private readonly parseRequest: (raw: unknown) => BotRequest | null,
    private readonly now: () => number = Date.now,
  ) {}

  close(): Promise<void> {
    return this.store.close?.() ?? Promise.resolve()
  }

  /** Runs a call; null when it failed, which the callers answer from what they hold. */
  private async call<K extends BotRecordCallName>(
    name: K,
    params: BotRecordCalls[K]['params'],
  ): Promise<{ result: BotRecordCalls[K]['result'] } | null> {
    try {
      const result = await this.store.call(name, params)
      this.failing = false
      return { result }
    } catch (error) {
      if (!this.failing) {
        this.log('error', `Could not reach the Bots database (${name}): ${String(error)}`)
      }
      this.failing = true
      if ((error as { code?: unknown } | null)?.code === 'corrupt') {
        // It starts empty now, so everything in memory is to be saved again.
        this.lists.clear()
        this.savedRequests.clear()
      }
      return null
    }
  }

  // Lists held whole in memory.

  private listOf(kind: BotListKind, owner: string): Map<string, { value: object; json: string }> {
    const key = `${kind}\n${owner}`
    let list = this.lists.get(key)
    if (!list) this.lists.set(key, (list = new Map()))
    return list
  }

  /** Every saved list of a kind by its owner, each in the order its entries were added. */
  async readLists<T extends object>(
    kind: BotListKind,
    parse: (raw: unknown, id: string) => T | null,
  ): Promise<Map<string, T[]>> {
    const out = new Map<string, T[]>()
    const answer = await this.call('lists', { kind })
    for (const { owner, rows } of answer?.result ?? []) {
      const list = this.listOf(kind, owner)
      const values: T[] = []
      for (const row of rows) {
        const [value] = parsedRows([row.json], (raw) => parse(raw, row.id))
        if (!value) continue
        list.set(row.id, { value, json: row.json })
        values.push(value)
      }
      out.set(owner, values)
    }
    return out
  }

  /**
   * Brings a saved list to `entries`, writing only what changed. Returns the ids that could not
   * be saved, for the caller to keep elsewhere.
   */
  async saveList<T extends object>(
    kind: BotListKind,
    owner: string,
    entries: readonly BotListEntry<T>[],
  ): Promise<ReadonlySet<string>> {
    const list = this.listOf(kind, owner)
    const put: (BotListRow & { value: T })[] = []
    let added = 0
    for (const { id, at, value } of entries) {
      const saved = list.get(id)
      if (saved?.value === value) continue
      const json = JSON.stringify(value)
      if (saved?.json === json) {
        saved.value = value
        continue
      }
      if (!saved) added++
      put.push({ id, at, json, value })
    }
    const remove: string[] = []
    if (list.size + added !== entries.length) {
      const ids = new Set(entries.map((entry) => entry.id))
      for (const id of list.keys()) if (!ids.has(id)) remove.push(id)
    }
    if (put.length === 0 && remove.length === 0) return new Set()
    const rows = put.map(({ id, at, json }) => ({ id, at, json }))
    if (await this.call('saveList', { kind, owner, put: rows, remove })) {
      for (const id of remove) list.delete(id)
      for (const { id, json, value } of put) list.set(id, { value, json })
      return new Set()
    }
    // After damage nothing of the list is saved any more, not only what changed now.
    const known = this.listOf(kind, owner)
    return new Set(
      entries.filter((entry) => known.get(entry.id)?.value !== entry.value).map(({ id }) => id),
    )
  }

  async removeList(kind: BotListKind, owner: string): Promise<void> {
    this.lists.delete(`${kind}\n${owner}`)
    await this.call('removeList', { kind, owner })
  }

  // Requests, of which memory holds the open and recent ones.

  private adopt(rows: readonly string[]): BotRequest[] {
    const requests = parsedRows(rows, this.parseRequest)
    for (const request of requests) this.savedRequests.set(request.id, snapshotOf(request))
    return requests
  }

  /** Saves the requests that changed and removes those deleted; false when it failed. */
  async saveRequests(
    requests: Iterable<BotRequest>,
    removed: readonly string[] = [],
  ): Promise<boolean> {
    const put: BotRequestRow[] = []
    const snapshots: [string, SavedRequest][] = []
    for (const request of requests) {
      if (isSaved(this.savedRequests.get(request.id), request)) continue
      put.push(requestRow(request))
      snapshots.push([request.id, snapshotOf(request)])
    }
    if (put.length === 0 && removed.length === 0) return true
    if (!(await this.call('saveRequests', { put, remove: [...removed] }))) return false
    for (const id of removed) this.savedRequests.delete(id)
    for (const [id, snapshot] of snapshots) this.savedRequests.set(id, snapshot)
    return true
  }

  isRequestSaved(request: BotRequest): boolean {
    return isSaved(this.savedRequests.get(request.id), request)
  }

  /** A request that left memory and stays in the database. */
  forgetRequest(id: string): void {
    this.savedRequests.delete(id)
  }

  /** The requests to start with, and where each Bot with older ones goes on; null when it failed. */
  async requestWindow(): Promise<{
    requests: BotRequest[]
    tails: Record<string, BotPageCursor>
    starts: BotRequestStart[]
  } | null> {
    const answer = await this.call('requestWindow', {
      perBot: BOT_REQUESTS_LOADED,
      since: this.now() - RECENT_REQUESTS_MS,
    })
    if (!answer) return null
    const { rows, tails, starts } = answer.result
    return { requests: this.adopt(rows), tails, starts }
  }

  async requests(ids: readonly string[]): Promise<BotRequest[]> {
    return (await this.lookUpRequests(ids)) ?? []
  }

  /** As `requests`, null when they could not be read. */
  async lookUpRequests(ids: readonly string[]): Promise<BotRequest[] | null> {
    if (ids.length === 0) return []
    const answer = await this.call('requests', { ids: [...ids] })
    return answer && this.adopt(answer.result)
  }

  async requestsOfSession(sessionId: string): Promise<BotRequest[]> {
    return this.adopt((await this.call('requestsOfSession', { sessionId }))?.result ?? [])
  }

  async relatedRequests(ids: readonly string[]): Promise<BotRequest[]> {
    if (ids.length === 0) return []
    return this.adopt((await this.call('relatedRequests', { ids: [...ids] }))?.result ?? [])
  }

  async requestsOfThread(botId: string, threadId: string): Promise<BotRequest[]> {
    return this.adopt((await this.call('requestsOfThread', { botId, threadId }))?.result ?? [])
  }

  async unarchivedRequests(botId: string): Promise<BotRequest[]> {
    return this.adopt((await this.call('unarchivedRequests', { botId }))?.result ?? [])
  }

  /** A page of a Bot's requests to show, which memory does not take on; null when it failed. */
  async requestPage(
    botId: string,
    before: BotPageCursor | null,
    limit: number,
  ): Promise<{ requests: BotRequest[]; before: BotPageCursor | null } | null> {
    const answer = await this.call('requestPage', { botId, before, limit })
    if (!answer) return null
    return {
      requests: parsedRows(answer.result.rows, this.parseRequest),
      before: answer.result.before,
    }
  }

  /** Every request of a Bot, for a computer it moves to; null when they could not all be read. */
  async allRequests(botId: string): Promise<BotRequest[] | null> {
    const out: BotRequest[] = []
    let before: BotPageCursor | null = null
    do {
      const page = await this.requestPage(botId, before, 500)
      if (!page) return null
      out.push(...page.requests)
      before = page.before
    } while (before)
    return out
  }

  async requestsToShow(ids: readonly string[]): Promise<BotRequest[]> {
    if (ids.length === 0) return []
    return parsedRows(
      (await this.call('requests', { ids: [...ids] }))?.result ?? [],
      this.parseRequest,
    )
  }

  async recentRequests(limit: number): Promise<BotRequest[]> {
    return parsedRows(
      (await this.call('recentRequests', { limit }))?.result ?? [],
      this.parseRequest,
    )
  }

  async requestSessions(botId: string): Promise<BotRecordCalls['requestSessions']['result']> {
    return (await this.call('requestSessions', { botId }))?.result ?? []
  }

  // Webhook calls, of which memory holds the latest of each entry.

  /** False when they could not be saved. */
  async saveWebhookCalls(
    calls: readonly { botId: string; call: BotWebhookDelivery }[],
  ): Promise<boolean> {
    if (calls.length === 0) return true
    const put = calls.map(({ botId, call }) => ({
      id: call.id,
      botId,
      webhookId: call.webhookId,
      at: call.at,
      json: JSON.stringify(call),
    }))
    return (await this.call('saveWebhookCalls', { put })) !== null
  }

  async recentWebhookCalls(): Promise<{ botId: string; call: BotWebhookDelivery }[]> {
    const answer = await this.call('recentWebhookCalls', { perEntry: BOT_WEBHOOK_CALLS_LOADED })
    return (answer?.result ?? []).flatMap(({ botId, json }) =>
      parsedCalls([json]).map((call) => ({ botId, call })),
    )
  }

  async webhookCallPage(
    webhookId: string,
    before: BotPageCursor | null,
    limit: number,
  ): Promise<{ calls: BotWebhookDelivery[]; before: BotPageCursor | null } | null> {
    const answer = await this.call('webhookCallPage', { webhookId, before, limit })
    if (!answer) return null
    const page: BotRequestPage = answer.result
    return { calls: parsedCalls(page.rows), before: page.before }
  }

  async webhookCall(webhookId: string, id: string): Promise<BotWebhookDelivery | null> {
    const json = (await this.call('webhookCall', { webhookId, id }))?.result
    return json ? (parsedCalls([json])[0] ?? null) : null
  }

  async removeWebhookCalls(webhookId: string): Promise<void> {
    await this.call('removeWebhookCalls', { webhookId })
  }

  async removeBot(botId: string): Promise<void> {
    this.lists.delete(`chat\n${botId}`)
    await this.call('removeBot', { botId })
  }
}

const parsedCalls = (rows: readonly string[]): BotWebhookDelivery[] =>
  parsedRows(rows, (raw) => normalizeBotWebhookDeliveries([raw])[0] ?? null)
