// The one run a one-time routine still owes, when its time came and the run could not start.

import type { Routine } from './routines'

/**
 * What the run waits for: room in its plan, the end of the routine's run before it, a free slot
 * of its Bot, or the Bot's next day.
 */
export const ROUTINE_WAITS = ['plan_limit', 'overlap', 'bot_slots', 'bot_daily'] as const
export type RoutineWaitReason = (typeof ROUTINE_WAITS)[number]

export interface RoutineWait {
  for: RoutineWaitReason
  at: number // the scheduled time the run stands for
}

/** A stored wait, or null for anything else. */
export function routineWaitOf(value: unknown): RoutineWait | null {
  if (typeof value !== 'object' || value === null) return null
  const { for: reason, at } = value as Record<string, unknown>
  if (!(ROUTINE_WAITS as readonly unknown[]).includes(reason)) return null
  if (typeof at !== 'number' || !Number.isFinite(at) || at < 0) return null
  return { for: reason as RoutineWaitReason, at }
}

/** The routine without the run it owes, as once that run starts or the user gives it up. */
export function withoutWait(routine: Routine): Routine {
  if (!routine.waiting) return routine
  const next = { ...routine }
  delete next.waiting
  return next
}
