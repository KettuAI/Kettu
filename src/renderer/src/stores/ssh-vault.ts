// Host-scoped Managed SSH Servers vault snapshot and live session leases store.
// Isolates local and paired remote hosts by `hostId` (`null` = this computer).

import { create } from 'zustand'
import { useMemo } from 'react'
import {
  sshServerDisplayName,
  type SshAccessLease,
  type SshPortForward,
  type SshVaultSnapshot,
} from '@shared/ssh-vault'
import { hostAt } from '@renderer/lib/host'
import type { HostScope } from './host-scope'

export interface HostSshState {
  snapshot: SshVaultSnapshot | null
  leases: SshAccessLease[]
  forwards: SshPortForward[]
  loaded: boolean
  loading: boolean
  error: string | null
}

const EMPTY_HOST_SSH: HostSshState = {
  snapshot: null,
  leases: [],
  forwards: [],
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

/** A server's display name by id on a host, falling back to the alias a record carries. */
export function useSshServerName(hostId: string | null): (id: string, alias: string) => string {
  const servers = useSshVaultStore((s) => hostSshOf(s, hostId).snapshot?.servers)
  return useMemo(() => {
    const byId = new Map((servers ?? []).map((server) => [server.id, server]))
    return (id, alias) => {
      const server = byId.get(id)
      return server ? sshServerDisplayName(server) : alias
    }
  }, [servers])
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

/** 更新指定主机的活跃 SSH 本地端口转发隧道快照（由 `ssh.forwards` 事件或拉取触发）。 */
export function receiveSshForwards(hostId: string | null, forwards: SshPortForward[]): void {
  patchHost(hostId, { forwards })
}

/** Refreshes active SSH access leases for the given host (`null` for this computer). */
export async function loadHostSshLeases(hostId: string | null): Promise<void> {
  try {
    const leases = await hostAt(hostId, 'ssh.listLeases', undefined)
    receiveSshLeases(hostId, leases)
  } catch {
    // Ignore transient host errors while resyncing stale lease UI state.
  }
}

/** 主动向指定主机拉取一次当前活跃的 SSH 端口转发隧道列表。 */
export async function loadHostSshForwards(hostId: string | null): Promise<void> {
  try {
    const forwards = await hostAt(hostId, 'ssh.listForwards', undefined)
    receiveSshForwards(hostId, forwards)
  } catch {
    // 主机暂不可用或版本较旧时静默跳过，避免影响主启动流程。
  }
}

/** Loads vault snapshot, active leases and active port forwards for the given host scope. */
export async function refreshSshVault(scope: HostScope): Promise<void> {
  patchHost(scope.hostId, { loading: true, error: null })
  try {
    const [snapshot, leases, forwards] = await Promise.all([
      scope.api.sshVault.get(),
      scope.request('ssh.listLeases', undefined).catch(() => [] as SshAccessLease[]),
      scope.request('ssh.listForwards', undefined).catch(() => [] as SshPortForward[]),
    ])
    patchHost(scope.hostId, {
      snapshot,
      leases,
      forwards,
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
