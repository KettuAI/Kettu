// What a session of an external Bot does otherwise than one of an agent: what goes out of it is the
// user's, and what is asked in it is told to its Bot, as for a Bot's work.

import { isExternalAgent } from '@shared/agents'
import type { ThreadState } from '@shared/thread'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { SessionRecord } from '../storage'
import type { Live, Turn } from './live'

/** Whether the turn would send an account words of Kettu's, such as those to go on after a stop. */
export function sendsKettuWords(live: Live, turn: Turn): boolean {
  if (!isExternalAgent(live.record.agentId)) return false
  const opening = turn.entryId ? live.thread.byId[turn.entryId] : undefined
  return opening?.kind === 'user' && opening.kettu === true
}

/** Keeps the conversation with its account: another agent would read it and run on this computer. */
export function assertKeepsAgent(record: Pick<SessionRecord, 'agentId'>): void {
  if (!isExternalAgent(record.agentId)) return
  throw new HostError('restricted', t('session.external.keepsAgent'))
}

/** Whether the Bot of the session hears of what the session asks the user. */
export function tellsBotOfAsks(record: Pick<SessionRecord, 'origin' | 'agentId'>): boolean {
  return record.origin === 'bot_work' || isExternalAgent(record.agentId)
}

/** The thread of an open session as it stands; null for one that is closed. */
export function openThread(
  live: Live | undefined,
  flush: (live: Live) => void,
): ThreadState | null {
  if (!live) return null
  flush(live)
  return live.thread
}
