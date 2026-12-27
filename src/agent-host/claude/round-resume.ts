// Round-break and turn-timer helpers when Claude Code resumes activity after a result.

import type { Patch } from '@shared/thread'
import type { MapperContext, MapperEffect, MapperOutput } from '../session-updates'
import { callsRunningOn } from '../sessions/agent-tasks'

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

/**
 * Cancels open `pending`/`in_progress` tool entries after a steer-aborted result, skipping calls
 * still listed as running in the background so live background tasks stay active.
 */
export function cancelOpenTools(ctx: MapperContext): MapperOutput {
  const runningOn = callsRunningOn(ctx.thread.session)
  const patches: Patch[] = []
  for (const id of ctx.thread.order) {
    const entry = ctx.thread.byId[id]
    if (
      entry?.kind === 'tool' &&
      (entry.status === 'pending' || entry.status === 'in_progress') &&
      !runningOn.has(id)
    ) {
      patches.push({ op: 'entry.update', id, changes: { status: 'cancelled' } })
    }
  }
  return { patches, effects: [] }
}

/**
 * Produces the delivery for a pre-steer result: cancels open non-background tools when the
 * segment was aborted, or emits `roundResumed` when the pre-steer round completed normally.
 */
export function preSteerResult(ctx: MapperContext, aborted: boolean): MapperOutput {
  const resumed = resumedBeforeSteer(aborted)
  return resumed ? { patches: [], effects: [resumed] } : cancelOpenTools(ctx)
}
