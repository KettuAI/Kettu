// Marketplace's chosen computer store: defaults to the sidebar's single computer (or this computer
// when the sidebar shows every computer), resets whenever the sidebar scope changes, and switches
// inside the Marketplace without changing the sidebar or Settings.

import { create } from 'zustand'
import {
  INITIAL_MARKETPLACE_COMPUTER_PICK,
  pickMarketplaceComputer,
  reconcileMarketplaceComputerPick,
  resolveMarketplaceComputer,
  type MarketplaceComputerPickState,
} from '@shared/marketplace-computers'
import { isWeb } from '@renderer/lib/platform'
import { LOCAL_SCOPE, scopeOfHost } from '@renderer/stores/host-scope'
import { otherHosts, useHostsStore } from '@renderer/stores/hosts'
import { unpinMarketplaceHost, useViewStore } from '@renderer/stores/view'
import { useWindowHosts, windowHosts } from '@renderer/stores/window-host'

interface MarketplaceComputerStore {
  pick: MarketplaceComputerPickState
}

export const useMarketplaceComputerStore = create<MarketplaceComputerStore>()(() => ({
  pick: {
    ...INITIAL_MARKETPLACE_COMPUTER_PICK,
    forSidebarFilter: useViewStore.getState().hostFilter,
  },
}))

// Reset any explicit Marketplace pick immediately whenever the sidebar host scope changes.
useViewStore.subscribe((state, prevState) => {
  if (state.hostFilter === prevState.hostFilter) return
  useMarketplaceComputerStore.setState((current) => {
    const next = reconcileMarketplaceComputerPick(current.pick, state.hostFilter)
    return next === current.pick ? current : { pick: next }
  })
})

/** Resolves the currently active single computer id for the Marketplace outside React. */
export function currentMarketplaceComputerId(pinnedHostId?: string | null): string | null {
  if (isWeb) return null
  const sidebarHostFilter = useViewStore.getState().hostFilter
  const knownHostIds = otherHosts(useHostsStore.getState()).map((host) => host.id)
  return resolveMarketplaceComputer({
    pick: useMarketplaceComputerStore.getState().pick,
    sidebarHostFilter,
    sidebarVisibleHostIds: windowHosts(),
    pinnedHostId,
    knownHostIds,
  })
}

/** Reactive active single computer id for the Marketplace. */
export function useMarketplaceComputerId(pinnedHostId?: string | null): string | null {
  const pick = useMarketplaceComputerStore((s) => s.pick)
  const sidebarHostFilter = useViewStore((s) => s.hostFilter)
  const sidebarVisibleHostIds = useWindowHosts()
  const others = useHostsStore(otherHosts)
  if (isWeb) return null
  return resolveMarketplaceComputer({
    pick,
    sidebarHostFilter,
    sidebarVisibleHostIds,
    pinnedHostId,
    knownHostIds: others.map((host) => host.id),
  })
}

/**
 * Switches the Marketplace's chosen computer without changing the sidebar or Settings.
 * Copies any active search query to the newly selected computer's Marketplace store so search
 * results stay open with updated installed states and actions.
 */
export function selectMarketplaceComputer(nextHostId: string | null): void {
  if (isWeb) return
  const view = useViewStore.getState()
  const pinnedHostId = view.main.kind === 'marketplace' ? view.main.hostId : undefined
  const prevHostId = currentMarketplaceComputerId(pinnedHostId)
  const prevScope = prevHostId === null ? LOCAL_SCOPE : scopeOfHost(prevHostId)
  const activeQuery = prevScope.useMarketplaceStore.getState().query
  if (activeQuery && prevHostId !== nextHostId) {
    const nextScope = nextHostId === null ? LOCAL_SCOPE : scopeOfHost(nextHostId)
    nextScope.useMarketplaceStore.setState({ query: activeQuery })
  }
  useMarketplaceComputerStore.setState({
    pick: pickMarketplaceComputer(nextHostId, view.hostFilter),
  })
  unpinMarketplaceHost()
}
