// Secondary observer watch-pool policy kept apart from the user's `watched` LRU list so visible
// subagent cards never evict user conversations or consume their hot-switch slots.

export const KEEP_WATCHED_DESKTOP = 8
export const MAX_KEEP_WATCHED_DESKTOP = 12
export const KEEP_WATCHED_WEB = 1
export const KEEP_OBSERVED_DESKTOP = 16
export const MAX_KEEP_OBSERVED_DESKTOP = 24
export const KEEP_OBSERVED_WEB = 4
export const MAX_KEEP_OBSERVED_WEB = 6

/** Picks excess observer-pool sessions to evict, preferring off-screen then idle entries first. */
export function pickObservedDrops(
  observed: readonly string[],
  limits: { soft: number; hard: number },
  checks: {
    isPinned: (sessionId: string) => boolean
    hasLiveViewer: (sessionId: string) => boolean
    isActive: (sessionId: string) => boolean
  },
): Set<string> {
  const dropped = new Set<string>()
  let excess = observed.length - limits.soft
  if (excess <= 0) return dropped

  // Prefer evicting cards no longer on screen before active on-screen observers.
  for (const id of observed) {
    if (excess <= 0) break
    if (checks.isPinned(id) || checks.hasLiveViewer(id)) continue
    dropped.add(id)
    excess--
  }
  if (excess > 0) {
    for (const id of observed) {
      if (excess <= 0) break
      if (dropped.has(id) || checks.isPinned(id) || checks.isActive(id)) continue
      dropped.add(id)
      excess--
    }
  }
  const afterSoft = observed.filter((id) => !dropped.has(id))
  let hardExcess = afterSoft.length - limits.hard
  for (const id of afterSoft) {
    if (hardExcess <= 0) break
    if (checks.isPinned(id)) continue
    dropped.add(id)
    hardExcess--
  }
  return dropped
}
