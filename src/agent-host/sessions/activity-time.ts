// What counts as activity in a session. An agent tells its title and the size of its context while
// it loads a session's history and after, which is neither a message nor a reply: the session keeps
// its time, its place in the lists and the age of its prompt cache.

import type { Patch, SessionView } from '@shared/thread'
import type { MapperOutput } from '../session-updates'
import type { Live } from './live'

/** What the agent sent, without what makes a session that does nothing look active. */
export function withoutIdleActivity(live: Live, output: MapperOutput): MapperOutput {
  if (!live.replaying && (live.turn !== null || live.childRunning)) return output
  // After a turn of this host's, a last count can still belong to a request of that turn.
  const asked = !live.replaying && live.used
  let changed = false
  const patches = output.patches.flatMap((patch): Patch[] => {
    if (patch.op !== 'session.update') return [patch]
    const changes = idleChanges(live, patch.changes, asked)
    if (changes === patch.changes) return [patch]
    changed = true
    return Object.keys(changes).length > 0 ? [{ ...patch, changes }] : []
  })
  const effects = asked
    ? output.effects
    : output.effects.filter((effect) => effect.kind !== 'request')
  return changed || effects.length !== output.effects.length ? { patches, effects } : output
}

function idleChanges(
  live: Live,
  changes: Partial<SessionView>,
  asked: boolean,
): Partial<SessionView> {
  let next = changes
  if ('updatedAt' in next) {
    next = { ...next }
    delete next.updatedAt
  }
  const known = live.thread.session.usage?.cache ?? live.record.cache
  const { usage } = next
  if (!asked && usage?.cache && usage.cache.lastRequestAt !== known?.lastRequestAt) {
    const kept = { ...usage }
    if (known) kept.cache = known
    else delete kept.cache
    next = { ...next, usage: kept }
  }
  return next
}
