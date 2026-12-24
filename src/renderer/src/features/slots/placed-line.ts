// What a plugin's line outside the window leads to: a tile of the menu bar's panel or a line of the
// island was clicked, and the window came forward for it.

import { pluginSlotOf, type PluginSlotKey } from '@shared/plugin-slot-key'
import { hostAt } from '@renderer/lib/host'
import { currentLocale, i18n } from '@renderer/lib/i18n'
import { loadPluginSurfaces, usePluginSurfacesStore } from '@renderer/stores/plugin-surfaces'
import { sourceKey } from './choices'
import { pluginEntry } from './entry'
import { openPluginHome } from './plugin-home'
import { openLead } from './slot-items'

/** Both show what plugins on this computer say. */
const HOST = null

export async function openPlacedLine(key: PluginSlotKey, item?: string): Promise<void> {
  const known = () => usePluginSurfacesStore.getState().byHost['']?.slots
  if (!known()) await loadPluginSurfaces(HOST)
  const slots = known() ?? {}
  const source = [...(slots['tray.widget'] ?? []), ...(slots['island.item'] ?? [])].find(
    (found) => sourceKey(found) === key,
  )
  if (!source) return
  const entry = pluginEntry(source, HOST, i18n.language)
  const shows = await hostAt(HOST, 'plugins.slotItems', {
    ...pluginSlotOf(key),
    locale: currentLocale(),
  }).catch(() => null)
  const line = shows?.ok
    ? shows.items.find((found) => item === undefined || found.id === item)
    : undefined
  if (!line) return openPluginHome(entry.plugin)
  openLead(entry, line, { kind: 'item', ...(item === undefined ? {} : { id: item }) }, HOST)
}
