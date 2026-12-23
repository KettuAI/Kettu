// Why a question ended without the user's answer, for its card and for the agent.

import type { QuestionEnd, QueuedPrompt, ToolEntry } from '@shared/thread'
import type { PermissionAnswer } from '../connection'
import type { Live } from './live'

/** Whether Kettu or another session wrote the message, which never ends or answers a question. */
export function isAutomatic(item: Pick<QueuedPrompt, 'kettu' | 'from'>): boolean {
  return Boolean(item.kettu || item.from)
}

/** Whether the turn waits for the user to answer a question of the agent's. */
export function hasOpenQuestion(live: Live): boolean {
  return [...live.permissions.values()].some((asked) => asked.questions && !asked.nonBlocking)
}

/**
 * Why every open question of a session ends now. A process that exits, a session that closes and
 * an app that quits interrupt it; otherwise the turn was stopped, by a message sent now or by hand.
 */
export function endOfAll(
  live: Live,
  result: 'cancelled' | 'withdrawn',
  hostStopped: boolean,
): QuestionEnd {
  if (hostStopped || live.closing || live.removing || result === 'withdrawn') return 'interrupted'
  return live.sendNext || live.sendNextInterSession ? 'replaced' : 'cancelled'
}

/** Why a turn's end took its questions; null when the agent went on without the answer. */
export function endOfTurn(
  live: Live,
  stopReason: string | null,
  hostStopped: boolean,
): QuestionEnd | null {
  if (stopReason === null) return 'interrupted'
  return stopReason === 'cancelled' ? endOfAll(live, 'cancelled', hostStopped) : null
}

/** Why the agent took one request back; null when it no longer needed the answer. */
export function endOfAborted(live: Live, hostStopped: boolean): QuestionEnd | null {
  if (hostStopped || live.closing || live.removing || !live.connection) return 'interrupted'
  return live.turn?.cancelRequested ? endOfAll(live, 'cancelled', hostStopped) : null
}

/** The change that says why on the question's entry; none for a request that asks no question. */
export function questionEndChange(
  entry: unknown,
  asksQuestions: boolean,
  end: QuestionEnd | null,
): Pick<ToolEntry, 'questionEnd'> {
  const question = (entry as Partial<ToolEntry> | undefined)?.question
  return end && (asksQuestions || question !== undefined) ? { questionEnd: end } : {}
}

/** What the agent reads in place of an answer when the user wrote a message instead. */
export const REPLACED_ANSWER: PermissionAnswer = {
  unsupported:
    'The question was not answered: the user sent a new message instead. Do not take that message or anything else as the answer to this question.',
}
