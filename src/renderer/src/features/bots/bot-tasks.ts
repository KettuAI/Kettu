// What a Bot's Tasks view lists, worked out from its stored requests.

import {
  BOT_APPROVAL_EXPIRE_MS,
  BOT_APPROVAL_RELEASE_MS,
  BOT_TERMINAL_STATUSES,
  groupBotAttempts,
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
  lists.queued.sort((a, b) => a.createdAt - b.createdAt)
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
