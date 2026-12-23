// What a Routine keeps of the turn that makes, changes or runs it, so its runs go no further.

import { grantLevelOfModeRank } from '@shared/bot-grants'
import type { BotGrantLevel } from '@shared/bots'
import { isExternalStarter } from '@shared/external-mcp'
import type { ModeRank } from '@shared/permission-modes'
import { pluginOfCaller, pluginOfStarter } from '@shared/plugin-caller'
import { isHeldBack, joinedHold, MARK_ONLY } from '@shared/routine-hold'
import type { RoutineHold } from '@shared/routines'
import { askedHold } from '../plugin-runtime/asked'
import type { SessionRecord } from '../storage'
import type { TurnOrigin } from '../turn-origin'
import { levelLeft } from './outside-turns'

/** What it reads of the session. */
export interface HoldSource {
  /** It came through a channel, itself or through the sessions that started it. */
  came: boolean
  origin: TurnOrigin
  turnLevel: BotGrantLevel | 'own' | null
  record: SessionRecord
  /** How far the session's own mode goes; null when nothing tells. */
  rank(): ModeRank | null
}

export function routineHoldOfTurn(source: HoldSource): RoutineHold | null {
  const { came, origin, turnLevel, record } = source
  if (!came) return null
  // What the owner writes in Kettu is theirs, whatever else the session holds.
  if (origin === 'owner') return { outside: false, level: 'full' }
  const level = turnLevel === 'own' ? null : turnLevel
  if (origin === 'outside') return { outside: true, level: level ?? levelLeft(record) ?? 'read' }
  const rank = source.rank()
  return { outside: false, level: level ?? (rank === null ? 'read' : grantLevelOfModeRank(rank)) }
}

type HoldOf = (sessionId: string) => RoutineHold | null

/**
 * The same for a plugin or another program, which has no session to read; null for a session. What
 * they make is marked as not the owner's own. How far it goes was settled where the user let them
 * use the tools, and for a plugin also by the sessions it works for right now.
 */
export function holdWithoutSession(callerId: string, holdOf: HoldOf): RoutineHold | null {
  if (pluginOfCaller(callerId) !== null) return joinedHold(MARK_ONLY, askedHold(holdOf))
  return isExternalStarter(callerId) ? MARK_ONLY : null
}

/** What holds a plugin back in the call it makes now; null for nothing, and for anyone else. */
export function pluginHold(id: string, holdOf: HoldOf): RoutineHold | null {
  if (pluginOfCaller(id) === null && pluginOfStarter(id) === null) return null
  const hold = askedHold(holdOf)
  return hold && isHeldBack(hold) ? hold : null
}
