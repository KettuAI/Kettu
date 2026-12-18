// Pending plugin `projects.add` confirmation cards across this computer and paired remote hosts.

import { create } from 'zustand'
import type { HostEvent } from '@shared/agent-host'
import type { PluginProjectAddAsk } from '@shared/plugins'
import { hostAt } from '@renderer/lib/host'

/** One pending plugin project-add confirmation, tagged with the host that raised it. */
export type PluginProjectAddItem = PluginProjectAddAsk & { hostId: string | null }

interface PluginProjectAddsState {
  asks: PluginProjectAddItem[]
}

function same(
  a: Pick<PluginProjectAddItem, 'hostId' | 'requestId'>,
  b: Pick<PluginProjectAddItem, 'hostId' | 'requestId'>,
): boolean {
  return a.hostId === b.hostId && a.requestId === b.requestId
}

export const usePluginProjectAddsStore = create<PluginProjectAddsState>()(() => ({
  asks: [],
}))

/** Applies `plugins.projectAddAsked` / `plugins.projectAddSettled` host events. */
export function receivePluginProjectAddEvent(event: HostEvent, hostId: string | null): boolean {
  if (event.type === 'plugins.projectAddAsked') {
    const next: PluginProjectAddItem = { ...event.ask, hostId }
    usePluginProjectAddsStore.setState((state) => {
      const idx = state.asks.findIndex((item) => same(item, next))
      if (idx < 0) return { asks: [...state.asks, next] }
      return { asks: state.asks.map((item, i) => (i === idx ? next : item)) }
    })
    return true
  }
  if (event.type === 'plugins.projectAddSettled') {
    const target = { hostId, requestId: event.requestId }
    usePluginProjectAddsStore.setState((state) => {
      const asks = state.asks.filter((item) => !same(item, target))
      return asks.length === state.asks.length ? state : { asks }
    })
    return true
  }
  return false
}

/** Reads any currently pending plugin project-add cards on `hostId` after connect or reload. */
export async function loadPendingPluginProjectAdds(hostId: string | null): Promise<void> {
  try {
    const { asks } = await hostAt(hostId, 'plugins.pendingProjectAdds', undefined)
    const incoming = asks.map((ask): PluginProjectAddItem => ({ ...ask, hostId }))
    usePluginProjectAddsStore.setState((state) => {
      const others = state.asks.filter((item) => item.hostId !== hostId)
      return { asks: [...others, ...incoming] }
    })
  } catch {
    // Older remote hosts without `plugins.pendingProjectAdds` simply have nothing to hydrate.
  }
}

/** Clears pending plugin project-add cards belonging to a disconnected host. */
export function clearHostPluginProjectAdds(hostId: string | null): void {
  usePluginProjectAddsStore.setState((state) => {
    const asks = state.asks.filter((item) => item.hostId !== hostId)
    return asks.length === state.asks.length ? state : { asks }
  })
}

/** Removes a single card after this window's answer settles or the host reports it is gone. */
export function removePluginProjectAdd(hostId: string | null, requestId: string): void {
  const target = { hostId, requestId }
  usePluginProjectAddsStore.setState((state) => {
    const asks = state.asks.filter((item) => !same(item, target))
    return asks.length === state.asks.length ? state : { asks }
  })
}
