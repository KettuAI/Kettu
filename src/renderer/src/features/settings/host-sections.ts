import { isArchivedSettingsPlace } from '@shared/archived-filter'
import {
  FLEET_UPDATE_ROW,
  fleetNodeRowId,
  resolveFleetUpdatesNavigation,
} from '@shared/fleet-harness-updates'
import { useSettingsHostStore } from '@renderer/stores/host-scope'
import { isAway, otherHosts, useHostsStore } from '@renderer/stores/hosts'
import { guardSettingsNavigation } from '@renderer/stores/unsaved-guard'
import {
  clearArchivedFilter,
  openSettings,
  openSettingsItem,
  openSettingsRow,
  useViewStore,
  type SettingsPart,
} from '@renderer/stores/view'
import { settingsPlace } from '@shared/settings-places'
import { windowHost } from '@renderer/stores/window-host'

/** The sections that belong to a host, which the host picker switches. */
export const HOST_SECTIONS: ReadonlySet<SettingsPart> = new Set<SettingsPart>([
  'conversation',
  'agents',
  'roles',
  'harnesses',
  'providers',
  'memory',
  'workflows',
  'bots',
  'devtools',
  'artifacts',
  'remote',
  'ssh-servers',
  'permissions',
  'usage',
  'migration',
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

// Switching Settings to another host clears any Archived project filter aimed at the previous host.
useSettingsHostStore.subscribe((state, previous) => {
  if (state.hostId === previous.hostId) return
  const current = useViewStore.getState().archivedFilter
  if (current !== null && current.hostId !== state.hostId) {
    clearArchivedFilter()
  }
})

/** Opens the host's sections in Settings: the one shown if it is the host's, else Agents. */
export function openHostSettings(hostId: string | null): void {
  const currentSettings = useViewStore.getState().settings
  const currentHostId = useSettingsHostStore.getState().hostId
  const targetSection =
    currentSettings.section && HOST_SECTIONS.has(currentSettings.section)
      ? currentSettings.section
      : 'agents'
  const place = settingsPlace(targetSection, null)
  const leavesSettings =
    currentSettings.open &&
    (currentHostId !== hostId ||
      currentSettings.section !== place.section ||
      currentSettings.item !== place.item)
  const apply = (): void => {
    if (!useViewStore.getState().settings.open) picked = true
    useSettingsHostStore.setState({ hostId })
    const { section } = useViewStore.getState().settings
    openSettings(section && HOST_SECTIONS.has(section) ? section : 'agents')
  }
  if (leavesSettings) guardSettingsNavigation(apply)
  else apply()
}

export interface OpenHostSettingsItemOptions {
  /**
   * Optional project filter key (`project.path` or `ARCHIVED_NO_PROJECT_KEY`) when opening
   * Settings › Archived from a project's sidebar menu. Omit for direct entry points so Archived
   * opens unfiltered (`projectFilter = null`).
   */
  projectFilter?: string | null
}

/** Opens one of the host's sections at an item's own page, as a link from its thread does. */
export function openHostSettingsItem(
  hostId: string | null,
  section: SettingsPart,
  item: string | null,
  options?: OpenHostSettingsItemOptions,
): void {
  const currentSettings = useViewStore.getState().settings
  const currentHostId = useSettingsHostStore.getState().hostId
  const place = settingsPlace(section, item)
  const leavesSettings =
    currentSettings.open &&
    (currentHostId !== hostId ||
      currentSettings.section !== place.section ||
      currentSettings.item !== place.item)
  const apply = (): void => {
    if (!useViewStore.getState().settings.open) picked = true
    useSettingsHostStore.setState({ hostId })
    if (isArchivedSettingsPlace(place)) {
      openSettingsItem(section, item, {
        archivedFilter: {
          hostId,
          projectFilter: options?.projectFilter ?? null,
        },
      })
    } else {
      openSettingsItem(section, item)
    }
  }
  if (leavesSettings) guardSettingsNavigation(apply)
  else apply()
}

/**
 * Opens a computer's page from one of its own entries, such as its menu in the sidebar, with the
 * host's sections switched to it too, so that a change made next is not made on another computer.
 * One that is away cannot be set, so only its page opens.
 */
export function openComputerSettings(hostId: string | null): void {
  const host = otherHosts(useHostsStore.getState()).find((other) => other.id === hostId)
  if (hostId === null || (host && !isAway(host.connection))) {
    openHostSettingsItem(hostId, 'hosts', hostId)
  } else {
    openSettingsItem('hosts', hostId)
  }
}

/** Opens one of the host's sections, or an item's page there, at a row, which flashes. */
export function openHostSettingsRow(
  hostId: string | null,
  section: SettingsPart,
  item: string | null,
  row: string,
): void {
  const currentSettings = useViewStore.getState().settings
  const currentHostId = useSettingsHostStore.getState().hostId
  const place = settingsPlace(section, item)
  const leavesSettings =
    currentSettings.open &&
    (currentHostId !== hostId ||
      currentSettings.section !== place.section ||
      currentSettings.item !== place.item)
  const apply = (): void => {
    if (!useViewStore.getState().settings.open) picked = true
    useSettingsHostStore.setState({ hostId })
    openSettingsRow(section, item, row)
  }
  if (leavesSettings) guardSettingsNavigation(apply)
  else apply()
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
