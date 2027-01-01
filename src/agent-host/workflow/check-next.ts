// What an agent that reported is told comes next, from where the task stands once its arrow is
// followed.

import type { BlockedReason, CheckNext, CheckNextWait } from '@shared/workflow'
import { formatBlockedWaitReason } from './blocked-reason'
import { landing } from './left-out'
import type { TaskRecord, WaitingRecord } from './model'

/**
 * Classifies reached targets into started, waiting (join/blocker/breaker), or person steps,
 * preserving uniform kinds and emitting `mixed` when parallel targets diverge.
 */
export function nextOf(task: TaskRecord, next: CheckNext): CheckNext {
  if (next.kind !== 'start' || next.steps.length === 0) return next
  if (task.status !== 'running' && task.end) return { kind: 'end', end: task.end }
  // A left out step that still waits, such as for the other branches, is where the task stands.
  const targets = landing(task.workflow, task.skipped ?? [], next.steps, (id) =>
    task.waiting.some((w) => w.stepId === id),
  )
  if (targets.length === 0) return next
  const breakerTripped = task.circuitBreaker?.tripped != null
  const started: string[] = []
  const waitingSteps: string[] = []
  const waitingRecords: WaitingRecord[] = []
  const person: string[] = []

  for (const id of targets) {
    const waiting = task.waiting.find((w) => w.stepId === id)
    if (waiting) {
      waitingSteps.push(id)
      waitingRecords.push(waiting)
      continue
    }
    const latest = task.rounds.findLast((r) => r.stepId === id)
    if (latest?.state === 'person') {
      person.push(id)
      continue
    }
    // If a sibling target tripped the round breaker mid-advance, pump() skips the whole task,
    // so an already-queued agent round will not start until the user extends the breaker.
    if (breakerTripped && latest?.state === 'queued') {
      waitingSteps.push(id)
      continue
    }
    started.push(id)
  }

  const categories =
    (started.length > 0 ? 1 : 0) + (waitingSteps.length > 0 ? 1 : 0) + (person.length > 0 ? 1 : 0)

  if (categories <= 1) {
    if (waitingSteps.length > 0) {
      return { kind: 'wait', ...waitDetailsOf(task, waitingSteps, waitingRecords) }
    }
    if (person.length > 0) return { kind: 'person', steps: person }
    return { kind: 'start', steps: started }
  }

  return {
    kind: 'mixed',
    ...(started.length > 0 ? { started } : {}),
    ...(waitingSteps.length > 0
      ? { waiting: waitDetailsOf(task, waitingSteps, waitingRecords) }
      : {}),
    ...(person.length > 0 ? { person } : {}),
  }
}

function waitDetailsOf(
  task: TaskRecord,
  steps: string[],
  waitingRecords: readonly WaitingRecord[],
): CheckNextWait {
  const tripped = task.circuitBreaker?.tripped ?? null
  if (tripped) {
    const reason =
      tripped.kind === 'max_rounds'
        ? `task reached its round limit (${tripped.limit}) and is paused for the user to extend or stop it`
        : `task reached its duration limit (${tripped.limit}m) and is paused for the user to extend or stop it`
    return { steps, reason, needsUser: true }
  }
  if (steps.includes(task.ending?.stepId ?? '')) {
    const reason = 'the parallel branches do not merge, which the user has to resolve'
    return { steps, reason, needsUser: true }
  }
  const blockedEntries = waitingRecords.filter(
    (w): w is WaitingRecord & { blocked: BlockedReason } => w.blocked !== null,
  )
  if (blockedEntries.length === 0) {
    return { steps }
  }
  const needsUser = blockedEntries.some((w) => w.blocked.kind !== 'picking')
  const reasons =
    waitingRecords.length === 1
      ? [formatBlockedWaitReason(blockedEntries[0]!.blocked)]
      : waitingRecords.map((w) =>
          w.blocked !== null
            ? `${w.stepId}: ${formatBlockedWaitReason(w.blocked)}`
            : `${w.stepId}: waiting for other parallel branches to finish`,
        )
  return {
    steps,
    reason: reasons.join('; '),
    needsUser,
  }
}
