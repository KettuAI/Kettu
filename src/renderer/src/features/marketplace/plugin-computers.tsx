// The computers a plugin is on and can go to, as its page lists them.

import type { ReactNode } from 'react'
import type { MarketListing } from '@shared/market-publish'
import { scopeOfHost } from '@renderer/stores/host-scope'
import type { MarketplaceTab } from '@renderer/stores/view'
import { pluginListingKey } from './computer-things'
import { ComputersShelf } from './market-item-parts'
import { useMarketplaceScopeInfo, useMultiHostPluginStatus } from './multi-host'
import { usePluginInstall } from './plugin-hooks'
import { openPluginPage } from './plugin-landing'

/** The user's computers and which have it, where there are several. */
export function usePluginComputers(
  listing: MarketListing | null,
  tab: MarketplaceTab,
  enabled = true,
): ReactNode {
  const { hasMultipleComputers, selectHost } = useMarketplaceScopeInfo()
  const shown = enabled && hasMultipleComputers && listing !== null && listing.installable !== false
  const status = useMultiHostPluginStatus(listing?.id ?? null, shown)
  const install = usePluginInstall()
  if (!shown) return null
  const key = pluginListingKey(listing.id)
  return (
    <>
      <ComputersShelf
        itemKey={key}
        facts={{}}
        installedKey={(hostId) => (status.isHostInstalled(hostId) ? key : null)}
        isBusy={status.isHostBusy}
        onInstall={(hostId) =>
          void install.start(
            { kind: 'kettu', id: listing.id },
            {
              scope: scopeOfHost(hostId),
              meta: { publisher: listing.handle, official: listing.official },
            },
          )
        }
        onManage={(hostId) => {
          const pluginId = status.pluginIdForHost(hostId)
          if (!pluginId) return
          selectHost(hostId)
          openPluginPage(pluginId, { tab })
        }}
      />
      {install.dialogs}
    </>
  )
}
