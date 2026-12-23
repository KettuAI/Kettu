// How many of a routine's runs keep their sessions: a number of the latest ones, or all of them.
// Versions before `KEEP_ALL_RUNS_SINCE` refuse any other number together with everything it comes
// with, so "all" is a mark beside the largest number, which is what those versions go by.

import { hostIsSince } from './project-menu'
import {
  DEFAULT_KEPT_RUN_SESSIONS,
  type KeptRunSessions,
  type Routine,
  type RoutineChanges,
} from './routines'

export type KeptRuns = KeptRunSessions | 'all'

/** First host version that can keep every run's session and spares the ones still of use. */
export const KEEP_ALL_RUNS_SINCE = '0.1.98'

/** The number stored and synced beside the mark for all. */
export const KEPT_RUNS_WITH_ALL: KeptRunSessions = 200

type KeptFields = Pick<Routine, 'keptRunSessions' | 'keepAllRunSessions' | 'waitingKeptRunSessions'>

export function hostKeepsAllRuns(version: string | null | undefined): boolean {
  return hostIsSince(version, KEEP_ALL_RUNS_SINCE)
}

/** What is in effect: a smaller number from another computer does not count until agreed to. */
export function keptRunsOf(
  routine: Pick<KeptFields, 'keptRunSessions' | 'keepAllRunSessions'>,
): KeptRuns {
  return routine.keepAllRunSessions === true ? 'all' : routine.keptRunSessions
}

export function keepsFewerRuns(a: KeptRuns, b: KeptRuns): boolean {
  if (a === 'all') return false
  return b === 'all' || a < b
}

/** The fields a new routine or a change carries for a choice. An older host takes any number. */
export function keptRunsFields(
  kept: KeptRuns,
): Pick<RoutineChanges, 'keepAllRunSessions'> & { keptRunSessions: KeptRunSessions } {
  return kept === 'all'
    ? { keptRunSessions: KEPT_RUNS_WITH_ALL, keepAllRunSessions: true }
    : { keptRunSessions: kept }
}

/** A routine with `kept` in effect and nothing waiting. */
export function withKeptRuns<T extends KeptFields>(routine: T, kept: KeptRuns): T {
  const next = { ...routine, ...keptRunsFields(kept) }
  if (kept !== 'all') delete next.keepAllRunSessions
  delete next.waitingKeptRunSessions
  return next
}

/**
 * The choice as it syncs. The mark says no as well beside the number that goes with it, since an
 * older version sends the routine back without it.
 */
export function syncedKeptRuns(routine: KeptFields): {
  keptRunSessions: KeptRunSessions
  keepAllRunSessions?: boolean
} {
  const waiting = routine.waitingKeptRunSessions
  const keptRunSessions = waiting ?? routine.keptRunSessions
  return {
    keptRunSessions,
    ...(keptRunSessions === KEPT_RUNS_WITH_ALL
      ? { keepAllRunSessions: waiting === undefined && routine.keepAllRunSessions === true }
      : {}),
  }
}

/**
 * Takes the choice of another computer. More runs apply at once; fewer would delete sessions here,
 * so that number waits until the user agrees to it on this computer.
 */
export function receiveKeptRuns<T extends KeptFields>(
  routine: T,
  synced: { keptRunSessions: KeptRunSessions; keepAllRunSessions?: boolean },
): T {
  const current = keptRunsOf(routine)
  const unmarked =
    synced.keptRunSessions === KEPT_RUNS_WITH_ALL && synced.keepAllRunSessions === undefined
  const kept: KeptRuns =
    synced.keepAllRunSessions === true || (unmarked && current === 'all')
      ? 'all'
      : synced.keptRunSessions
  if (kept === 'all' || !keepsFewerRuns(kept, current)) return withKeptRuns(routine, kept)
  return { ...withKeptRuns(routine, current), waitingKeptRunSessions: kept }
}

/** A routine that is new on this computer: nobody agreed here to keep fewer than the default. */
export function receiveNewKeptRuns(synced: Parameters<typeof receiveKeptRuns>[1]): KeptFields {
  return receiveKeptRuns<KeptFields>({ keptRunSessions: DEFAULT_KEPT_RUN_SESSIONS }, synced)
}
