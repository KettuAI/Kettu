// Circuit-breaker pause accounting helpers for workflow tasks.

import type { TaskRecord } from './model'

/** Accumulates any active tripped-breaker pause into `pausedMs` and clears `tripped`. */
export function settleTrippedBreakerPause(task: TaskRecord, now: number): void {
  const cb = task.circuitBreaker
  if (!cb?.tripped) return
  cb.pausedMs += Math.max(0, now - cb.tripped.at)
  cb.tripped = null
}

/**
 * Transitions an ended or cancelled task back to `running` for retriggering, excluding the
 * inactive time since `endedAt` from `circuitBreaker.pausedMs`.
 */
export function reopenEndedTask(task: TaskRecord, now: number): void {
  if (task.status === 'running') return
  if (task.circuitBreaker) {
    task.circuitBreaker.pausedMs += Math.max(0, now - (task.endedAt ?? task.updatedAt))
  }
  task.status = 'running'
  task.end = null
  task.endedAt = null
  task.ending = null
  for (const round of task.rounds) delete round.pausedByCircuitBreaker
}
