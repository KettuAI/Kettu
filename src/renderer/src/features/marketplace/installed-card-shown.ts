// The page of a card for replies that is here: its listing's, or for one the user made a dialog over
// Installed, which this remembers.

import { create } from 'zustand'
import type { InstalledCard } from '@shared/market-cards'
import { openMarketplace } from '@renderer/stores/view'
import { itemKey } from './model'

export const useShownCard = create<{ ref: string | null }>(() => ({ ref: null }))

export function openCard({ ref, source }: InstalledCard): void {
  if (source.kind === 'marketplace') {
    openMarketplace({
      item: itemKey({ kind: 'community', id: source.listingId }),
      tab: 'installed',
    })
    return
  }
  openMarketplace({ tab: 'installed', subtab: 'themes' })
  useShownCard.setState({ ref })
}
