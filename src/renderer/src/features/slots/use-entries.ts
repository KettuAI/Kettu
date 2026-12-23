// The entries of a slot that show for what is in front of the user: a plugin's own conditions, and
// the user's choice, decide it.

import { useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { PluginSlotKey } from '@shared/plugin-slot-key'
import { slotShows, type PluginSlotFacts, type PluginSlotId } from '@shared/plugin-slots'
import {
  ensurePluginSurfaces,
  usePluginSurfacesStore,
  useSlotSources,
  type PluginSlotSource,
} from '@renderer/stores/plugin-surfaces'
import { useWindowHosts } from '@renderer/stores/window-host'
import { sourceKey, useEntryShown } from './choices'
import { pluginEntry, type PluginEntry } from './entry'
import { useReachedHosts } from './use-slot-hosts'

const NONE: readonly PluginEntry[] = []

/**
 * The entries plugins on `hostId` put into the slot. Without `facts` none has a condition that
 * matters there; with null there is nothing one could be for.
 */
export function usePluginEntries(
  slot: PluginSlotId,
  hostId: string | null,
  facts?: PluginSlotFacts | null,
): readonly PluginEntry[] {
  const { i18n } = useTranslation('plugin-views')
  const sources = useSlotSources(slot, hostId)
  const shown = useEntryShown()
  const locale = i18n.language
  const entries = useMemo(
    () => (sources.length === 0 ? NONE : sources.map((item) => pluginEntry(item, hostId, locale))),
    [sources, hostId, locale],
  )
  if (entries.length === 0 || facts === null) return NONE
  return entries.filter(
    ({ source }) => shown(source) && (facts === undefined || slotShows(source.decl, facts)),
  )
}

export type PlacedSource = PluginSlotSource & { hostId: string | null }

/**
 * The entries of a slot of the window itself, by key, each with every computer of the window whose
 * plugin gives it. A computer that went away keeps its entries: using one says so better than a
 * list that jumps.
 */
export function useWindowSources(
  slot: PluginSlotId,
): ReadonlyMap<PluginSlotKey, readonly PlacedSource[]> {
  return useSourcesOn(slot, useWindowHosts())
}

function useSourcesOn(
  slot: PluginSlotId,
  hosts: readonly (string | null)[],
): ReadonlyMap<PluginSlotKey, readonly PlacedSource[]> {
  const reached = useReachedHosts(hosts)
  const byHost = usePluginSurfacesStore((s) => s.byHost)
  useEffect(() => reached.forEach(ensurePluginSurfaces), [reached])
  return useMemo(() => {
    const all = new Map<PluginSlotKey, PlacedSource[]>()
    for (const hostId of hosts) {
      for (const source of byHost[hostId ?? '']?.slots[slot] ?? []) {
        const key = sourceKey(source)
        all.set(key, [...(all.get(key) ?? []), { ...source, hostId }])
      }
    }
    return all
  }, [hosts, byHost, slot])
}

/** The same as entries, each on the first computer that has it, whether they show or not. */
export function useWindowEntries(slot: PluginSlotId): readonly PluginEntry[] {
  const { i18n } = useTranslation('plugin-views')
  const sources = useWindowSources(slot)
  const locale = i18n.language
  return useMemo(
    () =>
      sources.size === 0
        ? NONE
        : [...sources.values()].map(([first]) => pluginEntry(first!, first!.hostId, locale)),
    [sources, locale],
  )
}

/** Those of them that show. */
export function useShownWindowEntries(slot: PluginSlotId): readonly PluginEntry[] {
  const shown = useEntryShown()
  const entries = useWindowEntries(slot)
  return useMemo(() => entries.filter(({ source }) => shown(source)), [entries, shown])
}

/** An entry on one of the computers it is on. */
export interface HostEntry {
  entry: PluginEntry
  /** Another of the computers asked about has it too. */
  shared: boolean
}

/** The entries that show on `hosts`, each once for every one of them that has it. */
export function useShownHostEntries(
  slot: PluginSlotId,
  hosts: readonly (string | null)[],
): readonly HostEntry[] {
  const { i18n } = useTranslation('plugin-views')
  const shown = useEntryShown()
  const sources = useSourcesOn(slot, hosts)
  const locale = i18n.language
  return useMemo(
    () =>
      [...sources.values()].flatMap((copies) =>
        copies.filter(shown).map((source) => ({
          entry: pluginEntry(source, source.hostId, locale),
          shared: copies.length > 1,
        })),
      ),
    [sources, shown, locale],
  )
}
