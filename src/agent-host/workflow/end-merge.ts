// What an agent hears when the task cannot end yet because its branch does not merge,
// plus recovery and retry predicates for user-owned vs agent-owned end merges.

import type { StuckReason } from '@shared/workflow'
import type { RoundRecord, TaskRecord } from './model'
import { WORKING } from './views'

const RESUMABLE_END_MERGE_STUCK: ReadonlySet<StuckReason> = new Set([
  'no_report',
  'no_pick',
  'picks_refused',
  'paths_outside',
])

/**
 * Repairs a task previously stranded when `completeStep` cancelled the session and set
 * `round.endedAt` before a merge conflict persisted `task.ending.byAgent = true`.
 */
export function recoverStrandedEnding(
  task: TaskRecord,
  isInteractive: (stepId: string) => boolean,
  stick: (round: RoundRecord, reason: StuckReason, detail: string | null) => void,
): boolean {
  const ending = task.ending
  if (ending?.byAgent !== true) return false
  const round = task.rounds.find((r) => r.id === ending.roundId)
  if (!round || !WORKING.has(round.state) || round.endedAt === null) return false
  delete ending.byAgent
  round.endedAt = null
  if (isInteractive(round.stepId)) {
    round.awaitingUser = true
  } else {
    stick(round, 'no_report', null)
  }
  return true
}

/** Whether `round` is waiting on the user (not an agent) to resolve an end-merge conflict. */
export function isUserOwnedEndMerge(task: TaskRecord, round: RoundRecord): boolean {
  return task.ending?.roundId === round.id && task.ending.byAgent !== true
}

/**
 * Handles a working/picking round on boot when it belongs to a user-owned end merge:
 * marks interactive rounds awaiting user (freeing working slots) and reports handled + dirty.
 */
export function syncUserEndMergeOnBoot(
  task: TaskRecord,
  round: RoundRecord,
  isInteractive: boolean,
): { handled: boolean; changed: boolean } {
  if (!isUserOwnedEndMerge(task, round)) return { handled: false, changed: false }
  if (round.state === 'working' && isInteractive && !round.awaitingUser) {
    round.awaitingUser = true
    return { handled: true, changed: true }
  }
  return { handled: true, changed: false }
}

/** Clears transient markers and ensures `endedAt` after `completeStep` advances; returns dirty flag. */
export function finalizeCompletedRound(round: RoundRecord, now: number): boolean {
  const dirty =
    round.endedAt === null || round.stuck !== null || round.limited !== null || round.reminded
  round.endedAt ??= now
  round.stuck = null
  round.limited = null
  round.reminded = false
  return dirty
}

/** Whether retrying a still-conflicting end merge may wake `round`'s agent back up. */
export function canResumeStuckEndMerge(hadAgentOwner: boolean, round: RoundRecord): boolean {
  return (
    hadAgentOwner &&
    round.state === 'stuck' &&
    Boolean(round.sessionId) &&
    round.stuck !== null &&
    RESUMABLE_END_MERGE_STUCK.has(round.stuck.reason)
  )
}

/** Why the end was refused, with the files, the folder and what to do before reporting again. */
export function endMergeRefusal(task: TaskRecord, round: RoundRecord): string {
  const ending = task.ending
  if (!ending) return 'Kettu could not finish merging your branch. Report again.'
  const folder = task.lanes.find((lane) => lane.id === 'main')?.worktree?.path ?? task.projectPath
  const files = ending.conflicts.map((file) => `\`${file}\``).join(', ')
  if (ending.roundId !== round.id) {
    const other = task.rounds.find((r) => r.id === ending.roundId)
    const stepId = ending.stepId ?? other?.stepId
    const step = task.workflow.steps.find((s) => s.id === stepId)
    return (
      `The task has not ended: the step "${step?.name ?? ending.lane}" is still resolving a merge ` +
      `in \`${folder}\`. Leave that merge alone, and report again once it is committed.`
    )
  }
  const why = files
    ? `merging your branch into the task's folder \`${folder}\` conflicts in ${files}. ` +
      'Resolve the conflicts in that folder, keeping what both sides meant, and commit the merge there'
    : `merging your branch into the task's folder \`${folder}\` failed: ` +
      `${ending.error ?? 'unknown error'} Fix that in the folder`
  return `The task has not ended and your step is still open: ${why}. Then report again, and Kettu goes on ending the task.`
}
