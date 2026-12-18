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
import { errorMessage } from '@renderer/lib/host'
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
  clientTunnelsError: string | null
  loaded: boolean
  busy: boolean
}

const EMPTY_SCOPED: ScopedRemoteDataState = {
  userForwards: null,
  inbox: null,
  ports: [],
  clientTunnels: [],
  clientTunnelsError: null,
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

const clientTunnelSeqByScope = new Map<string, number>()
const busyCountByScope = new Map<string, number>()

function nextClientTunnelSeq(key: string): number {
  const next = (clientTunnelSeqByScope.get(key) ?? 0) + 1
  clientTunnelSeqByScope.set(key, next)
  return next
}

function isLatestClientTunnelSeq(key: string, seq: number): boolean {
  return (clientTunnelSeqByScope.get(key) ?? 0) === seq
}

function updateScope(
  key: string,
  updater: (prev: ScopedRemoteDataState) => Partial<ScopedRemoteDataState>,
): void {
  useRemoteDataServicesStore.setState((state) => {
    const prev = state.byScope[key] ?? EMPTY_SCOPED
    const next = { ...prev, ...updater(prev) }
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

function patchScope(key: string, patch: Partial<ScopedRemoteDataState>): void {
  updateScope(key, () => patch)
}

async function withScopeBusy<T>(key: string, run: () => Promise<T>): Promise<T> {
  const count = (busyCountByScope.get(key) ?? 0) + 1
  busyCountByScope.set(key, count)
  if (count === 1) patchScope(key, { busy: true })
  try {
    return await run()
  } finally {
    const remaining = Math.max(0, (busyCountByScope.get(key) ?? 1) - 1)
    if (remaining === 0) {
      busyCountByScope.delete(key)
      patchScope(key, { busy: false })
    } else {
      busyCountByScope.set(key, remaining)
    }
  }
}

/** Inserts or updates a single client tunnel entry while preserving all other known tunnels. */
export function upsertClientTunnel(
  tunnels: readonly ClientForwardTunnel[],
  tunnel: ClientForwardTunnel,
): ClientForwardTunnel[] {
  const index = tunnels.findIndex((item) => item.id === tunnel.id)
  if (index === -1) return [...tunnels, tunnel]
  return tunnels.map((item, idx) => (idx === index ? tunnel : item))
}

/** Removes only the closed client tunnel entry while preserving all other known tunnels. */
export function removeClientTunnel(
  tunnels: readonly ClientForwardTunnel[],
  tunnelId: string,
): ClientForwardTunnel[] {
  return tunnels.filter((item) => item.id !== tunnelId)
}

function formatRefreshError(error: unknown): string {
  return errorMessage(error).trim()
}

async function reconcileScopedClientTunnels(
  scope: HostScope,
  key: string,
  hostId: string,
  tunnelSeq: number,
): Promise<void> {
  try {
    const clientTunnels = await scope.api.remote.listTunnels(hostId)
    if (isLatestClientTunnelSeq(key, tunnelSeq)) {
      patchScope(key, { clientTunnels, clientTunnelsError: null })
    }
  } catch (error) {
    console.warn('Failed to refresh client tunnels', error)
    if (isLatestClientTunnelSeq(key, tunnelSeq)) {
      patchScope(key, { clientTunnelsError: formatRefreshError(error) })
    }
  }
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
  const hostId = scope.hostId
  const tunnelSeq = hostId !== null ? nextClientTunnelSeq(key) : null
  const [userForwardsRes, inboxRes, portsRes, clientTunnelsRes] = await Promise.allSettled([
    scope.api.remote.userForwardsStatus(),
    scope.api.remote.inboxStatus(),
    scope.api.remote.listHostPorts(),
    hostId !== null
      ? scope.api.remote.listTunnels(hostId)
      : Promise.resolve([] as ClientForwardTunnel[]),
  ])

  const patch: Partial<ScopedRemoteDataState> = { loaded: true }
  if (userForwardsRes.status === 'fulfilled') patch.userForwards = userForwardsRes.value
  else console.warn('Failed to refresh host user forwards status', userForwardsRes.reason)

  if (inboxRes.status === 'fulfilled') patch.inbox = inboxRes.value
  else console.warn('Failed to refresh host inbox status', inboxRes.reason)

  if (portsRes.status === 'fulfilled') patch.ports = portsRes.value

  if (tunnelSeq === null) {
    patch.clientTunnels = []
    patch.clientTunnelsError = null
  } else if (isLatestClientTunnelSeq(key, tunnelSeq)) {
    if (clientTunnelsRes.status === 'fulfilled') {
      patch.clientTunnels = clientTunnelsRes.value
      patch.clientTunnelsError = null
    } else {
      console.warn('Failed to refresh client tunnels', clientTunnelsRes.reason)
      patch.clientTunnelsError = formatRefreshError(clientTunnelsRes.reason)
    }
  }

  patchScope(key, patch)
}

/** Disconnects all active inbound port tunnels on the scoped host. */
export async function disconnectAllScopedForwards(scope: HostScope, key: string): Promise<void> {
  return withScopeBusy(key, async () => {
    const userForwards = await scope.api.remote.disconnectAllUserForwards()
    patchScope(key, { userForwards, loaded: true })
  })
}

/** Opens a built-in local loopback TCP tunnel to a remote host port (Desktop remote scope). */
export async function openScopedClientTunnel(
  scope: HostScope,
  key: string,
  params: { remotePort: number; remoteHost?: string; localPort?: number },
): Promise<ClientForwardTunnel | null> {
  const hostId = scope.hostId
  if (!hostId) return null
  return withScopeBusy(key, async () => {
    const tunnel = await scope.api.remote.openTunnel({
      hostId,
      remotePort: params.remotePort,
      ...(params.remoteHost ? { remoteHost: params.remoteHost } : {}),
      ...(params.localPort !== undefined ? { localPort: params.localPort } : {}),
    })
    const tunnelSeq = nextClientTunnelSeq(key)
    updateScope(key, (prev) => ({
      clientTunnels: upsertClientTunnel(prev.clientTunnels, tunnel),
    }))
    await reconcileScopedClientTunnels(scope, key, hostId, tunnelSeq)
    return tunnel
  })
}

/** Closes a built-in client-side TCP tunnel by ID. */
export async function closeScopedClientTunnel(
  scope: HostScope,
  key: string,
  tunnelId: string,
): Promise<void> {
  const hostId = scope.hostId
  if (!hostId) return
  return withScopeBusy(key, async () => {
    await scope.api.remote.closeTunnel(tunnelId)
    const tunnelSeq = nextClientTunnelSeq(key)
    updateScope(key, (prev) => ({
      clientTunnels: removeClientTunnel(prev.clientTunnels, tunnelId),
    }))
    await reconcileScopedClientTunnels(scope, key, hostId, tunnelSeq)
  })
}

/** Disconnects all active local inbound port tunnels. */
export async function disconnectAllLocalForwards(): Promise<void> {
  return withScopeBusy('local', async () => {
    const userForwards = await window.kettu.remote.disconnectAllUserForwards()
    patchScope('local', { userForwards, loaded: true })
  })
}

/** Opens the system folder picker to change the local host's inbox directory. */
export async function chooseLocalInboxDir(): Promise<HostInboxStatus | null> {
  return withScopeBusy('local', async () => {
    const next = await window.kettu.remote.chooseInboxDir()
    if (next) patchScope('local', { inbox: next, loaded: true })
    return next
  })
}

/** Opens the local host's inbox directory in the system file manager. */
export async function openLocalInboxDir(): Promise<void> {
  await window.kettu.remote.openInboxDir()
}
