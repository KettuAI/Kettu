// A Routine that runs in one of the user's own sessions instead of a new session each time: each
// run's prompt goes into that session, where the conversation already is.

import { isBotGrantLevel } from './bot-grant-schema'
import type { SessionSummary } from './agent-host'
import type { BotGrantLevel } from './bots'
import { hostIsSince } from './project-menu'

/** First host version that runs a Routine in an existing session. */
export const ROUTINE_TARGET_SINCE = '0.2.2'

export function hostRunsRoutinesInSessions(version: string | null | undefined): boolean {
  return hostIsSince(version, ROUTINE_TARGET_SINCE)
}

/**
 * What a run does while its session works on another turn: wait for that turn to end, or join it
 * when the agent can take a message between its steps (and waits for the turn to end otherwise).
 */
export const ROUTINE_SEND_MODES = ['queue', 'steer'] as const
export type RoutineSendMode = (typeof ROUTINE_SEND_MODES)[number]

export function isRoutineSendMode(value: unknown): value is RoutineSendMode {
  return typeof value === 'string' && (ROUTINE_SEND_MODES as readonly string[]).includes(value)
}

/** Why a Routine's session can take no more runs, which turned the Routine off. */
export const ROUTINE_TARGET_LOSSES = ['deleted', 'archived', 'refused'] as const
export type RoutineTargetLoss = (typeof ROUTINE_TARGET_LOSSES)[number]

export interface RoutineTargetLost {
  at: number
  reason: RoutineTargetLoss
}

export function routineTargetLostOf(value: unknown): RoutineTargetLost | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (typeof raw.at !== 'number' || !Number.isFinite(raw.at) || raw.at < 0) return null
  if (!(ROUTINE_TARGET_LOSSES as readonly unknown[]).includes(raw.reason)) return null
  return { at: raw.at, reason: raw.reason as RoutineTargetLoss }
}

/** The longest session ID a Routine names. */
export const ROUTINE_TARGET_ID_CHARS = 200

/** The Routine a message in a session came from: drawn as the Routine's, never as the user's. */
export interface FromRoutine {
  id: string
  name: string
  runId: string
  /** How far the turn it starts may go, which the session's own mode is lowered to when wider. */
  level: BotGrantLevel
  /** Whether the turn may reach the web, where Kettu answers its permission requests. */
  web: boolean
}

/** The mark a Routine's message carries where a session's ID would be; it names no session. */
export function routineSenderMark(routineId: string): string {
  return `routine:${routineId}`
}

/** A Routine origin without its level could run wider than the Routine may: it is refused. */
export function parseFromRoutine(value: unknown): FromRoutine | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (typeof raw.id !== 'string' || raw.id === '' || raw.id.length > 64) return undefined
  if (typeof raw.runId !== 'string' || raw.runId === '' || raw.runId.length > 64) return undefined
  if (typeof raw.name !== 'string' || !isBotGrantLevel(raw.level)) return undefined
  const web = raw.web === true
  return { id: raw.id, name: raw.name, runId: raw.runId, level: raw.level, web }
}

/** A session as the Routine page shows the one a Routine runs in. */
export interface RoutineTargetView {
  title: string
  /** Gone from the session list; the Routine's `targetLost` tells why. */
  missing: boolean
  /** The Bot whose private chat it is, when it is one. */
  botId?: string
}

/**
 * Whether a session takes a Routine's runs, as the host decides it too: the user's own sessions
 * and a Bot's private chat with its owner, never a run's, a step's or a helper's.
 */
export function takesRoutineRuns(
  session: Pick<SessionSummary, 'archivedAt' | 'prepared' | 'empty' | 'origin' | 'bot'>,
): boolean {
  if (session.archivedAt !== null || session.prepared || session.empty) return false
  return ownsRoutineRuns(session.origin, session.bot)
}

/** Whether a session of this origin and Bot is one a Routine's runs may go into. */
export function ownsRoutineRuns(
  origin: SessionSummary['origin'],
  bot: { role?: string; sourceKind?: string } | null | undefined,
): boolean {
  if (origin === 'user') return !bot
  return (
    origin === 'bot_main' &&
    bot?.role === 'main' &&
    (bot.sourceKind === undefined || bot.sourceKind === 'main')
  )
}

/** What a stored routine keeps of its session: the id, its Bot, the send mode and its loss; any
 * that does not read is left out. */
export function storedRoutineTarget(value: Record<string, unknown>): {
  targetSessionId?: string
  targetBotId?: string
  sendMode?: 'steer'
  targetLost?: RoutineTargetLost
} {
  const id = value.targetSessionId
  if (typeof id !== 'string' || id === '' || id.length > ROUTINE_TARGET_ID_CHARS) return {}
  const lost = routineTargetLostOf(value.targetLost)
  const botId = value.targetBotId
  return {
    targetSessionId: id,
    ...(typeof botId === 'string' && botId !== '' && botId.length <= ROUTINE_TARGET_ID_CHARS
      ? { targetBotId: botId }
      : {}),
    ...(value.sendMode === 'steer' ? { sendMode: 'steer' as const } : {}),
    ...(lost ? { targetLost: lost } : {}),
  }
}

/** The session a routine card's runs go into, when it is bound to one. */
export interface RoutineCardTarget {
  /** The bound session's title ('' when untitled). */
  targetTitle?: string
  sendMode?: RoutineSendMode
}

export function isRoutineCardTarget(value: { targetTitle?: unknown; sendMode?: unknown }): boolean {
  const { targetTitle, sendMode } = value
  return (
    (targetTitle === undefined || typeof targetTitle === 'string') &&
    (sendMode === undefined || isRoutineSendMode(sendMode))
  )
}
