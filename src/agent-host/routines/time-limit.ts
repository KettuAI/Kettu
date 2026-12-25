// Time-limit helpers, per-Bot start serialization, and late-session cleanup for routine runs.

import type { RoutineRun, RunStatus } from '@shared/routines'
import type { LogFn } from '../storage'
import type { RoutineSessions } from './hooks'

/**
 * Fallback ceiling (minutes) while a run is still in `starting` when no finite positive
 * `timeLimitMinutes` is set on the routine or Bot guardrail. Gives slow first-time starts
 * (git worktree creation, agent/SDK bootstrap, and session creation; worktree setup scripts
 * run asynchronously outside `createRun`) room to finish without letting a hung start hold
 * a concurrency slot or Bot start lock forever.
 */
export const STARTING_FALLBACK_LIMIT_MINUTES = 10

/** Run statuses governed by a run's wall-clock time-limit timer. */
export function isTimedStatus(status: RunStatus): boolean {
  return status === 'starting' || status === 'running' || status === 'waiting'
}

/**
 * Effective wall-clock time limit in minutes for a timed status, or null when unlimited.
 * Uses the strictest positive finite limit across routine and Bot guardrails, falling back to
 * `STARTING_FALLBACK_LIMIT_MINUTES` while `starting`.
 */
export function effectiveLimitMinutes(
  status: RunStatus,
  routineLimitMinutes: number | null | undefined,
  botLimitMinutes: number | null | undefined,
): number | null {
  let limit: number | null = null
  if (
    typeof routineLimitMinutes === 'number' &&
    Number.isFinite(routineLimitMinutes) &&
    routineLimitMinutes > 0
  ) {
    limit = routineLimitMinutes
  }
  if (
    typeof botLimitMinutes === 'number' &&
    Number.isFinite(botLimitMinutes) &&
    botLimitMinutes > 0
  ) {
    limit = limit === null ? botLimitMinutes : Math.min(limit, botLimitMinutes)
  }
  if (limit !== null) return limit
  return status === 'starting' ? STARTING_FALLBACK_LIMIT_MINUTES : null
}

/** Milliseconds left before the run reaches its wall-clock time limit, or null when unlimited. */
export function remainingLimitMs(
  status: RunStatus,
  startedAt: number,
  now: number,
  minuteMs: number,
  routineLimitMinutes: number | null | undefined,
  botLimitMinutes: number | null | undefined,
): number | null {
  const limitMinutes = effectiveLimitMinutes(status, routineLimitMinutes, botLimitMinutes)
  if (limitMinutes === null) return null
  return limitMinutes * minuteMs - Math.max(0, now - startedAt)
}

/**
 * Serializes `prepareRun -> createRun -> recordRun` per Bot so `maxConcurrent` cannot race,
 * while handing the caller an idempotent `release` callback so a timeout or teardown frees the
 * queue immediately even if an awaited call inside `fn` never settles.
 */
export async function runWithBotStartLock<T>(
  locks: Map<string, Promise<void>>,
  botId: string,
  setRelease: (release: (() => void) | undefined) => void,
  fn: () => Promise<T>,
): Promise<T | undefined> {
  const prev = locks.get(botId) ?? Promise.resolve()
  let released = false
  let resolveNext!: () => void
  const next = new Promise<void>((resolve) => {
    resolveNext = resolve
  })
  const tail = prev.then(() => next)
  locks.set(botId, tail)
  // Keep the lock entry until both `prev` and this holder finish so an early release by a queued
  // waiter cannot let a later run bypass the active holder ahead of it.
  void tail.then(() => {
    if (locks.get(botId) === tail) locks.delete(botId)
  })
  const release = (): void => {
    if (released) return
    released = true
    resolveNext()
  }
  setRelease(release)
  try {
    await prev
    if (released) return undefined
    return await fn()
  } finally {
    release()
    setRelease(undefined)
  }
}

/** Whether a session is absent or already idle, so `turnEnded` will never arrive to close the run. */
export function isSessionIdleOrGone(
  sessions: Pick<RoutineSessions, 'has' | 'summary'>,
  sessionId: string,
): boolean {
  const exists = sessions.has(sessionId)
  const summary = exists ? sessions.summary(sessionId) : null
  return (
    !exists ||
    (summary !== null &&
      summary.status !== 'running' &&
      summary.status !== 'starting' &&
      summary.status !== 'awaiting_permission')
  )
}

/** Cancels and optionally removes a session returned after its run already ended with an intent. */
export async function cleanupLateSession(
  sessions: Pick<RoutineSessions, 'cancel' | 'delete' | 'has'>,
  log: LogFn,
  sessionId: string,
  deleteOrphan: boolean,
): Promise<void> {
  await sessions.cancel(sessionId).catch(() => {})
  if (deleteOrphan && sessions.has(sessionId)) {
    await sessions.delete(sessionId).catch((error: unknown) => {
      const msg = error instanceof Error ? error.message : String(error)
      log('warn', `Could not delete the late session of an ended run: ${msg}`)
    })
  }
}

/** Cancels a session whose starting run already timed out, logging any stop failure. */
export async function cancelTimedOutSession(
  sessions: Pick<RoutineSessions, 'cancel'>,
  log: LogFn,
  sessionId: string,
): Promise<void> {
  await sessions.cancel(sessionId).catch((error: unknown) => {
    const msg = error instanceof Error ? error.message : String(error)
    log('warn', `Could not stop the run at its time limit: ${msg}`)
  })
}

export interface TimedRun {
  run: RoutineRun
  workingSince: number | null
  timer: ReturnType<typeof setTimeout> | null
  intent: 'timed_out' | 'cancelled' | null
  botTimeLimitMinutes?: number | null
}

/** Pauses active workingMs accumulation while leaving the wall-clock limit timer intact. */
export function pauseRunWorking(live: TimedRun, now: number): void {
  if (live.workingSince !== null) {
    live.run.workingMs += Math.max(0, now - live.workingSince)
    live.workingSince = null
  }
}

/** Stops workingMs accumulation and clears any armed wall-clock timeout timer. */
export function stopRunClock(live: TimedRun, now: number): void {
  pauseRunWorking(live, now)
  if (live.timer) clearTimeout(live.timer)
  live.timer = null
}

/** Arms or immediately fires the wall-clock time-limit timer for a starting/running/waiting run. */
export function armRunLimit<L extends TimedRun>(
  live: L,
  routineLimitMinutes: number | null | undefined | false,
  now: number,
  minuteMs: number,
  onTimeout: (live: L) => void,
): void {
  if (live.timer) clearTimeout(live.timer)
  live.timer = null
  if (routineLimitMinutes === false || !isTimedStatus(live.run.status) || live.intent !== null) {
    return
  }
  const left = remainingLimitMs(
    live.run.status,
    live.run.startedAt ?? now,
    now,
    minuteMs,
    routineLimitMinutes,
    live.botTimeLimitMinutes,
  )
  if (left === null) return
  if (left <= 0) {
    onTimeout(live)
    return
  }
  live.timer = setTimeout(() => onTimeout(live), left)
  live.timer.unref?.()
}

export interface PostRecordRun {
  run: RoutineRun
  intent: 'timed_out' | 'cancelled' | null
}

/** Stops startup after an async Bot ledger write if the run or routine is no longer active. */
export async function settleStoppedAfterRecord<L extends PostRecordRun>(
  live: L,
  routineId: string,
  summaryId: string,
  host: {
    isPresent(routineId: string): boolean
    stopped: boolean
    isCurrent(live: L): boolean
    sessions: Pick<RoutineSessions, 'cancel'>
    discard(live: L): void
    stopClock(live: L): void
    finish(live: L, status: 'timed_out' | 'cancelled'): void
    finishIfSessionIdle(live: L, sessionId: string, status: 'timed_out' | 'cancelled'): void
  },
): Promise<boolean> {
  if (!host.isPresent(routineId)) {
    live.run.sessionId = live.run.sessionId ?? summaryId
    host.discard(live)
    return true
  }
  if (host.stopped) {
    host.stopClock(live)
    const sessionId = live.run.sessionId ?? summaryId
    if (sessionId) void host.sessions.cancel(sessionId).catch(() => {})
    return true
  }
  if (!host.isCurrent(live)) {
    host.stopClock(live)
    return true
  }
  if (live.intent !== null) {
    host.stopClock(live)
    if (!live.run.sessionId) {
      if (summaryId) {
        live.run.sessionId = summaryId
        await host.sessions.cancel(summaryId).catch(() => {})
        host.finishIfSessionIdle(live, summaryId, live.intent)
      } else {
        host.finish(live, live.intent)
      }
    }
    return true
  }
  return false
}
