import { create } from 'zustand'
import type { PortConnectionState } from '@shared/port-rpc'

interface ConnectionStore {
  agentHost: PortConnectionState
  /** Since when (epoch ms) this computer's agent host runs without answering; null while it does. */
  silentSince: number | null
}

export const useConnectionStore = create<ConnectionStore>()(() => ({
  agentHost: 'connected',
  silentSince: null,
}))
