import { create } from 'zustand'

/** `local`: the computer Settings shows at the center. `fleet`: every computer this client added. */
export type TopologyScope = 'local' | 'fleet'

interface TopologyStore {
  /** Whether the Network topology view is open over the window. */
  open: boolean
  /** The computer the local view centers on: null for this one, else a host's id. */
  hostId: string | null
  scope: TopologyScope
  /** The node selected when it opened, which the inspector shows. */
  select: string | null
  /** Whether the standby paths are drawn for every link, not only the selected one's. */
  showStandby: boolean
  /** When the user disconnected each device from here, by its id, which the inspector notes. */
  dropped: Record<string, number>
}

export const useTopologyStore = create<TopologyStore>()(() => ({
  open: false,
  hostId: null,
  scope: 'local',
  select: null,
  showStandby: false,
  dropped: {},
}))

/** Opens Network topology over the window, centered on `hostId`, with `select` selected. */
export function openTopology(
  options: { hostId?: string | null; select?: string | null; scope?: TopologyScope } = {},
): void {
  useTopologyStore.setState({
    open: true,
    hostId: options.hostId ?? null,
    select: options.select ?? null,
    scope: options.scope ?? 'local',
  })
}

export function noteDropped(device: string): void {
  useTopologyStore.setState((s) => ({ dropped: { ...s.dropped, [device]: Date.now() } }))
}

export function closeTopology(): void {
  useTopologyStore.setState({ open: false })
}
