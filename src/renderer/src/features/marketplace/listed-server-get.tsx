// Getting a listed MCP server from its card. Only its page says what it runs or connects to, so
// the page is read first, and then the same dialog opens that the page itself has.

import { useState, type ReactNode } from 'react'
import type { CommunityItem } from '@shared/market-community'
import type { CatalogServer } from '@shared/marketplace'
import { hostIsSince } from '@shared/project-menu'
import { useProjectHostVersion } from '@renderer/features/sidebar/project-menu-model'
import { useHostScope } from '@renderer/stores/host-scope'
import { BundleInstallFlow } from './bundle-install'
import { McpInstallDialog } from './install-dialogs'

export function useListedServerGet(
  item: CommunityItem,
  name: string,
  /** Its page, for one that can not be got as it is, which says why. */
  open: () => void,
): { busy: boolean; get: () => void; dialog: ReactNode } {
  const { hostId, useMarketplaceStore } = useHostScope()
  const hostVersion = useProjectHostVersion(hostId)
  const [step, setStep] = useState<'reading' | 'bundle' | CatalogServer | null>(null)
  const get = async () => {
    setStep('reading')
    await useMarketplaceStore.getState().loadCommunityListing(item.id)
    const page = useMarketplaceStore.getState().communityListings[item.id]?.listing
    const listed = page?.state === 'listed' ? page : null
    const needs = listed?.listing.minKettuVersion
    const fits = !needs || !hostVersion || hostIsSince(hostVersion, needs)
    if (listed && fits && listed.listing.installable !== false) {
      if (listed.server) return setStep({ ...listed.server, title: name })
      if (listed.bundle) return setStep('bundle')
    }
    setStep(null)
    open()
  }
  const close = () => setStep(null)
  return {
    busy: step === 'reading' || step === 'bundle',
    get: () => void get(),
    dialog:
      step === 'bundle' ? (
        <BundleInstallFlow id={item.id} name={name} onDone={close} />
      ) : (
        step !== null &&
        step !== 'reading' && <McpInstallDialog server={step} open onOpenChange={close} />
      ),
  }
}
