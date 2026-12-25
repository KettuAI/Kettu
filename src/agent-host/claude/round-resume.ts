// Round-break and turn-timer helpers when Claude Code resumes activity after a result.

import type { MapperEffect } from '../session-updates'

export interface ResumableTurn {
  awaitingSteer: boolean
  resultSettling: boolean
  pendingSteers: Set<string>
  resultIdleTimer: ReturnType<typeof setTimeout> | null
  steerIdleTimer: ReturnType<typeof setTimeout> | null
}

/** Clears both post-result and steer-idle fallback timers on a turn. */
export function clearTurnTimers(turn: ResumableTurn): void {
  if (turn.resultIdleTimer) {
    clearTimeout(turn.resultIdleTimer)
    turn.resultIdleTimer = null
  }
  if (turn.steerIdleTimer) {
    clearTimeout(turn.steerIdleTimer)
    turn.steerIdleTimer = null
  }
}

/**
 * Resets settling/steer flags on resumed turn activity and returns a `roundResumed` effect when
 * Claude Code started a follow-up round of its own after a result with no steer waiting.
 */
export function resumeTurnActivity(turn: ResumableTurn, fromSteer = false): MapperEffect | null {
  const ownRound =
    !fromSteer && turn.resultSettling && !turn.awaitingSteer && turn.pendingSteers.size === 0
  turn.awaitingSteer = false
  turn.resultSettling = false
  clearTurnTimers(turn)
  return ownRound ? { kind: 'roundResumed' } : null
}

/**
 * Returns a `roundResumed` effect when a round completed normally before consuming a queued steer,
 * so the finished reply before the steer is closed before the steered work begins.
 */
export function resumedBeforeSteer(aborted: boolean): MapperEffect | null {
  return aborted ? null : { kind: 'roundResumed', background: false }
}
