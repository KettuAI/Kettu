// What a round of a step is, read from its record.

import { stepModeOf, type StepPick } from '@shared/workflow'
import { HostError, SESSION_CLOSING } from '../errors'
import { stepOf } from './graph'
import type { RoundRecord, TaskRecord } from './model'

export function samePick(a: StepPick | null, b: StepPick): boolean {
  return (
    a?.agentId === b.agentId &&
    a.model === b.model &&
    a.effort === b.effort &&
    (a.fast ?? null) === (b.fast ?? null) &&
    (a.serviceTier ?? null) === (b.serviceTier ?? null) &&
    (a.host ?? null) === (b.host ?? null) &&
    (a.project ?? null) === (b.project ?? null) &&
    (a.permissionMode ?? null) === (b.permissionMode ?? null)
  )
}

/** 判断工作流步骤是否开启了多轮自由对话模式（`mode: 'collab'` 或 v1 `interactive: true`）。 */
export function isInteractiveStep(task: TaskRecord, stepId: string): boolean {
  const step = stepOf(task.workflow, stepId)
  return step !== undefined && (stepModeOf(step) === 'collab' || step.interactive === true)
}

export function isReportStuck(round: RoundRecord): boolean {
  return round.state === 'stuck' && round.stuck?.reason === 'no_report' && round.picks === null
}

/** Unlike a missing report, this waits for the user: the agent cannot report again by itself. */
export function isPathsStuck(round: RoundRecord): boolean {
  return round.state === 'stuck' && round.stuck?.reason === 'paths_outside'
}

export function isPickStuck(round: RoundRecord): boolean {
  return (
    round.state === 'stuck' &&
    round.picks !== null &&
    (round.stuck?.reason === 'no_pick' || round.stuck?.reason === 'picks_refused')
  )
}

/**
 * Whether `pinStep` should stop and re-queue a stuck round: only recoverable failures whose
 * pinned target actually changed, never completed rounds gated by `send_back_limit`.
 */
export function canTakeOverStuckRound(
  round: RoundRecord | undefined,
  resolvedPin: StepPick,
): round is RoundRecord {
  return (
    round !== undefined &&
    round.stuck?.reason !== 'send_back_limit' &&
    !samePick(round.by, resolvedPin)
  )
}

/** Whether a session send error is a transient busy state rather than a permanent refusal. */
export function isTransientBusyError(error: unknown): boolean {
  return (
    error instanceof HostError &&
    error.code === 'busy' &&
    (error.data as { reason?: unknown } | undefined)?.reason !== SESSION_CLOSING
  )
}

/** A task's title from its requirement. */
export function firstLine(text: string): string {
  return text.trim().split('\n')[0]?.trim() || 'Task'
}
