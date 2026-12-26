// Unified "Today" completed-task model for the Bot profile column (section header, list, and footer).

import { botDeliveryWaits } from '@shared/bot-delivery'
import { groupBotAttempts, type BotHandoffView, type BotRequest, type BotView } from '@shared/bots'

/** Initial number of today's completed tasks shown before folding the rest behind "Show all". */
export const BOT_TODAY_INITIAL_LIMIT = 5

/** Local midnight (00:00:00.000) of the calendar day containing `at` in the user's local timezone. */
export function localStartOfDay(at: number): number {
  const date = new Date(at)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

/** Next local midnight (00:00:00.000 of the following calendar day) in the user's local timezone. */
export function nextLocalMidnight(at: number): number {
  const date = new Date(at)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, 0, 0, 0, 0).getTime()
}

/** One completed item listed under a Bot's "Today" group. */
export type BotTodayItem =
  | { kind: 'request'; key: string; at: number; request: BotRequest }
  | { kind: 'handoff'; key: string; at: number; handoff: BotHandoffView }

/** One item listed under a Bot's "Not done" dock (not-done request or today's failed handoff). */
export type BotNotDoneItem =
  | { kind: 'request'; key: string; at: number; request: BotRequest }
  | { kind: 'handoff'; key: string; at: number; handoff: BotHandoffView }

export interface ResolveBotTodayTasksInput {
  bot: Pick<BotView, 'id' | 'handoffs'>
  requests: readonly BotRequest[]
  now: number
  showAll?: boolean
  initialLimit?: number
}

export interface ResolveBotNotDoneTasksInput {
  bot: Pick<BotView, 'id' | 'handoffs'>
  requests: readonly BotRequest[]
  now: number
}

export interface BotTodaySummary {
  /** Local midnight timestamp for `now` in the user's local timezone. */
  dayStart: number
  /** All completed items for today, newest first. */
  items: BotTodayItem[]
  /** Items rendered in the "Today" list (capped to `initialLimit` unless `showAll` is true). */
  visibleItems: BotTodayItem[]
  /** Authoritative count displayed in the "Today" group header. */
  headerCount: number
  /** Authoritative count displayed in the bottom footer. */
  footerCount: number
  /** Number of items hidden behind "Show all". */
  hiddenCount: number
  /** Whether the "Show all" control is needed. */
  hasMore: boolean
}

/**
 * Whether a BotRequest counts as completed today in the user's local timezone.
 * Archived completed requests stay included so archiving finished work sessions never drops
 * completed tasks from Today, while deliveries still awaiting a user choice stay in Waiting for you.
 */
export function isBotRequestCompletedToday(
  request: Pick<BotRequest, 'status' | 'delivery' | 'endedAt' | 'updatedAt'>,
  dayStart: number,
): boolean {
  if (request.status !== 'delivered') return false
  if (botDeliveryWaits(request.delivery)) return false
  return (request.endedAt ?? request.updatedAt) >= dayStart
}

/**
 * Whether a BotRequest belongs in a Bot's live "Not done" dock in the user's local timezone:
 * unarchived approval timeouts (any day) or unarchived failed/expired requests that ended today.
 */
export function isBotRequestNotDone(
  request: Pick<BotRequest, 'status' | 'archivedAt' | 'delivery' | 'endedAt' | 'updatedAt'>,
  dayStart: number,
): boolean {
  if (request.archivedAt !== null) return false
  if (isBotRequestCompletedToday(request, dayStart)) return false
  if (request.status === 'delivered' && botDeliveryWaits(request.delivery)) return false
  if (request.status === 'approval_timeout') return true
  if (request.status === 'failed' || request.status === 'expired') {
    return (request.endedAt ?? request.updatedAt) >= dayStart
  }
  return false
}

/**
 * Whether an outgoing Bot handoff failed today in the user's local timezone.
 * Incoming handoffs (`toBotId === botId`) are the receiving Bot's own work instead.
 */
export function isBotHandoffFailedToday(
  botId: string,
  handoff: Pick<BotHandoffView, 'toBotId' | 'status' | 'createdAt' | 'endedAt'>,
  dayStart: number,
): boolean {
  if (handoff.toBotId === botId || handoff.status !== 'failed') return false
  return (handoff.endedAt ?? handoff.createdAt) >= dayStart
}

/**
 * Computes all items shown in a Bot's "Not done" dock in the user's local timezone, newest first.
 * Collapses retries via `groupBotAttempts` and combines unarchived not-done requests with outgoing
 * handoffs that failed today without counting them toward Today's completed total.
 */
export function resolveBotNotDoneTasks(input: ResolveBotNotDoneTasksInput): BotNotDoneItem[] {
  const { bot, requests, now } = input
  const dayStart = localStartOfDay(now)
  const { rows } = groupBotAttempts(requests)
  const items: BotNotDoneItem[] = []
  for (const request of rows) {
    if (request.botId !== bot.id) continue
    if (!isBotRequestNotDone(request, dayStart)) continue
    items.push({
      kind: 'request',
      key: request.id,
      at: request.endedAt ?? request.updatedAt,
      request,
    })
  }
  for (const handoff of bot.handoffs ?? []) {
    if (!isBotHandoffFailedToday(bot.id, handoff, dayStart)) continue
    items.push({
      kind: 'handoff',
      key: `handoff:${handoff.id}`,
      at: handoff.endedAt ?? handoff.createdAt,
      handoff,
    })
  }
  items.sort((a, b) => b.at - a.at)
  return items
}

/**
 * Computes the single source of truth for a Bot's "Today" section and footer count in the user's
 * local timezone. Collapses retries via `groupBotAttempts`, includes archived and merged completed
 * tasks, excludes active/failed/cancelled/waiting-delivery work, and caps the initially visible
 * rows while keeping `headerCount === footerCount === items.length`.
 */
export function resolveBotTodayTasks(input: ResolveBotTodayTasksInput): BotTodaySummary {
  const { bot, requests, now, showAll = false, initialLimit = BOT_TODAY_INITIAL_LIMIT } = input
  const dayStart = localStartOfDay(now)
  const { rows } = groupBotAttempts(requests)
  const items: BotTodayItem[] = []
  for (const request of rows) {
    if (request.botId !== bot.id) continue
    if (!isBotRequestCompletedToday(request, dayStart)) continue
    items.push({
      kind: 'request',
      key: request.id,
      at: request.endedAt ?? request.updatedAt,
      request,
    })
  }
  for (const handoff of bot.handoffs ?? []) {
    if (handoff.toBotId === bot.id || handoff.status !== 'completed') continue
    const at = handoff.endedAt ?? handoff.createdAt
    if (at < dayStart) continue
    items.push({ kind: 'handoff', key: `handoff:${handoff.id}`, at, handoff })
  }
  items.sort((a, b) => b.at - a.at)

  const limit = Math.max(1, initialLimit)
  const totalCount = items.length
  const visibleItems = showAll || totalCount <= limit ? items : items.slice(0, limit)
  const hiddenCount = totalCount - visibleItems.length
  return {
    dayStart,
    items,
    visibleItems,
    headerCount: totalCount,
    footerCount: totalCount,
    hiddenCount,
    hasMore: hiddenCount > 0,
  }
}
