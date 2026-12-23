// What a listing's page says beside its actions: its share link, the installed version, and the
// Kettu it needs.

import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { CommunityNeeds } from '@shared/market-community'
import type { MarketListing } from '@shared/market-publish'
import { useMarketplaceCatalogOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { useHostScope } from '@renderer/stores/host-scope'

/**
 * The listing an installed item came from, read once for its page; null while it is not known and
 * where the catalog is off, which sends nothing.
 */
export function useSourceListing(listingId: string | null): MarketListing | null {
  const { useMarketplaceStore } = useHostScope()
  const catalogOff = useMarketplaceCatalogOffHere()
  const page = useMarketplaceStore((s) =>
    listingId ? s.communityListings[listingId]?.listing : undefined,
  )
  useEffect(() => {
    if (listingId && !catalogOff) {
      void useMarketplaceStore.getState().loadCommunityListing(listingId)
    }
  }, [listingId, catalogOff, useMarketplaceStore])
  return page?.state === 'listed' ? page.listing : null
}

/** The installed version, and the newer one the listing has. */
export function useInstalledLine(): (
  version: string | null | undefined,
  update: string | null,
) => string | null {
  const { t } = useTranslation('marketplace')
  return (version, update) => {
    if (!version) return null
    return update
      ? t('share.installedUpdate', { version, update })
      : t('share.installed', { version })
  }
}

/** The Kettu a listing needs when the host's is older; null when it will do or cannot be told. */
export function useNeededKettu(listing: MarketListing, enabled: boolean): CommunityNeeds | null {
  const scope = useHostScope()
  const { id, version, kind } = listing
  const asks = enabled && (kind === 'agent-plugin' || kind === 'theme')
  const key = `${id}|${version}`
  const [read, setRead] = useState<{ key: string; needs: CommunityNeeds } | null>(null)
  useEffect(() => {
    if (!asks) return
    let live = true
    scope
      .request('market.communityNeeds', { id })
      .then((needs) => live && setRead({ key, needs }))
      // The install checks the version itself, so a page that cannot tell offers it as before.
      .catch(() => {})
    return () => {
      live = false
    }
  }, [scope, id, key, asks])
  return asks && read?.key === key && read.needs.kettu !== null ? read.needs : null
}
