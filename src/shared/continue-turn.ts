// Whether a session's last turn stopped early, so that one click in the empty composer can carry
// it on.

import type { LastTurn, SessionSummary } from './agent-host'
import { isQuotaLimitLastTurn } from './at-limit'
import {
  isAgentOutputEntry,
  retryableTurn,
  type SessionInterrupted,
  type SessionStatus,
  type ThreadState,
} from './thread'

export interface StoppedTurnInput {
  status: SessionStatus
  origin: SessionSummary['origin']
  /** Absent while a turn runs, and from hosts too old to report it. */
  lastTurn?: LastTurn | null
  /** Set when a restart or crash of the host cut the turn. */
  interrupted?: SessionInterrupted | null
  /** A terminal has the session open and writes to it. */
  heldOutside?: boolean
  /** The session's agent is removed or turned off. */
  mustSwitch?: boolean
  /** Another agent, account or provider is picked to go on with the next message. */
  hasPendingSwitch?: boolean
  /** The composer holds something to send, which its button sends instead. */
  holdsMessage?: boolean
}

export interface StoppedTurn {
  /** Tells this ending from the session's others. */
  key: string
  reason: 'interrupted' | 'cancelled' | 'failed' | 'limit'
  /** When Kettu carries the session on by itself, in ms since the epoch; null when it will not. */
  continuesAt: number | null
}

/** The turn Continue carries on; null when it ended normally or no message can go now. */
export function stoppedTurn(input: StoppedTurnInput): StoppedTurn | null {
  if (input.holdsMessage || input.heldOutside || input.origin === 'subagent') return null
  if (input.mustSwitch && !input.hasPendingSwitch) return null
  const { status, lastTurn, interrupted } = input
  const free = status === 'ready' || status === 'closed'
  // The agent of a session in these states takes nothing, but another one can take over.
  const stuck = status === 'failed' || status === 'auth_required'
  if (!free && !(stuck && input.hasPendingSwitch)) return null
  if (interrupted) {
    return { key: `interrupted:${interrupted.at}`, reason: 'interrupted', continuesAt: null }
  }
  if (!lastTurn) return null
  const { reason, endedAt, continuesAt } = lastTurn
  if (reason !== 'cancelled' && reason !== 'failed' && reason !== 'limit') return null
  return {
    key: `${reason}:${endedAt}`,
    reason,
    // A plan was made for the agent that hit the limit, not for the one taking over.
    continuesAt:
      isQuotaLimitLastTurn(lastTurn) && !input.hasPendingSwitch && typeof continuesAt === 'number'
        ? continuesAt
        : null,
  }
}

/**
 * Whether the failed turn left nothing of the agent's to go on from, so that Continue sends its
 * message again, as Retry does.
 */
export function continueResends(state: Pick<ThreadState, 'order' | 'byId'>): boolean {
  const failed = retryableTurn(state)
  if (!failed) return false
  return state.order.slice(state.order.indexOf(failed.prompt.id) + 1).every((id) => {
    const entry = state.byId[id]
    return !entry || !isAgentOutputEntry(entry)
  })
}
