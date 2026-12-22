import { create } from 'zustand'
import type { PluginBadge, PluginBadges } from '@shared/plugin-slots'
import { hostAt } from '@renderer/lib/host'

interface PluginBadgesStore {
  /** Every badge plugins have on their pages, by host id, '' for this computer. */
  byHost: Record<string, PluginBadges>
}

export const usePluginBadgesStore = create<PluginBadgesStore>()(() => ({ byHost: {} }))

export function receivePluginBadges(hostId: string | null, badges: PluginBadges): void {
  usePluginBadgesStore.setState((s) => ({ byHost: { ...s.byHost, [hostId ?? '']: badges } }))
}

/** Reads a host's badges, as when its plugins are first read; a host older than them has none. */
export async function loadPluginBadges(hostId: string | null): Promise<void> {
  try {
    receivePluginBadges(hostId, (await hostAt(hostId, 'plugins.badges', undefined)).badges)
  } catch {
    receivePluginBadges(hostId, {})
  }
}

/** The badges of one entry on several computers as one: their numbers together, else a dot. */
export function joinBadges(badges: readonly (PluginBadge | undefined)[]): PluginBadge | null {
  let count = 0
  let dot = false
  for (const badge of badges) {
    if (typeof badge === 'number') count += badge
    else if (badge) dot = true
  }
  return count > 0 ? count : dot ? true : null
}
