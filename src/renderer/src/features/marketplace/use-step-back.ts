// The way back from a page that is reached from many others, such as a publisher's or a piece of
// feedback's: to the page before it when that was one of the Marketplace, else to its list.

import { useShallow } from 'zustand/react/shallow'
import { back } from '@renderer/app/history'
import { useHostScope } from '@renderer/stores/host-scope'
import { useViewStore, type MarketplaceTab } from '@renderer/stores/view'
import type { ItemBack } from './item-frame'
import { listingTitle } from './model'
import { useBackLabel } from './use-item-back'

export function useStepBack(tab: MarketplaceTab, leave: () => void): ItemBack {
  const scope = useHostScope()
  const list = useBackLabel(tab)
  const before = useViewStore(
    useShallow((s) => {
      const place = s.history.back.at(-1)?.place
      return place?.kind === 'marketplace' ? { item: place.item ?? null } : null
    }),
  )
  const name = before?.item ? listingTitle(scope, before.item) : null
  return name ? { label: name, onBack: back } : { label: list, onBack: leave }
}

/** The tab the Marketplace shows, which a page opened from another keeps in its place. */
export function currentMarketTab(): MarketplaceTab | undefined {
  const { main } = useViewStore.getState()
  return main.kind === 'marketplace' ? main.tab : undefined
}
