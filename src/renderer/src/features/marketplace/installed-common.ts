import type { TFunction } from 'i18next'

/** The translator of a view that reads the Marketplace's words and the common ones. */
export type MarketplaceT = TFunction<readonly ['marketplace', 'common']>
