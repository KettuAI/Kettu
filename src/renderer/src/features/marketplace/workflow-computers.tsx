// The computers a workflow is on and can go to, as its page lists them.

import type { ReactNode } from 'react'
import type { MarketListing } from '@shared/market-publish'
import { scopeOfHost } from '@renderer/stores/host-scope'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import { workflowListingKey } from './computer-things'
import { ComputersShelf } from './market-item-parts'
import { itemKey } from './model'
import { useMarketplaceScopeInfo, useMultiHostWorkflowStatus } from './multi-host'
import { addCommunityWorkflow } from './workflow-actions'

/** The user's computers and which have it, where there are several. */
export function useWorkflowComputers(
  listing: MarketListing | null,
  tab: MarketplaceTab,
  enabled = true,
): ReactNode {
  const { hasMultipleComputers, selectHost } = useMarketplaceScopeInfo()
  const shown = enabled && hasMultipleComputers && listing !== null
  const status = useMultiHostWorkflowStatus(listing?.id ?? null, shown)
  if (!shown) return null
  const key = workflowListingKey(listing.id)
  return (
    <ComputersShelf
      itemKey={key}
      facts={{}}
      installedKey={(hostId) => (status.isHostInstalled(hostId) ? key : null)}
      isBusy={status.isHostBusy}
      onInstall={(hostId) =>
        void addCommunityWorkflow(scopeOfHost(hostId), listing, { tab, stay: true, approve: true })
      }
      onManage={(hostId) => {
        const id = status.workflowIdForHost(hostId)
        if (!id) return
        selectHost(hostId)
        openMarketplace({ item: itemKey({ kind: 'workflow', id }), tab })
      }}
    />
  )
}
