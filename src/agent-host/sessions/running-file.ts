// The sessions at work, written down at every change, so the next start knows what the end of the
// app cut off and which messages their agents had not got.

import path from 'node:path'
import type { QueuedPrompt } from '@shared/thread'
import {
  JsonFile,
  isSessionOrigin,
  parseSessionsFile,
  queuedItemsOf,
  type LogFn,
  type Migration,
  type SessionRecord,
} from '../storage'

/** One live session actively executing or waiting on background work when snapshotted. */
export interface RunningSessionSnapshot {
  sessionId: string
  /** Epoch ms when the turn started, or when it was last recorded active. */
  startedAt: number
  /** True when the turn was awaiting user approval or input. */
  waitingForUser: boolean
  /** True when the session was waiting on background tasks, timers, or subagents. */
  waitingBackground?: boolean
  /** True when a loop, cron job or timer was set to wake the session again. */
  scheduled?: boolean
  /** True when the active turn started from a report or already handed reporting work out. */
  quietWhileWaiting?: boolean
  /** Session origin when recorded (`user`, `task`, `routine`, `bot_main`, `bot_work`, `subagent`). */
  origin?: SessionRecord['origin']
  /** Parent session id for child sessions or native subagents when present. */
  parentId?: string
  /** The running turn's message, until its agent has it. */
  message?: HeldMessage
  /** The queued items the turn took, which the index may still list. */
  took?: string[]
  /** The messages the agent took into the turn and had not read. */
  unread?: HeldItem[]
  /** The shared app's message the turn is for, by the ID its channel gave it. */
  channelMessage?: string
  /** A session not in the index yet, whose agent has not started. */
  starting?: SessionRecord
}

export interface HeldItem {
  item: QueuedPrompt
  /** Its entry in the thread. */
  entryId: string
}

export interface HeldMessage extends HeldItem {
  /** Set right before it goes to the agent: from then on nothing tells whether it got there. */
  giving?: true
  /** A Bot's message in a session of the user's, which only runs held to the Bot's level. */
  botTurn?: true
  /** What waited between sessions and goes as this one message, each as it was; up to 0.1.102 none. */
  batch?: HeldItem[]
}

/**
 * Persisted live snapshot of all actively running sessions (including workflow steps, routines,
 * Bot sessions, and child/subagent sessions) so a subsequent launch can reconcile turns
 * interrupted by a graceful quit/restart, update relaunch, or unexpected crash.
 */
export interface RunningSessionsFile {
  version: 1
  updatedAt: number
  /** True only when written during `SessionManager.shutdown()`, distinguishing restart from crash. */
  gracefulShutdown: boolean
  sessions: RunningSessionSnapshot[]
}

const RUNNING_SESSIONS_VERSION = 1
const RUNNING_SESSIONS_MIGRATIONS: Record<number, Migration> = {}
const RUNNING_SESSIONS_MAX = 200

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const isString = (value: unknown): value is string => typeof value === 'string'
const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

function heldItemsOf(value: unknown): HeldItem[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((held: unknown) => {
    if (!isRecord(held) || !isString(held.entryId)) return []
    const { entryId } = held
    return queuedItemsOf([held.item]).map((item) => ({ item, entryId }))
  })
}

function batchOf(value: unknown): { batch?: HeldItem[] } {
  const batch = heldItemsOf(value)
  return batch.length > 0 ? { batch } : {}
}

function heldOf(
  value: Record<string, unknown>,
): Pick<RunningSessionSnapshot, 'message' | 'took' | 'unread' | 'channelMessage' | 'starting'> {
  const { message, took, channelMessage, starting } = value
  const unread = heldItemsOf(value.unread)
  const [item] = isRecord(message) ? queuedItemsOf([message.item]) : []
  const parsed = isRecord(starting) ? parseSessionsFile({ sessions: [starting] }) : null
  const record = parsed && typeof parsed !== 'string' ? parsed.sessions[0] : undefined
  return {
    ...(item && isRecord(message) && isString(message.entryId)
      ? {
          message: {
            item,
            entryId: message.entryId,
            ...(message.giving === true ? { giving: true as const } : {}),
            ...(message.botTurn === true ? { botTurn: true as const } : {}),
            ...batchOf(message.batch),
          },
        }
      : {}),
    ...(Array.isArray(took) ? { took: took.filter(isString) } : {}),
    ...(unread.length > 0 ? { unread } : {}),
    ...(isString(channelMessage) ? { channelMessage } : {}),
    ...(record && record.id === value.sessionId ? { starting: record } : {}),
  }
}

export function parseRunningSessionsFile(
  data: Record<string, unknown>,
): RunningSessionsFile | string {
  if (!Array.isArray(data.sessions)) return 'sessions is not a list'
  const updatedAt = isTime(data.updatedAt) ? data.updatedAt : 0
  const gracefulShutdown = data.gracefulShutdown === true
  const byId = new Map<string, RunningSessionSnapshot>()
  for (const item of data.sessions) {
    if (
      !isRecord(item) ||
      !isString(item.sessionId) ||
      item.sessionId === '' ||
      item.sessionId.length > 256 ||
      typeof item.waitingForUser !== 'boolean'
    ) {
      continue
    }
    const startedAt = isTime(item.startedAt) ? item.startedAt : updatedAt
    const waitingBackground = item.waitingBackground === true ? true : undefined
    const origin = isSessionOrigin(item.origin) ? item.origin : undefined
    const parentId =
      isString(item.parentId) && item.parentId !== '' && item.parentId.length <= 256
        ? item.parentId
        : undefined
    const existing = byId.get(item.sessionId)
    if (existing) {
      if (item.waitingForUser) existing.waitingForUser = true
      if (waitingBackground) existing.waitingBackground = true
      if (item.scheduled === true) existing.scheduled = true
      if (item.quietWhileWaiting === true) existing.quietWhileWaiting = true
      if (startedAt > existing.startedAt) existing.startedAt = startedAt
      if (origin && !existing.origin) existing.origin = origin
      if (parentId && !existing.parentId) existing.parentId = parentId
    } else if (byId.size < RUNNING_SESSIONS_MAX) {
      byId.set(item.sessionId, {
        sessionId: item.sessionId,
        startedAt,
        waitingForUser: item.waitingForUser,
        ...(waitingBackground ? { waitingBackground: true } : {}),
        ...(item.scheduled === true ? { scheduled: true } : {}),
        ...(item.quietWhileWaiting === true ? { quietWhileWaiting: true } : {}),
        ...(origin ? { origin } : {}),
        ...(parentId ? { parentId } : {}),
        ...heldOf(item),
      })
    }
  }
  return {
    version: 1,
    updatedAt,
    gracefulShutdown,
    sessions: [...byId.values()],
  }
}

export function runningSessionsFile(
  userDataPath: string,
  log: LogFn,
): JsonFile<RunningSessionsFile> {
  return new JsonFile<RunningSessionsFile>({
    file: path.join(userDataPath, 'state', 'running-sessions.json'),
    version: RUNNING_SESSIONS_VERSION,
    migrations: RUNNING_SESSIONS_MIGRATIONS,
    parse: parseRunningSessionsFile,
    empty: () => ({ version: 1, updatedAt: 0, gracefulShutdown: false, sessions: [] }),
    log,
    // Written immediately on active turn transitions so a hard crash retains the latest snapshot.
    debounceMs: 0,
  })
}
