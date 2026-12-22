// The sidebar's pages: Kettu's own and those of plugins, one list with the same fields. A plugin
// that several computers have gives one page, whose view a menu on the page moves between them.

import { useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { PluginBadge } from '@shared/plugin-slots'
import type { SidebarPage } from '@shared/settings'
import { pluginSidebarPage, type PluginSidebarPage } from '@shared/sidebar-pages'
import { languageText, surfaceTitle } from '@renderer/features/plugin-views/plugin-text'
import { joinBadges, usePluginBadgesStore } from '@renderer/stores/plugin-badges'
import { openPluginMain } from '@renderer/stores/plugin-page'
import {
  ensurePluginSurfaces,
  usePluginSurfacesStore,
  type PluginSlotSource,
} from '@renderer/stores/plugin-surfaces'
import type { MainView } from '@renderer/stores/view'
import { useWindowHosts } from '@renderer/stores/window-host'
import type { SlotEntry, SlotPlugin } from './entry'
import { useOwnPages } from './own-slots'
import { pluginIcon } from './plugin-icon'
import { useSlotHosts } from './use-slot-hosts'

export interface SidebarPageEntry extends SlotEntry {
  key: SidebarPage
  /** Whether the main area shows it. */
  shows: (main: MainView) => boolean
  /** What a plugin's script says waits there. */
  badge: PluginBadge | null
}

type Placed = PluginSlotSource & { hostId: string | null }

/** The page of one entry, which each of `placed` gives on a computer of its own. */
function pluginPage(
  key: PluginSidebarPage,
  placed: readonly Placed[],
  badge: PluginBadge | null,
  locale: string,
): SidebarPageEntry {
  const { decl, plugin: surface, hostId } = placed[0]!
  const plugin: SlotPlugin = { hostId, title: surfaceTitle(surface, locale), surface }
  const { pluginId } = surface
  const viewId = decl.view!
  const view = surface.views.find((item) => item.id === viewId)
  return {
    key,
    id: decl.id,
    label: languageText(decl.title, locale),
    icon: pluginIcon(decl.icon ?? view?.icon),
    ...(decl.description ? { description: languageText(decl.description, locale) } : {}),
    open: () => openPluginMain({ hostId, pluginId, viewId }),
    group: plugin.title,
    plugin,
    shows: (main) =>
      main.kind === 'plugin-page' && main.pluginId === pluginId && main.viewId === viewId,
    badge,
  }
}

/** Every page there is now, Kettu's first and each plugin's after, whatever order the user gave. */
export function useSidebarPages(): SidebarPageEntry[] {
  const { i18n } = useTranslation(['sidebar', 'usage', 'remoteDesktop'])
  const own = useOwnPages()
  // A computer that went away keeps its pages: opening one says so better than a row that jumps.
  const hosts = useWindowHosts()
  const reached = useSlotHosts()
  const byHost = usePluginSurfacesStore((s) => s.byHost)
  const badges = usePluginBadgesStore((s) => s.byHost)
  useEffect(() => reached.forEach(ensurePluginSurfaces), [reached])

  const locale = i18n.language
  const added = useMemo(() => {
    const pages = new Map<PluginSidebarPage, Placed[]>()
    for (const hostId of hosts) {
      for (const source of byHost[hostId ?? '']?.slots['sidebar.page'] ?? []) {
        const key = pluginSidebarPage(source.plugin.pluginId, source.decl.id)
        pages.set(key, [...(pages.get(key) ?? []), { ...source, hostId }])
      }
    }
    return [...pages].map(([key, placed]) => {
      const badge = joinBadges(
        placed.map(
          ({ hostId, decl, plugin }) => badges[hostId ?? '']?.[plugin.pluginId]?.[decl.id],
        ),
      )
      return pluginPage(key, placed, badge, locale)
    })
  }, [hosts, byHost, badges, locale])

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
