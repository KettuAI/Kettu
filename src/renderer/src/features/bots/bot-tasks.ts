// What a Bot's Tasks view lists, worked out from its stored requests.

import type { TFunction } from 'i18next'
import {
  botDeliveryMerged,
  botDeliveryPr,
  botDeliveryStuck,
  botDeliveryWaits,
  type BotDelivery,
  type BotDeliveryStuck,
} from '@shared/bot-delivery'
import { BOT_REQUEST_ARCHIVE_BATCH_LIMIT } from '@shared/bot-paging'
import {
  isBotRequestCompletedToday,
  isBotRequestNotDone,
  localStartOfDay,
  type BotNotDoneItem,
} from '@shared/bot-today-tasks'
import {
  matchesBotWorkRecordQuery,
  resolveBotRequestSource as resolveSharedBotRequestSource,
  type BotRequestSourceLookup,
  type BotRequestSourceTranslator,
  type ResolvedBotRequestSource,
} from '@shared/bot-work-source'
import {
  BOT_APPROVAL_EXPIRE_MS,
  BOT_APPROVAL_RELEASE_MS,
  BOT_TERMINAL_STATUSES,
  compareBotQueue,
  groupBotAttempts,
  isBotRequestWaitingLimit,
  type BotChat,
  type BotRequest,
} from '@shared/bots'
import { PortRequestError } from '@shared/port-rpc'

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

/** 判断是否为跑一半中断后等待恢复的请求（处于 waiting_user 但并非在等审批卡片）。 */
export function isInterruptedWaitingRequest(request: BotRequest): boolean {
  return (
    request.status === 'waiting_user' &&
    !request.escalatedEntryId &&
    !request.waitingTitle &&
    request.waitingUserSince === undefined &&
    request.askedAt === undefined
  )
}

/** 判断任务是否持有尚未交付或尚未清理的临时工作树。 */
export function hasUndeliveredWorktree(request: BotRequest): boolean {
  if (!request.worktree || !request.sessionId) return false
  if (!request.delivery) return true
  return !botDeliveryMerged(request.delivery) && request.delivery.cleanedAt === undefined
}

/** 判断清理该任务前是否应展示底栏防误删确认条（存在未交付工作树、或任务尚未结束/审批超时）。 */
export function needsCleanupConfirm(request: BotRequest): boolean {
  if (request.status === 'delivered' && !botDeliveryWaits(request.delivery)) return false
  return (
    hasUndeliveredWorktree(request) ||
    !BOT_TERMINAL_STATUSES.has(request.status) ||
    request.status === 'approval_timeout' ||
    (request.status === 'delivered' && botDeliveryWaits(request.delivery))
  )
}

const SESSION_LOST_RE =
  /work session no longer exists|work session closed before finishing|before its work session started|session not found/i

/** 判断该任务是否为底层工作会话已丢失或建会话前中断导致的失效。 */
export function isMissingSessionFailure(request: BotRequest): boolean {
  if (request.status !== 'failed') return false
  if (request.sessionId === null) return true
  const err = (request.error ?? '').trim()
  return SESSION_LOST_RE.test(err)
}

/** 判断该任务是否具有可直接跳转的底层工作会话。 */
export function hasUsableBotSession(request: BotRequest): boolean {
  return Boolean(request.sessionId) && !isMissingSessionFailure(request)
}

/** 判断事件目标是否位于行内交互控件（按钮、链接或菜单项）之中，避免冒泡触发整行点击。 */
export function isInteractiveRowTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('button, a, [role="menuitem"]'))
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
 * Whether a request can be dismissed from the live Tasks panel without affecting running work,
 * delivered tasks listed under Today, or delivered changes waiting on the user's decision.
 */
export function canArchiveBotRequest(request: BotRequest): boolean {
  if (request.archivedAt !== null) return false
  if (request.status === 'delivered') return false
  return ended(request)
}

export async function forEachBotArchiveBatch(
  ids: readonly string[],
  run: (batch: readonly string[]) => Promise<void>,
): Promise<void> {
  let failure: { error: unknown } | undefined
  const limit = BOT_REQUEST_ARCHIVE_BATCH_LIMIT
  for (let offset = 0; offset < ids.length; offset += limit) {
    try {
      await run(ids.slice(offset, offset + limit))
    } catch (error) {
      failure ??= { error }
    }
  }
  if (failure) throw failure.error
}

export async function archiveBotTaskBatches(
  ids: readonly string[],
  archive: (batch: readonly string[]) => Promise<BotRequest[]>,
): Promise<{ archivedIds: string[]; failure?: { error: unknown } }> {
  const archivedIds: string[] = []
  try {
    await forEachBotArchiveBatch(ids, async (batch) => {
      try {
        const archived = await archive(batch)
        archivedIds.push(...archived.map((request) => request.id))
      } catch (error) {
        if (error instanceof PortRequestError) {
          const data = error.data as { archivedRequestIds?: string[] } | undefined
          const changed = new Set(data?.archivedRequestIds)
          archivedIds.push(...batch.filter((id) => changed.has(id)))
        }
        throw error
      }
    })
    return { archivedIds }
  } catch (error) {
    return { archivedIds, failure: { error } }
  }
}

/** Coarse failure reason bucket used to summarize not-done jobs in the bottom dock bar. */
export type BotNotDoneCategory =
  'usageLimit' | 'worktree' | 'auth' | 'api' | 'timeout' | 'sessionLost' | 'expired' | 'failed'

const USAGE_LIMIT_RE =
  /usage limit|rate limit|quota|too many requests|\b429\b|billing|credit balance|limit has been reached|hit your .*limit/i
const WORKTREE_RE =
  /git worktree|worktree|branch .* already|already checked out|preparing worktree/i
const AUTH_RE =
  /unauthorized|invalid api key|authentication|not logged in|sign in|login required|\b401\b|\b403\b|permission denied/i
const API_RE =
  /badrequesterror|openaiexception|anthropicerror|apierror|econnrefused|etimedout|enotfound|network error|fetch failed|status code 5\d\d|\b50[0234]\b|bad request|invalid_request_error/i
const TIMEOUT_RE = /timed?\s*out|timeout|deadline exceeded/i

/** Classifies a not-done request into a short failure reason bucket for dock summaries. */
export function botNotDoneCategory(request: BotRequest): BotNotDoneCategory {
  if (request.status === 'approval_timeout') return 'timeout'
  if (request.status === 'expired') return 'expired'
  const text = (request.error ?? '').trim()
  if (text) {
    if (USAGE_LIMIT_RE.test(text)) return 'usageLimit'
    if (WORKTREE_RE.test(text)) return 'worktree'
    if (AUTH_RE.test(text)) return 'auth'
    if (API_RE.test(text)) return 'api'
    if (TIMEOUT_RE.test(text)) return 'timeout'
    if (SESSION_LOST_RE.test(text)) return 'sessionLost'
  }
  return 'failed'
}

/** Counts not-done requests per category, ordered by count descending (top buckets first). */
export function botNotDoneBuckets(
  requests: readonly BotRequest[],
  maxBuckets = 3,
): { category: BotNotDoneCategory; count: number }[] {
  const counts = new Map<BotNotDoneCategory, number>()
  for (const request of requests) {
    const category = botNotDoneCategory(request)
    counts.set(category, (counts.get(category) ?? 0) + 1)
  }
  return [...counts.entries()]
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, maxBuckets)
}

/** Counts mixed not-done items (requests and failed handoffs) per category, top buckets first. */
export function botNotDoneItemBuckets(
  items: readonly BotNotDoneItem[],
  maxBuckets = 3,
): { category: BotNotDoneCategory; count: number }[] {
  const counts = new Map<BotNotDoneCategory, number>()
  for (const item of items) {
    const category: BotNotDoneCategory =
      item.kind === 'request' ? botNotDoneCategory(item.request) : 'failed'
    counts.set(category, (counts.get(category) ?? 0) + 1)
  }
  return [...counts.entries()]
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, maxBuckets)
}

export function dockLeadStatus(items: readonly BotNotDoneItem[]): BotRequest['status'] {
  if (items.some((item) => item.kind === 'handoff' || item.request.status === 'failed')) {
    return 'failed'
  }
  if (items.some((item) => item.kind === 'request' && item.request.status === 'approval_timeout')) {
    return 'approval_timeout'
  }
  const first = items[0]
  return first?.kind === 'request' ? first.request.status : 'failed'
}

export function notDoneMetaLine(request: BotRequest, t: TFunction<'bots'>): string {
  if (request.status === 'approval_timeout') {
    return `${t('tasks.timeout')} · ${t('tasks.timeoutNote')}`
  }
  const err = botErrorOneLine(request.error)
  if (request.status === 'expired') {
    return [t('tasks.expired'), err].filter(Boolean).join(' · ')
  }
  if (request.status === 'cancelled') {
    return [t('tasks.cancelled'), err].filter(Boolean).join(' · ')
  }
  return [
    err ?? t('tasks.failed'),
    request.attempt && request.attempt > 1
      ? t('tasks.retried', { count: request.attempt - 1 })
      : null,
  ]
    .filter(Boolean)
    .join(' · ')
}

export function formatNotDoneSummary(
  items: readonly BotNotDoneItem[],
  t: TFunction<'bots'>,
): string | null {
  const buckets = botNotDoneItemBuckets(items, 3)
  if (buckets.length === 0) return null
  if (buckets.length === 1 && buckets[0]!.category === 'failed') {
    const sample = items
      .map((item) => (item.kind === 'request' ? botErrorOneLine(item.request.error) : null))
      .find(Boolean)
    return sample ?? null
  }
  return buckets
    .map((bucket) =>
      t('tasks.reasonBucket', {
        label: t(`tasks.reasons.${bucket.category}`),
        count: bucket.count,
      }),
    )
    .join(' · ')
}

/** Collapses a raw error string into a single compact line suitable for list rows. */
export function botErrorOneLine(error: string | null | undefined): string | null {
  if (!error) return null
  const flat = error.replace(/\s+/g, ' ').trim()
  return flat.length > 0 ? flat : null
}

/**
 * Sorts a Bot's requests into the Tasks view's groups. Only each task's latest attempt counts;
 * archived requests stay out of active and not-done groups while completed tasks of today stay in
 * `today`.
 */
export function botTaskLists(requests: readonly BotRequest[], now: number): BotTaskLists {
  const { rows } = groupBotAttempts(requests)
  const today = localStartOfDay(now)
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
    if (isBotRequestCompletedToday(request, today)) {
      lists.today.push(request)
      continue
    }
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
      case 'paused':
        lists.queued.push(request)
        break
      case 'waiting_host':
        lists.host.push(request)
        break
      case 'approval_timeout':
      case 'failed':
      case 'expired':
        if (isBotRequestNotDone(request, today)) lists.notDone.push(request)
        break
      case 'delivered':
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
  if (delivery.passedAt !== undefined) return null
  if (delivery.triaging === true) return { kind: 'delivering', pr }
  if (botDeliveryWaits(delivery)) return { kind: 'choose', stuck: botDeliveryStuck(delivery) }
  const steps = delivery.steps.filter((step) => step.kind !== 'cleanup')
  if (steps.length === 0) return null
  // A rule that stops before merging leaves the merge to the user.
  if (!steps.some((step) => step.kind === 'merge') && !steps.some((s) => s.state === 'running')) {
    return { kind: 'waitsMerge', pr }
  }
  return { kind: 'delivering', pr }
}

const FULL_COMMIT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i

/** What a delivery merges into, as labels name it: a full commit id in its short form. */
export function deliveryBaseName(base: string): string {
  return FULL_COMMIT_ID.test(base) ? base.slice(0, 7) : base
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

export type { BotRequestSourceLookup, ResolvedBotRequestSource }

export interface BotWorkRecordSearchOptions extends BotRequestSourceLookup {
  t?: TFunction<'bots'>
}

function sourceTranslator(
  t: TFunction<'bots'> | undefined,
): BotRequestSourceTranslator | undefined {
  if (!t) return undefined
  return (key, params) => t(key, params)
}

/**
 * Resolves a request's historical origin name, display label, and searchable terms in one place so
 * the work record list, task detail "From" row, and work record search stay strictly consistent.
 */
export function resolveBotRequestSource(
  request: Pick<BotRequest, 'source'>,
  lookup?: BotRequestSourceLookup,
  options?: { t?: TFunction<'bots'>; variant?: 'record' | 'detail' },
): ResolvedBotRequestSource {
  return resolveSharedBotRequestSource(request, lookup, {
    translate: sourceTranslator(options?.t),
    variant: options?.variant,
  })
}

/**
 * The work record: every job the Bot took, archived ones too, each task once as its latest
 * attempt, by the day it came in, newest first.
 */
export function botWorkRecord(
  requests: readonly BotRequest[],
  filter: BotRecordFilter,
  options?: BotWorkRecordSearchOptions,
): BotRecordDay[] {
  const { rows } = groupBotAttempts(requests)
  const translate = sourceTranslator(options?.t)
  const byDay = new Map<number, BotRequest[]>()
  for (const request of rows) {
    if (filter.source !== 'all' && botRecordSource(request) !== filter.source) continue
    if (filter.result !== 'all' && botRecordResult(request) !== filter.result) continue
    if (!matchesBotWorkRecordQuery(request, filter.query, options, { translate })) continue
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

/** Part state shown for a non-attention Bot task row. */
export function botTaskRowPartState(
  request: Pick<BotRequest, 'status' | 'continuesAt'>,
  done: boolean,
): 'running' | 'queued' | 'done' | 'ended' {
  if (isBotRequestWaitingLimit(request) || request.status === 'queued') return 'queued'
  if (request.status === 'running' || request.status === 'received') return 'running'
  return done ? 'done' : 'ended'
}

/** Primary timestamp shown beside a Bot task's detail state pill. */
export function botTaskDetailTimestamp(request: BotRequest): number {
  const { status } = request
  if (status === 'delivered' || BOT_TERMINAL_STATUSES.has(status)) {
    return request.endedAt ?? request.updatedAt
  }
  if (isBotRequestWaitingLimit(request)) return request.continuesAt!
  if (status === 'approval_timeout') return request.releasedAt ?? request.updatedAt
  if (status === 'running' || status === 'received') return request.startedAt ?? request.createdAt
  return request.updatedAt
}
