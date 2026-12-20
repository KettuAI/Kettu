// Small helpers the Installed views of one computer and of every computer share.

import type { KeyboardEvent } from 'react'
import type { TFunction } from 'i18next'
import type { InstalledKindFilter } from '@shared/marketplace-installed'
import type { MarketplaceInstalledTab } from '@renderer/stores/view'

/** The translator of a view that reads the Marketplace's words and the common ones. */
export type MarketplaceT = TFunction<readonly ['marketplace', 'common']>

/** The kind filter a sub-tab of Installed stands for. */
export function subtabToFilter(subtab: MarketplaceInstalledTab): InstalledKindFilter {
  if (
    subtab === 'plugins' ||
    subtab === 'skills' ||
    subtab === 'mcp' ||
    subtab === 'workflows' ||
    subtab === 'themes'
  ) {
    return subtab
  }
  return 'all'
}

/** Keyboard helper for clickable card shells (`Enter` or `Space` opens the item page). */
export function cardKeyDown(onOpen: () => void) {
  return (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onOpen()
    }
  }
}
