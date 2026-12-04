// The Routines row's mark, apart from the routines' model so the menu bar panel can draw it alone.

import type { RoutineView } from '@shared/routines'

/** A routine's strongest signal for the sidebar row, in a session row's priorities. */
export type RoutineSignal =
  { kind: 'waiting'; count: number } | { kind: 'failed' } | { kind: 'running' } | { kind: 'unread' }

export function strongestSignal(routines: RoutineView[]): RoutineSignal | null {
  let waiting = 0
  let failed = false
  let running = false
  let unread = false
  for (const routine of routines) {
    if (routine.activeRun?.status === 'waiting') waiting++
    if (routine.unseen.failed > 0) failed = true
    if (routine.activeRun?.status === 'starting' || routine.activeRun?.status === 'running') {
      running = true
    }
    if (routine.unseen.ended > 0) unread = true
  }
  if (waiting > 0) return { kind: 'waiting', count: waiting }
  if (failed) return { kind: 'failed' }
  if (running) return { kind: 'running' }
  if (unread) return { kind: 'unread' }
  return null
}
