// A work of the Kettu Marketplace where something else is about it, such as a piece of feedback:
// its tile, its name, and whether it is on this computer.

import { useEffect } from 'react'
import type { MarketListingRef } from '@shared/market-people'
import { useHostScope } from '@renderer/stores/host-scope'
import { ListingTile } from './market-tiles'
import { communitySubject, type TileSize } from './tile-art'
import { ItemTile } from './tiles'
import { useListingLooks } from './use-work'

/** Known by its looks where it is a theme, a pack or a Bot, for which its listing is read once. */
export function WorkTile({ work, size = 'row' }: { work: MarketListingRef; size?: TileSize }) {
  const { useMarketplaceStore } = useHostScope()
  const item = useListingLooks(work.id)
  const looks =
    work.kind === 'theme' ||
    work.kind === 'avatar-pack' ||
    work.kind === 'bot-template' ||
    work.kind === 'agent-plugin'
  useEffect(() => {
    if (!item && looks) void useMarketplaceStore.getState().loadCommunityListing(work.id)
  }, [item, looks, work.id, useMarketplaceStore])
  return item ? (
    <ListingTile item={item} size={size} />
  ) : (
    <ItemTile subject={communitySubject({ ...work, icon: null })} size={size} />
  )
}
