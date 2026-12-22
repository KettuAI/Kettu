// A plugin's page as the rest of the app names it: the title and icon of its entry in the sidebar,
// else those of the view it shows.

import type { IconSvgElement } from '@hugeicons/react'
import { PuzzleIcon } from '@hugeicons/core-free-icons'
import { languageText } from '@renderer/features/plugin-views/plugin-text'
import { usePluginSurfacesStore, type PluginSurface } from '@renderer/stores/plugin-surfaces'
import { pluginIcon } from './plugin-icon'

export interface PluginPlace {
  /** Null while the plugin's computer has not said, or once the plugin is off or gone. */
  surface: PluginSurface | null
  title: string | null
  icon: IconSvgElement
}

export function pluginPlace(
  { byHost }: Pick<ReturnType<typeof usePluginSurfacesStore.getState>, 'byHost'>,
  { hostId, pluginId, viewId }: { hostId: string | null; pluginId: string; viewId: string },
  locale: string,
): PluginPlace {
  const read = byHost[hostId ?? '']
  const surface = read?.plugins.find((plugin) => plugin.pluginId === pluginId)
  const view = surface?.views.find((item) => item.id === viewId)
  if (!surface || !view) return { surface: null, title: null, icon: PuzzleIcon }
  const entry = read?.slots['sidebar.page']?.find(
    ({ decl, plugin }) => plugin.pluginId === pluginId && decl.view === viewId,
  )?.decl
  return {
    surface,
    title: languageText(entry?.title ?? view.title, locale),
    icon: pluginIcon(entry?.icon ?? view.icon),
  }
}
