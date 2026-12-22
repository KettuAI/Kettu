// The sidebar's pages: Kettu's own and those of plugins, one list with the same fields. A plugin
// that several computers have gives one page, whose view a menu on the page moves between them.

import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { PluginBadge } from '@shared/plugin-slots'
import type { SidebarPage } from '@shared/settings'
import type { PluginSidebarPage } from '@shared/sidebar-pages'
import { joinBadges, usePluginBadgesStore } from '@renderer/stores/plugin-badges'
import { openPluginMain } from '@renderer/stores/plugin-page'
import type { MainView } from '@renderer/stores/view'
import { pluginEntry, type SlotEntry } from './entry'
import { useOwnPages } from './own-slots'
import { useWindowSources, type PlacedSource } from './use-entries'

export interface SidebarPageEntry extends SlotEntry {
  key: SidebarPage
  /** Whether the main area shows it. */
  shows: (main: MainView) => boolean
  /** What a plugin's script says waits there. */
  badge: PluginBadge | null
}

/** The page of one entry, which each of `placed` gives on a computer of its own. */
function pluginPage(
  key: PluginSidebarPage,
  placed: readonly PlacedSource[],
  badge: PluginBadge | null,
  locale: string,
): SidebarPageEntry {
  const first = placed[0]!
  const { hostId } = first
  const { pluginId } = first.plugin
  const viewId = first.decl.view!
  return {
    ...pluginEntry(first, hostId, locale),
    key,
    open: () => openPluginMain({ hostId, pluginId, viewId }),
    shows: (main) =>
      main.kind === 'plugin-page' && main.pluginId === pluginId && main.viewId === viewId,
    badge,
  }
}

/** Every page there is now, Kettu's first and each plugin's after, whatever order the user gave. */
export function useSidebarPages(): SidebarPageEntry[] {
  const { i18n } = useTranslation(['sidebar', 'usage', 'remoteDesktop'])
  const own = useOwnPages()
  const sources = useWindowSources('sidebar.page')
  const badges = usePluginBadgesStore((s) => s.byHost)

  const locale = i18n.language
  const added = useMemo(() => {
    return [...sources].map(([key, placed]) => {
      const badge = joinBadges(
        placed.map(
          ({ hostId, decl, plugin }) => badges[hostId ?? '']?.[plugin.pluginId]?.[decl.id],
        ),
      )
      return pluginPage(key, placed, badge, locale)
    })
  }, [sources, badges, locale])

  return [
    ...own.map((page): SidebarPageEntry => ({
      key: page.key,
      id: page.key,
      label: page.label(),
      icon: page.icon,
      open: page.open,
      plugin: null,
      shows: page.shows,
      badge: null,
    })),
    ...added,
  ]
}
