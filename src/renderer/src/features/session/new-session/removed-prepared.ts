// The prepared sessions the host removed. They were never listed, and the host never brings one
// back, so whatever still comes for one is late and must not list it.

const KEPT = 200
const removed = new Set<string>()

export function noteRemovedPrepared(sessionId: string): void {
  removed.add(sessionId)
  if (removed.size > KEPT) removed.delete(removed.values().next().value!)
}

export const isRemovedPrepared = (sessionId: string): boolean => removed.has(sessionId)
