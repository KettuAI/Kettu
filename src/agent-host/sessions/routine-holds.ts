// What a Routine keeps of the turn that makes, changes or runs it, so its runs go no further.

import { grantLevelOfModeRank } from '@shared/bot-grants'
import type { BotGrantLevel } from '@shared/bots'
import type { ModeRank } from '@shared/permission-modes'
import type { RoutineHold } from '@shared/routines'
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
