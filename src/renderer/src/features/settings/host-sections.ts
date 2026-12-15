import {
  FLEET_UPDATE_ROW,
  fleetNodeRowId,
  resolveFleetUpdatesNavigation,
} from '@shared/fleet-harness-updates'
import { useSettingsHostStore } from '@renderer/stores/host-scope'
import {
  openSettings,
  openSettingsItem,
  openSettingsRow,
  useViewStore,
  type SettingsPart,
} from '@renderer/stores/view'
import { windowHost } from '@renderer/stores/window-host'

/** The sections that belong to a host, which the host picker switches. */
export const HOST_SECTIONS: ReadonlySet<SettingsPart> = new Set<SettingsPart>([
  'remote',
  'agents',
  'roles',
  'harnesses',
  'providers',
  'memory',
  'workflows',
  'bots',
  'devtools',
  'permissions',
  'artifacts',
  'usage',
  'storage',
  'advanced',
])

let picked = false

// Opened, Settings starts at the window's host, unless the way into it named a host.
useViewStore.subscribe((state, previous) => {
  if (!state.settings.open || previous.settings.open) return
  const named = picked
  picked = false
  if (named) return
  const host = windowHost()
  useSettingsHostStore.setState({ hostId: host.kind === 'one' ? host.hostId : null })
})

/** Opens the host's sections in Settings: the one shown if it is the host's, else Agents. */
export function openHostSettings(hostId: string | null): void {
  if (!useViewStore.getState().settings.open) picked = true
  useSettingsHostStore.setState({ hostId })
  const { section } = useViewStore.getState().settings
  openSettings(section && HOST_SECTIONS.has(section) ? section : 'agents')
}

/** Opens one of the host's sections at an item's own page, as a link from its thread does. */
export function openHostSettingsItem(
  hostId: string | null,
  section: SettingsPart,
  item: string | null,
): void {
  if (!useViewStore.getState().settings.open) picked = true
  useSettingsHostStore.setState({ hostId })
  openSettingsItem(section, item)
}

/** Opens one of the host's sections, or an item's page there, at a row, which flashes. */
export function openHostSettingsRow(
  hostId: string | null,
  section: SettingsPart,
  item: string | null,
  row: string,
): void {
  if (!useViewStore.getState().settings.open) picked = true
  useSettingsHostStore.setState({ hostId })
  openSettingsRow(section, item, row)
}

/** The row of an agent's page that holds its favorite models. */
export const FAVORITE_MODELS_ROW = 'favorite-models'

export { FLEET_UPDATE_ROW }

/** Opens the global Settings › Updates section and focuses the target task, computer, or header. */
export function openFleetUpdatesSettings(options?: {
  focusRow?: string
  hostId?: string | null
}): void {
  const focusRow =
    options?.focusRow ??
    (options?.hostId !== undefined ? fleetNodeRowId(options.hostId) : FLEET_UPDATE_ROW)
  const target = resolveFleetUpdatesNavigation(useSettingsHostStore.getState().hostId, focusRow)
  openHostSettingsRow(target.hostId, target.section, target.item, target.row)
}
