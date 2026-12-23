// How far a Routine goes when the turn that made, changed or ran it was not the owner's own: it
// keeps where that turn came from and the level it had, and its runs go no further.

import {
  capBotRoutinePermissionMode,
  grantLevelOfScope,
  grantLevelOfWorkflowPermission,
  minGrantLevel,
  scopeLevelOf,
} from './bot-grants'
import { isBotGrantLevel, type BotGrantLevel } from './bots'
import type { Routine, RoutineHold } from './routines'

/**
 * What a Routine marked before the level was kept has: it came through a channel, perhaps from the
 * owner's own private chat, and goes as far as it is set to.
 */
export const MARK_ONLY: RoutineHold = { outside: false, level: 'full' }

export function isRoutineHold(value: unknown): value is RoutineHold {
  if (typeof value !== 'object' || value === null) return false
  const { outside, level } = value as Record<string, unknown>
  return typeof outside === 'boolean' && isBotGrantLevel(level)
}

/** The Routine's hold; null for the owner's own. */
export function routineHoldOf(
  routine: Pick<Routine, 'hold' | 'startedOutside'>,
): RoutineHold | null {
  return routine.hold ?? (routine.startedOutside ? MARK_ONLY : null)
}

/** Whether there is anything to say of the hold: it limits the runs, or someone outside asked. */
export function isHeldBack(hold: RoutineHold): boolean {
  return hold.outside || hold.level !== 'full'
}

/** Both holds together: the lower level, and from outside when either is. */
export function joinedHold(a: RoutineHold | null, b: RoutineHold | null): RoutineHold | null {
  if (!a || !b) return a ?? b
  return { outside: a.outside || b.outside, level: minGrantLevel(a.level, b.level) }
}

/** `routine` with `hold` in place of the one it had. */
export function withHold(routine: Routine, hold: RoutineHold | null): Routine {
  const next = { ...routine }
  delete next.hold
  delete next.startedOutside
  return hold ? { ...next, hold, startedOutside: true } : next
}

type RunPermissions = Pick<Routine, 'scope' | 'permissionMode'>

/** How far a run goes by what the Routine is set to. */
export function runLevelOf({ scope, permissionMode }: RunPermissions): BotGrantLevel {
  return permissionMode
    ? grantLevelOfWorkflowPermission(permissionMode)
    : grantLevelOfScope(scope.level)
}

/** The Routine as it runs under `hold`: set to no more than its level. */
export function heldRoutine(own: Routine, hold: RoutineHold | null): Routine {
  const routine = withHold(own, hold)
  if (!hold || hold.level === 'full') return routine
  const { scope, permissionMode } = routine
  const level = minGrantLevel(hold.level, grantLevelOfScope(scope.level))
  return {
    ...routine,
    scope: { ...scope, level: scopeLevelOf(level === 'full' ? 'commands' : level) },
    ...(permissionMode
      ? { permissionMode: capBotRoutinePermissionMode(permissionMode, hold.level) }
      : {}),
  }
}

/**
 * The hold of a Routine that arrives from another computer: `sent` as that one has it, null for
 * the owner's own. An older Kettu leaves it out, which says nothing of it: `held`, the Routine as
 * it is here, keeps what it has, and a new one gets none.
 */
export function syncedHold(sent: unknown, held?: Routine): RoutineHold | null {
  if (sent === null) return null
  const own = held ? routineHoldOf(held) : null
  return isRoutineHold(sent) ? joinedHold(own, sent) : own
}
