// Circuit-breaker pause accounting and wall-clock deadline helpers for workflow tasks.

import {
  countCircuitBreakerRounds,
  DEFAULT_EXTEND_DURATION_MINUTES,
  DEFAULT_EXTEND_ROUNDS,
  type CircuitBreakerKind,
  type CircuitBreakerRoundCounts,
} from '@shared/workflow'
import type { TaskRecord } from './model'

/**
 * Longest delay `TaskEngine` waits between wall-clock duration checks while a duration-limited
 * task runs, so system sleep, VM pauses, or clock jumps without a power-resume event are caught
 * within a minute (matching `RoutineScheduler`).
 */
export const MAX_BREAKER_TIMER_STEP_MS = 60_000

/** Whether a running task is completely paused under user hold with no active autonomous work. */
export function isTaskFullyHeldByUser(task: TaskRecord): boolean {
  if (task.status !== 'running' || task.circuitBreaker?.tripped != null) return false
  let hasHeld = false
  for (const round of task.rounds) {
    const working =
      round.state === 'starting' || round.state === 'working' || round.state === 'picking'
    if (working && round.heldByUser !== undefined) {
      hasHeld = true
      continue
    }
    if (
      round.state === 'queued' ||
      (working &&
        !round.limited &&
        !round.awaitingUser &&
        !round.question &&
        !round.pausedByCircuitBreaker)
    ) {
      return false
    }
  }
  return hasHeld
}

/** Synchronizes `task.heldSince` with user-hold state so held time never burns `maxDurationMinutes`. */
export function syncHeldBreakerPause(task: TaskRecord, now: number): boolean {
  if (isTaskFullyHeldByUser(task)) {
    if (typeof task.heldSince === 'number') return false
    task.heldSince = now
    return true
  }
  if (typeof task.heldSince !== 'number') return false
  if (task.circuitBreaker) {
    task.circuitBreaker.pausedMs += Math.max(0, now - task.heldSince)
  }
  delete task.heldSince
  return true
}

/** Active wall-clock milliseconds elapsed for `task`, excluding time spent paused by the breaker or user hold. */
export function activeElapsedMs(task: TaskRecord, now: number): number {
  const cb = task.circuitBreaker
  const paused = cb?.pausedMs ?? 0
  const heldPaused =
    typeof task.heldSince === 'number' && !cb?.tripped && task.status === 'running'
      ? Math.max(0, now - task.heldSince)
      : 0
  const end = cb?.tripped ? cb.tripped.at : (task.endedAt ?? now)
  return Math.max(0, end - task.createdAt - paused - heldPaused)
}

/** Wall-clock deadline in ms when `task` crosses its global duration cap, or null when unlimited/paused. */
export function taskDurationDeadline(task: TaskRecord): number | null {
  if (task.status !== 'running') return null
  if (typeof task.heldSince === 'number') return null
  const cb = task.circuitBreaker
  if (!cb || cb.tripped || cb.maxDurationMinutes === null) return null
  return task.createdAt + cb.pausedMs + cb.maxDurationMinutes * 60_000
}

/**
 * Computes the next bounded timer delay for active duration breakers, or null when no running
 * task carries an untripped duration cap.
 */
export function nextBreakerTimerDelay(
  tasks: Iterable<TaskRecord>,
  now: number,
  maxStepMs = MAX_BREAKER_TIMER_STEP_MS,
): number | null {
  let soonest: number | null = null
  for (const task of tasks) {
    const deadline = taskDurationDeadline(task)
    if (deadline === null) continue
    soonest = soonest === null ? deadline : Math.min(soonest, deadline)
  }
  if (soonest === null) return null
  const cap = Math.max(1, Math.min(Math.trunc(maxStepMs), 2 ** 31 - 1))
  return Math.min(Math.max(soonest - now, 0), cap)
}

/** Whether any running task has already crossed its global duration deadline as of `now`. */
export function hasOverdueDurationBreaker(tasks: Iterable<TaskRecord>, now: number): boolean {
  for (const task of tasks) {
    const deadline = taskDurationDeadline(task)
    if (deadline !== null && now >= deadline) return true
  }
  return false
}

/** Accumulates any active tripped-breaker pause into `pausedMs` and clears `tripped`. */
export function settleTrippedBreakerPause(task: TaskRecord, now: number): void {
  const cb = task.circuitBreaker
  if (!cb?.tripped) return
  cb.pausedMs += Math.max(0, now - cb.tripped.at)
  cb.tripped = null
}

/** Records tripped-breaker metadata on `task` and returns the counted round breakdown. */
export function recordTrippedBreaker(
  task: TaskRecord,
  kind: CircuitBreakerKind,
  now: number,
  elapsedMs: number,
  limit: number,
): CircuitBreakerRoundCounts | null {
  const cb = task.circuitBreaker
  if (!cb || cb.tripped) return null
  const counts = countCircuitBreakerRounds(task.rounds)
  cb.tripped = {
    kind,
    at: now,
    rounds: counts.counted,
    effectiveRounds: counts.effective,
    stoppedRounds: counts.stopped,
    elapsedMs,
    limit,
  }
  return counts
}

/** Extends or clears a tripped task's round/duration caps after settling its paused duration. */
export function extendTrippedBreakerCaps(
  task: TaskRecord,
  trippedKind: CircuitBreakerKind,
  options: { addRounds?: number; addDurationMinutes?: number; unlimited?: boolean },
  now: number,
): void {
  const cb = task.circuitBreaker
  if (!cb) return
  if (options.unlimited === true) {
    if (trippedKind === 'max_rounds') cb.maxRounds = null
    else cb.maxDurationMinutes = null
    return
  }
  if (options.addRounds !== undefined || trippedKind === 'max_rounds') {
    const delta = options.addRounds ?? DEFAULT_EXTEND_ROUNDS
    const base = Math.max(cb.maxRounds ?? 0, countCircuitBreakerRounds(task.rounds).counted)
    cb.maxRounds = base + delta
  }
  if (options.addDurationMinutes !== undefined || trippedKind === 'max_duration') {
    const delta = options.addDurationMinutes ?? DEFAULT_EXTEND_DURATION_MINUTES
    const elapsedMin = Math.ceil(activeElapsedMs(task, now) / 60_000)
    const base = Math.max(cb.maxDurationMinutes ?? 0, elapsedMin)
    cb.maxDurationMinutes = base + delta
  }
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
  delete task.endedEarly
  delete task.heldSince
  for (const round of task.rounds) delete round.pausedByCircuitBreaker
}
