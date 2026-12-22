// Whether a plugin's entry shows. An entry comes shown or only offered, and the user's choice
// overrides that. Where the user also arranges a place, as the sidebar or the toolbar, the list of
// that place says it, so one entry is never both listed and off.

import { useCallback } from 'react'
import { DEFAULT_SETTINGS, type SettingsFile, type SettingsPatch } from '@shared/settings'
import { pluginSlotKey, type PluginSlotKey } from '@shared/plugin-slot-key'
import type { PluginSlotDecl, PluginSlotId } from '@shared/plugin-slots'
import { pluginWidgetMeta } from '@shared/tray-widgets'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useSettingsStore } from '@renderer/stores/settings'

type Appearance = SettingsFile['appearance']

/** An entry as far as a choice about it goes. */
export interface ChosenEntry {
  decl: Pick<PluginSlotDecl, 'slot' | 'id'>
  plugin: { pluginId: string }
  offered: boolean
}

export function sourceKey({ decl, plugin }: Pick<ChosenEntry, 'decl' | 'plugin'>): PluginSlotKey {
  return pluginSlotKey(plugin.pluginId, decl.id)
}

/** Whether an entry shows. */
export function entryShown(
  appearance: Appearance,
  slot: PluginSlotId,
  key: PluginSlotKey,
  offered: boolean,
): boolean {
  switch (slot) {
    case 'sidebar.page':
      return !appearance.sidebarHidden.includes(key)
    case 'topbar.action':
      return (
        (appearance.toolbarLeft.includes(key) || appearance.toolbarRight.includes(key)) &&
        !appearance.toolbarHidden.includes(key)
      )
    case 'tray.widget':
      return appearance.trayWidgets.some((item) => item.kind === key)
    default:
      return appearance.pluginSlots[key] ?? !offered
  }
}

const without = <T>(list: readonly T[], item: T): T[] => list.filter((other) => other !== item)

/** The change of the settings that shows an entry or takes it away. */
export function showEntryPatch(
  appearance: Appearance,
  slot: PluginSlotId,
  key: PluginSlotKey,
  shown: boolean,
  offered: boolean,
): SettingsPatch {
  switch (slot) {
    case 'sidebar.page': {
      const others = without(appearance.sidebarHidden, key)
      return { appearance: { sidebarHidden: shown ? others : [...others, key] } }
    }
    case 'topbar.action': {
      const { toolbarLeft, toolbarRight } = appearance
      const toolbarHidden = without(appearance.toolbarHidden, key)
      if (!shown) return { appearance: { toolbarHidden: [...toolbarHidden, key] } }
      return toolbarLeft.includes(key) || toolbarRight.includes(key)
        ? { appearance: { toolbarHidden } }
        : { appearance: { toolbarHidden, toolbarLeft, toolbarRight: [...toolbarRight, key] } }
    }
    case 'tray.widget': {
      const others = appearance.trayWidgets.filter((item) => item.kind !== key)
      const size = pluginWidgetMeta(key).defaultSize
      return { appearance: { trayWidgets: shown ? [...others, { kind: key, size }] : others } }
    }
    default: {
      // A choice that is how the entry comes is dropped, so the plugin may change its mind.
      const pluginSlots = { ...appearance.pluginSlots, [key]: shown }
      if (shown === !offered) delete pluginSlots[key]
      return { appearance: { pluginSlots } }
    }
  }
}

export function setEntryShown(source: ChosenEntry, shown: boolean): void {
  const { settings, update } = useSettingsStore.getState()
  const { slot } = source.decl
  const patch = showEntryPatch(settings.appearance, slot, sourceKey(source), shown, source.offered)
  update(patch).catch((error: unknown) => toast(errorMessage(error)))
}

const NONE = DEFAULT_SETTINGS.appearance

/** Tells of each entry whether it shows, and changes with the user's choices. */
export function useEntryShown(): (source: ChosenEntry) => boolean {
  const appearance = useSettingsStore((s) => s.settings?.appearance) ?? NONE
  return useCallback(
    (source) => entryShown(appearance, source.decl.slot, sourceKey(source), source.offered),
    [appearance],
  )
}
