// Bounded session cleanup and deactivation helpers for routine deletion.

import { revisedAt, RUNS_PAGE, type Routine, type RoutineRun } from '@shared/routines'
import { withoutWait } from '@shared/routine-wait'
import { mapLimit } from '../map-limit'
import type { RoutineSessions } from './hooks'

/** Bounded concurrency for cleaning up historical run sessions during routine deletion. */
export const DELETE_SESSION_CONCURRENCY = 4

/** Returns a disabled copy of `routine` with pending wait cleared, or null if already inactive. */
export function disableRoutineForDelete(routine: Routine, now: number): Routine | null {
  if (!routine.enabled && !routine.waiting) return null
  return {
    ...withoutWait(routine),
    enabled: false,
    updatedAt: revisedAt(routine, now),
  }
}

export interface DeletableLiveRun {
  run: Pick<RoutineRun, 'routineId' | 'status' | 'sessionId'>
  abort?: AbortController
  intent: 'timed_out' | 'cancelled' | null
}

/** Dequeues queued runs and aborts pre-session starting runs belonging to `routineId`. */
export function haltPendingRunsForDelete<T extends DeletableLiveRun>(
  runs: Map<string, T>,
  routineId: string,
  actions: { dequeue: (runId: string) => void; stopClock: (live: T) => void },
): void {
  for (const [runId, live] of [...runs]) {
    if (live.run.routineId !== routineId) continue
    if (live.run.status === 'queued') {
      actions.dequeue(runId)
      actions.stopClock(live)
      runs.delete(runId)
    } else if (live.run.status === 'starting' && !live.run.sessionId) {
      live.intent = 'cancelled'
      live.abort?.abort()
      actions.stopClock(live)
    }
  }
}

/**
 * Synchronously dequeues queued runs and aborts pre-session starting runs for all routines in
 * `boundIds`, returning the queued runs for the caller to settle as cancelled.
 */
export function haltPendingRunsForBot<T extends DeletableLiveRun>(
  runs: Map<string, T>,
  boundIds: ReadonlySet<string>,
  actions: { dequeue: (runId: string) => void; stopClock: (live: T) => void },
): T[] {
  const queuedToCancel: T[] = []
  for (const [runId, live] of [...runs]) {
    if (!boundIds.has(live.run.routineId)) continue
    if (live.run.status === 'queued') {
      actions.dequeue(runId)
      queuedToCancel.push(live)
    } else if (live.run.status === 'starting' && !live.run.sessionId) {
      live.intent = 'cancelled'
      live.abort?.abort()
      actions.stopClock(live)
    }
  }
  return queuedToCancel
}

/** Best-effort clears unseen ended/failed runs for routines that were just turned off. */
export async function clearUnseenForDisabledRoutines(
  markSeen: ((routineId: string) => Promise<unknown>) | null,
  routineIds: readonly string[],
): Promise<void> {
  if (!markSeen || routineIds.length === 0) return
  await Promise.allSettled(routineIds.map((id) => markSeen(id).catch(() => {})))
}

/** Aborts and clears all live/queued run entries and session mappings belonging to `routineId`. */
export function clearRunsForDelete<T extends DeletableLiveRun>(
  runs: Map<string, T>,
  bySession: Map<string, string>,
  queued: string[],
  routineId: string,
  stopClock: (live: T) => void,
): void {
  for (const [runId, live] of [...runs]) {
    if (live.run.routineId !== routineId) continue
    live.abort?.abort()
    stopClock(live)
    runs.delete(runId)
    if (live.run.sessionId && bySession.get(live.run.sessionId) === runId) {
      bySession.delete(live.run.sessionId)
    }
  }
  queued.splice(0, queued.length, ...queued.filter((runId) => runs.has(runId)))
}

/** Paginates stored runs and deletes all run sessions of a routine with bounded concurrency. */
export async function deleteRoutineSessions(params: {
  readPage: (
    before: number | null,
    limit: number,
  ) => Promise<{ runs: RoutineRun[]; older: number | null }>
  liveSessionIds: () => string[]
  sessions: Pick<RoutineSessions, 'has' | 'delete'>
  /** Whether a routine is bound to the session: the user's own, which no delete takes. */
  bound?: (sessionId: string) => boolean
  onError: (error: unknown) => void
}): Promise<void> {
  const { readPage, liveSessionIds, sessions, onError } = params
  const collected = new Set<string>()
  let before: number | null = null
  for (;;) {
    const page = await readPage(before, RUNS_PAGE)
    for (const run of page.runs) if (run.sessionId) collected.add(run.sessionId)
    if (page.older === null) break
    before = page.older
  }
  for (const sessionId of liveSessionIds()) collected.add(sessionId)

  const runBatch = async (ids: readonly string[]): Promise<void> => {
    const present = ids.filter((id) => sessions.has(id) && params.bound?.(id) !== true)
    if (present.length === 0) return
    await mapLimit(present, DELETE_SESSION_CONCURRENCY, async (sessionId) => {
      if (!sessions.has(sessionId)) return
      await sessions.delete(sessionId).catch(onError)
    })
  }

  await runBatch([...collected])
  const stragglers = liveSessionIds().filter((sessionId) => !collected.has(sessionId))
  if (stragglers.length > 0) await runBatch(stragglers)
}
