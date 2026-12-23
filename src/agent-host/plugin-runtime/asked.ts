// The sessions a plugin's call works for, kept with the asynchronous work the call does here. What a
// plugin does while a session's agent calls its tool goes no further than that session's turn:
// whatever decides how far a plugin may go asks `askedHold`.

import { AsyncLocalStorage } from 'node:async_hooks'
import { grantLevelRank } from '@shared/bot-grants'
import type { ModeRank } from '@shared/permission-modes'
import type { PluginAsked } from '@shared/plugin-asked'
import { isHeldBack, joinedHold } from '@shared/routine-hold'
import type { RoutineHold } from '@shared/routines'

const current = new AsyncLocalStorage<readonly PluginAsked[]>()

/** Runs what a plugin does for these sessions, or by itself when there are none. */
export function whileAsked<T>(asked: readonly PluginAsked[], run: () => T): T {
  return current.run(asked, run)
}

/** The sessions the plugin works for in what runs now. */
export function askedNow(): readonly PluginAsked[] {
  return current.getStore() ?? []
}

/**
 * How far what runs now may go for the sessions that asked: each as it was when it called and as
 * `holdOf` says it is now, whichever is lower. Null when the plugin works for none. `holdOf` gives
 * null for a session that is gone, which leaves it as it was when it called.
 */
export function askedHold(holdOf: (sessionId: string) => RoutineHold | null): RoutineHold | null {
  return askedNow().reduce<RoutineHold | null>(
    (hold, { session, hold: then }) => joinedHold(hold, joinedHold(then, holdOf(session))),
    null,
  )
}

/** `rank`, no higher than `hold` lets it be. */
export function heldRank(rank: ModeRank, hold: RoutineHold | null): ModeRank {
  return hold ? (Math.min(rank, grantLevelRank(hold.level) + 1) as ModeRank) : rank
}

/** Whether a session that is held back asked, for the errors that say why something is too wide. */
export function askedByHeld(): boolean {
  return askedNow().some(({ hold }) => isHeldBack(hold))
}
