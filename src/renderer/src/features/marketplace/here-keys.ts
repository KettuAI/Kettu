// Which of the things the Marketplace lists are on the computer shown already.

import { useMemo } from 'react'
import { avatarPackHostKey, useAvatarPacksStore } from '@renderer/stores/avatar-packs'
import { useHostScope } from '@renderer/stores/host-scope'
import { useCards } from '@renderer/stores/market-cards'
import { useBotTemplates, useMarketRoles } from '@renderer/stores/market-templates'
import { useComputerThings } from './computer-things'
import { presenceKeyOf, type DiscoverEntry } from './discover-model'
import { useInstalledThemesForHost } from './theme-hooks'

export interface HereKeys {
  has: (entry: DiscoverEntry) => boolean
}

export function useHereKeys(): HereKeys {
  const { hostId } = useHostScope()
  const { things } = useComputerThings()
  const themes = useInstalledThemesForHost(hostId)
  const packs = useAvatarPacksStore((s) => s.packsByHost[avatarPackHostKey(hostId)])
  const cards = useCards(hostId)
  const botTemplates = useBotTemplates(hostId)
  const marketRoles = useMarketRoles(hostId)
  const mine = things.get(hostId)
  return useMemo(() => {
    const keys = new Set((mine ?? []).map((thing) => thing.key))
    // Themes, avatar packs, cards, and templates are tracked by the listing each came from.
    const listings = new Set<string>()
    for (const theme of themes) if (theme.marketplace) listings.add(theme.marketplace.listingId)
    for (const { source } of packs ?? []) {
      if (source.kind === 'marketplace') listings.add(source.listingId)
    }
    for (const { source } of cards ?? []) {
      if (source.kind === 'marketplace') listings.add(source.listingId)
    }
    for (const { source } of botTemplates ?? []) {
      if (source.kind === 'marketplace') listings.add(source.listingId)
    }
    for (const { source } of marketRoles ?? []) {
      if (source.kind === 'marketplace') listings.add(source.listingId)
    }
    return {
      has: (entry) => {
        const key = presenceKeyOf(entry)
        if (key !== null) return keys.has(key)
        return entry.kind === 'community' && listings.has(entry.item.id)
      },
    }
  }, [mine, themes, packs, cards, botTemplates, marketRoles])
}
