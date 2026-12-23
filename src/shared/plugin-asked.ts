// Whom a plugin works for when a session's agent called one of its tools. It goes to the plugin
// host with the call and comes back with every host function the script calls because of it.

import { isRoutineHold } from './routine-hold'
import type { RoutineHold } from './routines'

/** A session that is not the owner's own, with how far its turn went when it called the tool. */
export interface PluginAsked {
  session: string
  hold: RoutineHold
}

export function isPluginAsked(value: unknown): value is PluginAsked {
  if (typeof value !== 'object' || value === null) return false
  const { session, hold } = value as Record<string, unknown>
  return typeof session === 'string' && isRoutineHold(hold)
}

/** Every session of the lists once for each level it asked at. */
export function joinedAsked(lists: Iterable<readonly PluginAsked[]>): PluginAsked[] {
  const all = new Map<string, PluginAsked>()
  for (const list of lists) {
    for (const one of list) all.set(JSON.stringify([one.session, one.hold]), one)
  }
  return [...all.values()]
}
