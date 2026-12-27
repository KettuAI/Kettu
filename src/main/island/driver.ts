// Registers the macOS Dynamic Island as a Tier 3 native plugin driver and keeps its
// enabled state in sync with settings.notifications.island without re-entrant loops.

import { DYNAMIC_ISLAND_PLUGIN_ID } from '@shared/native-plugins'
import type { Logger } from '../log'
import type { ClientNativePluginHost } from '../native-plugins/host'
import type { SettingsStore } from '../settings'
import type { IslandBridge } from './bridge'

export interface IslandDriverBinding {
  syncFromSettings: (enabled: boolean) => void
}

export function registerIslandDriver(deps: {
  nativePlugins: Pick<
    ClientNativePluginHost,
    'registerDriver' | 'isInstalled' | 'isEnabled' | 'setEnabled'
  >
  settings: Pick<SettingsStore, 'get' | 'update'>
  island: Pick<IslandBridge, 'state' | 'settingsChanged' | 'retry' | 'stopAndWait'>
  log: Pick<Logger, 'warn'>
}): IslandDriverBinding {
  let syncingSetting = false
  const { nativePlugins, settings, island, log } = deps

  nativePlugins.registerDriver({
    id: DYNAMIC_ISLAND_PLUGIN_ID,
    getRunState: () => island.state(),
    sync: ({ installed, enabled }) => {
      const active = installed && enabled
      if (settings.get().notifications.island !== active) {
        syncingSetting = true
        try {
          settings.update({ notifications: { island: active } })
        } finally {
          syncingSetting = false
        }
      }
      island.settingsChanged()
    },
    restart: async ({ installed, enabled }) => {
      if (!installed) return
      if (enabled && !settings.get().notifications.island) {
        syncingSetting = true
        try {
          settings.update({ notifications: { island: true } })
        } finally {
          syncingSetting = false
        }
      }
      if (island.state().state === 'failed') {
        island.retry()
        return
      }
      await island.stopAndWait()
      island.settingsChanged()
    },
    stop: async () => {
      await island.stopAndWait()
    },
  })

  return {
    syncFromSettings(enabled) {
      if (
        !syncingSetting &&
        nativePlugins.isInstalled(DYNAMIC_ISLAND_PLUGIN_ID) &&
        nativePlugins.isEnabled(DYNAMIC_ISLAND_PLUGIN_ID) !== enabled
      ) {
        void nativePlugins.setEnabled(DYNAMIC_ISLAND_PLUGIN_ID, enabled).catch((error: unknown) => {
          log.warn(`Failed to sync Dynamic Island enabled state: ${String(error)}`)
        })
      }
    },
  }
}
