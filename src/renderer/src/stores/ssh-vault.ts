// Host-scoped Managed SSH Servers vault snapshot and live session leases store.
// Isolates local and paired remote hosts by `hostId` (`null` = this computer).

import { create } from 'zustand'
import type { SshAccessLease, SshVaultSnapshot } from '@shared/ssh-vault'
import type { HostScope } from './host-scope'

export interface HostSshState {
  snapshot: SshVaultSnapshot | null
  leases: SshAccessLease[]
  loaded: boolean
  loading: boolean
  error: string | null
}

const EMPTY_HOST_SSH: HostSshState = {
  snapshot: null,
  leases: [],
  loaded: false,
  loading: false,
  error: null,
}

const LOCAL_KEY = '__local__'

function keyOf(hostId: string | null): string {
  return hostId ?? LOCAL_KEY
}

interface SshVaultStore {
  byHost: Record<string, HostSshState>
}

export const useSshVaultStore = create<SshVaultStore>()(() => ({
  byHost: {},
}))

export function hostSshOf(store: SshVaultStore, hostId: string | null): HostSshState {
  return store.byHost[keyOf(hostId)] ?? EMPTY_HOST_SSH
}

export function useHostSshState(hostId: string | null): HostSshState {
  return useSshVaultStore((s) => hostSshOf(s, hostId))
}

function patchHost(hostId: string | null, patch: Partial<HostSshState>): void {
  const key = keyOf(hostId)
  useSshVaultStore.setState((state) => ({
    byHost: {
      ...state.byHost,
      [key]: {
        ...(state.byHost[key] ?? EMPTY_HOST_SSH),
        ...patch,
      },
    },
  }))
}

/** Updates cached vault snapshot from push events (`ssh-vault:changed` or `sshVault.changed`). */
export function receiveSshVault(hostId: string | null, snapshot: SshVaultSnapshot): void {
  patchHost(hostId, { snapshot, loaded: true, error: null })
}

/** Updates active session leases from agent-host `ssh.leases` events. */
export function receiveSshLeases(hostId: string | null, leases: SshAccessLease[]): void {
  patchHost(hostId, { leases })
}

/** Loads both vault snapshot and active leases for the given host scope. */
export async function refreshSshVault(scope: HostScope): Promise<void> {
  patchHost(scope.hostId, { loading: true, error: null })
  try {
    const [snapshot, leases] = await Promise.all([
      scope.api.sshVault.get(),
      scope.request('ssh.listLeases', undefined).catch(() => [] as SshAccessLease[]),
    ])
    patchHost(scope.hostId, {
      snapshot,
      leases,
      loaded: true,
      loading: false,
      error: null,
    })
  } catch (error) {
    patchHost(scope.hostId, {
      loaded: true,
      loading: false,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}
