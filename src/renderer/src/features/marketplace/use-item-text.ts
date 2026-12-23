// The names of Marketplace items in components: a listing's, with what is installed of it, and an
// installed item's, with its listing.

import { useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import {
  itemText,
  mergeCommunityLocales,
  type CommunityItem,
  type ItemText,
} from '@shared/market-community'
import { guessListingLanguage, textInLanguage } from '@shared/listing-locale'
import type { Workflow } from '@shared/workflow'
import { useMarketplaceCatalogOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { LOCAL_SCOPE, useHostScope } from '@renderer/stores/host-scope'
import { useThemesStore } from '@renderer/stores/themes'
import {
  installedText,
  pluginFiles,
  pluginSource,
  serverSource,
  skillSource,
  themeFiles,
  themeSource,
  workflowFiles,
  workflowSource,
  type InstalledSource,
  type InstalledText,
} from './installed-text'
import { useInstalledPlugins, usePluginOfListing } from './plugin-hooks'
import { useInstalledListingTheme, useInstalledThemesForHost } from './theme-hooks'
import { useListingWorkflow, useWorkflows } from './workflow-actions'

type Listing = Pick<CommunityItem, 'id' | 'kind' | 'name' | 'description' | 'locales' | 'language'>

/**
 * A listing's name and one line, and the listing with its author's text in it. `workflow` is the
 * listing's own file where the page has read it; else what is installed of the listing answers,
 * unless it is shown as others see it.
 */
export function useListingText<T extends Listing>(
  listing: T,
  options: { workflow?: Workflow | null; preview?: boolean } = {},
): ItemText & { listing: T } {
  const { i18n } = useTranslation('marketplace')
  const idOf = (kind: Listing['kind']) =>
    !options.preview && listing.kind === kind ? listing.id : null
  const added = useListingWorkflow(idOf('workflow'))
  const plugin = usePluginOfListing(idOf('agent-plugin'))
  const theme = useInstalledListingTheme(idOf('theme'))
  const workflow = options.workflow ?? (added?.edited ? null : added?.workflow)
  const files = workflow
    ? workflowFiles(workflow)
    : plugin
      ? pluginFiles(plugin.contents)
      : theme
        ? themeFiles(theme.theme)
        : null
  return {
    ...itemText(listing, files, i18n.language),
    listing: mergeCommunityLocales(listing, files?.locales),
  }
}

/** The names and one lines of installed items, kept current as their listings are read. */
export function useInstalledText(): InstalledText {
  const { i18n } = useTranslation('marketplace')
  const { useMarketplaceStore } = useHostScope()
  const locale = i18n.language
  const communityListings = useMarketplaceStore((s) => s.communityListings)
  const communityPages = useMarketplaceStore((s) => s.communityPages)
  const localListings = LOCAL_SCOPE.useMarketplaceStore((s) => s.communityListings)
  const localPages = LOCAL_SCOPE.useMarketplaceStore((s) => s.communityPages)
  return useMemo(
    () =>
      installedText(
        [
          { communityListings, communityPages },
          { communityListings: localListings, communityPages: localPages },
        ],
        locale,
      ),
    [communityListings, communityPages, localListings, localPages, locale],
  )
}

/** Whether an item's own files have its name in `locale`, so its listing has nothing to add. */
function namedIn({ files }: InstalledSource, locale: string): boolean {
  const names = Object.fromEntries(
    Object.entries(files.locales ?? {}).map(([key, entry]) => [key, entry.title ?? '']),
  )
  if (textInLanguage(names, locale)) return true
  const original = guessListingLanguage(files.name)
  return original !== null && Boolean(textInLanguage({ [original]: files.name }, locale))
}

const READS = 3

/**
 * Reads the listings of installed items whose files have no name in the language shown, so the
 * lists of what is installed can name them as their cards do. Each is read once.
 */
export function useInstalledListings(enabled = true): void {
  const { i18n } = useTranslation('marketplace')
  const scope = useHostScope()
  const { useMarketplaceStore, useSettingsStore } = scope
  const catalogOff = useMarketplaceCatalogOffHere()
  const kept = useSettingsStore((s) => s.settings.marketplace)
  const plugins = useInstalledPlugins()
  const { entries } = useWorkflows()
  const localThemes = useThemesStore((s) => s.state.installed)
  const hostThemes = useInstalledThemesForHost(scope.hostId)
  const themes = scope.hostId === null ? localThemes : hostThemes
  const wanted =
    enabled && !catalogOff
      ? [
          ...kept.mcp.map(serverSource),
          ...kept.skills.map(skillSource),
          ...(plugins ?? []).map(pluginSource),
          ...entries.map(workflowSource),
          ...themes.map(themeSource),
        ]
          .filter((source) => source.listingId && !namedIn(source, i18n.language))
          .map((source) => source.listingId!)
          .sort()
          .join('\n')
      : ''
  useEffect(() => {
    if (!wanted) return
    const ids = [...new Set(wanted.split('\n'))]
    let live = true
    let next = 0
    const read = async () => {
      while (live && next < ids.length) {
        await useMarketplaceStore.getState().loadCommunityListing(ids[next++]!)
      }
    }
    void Promise.all(Array.from({ length: READS }, read))
    return () => {
      live = false
    }
  }, [wanted, useMarketplaceStore])
}
