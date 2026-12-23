// The name and one line of an installed item, as its listing's card and page say them. Every place
// that shows an item by name reads it here or through `useListingText`, so they all agree.

import type { InstalledAvatarPack } from '@shared/avatar-packs'
import {
  itemText,
  listingIdOf,
  pluginContentsLocales,
  workflowLocalesToMarket,
  type CommunityItem,
  type ItemFilesText,
  type ItemText,
} from '@shared/market-community'
import { skillTitle, type MarketServer, type MarketSkill } from '@shared/marketplace'
import type { InstalledKettuPlugin, PluginContents } from '@shared/plugins'
import type { InstalledTheme, Theme } from '@shared/themes'
import type { WireWorkflowEntry, Workflow } from '@shared/workflow'
import { LOCAL_SCOPE, type HostScope } from '@renderer/stores/host-scope'
import type { MarketplaceStore } from '@renderer/stores/marketplace'

export type ListedItem = Pick<
  CommunityItem,
  'name' | 'description' | 'kind' | 'locales' | 'language'
>

/** A listing of the Kettu Marketplace, from its page or the directory the host last gave. */
export function listedItem(
  { communityListings, communityPages }: ListedState,
  id: string,
): ListedItem | null {
  const page = communityListings[id]?.listing
  if (page?.state === 'listed') return page.listing
  for (const pages of Object.values(communityPages)) {
    const found =
      pages.items.find((item) => item.id === id) ?? pages.yours.find((item) => item.id === id)
    if (found) return found
  }
  return null
}

export type ListedState = Pick<MarketplaceStore, 'communityListings' | 'communityPages'>

export const workflowFiles = (
  workflow: Pick<Workflow, 'name' | 'description' | 'locales'>,
): ItemFilesText => ({
  name: workflow.name,
  description: workflow.description,
  locales: workflowLocalesToMarket(workflow.locales),
})

export const pluginFiles = (contents: PluginContents): ItemFilesText => ({
  name: contents.title,
  description: contents.description,
  locales: pluginContentsLocales(contents),
})

export const themeFiles = (theme: Theme): ItemFilesText => ({
  name: theme.name,
  description: theme.description,
  locales: workflowLocalesToMarket(theme.locales),
})

export const packFiles = (pack: InstalledAvatarPack): ItemFilesText => ({
  name: pack.name,
  description: pack.description,
  locales: workflowLocalesToMarket(pack.locales),
})

/** One installed item with the listing it came from; none once the user made it their own. */
export interface InstalledSource {
  listingId: string | null
  files: ItemFilesText
}

export const workflowSource = (entry: WireWorkflowEntry): InstalledSource => ({
  listingId:
    entry.origin?.kind === 'community' && entry.edited !== true ? entry.origin.listingId : null,
  files: entry.workflow ? workflowFiles(entry.workflow) : { name: entry.name },
})

export const pluginSource = (
  plugin: Pick<InstalledKettuPlugin, 'source' | 'contents'>,
): InstalledSource => ({
  listingId: plugin.source.kind === 'kettu' ? plugin.source.id : null,
  files: pluginFiles(plugin.contents),
})

export const themeSource = (theme: InstalledTheme): InstalledSource => ({
  listingId: theme.marketplace?.listingId ?? null,
  files: themeFiles(theme.theme),
})

export const serverSource = (server: MarketServer): InstalledSource => ({
  listingId: server.source === 'kettu' ? listingIdOf(server.id) : null,
  files: { name: server.title },
})

export const skillSource = (skill: MarketSkill): InstalledSource => ({
  listingId: skill.source === 'kettu' ? listingIdOf(skill.id) : null,
  files: { name: skillTitle(skill), description: skill.description },
})

export interface InstalledText {
  workflow: (entry: WireWorkflowEntry) => ItemText
  plugin: (plugin: Pick<InstalledKettuPlugin, 'source' | 'contents'>) => ItemText
  theme: (theme: InstalledTheme) => ItemText
  server: (server: MarketServer) => ItemText
  skill: (skill: MarketSkill) => ItemText
  avatarPack: (pack: InstalledAvatarPack) => ItemText
}

/** The texts of installed items in `locale`, with the listings the given stores know. */
export function installedText(states: readonly ListedState[], locale: string): InstalledText {
  const read = ({ listingId, files }: InstalledSource): ItemText => {
    let listing: ListedItem | null = null
    if (listingId) {
      for (const state of states) {
        listing = listedItem(state, listingId)
        if (listing) break
      }
    }
    return itemText(listing, files, locale)
  }
  return {
    workflow: (entry) => read(workflowSource(entry)),
    plugin: (plugin) => read(pluginSource(plugin)),
    theme: (theme) => read(themeSource(theme)),
    server: (server) => read(serverSource(server)),
    skill: (skill) => read(skillSource(skill)),
    avatarPack: (pack) =>
      read({
        listingId: pack.source.kind === 'marketplace' ? pack.source.listingId : null,
        files: packFiles(pack),
      }),
  }
}

/** The same outside a component, from what the stores hold now. */
export function installedTextOf(scope: HostScope, locale: string): InstalledText {
  return installedText(
    [scope.useMarketplaceStore.getState(), LOCAL_SCOPE.useMarketplaceStore.getState()],
    locale,
  )
}
