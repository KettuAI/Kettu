// What the page of a listing of the Kettu Marketplace is given, whatever the listing is.

import type { BundleRef, CommunityItem } from '@shared/market-community'
import type { MarketListing } from '@shared/market-publish'
import type { CatalogServer } from '@shared/marketplace'
import type { MarketplaceTab } from '@renderer/stores/view'

export interface ListedPageProps {
  listing: MarketListing
  server: CatalogServer | null
  bundle: BundleRef | null
  /** A plugin's icon as the host's data URL. */
  icon: string | null
  /** A theme listing's preview image as the host's data URL. */
  themeImage?: string | null
  /** A pack's first faces as the host's data URLs, by character. */
  avatarPackPreviews?: CommunityItem['avatarPackPreviews']
  /** A Bot template's static avatar image as a checked data URL, when present. */
  botTemplateAvatar?: string | null
  /** The listing's screenshots as the host's data URLs. */
  screenshots?: readonly string[]
  tab: MarketplaceTab
  /** Back to where the page was opened from. */
  back: { label: string; onBack: () => void }
  /** As others see it: no sign of the owner, nothing installed here, Install and Report off. */
  preview?: boolean
}
