// What a Bot's Tasks view lists, worked out from its stored requests.

import {
  botDeliveryMerged,
  botDeliveryPr,
  botDeliveryStuck,
  botDeliveryWaits,
  type BotDelivery,
  type BotDeliveryStuck,
} from '@shared/bot-delivery'
import {
  BOT_APPROVAL_EXPIRE_MS,
  BOT_APPROVAL_RELEASE_MS,
  BOT_TERMINAL_STATUSES,
  compareBotQueue,
  groupBotAttempts,
  type BotChat,
  type BotRequest,
} from '@shared/bots'

/** How far back the done list reaches. */
export const BOT_DONE_DAYS = 7

const DAY_MS = 24 * 60 * 60_000

// Work waits a day for its computer before it expires.
const HOST_WAIT_MS = DAY_MS

/** Work that gave its slot up waiting for the user: timed out, or queued to carry on. */
export function isReleasedRequest(request: BotRequest): boolean {
  return (
    request.status === 'approval_timeout' ||
    (request.status === 'queued' && request.releasedAt !== undefined)
  )
}

/** The groups of the Tasks view, each in the order it shows them. */
export interface BotTaskLists {
  /** Waiting for the user's answer. */
  you: BotRequest[]
  running: BotRequest[]
  /** Waiting for a slot, first in line first. */
  queued: BotRequest[]
  /** Waiting for its computer to come online. */
  host: BotRequest[]
  /** Gave its slot up waiting for an answer, or failed or expired today. */
  notDone: BotRequest[]
  /** Delivered today, newest first. */
  today: BotRequest[]
  /** What ended in the last week, as the done list counts it. */
  weekCount: number
}

/** When the done list's week starts. */
export function botDoneWeekStart(now: number): number {
  return now - BOT_DONE_DAYS * DAY_MS
}

function startOfDay(at: number): number {
  const date = new Date(at)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

function endedAt(request: BotRequest): number {
  return request.endedAt ?? request.updatedAt
}

const newestEnd = (a: BotRequest, b: BotRequest) => endedAt(b) - endedAt(a)

/** Whether a request ended, as far as the done list goes: finished, or its slot given up. */
function ended(request: BotRequest): boolean {
  return BOT_TERMINAL_STATUSES.has(request.status) || request.status === 'approval_timeout'
}

/**
 * Sorts a Bot's requests into the Tasks view's groups. Only each task's latest attempt counts;
 * archived requests stay out of the live groups.
 */
export function botTaskLists(requests: readonly BotRequest[], now: number): BotTaskLists {
  const { rows } = groupBotAttempts(requests)
  const today = startOfDay(now)
  const weekStart = now - BOT_DONE_DAYS * DAY_MS
  const lists: BotTaskLists = {
    you: [],
    running: [],
    queued: [],
    host: [],
    notDone: [],
    today: [],
    weekCount: 0,
  }
  for (const request of rows) {
    if (ended(request) && endedAt(request) >= weekStart) lists.weekCount++
    if (request.archivedAt !== null) continue
    if (request.status === 'delivered' && botDeliveryWaits(request.delivery)) {
      lists.you.push(request)
      continue
    }
    switch (request.status) {
      case 'waiting_user':
        lists.you.push(request)
        break
      case 'running':
      case 'received':
        lists.running.push(request)
        break
      case 'queued':
        lists.queued.push(request)
        break
      case 'waiting_host':
        lists.host.push(request)
        break
      case 'approval_timeout':
        lists.notDone.push(request)
        break
      case 'failed':
      case 'expired':
        if (endedAt(request) >= today) lists.notDone.push(request)
        break
      case 'delivered':
        if (endedAt(request) >= today) lists.today.push(request)
        break
      case 'cancelled':
        break
    }
  }
  lists.you.sort((a, b) => a.createdAt - b.createdAt)
  lists.running.sort((a, b) => (b.startedAt ?? b.createdAt) - (a.startedAt ?? a.createdAt))
  lists.queued.sort(compareBotQueue)
  lists.host.sort((a, b) => a.createdAt - b.createdAt)
  lists.notDone.sort(newestEnd)
  lists.today.sort(newestEnd)
  return lists
}

/** The done list: what did not get done first, then what was delivered, day by day. */
export interface BotDoneWeek {
  notDone: BotRequest[]
  days: { day: number; requests: BotRequest[] }[]
  total: number
}

/** What ended in the last week, archived or not, newest first. */
export function botDoneWeek(requests: readonly BotRequest[], now: number): BotDoneWeek {
  const { rows } = groupBotAttempts(requests)
  const weekStart = now - BOT_DONE_DAYS * DAY_MS
  const notDone: BotRequest[] = []
  const byDay = new Map<number, BotRequest[]>()
  for (const request of rows) {
    if (!ended(request) || endedAt(request) < weekStart) continue
    if (request.status === 'delivered') {
      const day = startOfDay(endedAt(request))
      const list = byDay.get(day)
      if (list) list.push(request)
      else byDay.set(day, [request])
    } else {
      notDone.push(request)
    }
  }
  notDone.sort(newestEnd)
  const days = [...byDay.entries()]
    .sort(([a], [b]) => b - a)
    .map(([day, list]) => ({ day, requests: list.sort(newestEnd) }))
  return { notDone, days, total: notDone.length + days.reduce((n, d) => n + d.requests.length, 0) }
}

/**
 * How many jobs came in today through a chat channel: those its mentions started and those its
 * chats handed out, each task once.
 */
export function botChannelTodayCount(
  chats: readonly Pick<BotChat, 'sessionId' | 'channel'>[],
  requests: readonly BotRequest[],
  channelKey: string,
  now: number,
): number {
  const sessions = new Set(
    chats
      .filter((chat) => chat.channel?.channelKey === channelKey && chat.sessionId)
      .map((chat) => chat.sessionId!),
  )
  const today = startOfDay(now)
  return groupBotAttempts(requests).rows.filter((request) => {
    if (request.createdAt < today) return false
    const source = request.source
    if (source.kind === 'channel') return source.channelKey === channelKey
    return source.kind === 'main' && !!source.sessionId && sessions.has(source.sessionId)
  }).length
}

/** Minutes until work waiting on the user gives its slot up; null when it is not waiting so. */
export function approvalMinutesLeft(request: BotRequest, now: number): number | null {
  if (request.status !== 'waiting_user' || request.waitingUserSince === undefined) return null
  const left = request.waitingUserSince + BOT_APPROVAL_RELEASE_MS - now
  return Math.max(0, Math.ceil(left / 60_000))
}

/** Hours until work that gave its slot up expires, or work waiting for its computer does. */
export function expiryHoursLeft(request: BotRequest, now: number): number | null {
  const since =
    request.status === 'waiting_host'
      ? request.waitingSince
      : isReleasedRequest(request)
        ? request.askedAt
        : undefined
  if (since === undefined) return null
  const span = request.status === 'waiting_host' ? HOST_WAIT_MS : BOT_APPROVAL_EXPIRE_MS
  return Math.max(0, Math.ceil((since + span - now) / 3_600_000))
}

/** Where a delivered change stands, for the outcome a row shows. */
export type BotDeliveryOutcome =
  | { kind: 'merged'; pr: number | null }
  | { kind: 'waitsMerge'; pr: number | null }
  /** The user picks what happens: no rule for the project, or its steps stopped short. */
  | { kind: 'choose'; stuck: BotDeliveryStuck | null }
  | { kind: 'discarded' }
  | { kind: 'delivering'; pr: number | null }

export function botDeliveryOutcome(
  delivery: BotDelivery | null | undefined,
): BotDeliveryOutcome | null {
  // Work that changed nothing has nothing to deliver, so it shows as plain done work.
  if (!delivery || delivery.empty) return null
  const pr = botDeliveryPr(delivery)
  if (delivery.choice === 'discard') return { kind: 'discarded' }
  if (botDeliveryMerged(delivery)) return { kind: 'merged', pr }
  if (botDeliveryWaits(delivery)) return { kind: 'choose', stuck: botDeliveryStuck(delivery) }
  const steps = delivery.steps.filter((step) => step.kind !== 'cleanup')
  // A rule that stops before merging leaves the merge to the user.
  if (!steps.some((step) => step.kind === 'merge') && !steps.some((s) => s.state === 'running')) {
    return { kind: 'waitsMerge', pr }
  }
  return { kind: 'delivering', pr }
}

/** Where a job came from, as the work record's source filter groups it. */
export type BotRecordSource = 'chat' | 'channel' | 'routine' | 'webhook' | 'handoff'

/** How a job went, as the work record's result filter groups it. */
export type BotRecordResult = 'done' | 'needsYou' | 'notDone' | 'working'

export function botRecordSource(request: BotRequest): BotRecordSource {
  switch (request.source.kind) {
    case 'channel':
    case 'routine':
    case 'webhook':
    case 'handoff':
      return request.source.kind
    default:
      return 'chat'
  }
}

export function botRecordResult(request: BotRequest): BotRecordResult {
  switch (request.status) {
    case 'waiting_user':
    case 'approval_timeout':
      return 'needsYou'
    case 'failed':
    case 'expired':
    case 'cancelled':
      return 'notDone'
    case 'delivered': {
      const outcome = botDeliveryOutcome(request.delivery)?.kind
      return outcome === 'choose' || outcome === 'waitsMerge' ? 'needsYou' : 'done'
    }
    default:
      return 'working'
  }
}

export interface BotRecordFilter {
  query: string
  source: BotRecordSource | 'all'
  result: BotRecordResult | 'all'
}

export interface BotRecordDay {
  day: number
  requests: BotRequest[]
  /** Minutes its jobs worked. */
  minutes: number
}

/** How long a job worked, waits for the user or a computer left out where the host counted. */
export function botWorkedMs(request: BotRequest): number {
  if (request.workedMs !== undefined) return request.workedMs
  if (request.startedAt === null) return 0
  return Math.max(0, (request.endedAt ?? request.updatedAt) - request.startedAt)
}

/** What makes runs the same kind of work: the same Routine or webhook entry, in the same place. */
function repeatKey(request: BotRequest): string | null {
  const place = `${request.targetHostId ?? ''}\0${request.projectPath}`
  const { kind, routineId, webhookId } = request.source
  if (kind === 'routine' && routineId) return `routine\0${routineId}\0${place}`
  if (kind === 'webhook' && webhookId) return `webhook\0${webhookId}\0${place}`
  return null
}

/**
 * The last run done before this one of the same kind, for comparing how long it took; null for
 * work that has no runs of its kind, such as what a chat handed out.
 */
export function botLastLikeRun(
  requests: readonly BotRequest[],
  request: BotRequest,
): BotRequest | null {
  const key = repeatKey(request)
  if (key === null) return null
  let last: BotRequest | null = null
  for (const other of requests) {
    if (other.id === request.id || other.status !== 'delivered' || other.supersededBy) continue
    if (other.createdAt >= request.createdAt || repeatKey(other) !== key) continue
    if (!last || other.createdAt > last.createdAt) last = other
  }
  return last
}

/**
 * The work record: every job the Bot took, archived ones too, each task once as its latest
 * attempt, by the day it came in, newest first.
 */
export function botWorkRecord(
  requests: readonly BotRequest[],
  filter: BotRecordFilter,
): BotRecordDay[] {
  const { rows } = groupBotAttempts(requests)
  const words = filter.query.trim().toLowerCase()
  const byDay = new Map<number, BotRequest[]>()
  for (const request of rows) {
    if (filter.source !== 'all' && botRecordSource(request) !== filter.source) continue
    if (filter.result !== 'all' && botRecordResult(request) !== filter.result) continue
    if (words) {
      const text = [
        request.title,
        request.projectName,
        request.source.channelTitle,
        request.source.senderLabel,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      if (!text.includes(words)) continue
    }
    const day = startOfDay(request.createdAt)
    const list = byDay.get(day)
    if (list) list.push(request)
    else byDay.set(day, [request])
  }
  return [...byDay.entries()]
    .sort(([a], [b]) => b - a)
    .map(([day, list]) => ({
      day,
      requests: list.sort((a, b) => b.createdAt - a.createdAt),
      minutes: Math.round(list.reduce((sum, request) => sum + botWorkedMs(request), 0) / 60_000),
    }))
}
