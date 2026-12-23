// Work someone outside asked for that may only read starts only with an agent Kettu can hold to it.

import { isHeldToRead, READ_HELD_AGENT_NAMES, readHoldOf } from '@shared/bot-read-agents'
import type { BotGrantLevel, BotSessionRef } from '@shared/bots'
import type { AgentId, FromSession } from '@shared/thread'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { RoutineSessionStart } from '../routines/hooks'
import type { Live } from './live'

/** Turns the work down; the text is for the owner, and `reason` tells what others may hear. */
export function readNotHeld(agentName: string): HostError {
  return new HostError(
    'restricted',
    t('session.readNotHeld', { agent: agentName, agents: READ_HELD_AGENT_NAMES }),
    { reason: 'no_mode' },
  )
}

/** Whether someone outside set a new work session off, also one another computer asks for. */
export function isOutsideWork(bot: BotSessionRef | undefined, from?: FromSession): boolean {
  const kind = bot?.sourceKind
  return from?.outside === true || kind === 'channel' || kind === 'webhook'
}

/** Names an agent as the owner knows it. */
interface AgentNames {
  name(agentId: AgentId): string
}

/** Fails when work from outside may only read and its agent cannot be held to that. */
export function assertReadHold(
  work: { agentId: AgentId; bot?: BotSessionRef; from?: FromSession },
  level: BotGrantLevel,
  agents: AgentNames,
): void {
  if (level !== 'read' || !isOutsideWork(work.bot, work.from)) return
  if (readHoldOf(work.agentId) === 'none') throw readNotHeld(agents.name(work.agentId))
}

function runNotHeld(agentName: string): HostError {
  return new HostError(
    'restricted',
    t('session.runNotHeld', { agent: agentName, agents: READ_HELD_AGENT_NAMES }),
    { reason: 'no_mode' },
  )
}

/** The same for a Routine's run that answers someone outside. */
export function assertRunHold(
  { agentId, routine }: Pick<RoutineSessionStart, 'agentId' | 'routine'>,
  agents: AgentNames,
): void {
  if (routine.outside === 'read' && readHoldOf(agentId) === 'none') {
    throw runNotHeld(agents.name(agentId))
  }
}

/** The same once the agent runs: the mode it was put in must be the one it reports. */
export function assertHeldToRead(live: Live, agents: AgentNames): void {
  const { record, first } = live
  if (record.routine?.outside === 'read') {
    if (isHeldToRead(record.agentId, live.thread.session.config)) return
    throw runNotHeld(agents.name(record.agentId))
  }
  if (record.origin !== 'bot_work' || record.botWorkPermission?.level !== 'read') return
  if (!isOutsideWork(record.bot, first?.from)) return
  if (!isHeldToRead(record.agentId, live.thread.session.config)) {
    throw readNotHeld(agents.name(record.agentId))
  }
}
