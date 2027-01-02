// The sidebar's pages: Kettu's own and those of plugins, one list with the same fields. A plugin
// that several computers have gives one page, whose view a menu on the page moves between them.

import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { PluginBadge } from '@shared/plugin-slots'
import type { SidebarPage } from '@shared/settings'
import { disambiguateSidebarPluginEntries, type PluginSidebarPage } from '@shared/sidebar-pages'
import type { PartName } from '@renderer/features/shell/parts'
import { joinBadges, usePluginBadgesStore } from '@renderer/stores/plugin-badges'
import { openPluginMain } from '@renderer/stores/plugin-page'
import type { MainView } from '@renderer/stores/view'
import { useHostName } from '@renderer/stores/window-host'
import { pluginEntry, type SlotEntry } from './entry'
import { useOwnPages } from './own-slots'
import { useWindowSources, type PlacedSource } from './use-entries'

export interface SidebarPageEntry extends SlotEntry {
  key: SidebarPage
  /** What `open` needs the code of. */
  part: PartName
  /** Whether the main area shows it. */
  shows: (main: MainView) => boolean
  /** What a plugin's script says waits there. */
  badge: PluginBadge | null
  /** Host computer name(s) shown when multiple sidebar entries share the same display name. */
  hostLabel?: string
  /** Disambiguated tooltip/title with host computer name(s) appended when duplicate. */
  title?: string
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
    part: 'plugin-page',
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
  const hostName = useHostName()

  const locale = i18n.language
  const raw = useMemo(() => {
    return [...sources].map(([key, placed]) => {
      const badge = joinBadges(
        placed.map(
          ({ hostId, decl, plugin }) => badges[hostId ?? '']?.[plugin.pluginId]?.[decl.id],
        ),
      )
      return {
        entry: pluginPage(key, placed, badge, locale),
        hostNames: placed.map(({ hostId }) => hostName(hostId)),
      }
    })
  }, [sources, badges, locale, hostName])

  const ownEntries = own.map((page): SidebarPageEntry => ({
    key: page.key,
    id: page.key,
    label: page.label(),
    icon: page.icon,
    open: page.open,
    part: page.part,
    plugin: null,
    shows: page.shows,
    badge: null,
  }))
  const disambiguated = disambiguateSidebarPluginEntries(
    raw.map(({ entry, hostNames }) => ({ label: entry.label, hostNames })),
    ownEntries.map((entry) => entry.label),
  )

  return [
    ...ownEntries,
    ...raw.map(({ entry }, index) => ({
      ...entry,
      ...disambiguated[index],
    })),
  ]
}
