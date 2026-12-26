// Shared classification and next-trigger helpers for in-session scheduled tasks (timers and crons).

import { nextRuns } from './schedule'
import type { BackgroundTaskView } from './thread'

/** Optional schedule or monitor metadata for timers, recurring crons, and timeout-watched commands. */
export interface BackgroundTaskSchedule {
  /** One-shot countdown timer, recurring cron job, or timeout-monitored command. */
  mode: 'timer' | 'cron' | 'timeout'
  /** When a one-shot timer or next timeout check is due, in ms since epoch. */
  fireAt?: number
  /** Configured duration or notification timeout in seconds. */
  durationSeconds?: number
  /** Standard 5-field cron expression for recurring jobs. */
  cron?: string
  /** Early-cancel condition for one-shot timers (`never`, `any`, or sender id). */
  condition?: string
  /** Whether the task is a daemon that outlives its turn. */
  daemon?: boolean
  /** Maximum triggers for bounded recurring jobs; `recurring: false` marks one-shot cron jobs. */
  maxIterations?: number
  recurring?: boolean
  /**
   * True when the agent restores this scheduled task across a session restart/resume (for example
   * Claude Code `CronCreate` jobs restored by `--resume`), so restarting the session will not stop
   * it.
   */
  survivesRestart?: boolean
}

/** Whether a background task is a waiting scheduled job (timer or cron) rather than executing work. */
export function isScheduledTask(task: Pick<BackgroundTaskView, 'schedule'>): boolean {
  return task.schedule?.mode === 'timer' || task.schedule?.mode === 'cron'
}

/**
 * Resolves the next trigger timestamp (epoch ms) for a scheduled task, computing the next
 * occurrence from its 5-field cron expression when `fireAt` is absent or stale for recurring jobs.
 */
export function resolveScheduledFireAt(
  schedule: BackgroundTaskSchedule | undefined,
  now = Date.now(),
): number | null {
  if (!schedule || (schedule.mode !== 'timer' && schedule.mode !== 'cron')) return null
  const explicit =
    typeof schedule.fireAt === 'number' && Number.isFinite(schedule.fireAt) ? schedule.fireAt : null
  if (schedule.mode === 'timer' || schedule.recurring === false) return explicit
  if (explicit !== null && explicit > now) return explicit
  if (schedule.cron) {
    const computed = nextRuns({ kind: 'cron', expression: schedule.cron }, now, { count: 1 })[0]?.at
    if (typeof computed === 'number' && Number.isFinite(computed)) return computed
  }
  return explicit
}

/** Earliest next trigger timestamp (epoch ms) across all active scheduled tasks, or null if unknown. */
export function earliestScheduledFireAt(
  tasks: readonly Pick<BackgroundTaskView, 'status' | 'schedule'>[] | undefined,
  now = Date.now(),
): number | null {
  if (!tasks || tasks.length === 0) return null
  let earliest: number | null = null
  for (const task of tasks) {
    if (task.status !== 'running' || !isScheduledTask(task)) continue
    const fireAt = resolveScheduledFireAt(task.schedule, now)
    if (fireAt === null) continue
    if (earliest === null || fireAt < earliest) earliest = fireAt
  }
  return earliest
}

export interface BackgroundWorkCounts {
  commands: number
  subagents: number
  monitors?: number
  workflows?: number
  scheduled?: number
  unnamed?: boolean
}

/**
 * Unified classification of post-turn background state shared across the composer live dock,
 * right panels (Board and Bot column), sidebar, and mobile Live Activity snapshots:
 * - `'running'`: actively executing commands, sub-agents, monitors, workflows, or unnamed wait.
 * - `'scheduled'`: only scheduled timers/crons waiting for their trigger time (no running animation).
 * - `'none'`: nothing waiting or executing.
 */
export type BackgroundWorkState = 'none' | 'scheduled' | 'running'

export function backgroundWorkState(
  still: BackgroundWorkCounts | null | undefined,
): BackgroundWorkState {
  if (!still) return 'none'
  const executing =
    still.commands + still.subagents + (still.monitors ?? 0) + (still.workflows ?? 0)
  if (executing > 0 || still.unnamed === true) return 'running'
  if ((still.scheduled ?? 0) > 0) return 'scheduled'
  return 'none'
}

export function isScheduledOnlyBackground(still: BackgroundWorkCounts | null | undefined): boolean {
  return backgroundWorkState(still) === 'scheduled'
}

/**
 * Whether the session's latest turn ended on an active usage/plan limit (so sending an `ask_agent`
 * cancel prompt would fail immediately against the exhausted model quota).
 */
export function isQuotaLimitedTurn(
  lastTurn: { reason?: string; limit?: { resetsAt?: number | null } | null } | null | undefined,
  now = Date.now(),
): boolean {
  if (lastTurn?.reason !== 'limit') return false
  const resetsAt = lastTurn.limit?.resetsAt
  return !(typeof resetsAt === 'number' && Number.isFinite(resetsAt) && now >= resetsAt)
}
