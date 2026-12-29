// Pure Routines sidebar/tray status signal and online-host filter shared across renderer surfaces.

import type { RoutineView } from './routines'

/** Strongest sidebar/tray status signal for Routines, aligned with session row status priority. */
export type RoutineSignal =
  | { kind: 'waiting'; count: number }
  | { kind: 'failed' }
  | { kind: 'running'; count: number }
  | { kind: 'unread' }

export type RoutineUnseenKind = 'failed' | 'ended'

/** Returns the unseen result category for a single routine, matching sidebar signal priority. */
export function routineUnseenKind(routine: RoutineView): RoutineUnseenKind | null {
  if (routine.unseen.failed > 0) return 'failed'
  if (routine.unseen.ended > 0) return 'ended'
  return null
}

/** Returns the count of unseen ended runs for a single routine. */
export function routineUnseenCount(routine: RoutineView): number {
  return Math.max(routine.unseen.ended, routine.unseen.failed)
}

/** Counts routines currently starting or running (excluding queued, waiting, and ended states). */
export function runningRoutinesCount(routines: readonly RoutineView[]): number {
  let count = 0
  for (const routine of routines) {
    if (routine.activeRun?.status === 'starting' || routine.activeRun?.status === 'running') {
      count++
    }
  }
  return count
}

/** Drops routines belonging to offline remote hosts so cached unseen counts never hold dead dots. */
export function filterOnlineRoutines(
  routines: readonly RoutineView[],
  awayHostIds: ReadonlySet<string>,
  hostOf: (routineId: string) => string | null,
): RoutineView[] {
  if (awayHostIds.size === 0) return [...routines]
  return routines.filter((routine) => {
    const hostId = hostOf(routine.id)
    return hostId === null || !awayHostIds.has(hostId)
  })
}

export function strongestSignal(routines: readonly RoutineView[]): RoutineSignal | null {
  let waiting = 0
  let failed = false
  let running = 0
  let unread = false
  for (const routine of routines) {
    if (routine.activeRun?.status === 'waiting') waiting++
    if (routine.activeRun?.status === 'starting' || routine.activeRun?.status === 'running') {
      running++
    }
    // Disabled (`off`) routines do not surface stale unread/failed dots; completed one-time
    // (`done`) routines still surface their unseen final outcome.
    if (routine.state === 'off') continue
    if (routine.unseen.failed > 0) failed = true
    if (routine.unseen.ended > 0) unread = true
  }
  if (waiting > 0) return { kind: 'waiting', count: waiting }
  if (failed) return { kind: 'failed' }
  if (running > 0) return { kind: 'running', count: running }
  if (unread) return { kind: 'unread' }
  return null
}
