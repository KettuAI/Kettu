import { create } from 'zustand'

/** `local`: the computer Settings shows at the center. `fleet`: every computer this client added. */
export type TopologyScope = 'local' | 'fleet'

interface TopologyStore {
  /** Whether the Network topology view is open over the window. */
  open: boolean
  /** The computer the local view centers on: null for this one, else a host's id. */
  hostId: string | null
  scope: TopologyScope
  /** The selected node, which the details show; they are open while one is. */
  select: string | null
  /** Whether the details stay open with no node selected. */
  details: boolean
  /** Whether the standby paths are drawn. */
  showStandby: boolean
  /** When the user disconnected each device from here, by its id, which the inspector notes. */
  dropped: Record<string, number>
}

export const useTopologyStore = create<TopologyStore>()(() => ({
  open: false,
  hostId: null,
  scope: 'local',
  select: null,
  details: false,
  showStandby: false,
  dropped: {},
}))

/**
 * Opens Network topology over the window, centered on `hostId`, with `select` selected. It shows
 * the graph alone unless a node is selected or `details` asks for more.
 */
export function openTopology(
  options: {
    hostId?: string | null
    select?: string | null
    details?: boolean
    scope?: TopologyScope
  } = {},
): void {
  useTopologyStore.setState({
    open: true,
    hostId: options.hostId ?? null,
    select: options.select ?? null,
    details: options.details ?? false,
    scope: options.scope ?? 'local',
  })
}

export function noteDropped(device: string): void {
  useTopologyStore.setState((s) => ({ dropped: { ...s.dropped, [device]: Date.now() } }))
}

export function closeTopology(): void {
  useTopologyStore.setState({ open: false })
}
