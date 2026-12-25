// Where an item's page goes back to, as its link says it.

import { useTranslation } from 'react-i18next'
import { useHostScope } from '@renderer/stores/host-scope'
import type { MarketplaceTab } from '@renderer/stores/view'
import { backLabelForTab } from './item-page-model'

/** The name of the list a page was opened from: the results of a search, or the tab's. */
export function useBackLabel(tab: MarketplaceTab): string {
  const { t } = useTranslation('marketplace')
  const { useMarketplaceStore } = useHostScope()
  const searching = useMarketplaceStore((s) => s.query.trim().length > 0)
  return searching ? t('market.nav.results') : backLabelForTab(tab, t)
}
