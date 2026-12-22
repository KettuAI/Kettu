// The Marketplace's chosen computer: the app picker's single computer, or this computer when the
// picker shows every computer. Choosing another one moves the app's picker, never the Marketplace
// alone, so there is one picker that counts.

import { create } from 'zustand'
import {
  INITIAL_MARKETPLACE_COMPUTER_PICK,
  reconcileMarketplaceComputerPick,
  resolveMarketplaceComputer,
  type MarketplaceComputerPickState,
} from '@shared/marketplace-computers'
import { isWeb } from '@renderer/lib/platform'
import { LOCAL_SCOPE, scopeOfHost } from '@renderer/stores/host-scope'
import { otherHosts, useHostsStore } from '@renderer/stores/hosts'
import { switchHost } from '@renderer/stores/host-switch'
import { THIS_COMPUTER, useViewStore } from '@renderer/stores/view'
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
 * Moves the app's computer picker to `nextHostId` (null being this computer), which the
 * Marketplace follows, as "Manage on <computer>" on an item page does. Copies any active search
 * query to that computer's Marketplace store so search results stay open there.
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
  const host =
    nextHostId === null
      ? null
      : (otherHosts(useHostsStore.getState()).find((item) => item.id === nextHostId) ?? null)
  switchHost(
    nextHostId === null ? THIS_COMPUTER : nextHostId,
    host?.connection.state === 'connecting',
  )
}
