// Port tunnels, discovered ports, built-in local tunnels, and file inbox state store.
// Supports both the local host and paired remote hosts that advertise `remoteDataControl`.

import { create } from 'zustand'
import type { HostInboxStatus } from '@shared/remote/inbox'
import type { ClientForwardTunnel } from '@shared/remote/transfers'
import type {
  ActiveUserForwardTunnel,
  DiscoveredLoopbackPort,
  UserForwardsStatus,
} from '@shared/remote/user-forwards'
import type { RemoteInboxSettings } from '@shared/settings'
import type { HostScope } from './host-scope'

const MIB = 1024 * 1024
const GIB = 1024 * 1024 * 1024

/** File inbox minimum free space protection presets (default 512 MB). */
export const INBOX_MIN_FREE_PRESETS = [
  { bytes: 256 * MIB, label: '256 MB' },
  { bytes: 512 * MIB, label: '512 MB' },
  { bytes: 1 * GIB, label: '1 GB' },
  { bytes: 2 * GIB, label: '2 GB' },
  { bytes: 5 * GIB, label: '5 GB' },
] as const

export interface ScopedRemoteDataState {
  userForwards: UserForwardsStatus | null
  inbox: HostInboxStatus | null
  ports: DiscoveredLoopbackPort[]
  clientTunnels: ClientForwardTunnel[]
  loaded: boolean
  busy: boolean
}

const EMPTY_SCOPED: ScopedRemoteDataState = {
  userForwards: null,
  inbox: null,
  ports: [],
  clientTunnels: [],
  loaded: false,
  busy: false,
}

export interface RemoteDataServicesStore {
  userForwards: UserForwardsStatus | null
  inbox: HostInboxStatus | null
  loaded: boolean
  busy: boolean
  byScope: Record<string, ScopedRemoteDataState>
}

export const useRemoteDataServicesStore = create<RemoteDataServicesStore>()(() => ({
  userForwards: null,
  inbox: null,
  loaded: false,
  busy: false,
  byScope: {},
}))

export function remoteDataScopeKey(isWebClient: boolean, hostId: string | null): string {
  if (hostId !== null) return hostId
  return isWebClient ? 'web' : 'local'
}

function patchScope(key: string, patch: Partial<ScopedRemoteDataState>): void {
  useRemoteDataServicesStore.setState((state) => {
    const prev = state.byScope[key] ?? EMPTY_SCOPED
    const next = { ...prev, ...patch }
    return {
      byScope: { ...state.byScope, [key]: next },
      ...(key === 'local'
        ? {
            userForwards: next.userForwards,
            inbox: next.inbox,
            loaded: next.loaded,
            busy: next.busy,
          }
        : {}),
    }
  })
}

/**
 * Whether port tunnel and file inbox controls must stay read-only.
 * Paired hosts advertising `remoteDataControl` are directly manageable; only legacy hosts stay read-only.
 */
export function isRemoteDataReadOnly(
  isWebClient: boolean,
  hostId: string | null,
  supportsRemoteControl = false,
): boolean {
  if (!isWebClient && hostId === null) return false
  return !supportsRemoteControl
}

/** Formats byte counts concisely (B / KB / MB / GB / TB). */
export function formatStorageBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return '0 B'
  }
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let idx = 0
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024
    idx += 1
  }
  const decimals = value >= 100 ? 0 : 1
  const text = value.toFixed(decimals).replace(/\.0$/, '')
  return `${text} ${units[idx]}`
}

/** Compacts a home-directory prefix to `~` for compact display. */
export function formatInboxDirDisplay(dir: string): string {
  const normalized = dir.trim()
  if (!normalized) return '~/Downloads/Kettu Drop'
  const unixHome = normalized.match(/^\/(?:Users|home)\/[^/]+(\/.*)?$/)
  if (unixHome) return `~${unixHome[1] ?? ''}`
  return normalized
}

/** Groups active inbound port tunnels by source device for compact display. */
export interface GroupedUserForwards {
  deviceId: string
  deviceName: string
  via: 'direct' | 'relay'
  endpoints: string[]
}

export function groupActiveUserForwards(
  tunnels: readonly ActiveUserForwardTunnel[],
): GroupedUserForwards[] {
  const byDevice = new Map<string, GroupedUserForwards>()
  for (const tunnel of tunnels) {
    const endpoint = `${tunnel.host}:${tunnel.port}`
    const existing = byDevice.get(tunnel.deviceId)
    if (existing) {
      if (!existing.endpoints.includes(endpoint)) existing.endpoints.push(endpoint)
      continue
    }
    byDevice.set(tunnel.deviceId, {
      deviceId: tunnel.deviceId,
      deviceName: tunnel.deviceName,
      via: tunnel.via,
      endpoints: [endpoint],
    })
  }
  return [...byDevice.values()]
}

/** Synthesizes display data from live host snapshots with graceful settings-only fallback. */
export function resolveRemoteDataSnapshot(params: {
  readOnly: boolean
  allowUserForwardsSetting: boolean
  inboxSetting: RemoteInboxSettings
  localUserForwards: UserForwardsStatus | null
  localInbox: HostInboxStatus | null
}): {
  userForwards: UserForwardsStatus
  inbox: HostInboxStatus
} {
  if (!params.readOnly && params.localUserForwards && params.localInbox) {
    return {
      userForwards: {
        ...params.localUserForwards,
        enabled: params.allowUserForwardsSetting,
      },
      inbox: {
        ...params.localInbox,
        requireConfirm: params.inboxSetting.requireConfirm,
        minFreeBytes: params.inboxSetting.minFreeBytes,
      },
    }
  }
  const customDir = params.inboxSetting.dir?.trim() || null
  const defaultDir = '~/Downloads/Kettu Drop'
  return {
    userForwards: {
      enabled: params.allowUserForwardsSetting,
      activeTunnels: [],
    },
    inbox: {
      resolvedDir: customDir ?? defaultDir,
      defaultDir,
      isCustomDir: customDir !== null,
      freeBytes: null,
      requireConfirm: params.inboxSetting.requireConfirm,
      minFreeBytes: params.inboxSetting.minFreeBytes,
      activeTransfers: 0,
      recent: [],
    },
  }
}

let initialized = false

/** Subscribes to local host port tunnel and inbox status events at app startup. */
export async function initRemoteDataServices(): Promise<void> {
  if (initialized) return
  initialized = true
  window.kettu.remote.onUserForwardsChanged((userForwards) => {
    patchScope('local', { userForwards, loaded: true })
  })
  window.kettu.remote.onInboxChanged((inbox) => {
    patchScope('local', { inbox, loaded: true })
  })
  await refreshRemoteDataServices()
}

/** Refreshes local host port tunnel, discovered ports, and file inbox status. */
export async function refreshRemoteDataServices(): Promise<void> {
  try {
    const [userForwards, inbox, ports] = await Promise.all([
      window.kettu.remote.userForwardsStatus(),
      window.kettu.remote.inboxStatus(),
      window.kettu.remote.listHostPorts().catch(() => [] as DiscoveredLoopbackPort[]),
    ])
    patchScope('local', { userForwards, inbox, ports, loaded: true })
  } catch (error) {
    console.warn('读取端口隧道与文件收件箱状态失败', error)
    patchScope('local', { loaded: true })
  }
}

/** Subscribes to live status updates for a given HostScope (local, remote Desktop, or Web). */
export function subscribeScopedRemoteData(scope: HostScope, key: string): () => void {
  const offForwards = scope.api.remote.onUserForwardsChanged((userForwards) => {
    patchScope(key, { userForwards, loaded: true })
  })
  const offInbox = scope.api.remote.onInboxChanged((inbox) => {
    patchScope(key, { inbox, loaded: true })
  })
  return () => {
    offForwards()
    offInbox()
  }
}

/** Fetches live port tunnel, discovered ports, client tunnels, and inbox status for `scope`. */
export async function refreshScopedRemoteData(scope: HostScope, key: string): Promise<void> {
  try {
    const [userForwards, inbox, ports, clientTunnels] = await Promise.all([
      scope.api.remote.userForwardsStatus(),
      scope.api.remote.inboxStatus(),
      scope.api.remote.listHostPorts().catch(() => [] as DiscoveredLoopbackPort[]),
      scope.hostId !== null
        ? scope.api.remote.listTunnels(scope.hostId).catch(() => [] as ClientForwardTunnel[])
        : Promise.resolve([] as ClientForwardTunnel[]),
    ])
    patchScope(key, { userForwards, inbox, ports, clientTunnels, loaded: true })
  } catch (error) {
    console.warn('读取主机端口隧道与文件收件箱状态失败', error)
    patchScope(key, { loaded: true })
  }
}

/** Disconnects all active inbound port tunnels on the scoped host. */
export async function disconnectAllScopedForwards(scope: HostScope, key: string): Promise<void> {
  patchScope(key, { busy: true })
  try {
    const userForwards = await scope.api.remote.disconnectAllUserForwards()
    patchScope(key, { userForwards, loaded: true })
  } finally {
    patchScope(key, { busy: false })
  }
}

/** Opens a built-in local loopback TCP tunnel to a remote host port (Desktop remote scope). */
export async function openScopedClientTunnel(
  scope: HostScope,
  key: string,
  params: { remotePort: number; remoteHost?: string; localPort?: number },
): Promise<ClientForwardTunnel | null> {
  if (!scope.hostId) return null
  patchScope(key, { busy: true })
  try {
    const tunnel = await scope.api.remote.openTunnel({
      hostId: scope.hostId,
      remotePort: params.remotePort,
      ...(params.remoteHost ? { remoteHost: params.remoteHost } : {}),
      ...(params.localPort !== undefined ? { localPort: params.localPort } : {}),
    })
    const clientTunnels = await scope.api.remote.listTunnels(scope.hostId).catch(() => [tunnel])
    patchScope(key, { clientTunnels })
    return tunnel
  } finally {
    patchScope(key, { busy: false })
  }
}

/** Closes a built-in client-side TCP tunnel by ID. */
export async function closeScopedClientTunnel(
  scope: HostScope,
  key: string,
  tunnelId: string,
): Promise<void> {
  if (!scope.hostId) return
  patchScope(key, { busy: true })
  try {
    await scope.api.remote.closeTunnel(tunnelId)
    const clientTunnels = await scope.api.remote.listTunnels(scope.hostId).catch(() => [])
    patchScope(key, { clientTunnels })
  } finally {
    patchScope(key, { busy: false })
  }
}

/** Disconnects all active local inbound port tunnels. */
export async function disconnectAllLocalForwards(): Promise<void> {
  patchScope('local', { busy: true })
  try {
    const userForwards = await window.kettu.remote.disconnectAllUserForwards()
    patchScope('local', { userForwards, loaded: true })
  } finally {
    patchScope('local', { busy: false })
  }
}

/** Opens the system folder picker to change the local host's inbox directory. */
export async function chooseLocalInboxDir(): Promise<HostInboxStatus | null> {
  patchScope('local', { busy: true })
  try {
    const next = await window.kettu.remote.chooseInboxDir()
    if (next) patchScope('local', { inbox: next, loaded: true })
    return next
  } finally {
    patchScope('local', { busy: false })
  }
}

/** Opens the local host's inbox directory in the system file manager. */
export async function openLocalInboxDir(): Promise<void> {
  await window.kettu.remote.openInboxDir()
}
