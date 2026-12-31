// Keeps from a stopped session's agent what it did not get yet.

import { HostError } from '../errors'
import { t } from '../i18n'
import type { Live, Turn } from './live'

/** What it needs of the session manager. */
interface UnsentHost {
  readonly live: ReadonlyMap<string, Live>
  /** Empties a session's queue; returns how many messages were in it. */
  clearQueue(sessionId: string): number
  /** Takes the answers to cards from the queue of a session that is not live. */
  dropStoredAnswers(sessionId: string): Promise<number>
  /** Stops a session's turn; false when there was none. */
  stopTurn(live: Live): Promise<boolean>
}

/**
 * Keeps what the agents of these sessions did not get yet from them, before anything else is
 * stopped: it would go to them while the others take their time to stop. Returns how many messages
 * were cleared, and the sessions that were at work.
 */
export async function stopUnsent(
  sessionIds: ReadonlySet<string>,
  { live, clearQueue, dropStoredAnswers, stopTurn }: UnsentHost,
): Promise<{ cleared: number; stopped: ReadonlySet<string> }> {
  const stopped = new Set<string>()
  let cleared = 0
  for (const id of sessionIds) {
    cleared += clearQueue(id)
    const turn = live.get(id)?.turn
    if (!turn || turn.ended) continue
    // However it ends, nothing goes on after it, such as a retry or once a usage limit resets.
    turn.suppressReport = true
    stopped.add(id)
  }
  const stopOne = async (id: string): Promise<void> => {
    const session = live.get(id)
    if (!session) {
      const dropped = await dropStoredAnswers(id)
      cleared += dropped
    } else if (session.first !== null || session.turn?.promptDispatched === false) {
      if (await stopTurn(session)) stopped.add(id)
    }
  }
  await Promise.all([...sessionIds].map(stopOne))
  return { cleared, stopped }
}

/** Whether a message may still go into the running turn, which one that is being stopped refuses. */
export function takesMore(turn: Turn | null): turn is Turn {
  return turn !== null && !turn.ended && !turn.suppressReport
}

/**
 * For a message that takes its time to be sent: fails once its session was stopped since this was
 * called, and while the `turn` running there is being stopped.
 */
export function stopCheck(
  stops: ReadonlyMap<string, number>,
  sessionId: string,
): (turn?: Turn | null) => void {
  const before = stops.get(sessionId)
  return (turn) => {
    if (stops.get(sessionId) === before && !turn?.suppressReport) return
    throw new HostError('conflict', t('session.waiting.decision.stopped'))
  }
}

/** Runs `beforeSend` and lets a message go, unless the session was stopped since this was called. */
export function unlessStoppedSince(
  stops: ReadonlyMap<string, number>,
  sessionId: string,
  beforeSend?: () => Promise<unknown>,
): () => Promise<void> {
  const check = stopCheck(stops, sessionId)
  return async () => {
    check()
    await beforeSend?.()
    check()
  }
}
