// A work of the Kettu Marketplace where something else is about it, such as a piece of feedback:
// its name, whether it is on this computer, and the way to its page and to its newer version.

import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { communityName, listingIdOf } from '@shared/market-community'
import type { MarketListingRef } from '@shared/market-people'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace } from '@renderer/stores/view'
import {
  collectUpdateCandidates,
  readUpdateSources,
  runUpdates,
  type UpdateCandidate,
} from './installed-updates'
import type { ListingLooks } from './market-tiles'
import { itemKey, updateFor } from './model'
import { useListingCard } from './card-get'
import { useListingPack } from './use-listing-pack'
import { usePluginOfListing } from './plugin-hooks'
import { useInstalledListingTheme } from './theme-hooks'
import { currentMarketTab } from './use-step-back'
import { useListingWorkflow } from './workflow-actions'

/** A work's name in the language shown. */
export function useWorkName(): (work: Pick<MarketListingRef, 'name' | 'locales'>) => string {
  const { i18n } = useTranslation('marketplace')
  return (work) => communityName(work, i18n.language)
}

export function openWork(id: string): void {
  openMarketplace({ item: itemKey({ kind: 'community', id }), tab: currentMarketTab() })
}

/** What a listing's tile is drawn from, once its page or a list with it was read. */
export function useListingLooks(id: string): ListingLooks | null {
  const { useMarketplaceStore } = useHostScope()
  const page = useMarketplaceStore((s) => s.communityListings[id]?.listing)
  const item = useMarketplaceStore((s) => {
    for (const { items, yours } of Object.values(s.communityPages)) {
      const found = items.find((one) => one.id === id) ?? yours.find((one) => one.id === id)
      if (found) return found
    }
    return null
  })
  return useMemo(
    () =>
      page?.state === 'listed'
        ? {
            ...page.listing,
            icon: page.icon,
            iconImage: page.listing.icon,
            avatarPackPreviews: page.avatarPackPreviews,
          }
        : item,
    [page, item],
  )
}

export interface WorkHere {
  /** The version on this computer; null when it is not here. */
  version: string | null
  /** The newer one it can be updated to. */
  update: string | null
}

export function useWorkHere(id: string): WorkHere {
  const { useMarketplaceStore, useSettingsStore } = useHostScope()
  const plugin = usePluginOfListing(id)
  const workflow = useListingWorkflow(id)
  const theme = useInstalledListingTheme(id)
  const pack = useListingPack(id)
  const card = useListingCard(id)
  const kept = useSettingsStore((s) => {
    const { mcp, skills } = s.settings.marketplace
    const own = [...skills, ...mcp].find(
      (item) => item.source === 'kettu' && listingIdOf(item.id) === id,
    )
    return own ? (own.version ?? '') : null
  })
  const standing = useMarketplaceStore((s) => s.communityInstalled?.standings[id])
  if (plugin) {
    return {
      version: plugin.contents.version ?? '',
      update: plugin.availableUpdate?.version ?? null,
    }
  }
  const origin = workflow?.origin?.kind === 'community' ? workflow.origin.version : null
  const packed = pack?.source.kind === 'marketplace' ? pack.source.version : null
  const version = origin ?? theme?.marketplace?.version ?? packed ?? card?.version ?? kept
  if (version === null || version === undefined) return { version: null, update: null }
  return { version, update: updateFor(standing, version) }
}

/** Updates the copy here as Update all does; opens the work's page when the update asks first. */
export function useUpdateWork(id: string): () => Promise<void> {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const plugin = usePluginOfListing(id)
  const theme = useInstalledListingTheme(id)
  const card = useListingCard(id)
  return async () => {
    const src = readUpdateSources(scope.hostId, currentLocale(), t)
    const own = (item: UpdateCandidate): boolean =>
      item.key === `plugin:${plugin?.id}` ||
      item.key === `theme:${theme?.id}` ||
      item.key === `card:${card?.ref}` ||
      ['skill:', 'mcp:'].some(
        (prefix) =>
          item.key.startsWith(prefix) && listingIdOf(item.key.slice(prefix.length)) === id,
      )
    const candidate = src ? collectUpdateCandidates(src).find(own) : undefined
    if (!candidate) return openWork(id)
    try {
      await runUpdates([candidate], t)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    }
  }
}
