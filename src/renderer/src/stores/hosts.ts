import { useCallback, useMemo } from 'react'
import { create } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import {
  findHostWorkspace,
  resolveShownHostIds,
  resolveWorkspaceNewSessionScope,
  type HostWorkspace,
  type WorkspaceNewSessionScope,
} from '@shared/host-workspaces'
import type { Platform } from '@shared/platform'
import type { DiscoveredHost, DiscoveredHosts } from '@shared/remote/discovery'
import {
  hostDisplayName,
  hostOriginalName,
  isHostOnDemandWakeable,
  isHostOnline,
  resolveHostDisplayLabel,
  type HostConnection,
  type HostRelayRoute,
  type HostsStatus,
  type HostStatus,
  type SshManageResult,
  type SshRoute,
  type WslManageResult,
  type WslRoute,
} from '@shared/remote/hosts'
import { MANUAL_UNREAD_FEATURE } from '@shared/remote/protocol'
import type { HostRelay } from '@shared/remote/relay'
import { resolveLocalHostNameCommit } from '@shared/settings-draft-input'
import { hostAdvertisesExistingWorktree } from '@shared/existing-worktree'
import { hostAdvertisesSessionOrganization } from '@shared/session-organization'
import { errorMessage } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isWeb, multiHost } from '@renderer/lib/platform'
import { readJson, writeJson } from '@renderer/lib/storage'
import { syncHostPlatforms } from './host-platforms'
import { useSettingsStore } from './settings'
import { mergeStructural } from './settings-store'
import { reattachTerminals } from './terminals'
import { registerOnDemandHostWaker } from './host-wake'
import { THIS_COMPUTER, useViewStore } from './view'
import { useWebHostStore } from './web-host'

/** What the window shows of another host this computer connects to. */
export interface OtherHost {
  id: string
  /** Effective display name: custom alias when set, otherwise the host's reported hostname. */
  name: string
  /** Reported hostname when overridden by a local display name. */
  hostName?: string
  platform: Platform
  /** Last known Kettu or daemon version reported by the host. */
  version?: string
  connection: HostConnection
  /** When a connection last opened or ended; while one is open, when it opened. */
  lastOnlineAt: number | null
  /** Added over SSH, and reached through it. */
  ssh?: SshRoute
  /** Local WSL 2 distribution on Windows. */
  wsl?: WslRoute
  /** The device id it connects to other computers as, when it said. */
  deviceId?: string
  /** Relay endpoints, cloud pool groups, and routing policy advertised by the host. */
  relay?: HostRelay
  /** Per-host relay route preference override. */
  relayRoute?: HostRelayRoute
}

interface HostsStore {
  /** Other hosts this computer connects to, and this computer; null until the first read. */
  status: HostsStatus | null
  /** The other hosts as an earlier run left them, until the remote host reports its own. */
  kept: OtherHost[]
  /** The account's hosts this computer may pair with; null until first read. */
  discovered: DiscoveredHosts | null
  /** The account's hosts Connect or Connect all was chosen for, while the dialog is open. */
  connecting: DiscoveredHost | DiscoveredHost[] | null
  /** Updates of hosts added over SSH, by host id: under way to a version, or how one failed. */
  sshUpdates: Record<string, SshUpdate>
  /** Updates of local WSL 2 hosts, by host id. */
  wslUpdates: Record<string, WslUpdate>
}

export type SshUpdate =
  | { state: 'updating'; version: string }
  | { state: 'failed'; version: string; result: Extract<SshManageResult, { ok: false }> }

export type WslUpdate =
  | { state: 'updating'; version: string }
  | { state: 'failed'; version: string; result: Extract<WslManageResult, { ok: false }> }

const KEPT_KEY = 'hosts.known'

function readKept(): OtherHost[] {
  if (isWeb) return []
  const kept = readJson<unknown>(KEPT_KEY, [])
  if (!Array.isArray(kept)) return []
  return kept.flatMap((value: Partial<OtherHost> | null) =>
    typeof value?.id === 'string' && typeof value.name === 'string'
      ? [
          {
            id: value.id,
            name: value.name,
            ...(typeof value.hostName === 'string' ? { hostName: value.hostName } : {}),
            platform: (value.platform ?? 'linux') as Platform,
            ...(typeof value.version === 'string' ? { version: value.version } : {}),
            // Each is tried again at launch.
            connection: { state: 'connecting' as const },
            lastOnlineAt: typeof value.lastOnlineAt === 'number' ? value.lastOnlineAt : null,
          },
        ]
      : [],
  )
}

export const useHostsStore = create<HostsStore>()(() => ({
  status: null,
  kept: readKept(),
  discovered: null,
  connecting: null,
  sshUpdates: {},
  wslUpdates: {},
}))

function syncKnownHostPlatforms(state: Pick<HostsStore, 'status' | 'kept'>): void {
  const platforms: Record<string, Platform> = {}
  const wslDistros: Record<string, string> = {}
  for (const host of state.kept) platforms[host.id] = host.platform
  for (const host of state.status?.hosts ?? []) {
    platforms[host.id] = host.platform
    if (host.wsl?.distro) wslDistros[host.id] = host.wsl.distro
  }
  syncHostPlatforms(platforms, wslDistros)
}

syncKnownHostPlatforms(useHostsStore.getState())
useHostsStore.subscribe(syncKnownHostPlatforms)

const setSshUpdate = (id: string, update: SshUpdate | null): void =>
  useHostsStore.setState((s) => {
    const rest = Object.fromEntries(Object.entries(s.sshUpdates).filter(([key]) => key !== id))
    return { sshUpdates: update ? { ...rest, [id]: update } : rest }
  })

/**
 * Installs this computer's `version` on a host added over SSH, kept in the store so its page
 * shows it however often it is left and opened again meanwhile.
 */
export async function updateSshHost(id: string, version: string): Promise<void> {
  if (useHostsStore.getState().sshUpdates[id]?.state === 'updating') return
  setSshUpdate(id, { state: 'updating', version })
  let result: SshManageResult
  try {
    result = await window.kettu.hosts.updateSsh(id)
  } catch (error) {
    const detail = errorMessage(error)
    result = { ok: false, reason: 'ssh_failed', detail }
  }
  setSshUpdate(id, result.ok ? null : { state: 'failed', version, result })
}

export const dismissSshUpdate = (id: string): void => setSshUpdate(id, null)

const setWslUpdate = (id: string, update: WslUpdate | null): void =>
  useHostsStore.setState((s) => {
    const rest = Object.fromEntries(Object.entries(s.wslUpdates).filter(([key]) => key !== id))
    return { wslUpdates: update ? { ...rest, [id]: update } : rest }
  })

/** Installs this computer's `version` inside a local WSL 2 host, keeping progress across page navigation. */
export async function updateWslHost(id: string, version: string): Promise<void> {
  if (useHostsStore.getState().wslUpdates[id]?.state === 'updating') return
  setWslUpdate(id, { state: 'updating', version })
  let result: WslManageResult
  try {
    result = await window.kettu.hosts.updateWsl(id)
  } catch (error) {
    const detail = errorMessage(error)
    result = { ok: false, reason: 'wsl_failed', detail }
  }
  setWslUpdate(id, result.ok ? null : { state: 'failed', version, result })
}

export const dismissWslUpdate = (id: string): void => setWslUpdate(id, null)

const otherHostByStatus = new WeakMap<HostStatus, OtherHost>()
const lastOtherHostById = new Map<string, OtherHost>()

function toOtherHost(host: HostStatus): OtherHost {
  const cachedByRef = otherHostByStatus.get(host)
  if (cachedByRef) return cachedByRef
  const displayName = hostDisplayName(host)
  const original = hostOriginalName(host)
  const hostName = original ?? undefined
  const prev = lastOtherHostById.get(host.id)
  if (
    prev &&
    prev.name === displayName &&
    prev.hostName === hostName &&
    prev.platform === host.platform &&
    prev.version === host.version &&
    prev.lastOnlineAt === host.lastOnlineAt &&
    mergeStructural(prev.connection, host.connection) === prev.connection &&
    mergeStructural(prev.ssh, host.ssh) === prev.ssh &&
    mergeStructural(prev.wsl, host.wsl) === prev.wsl &&
    mergeStructural(prev.relay, host.relay) === prev.relay &&
    prev.relayRoute === host.relayRoute &&
    prev.deviceId === host.deviceId
  ) {
    otherHostByStatus.set(host, prev)
    return prev
  }
  const next: OtherHost = {
    id: host.id,
    name: displayName,
    ...(original ? { hostName: original } : {}),
    platform: host.platform,
    version: host.version,
    connection: host.connection,
    lastOnlineAt: host.lastOnlineAt,
    ...(host.ssh ? { ssh: host.ssh } : {}),
    ...(host.wsl ? { wsl: host.wsl } : {}),
    ...(host.relay ? { relay: host.relay } : {}),
    ...(host.relayRoute !== undefined ? { relayRoute: host.relayRoute } : {}),
    ...(host.deviceId ? { deviceId: host.deviceId } : {}),
  }
  otherHostByStatus.set(host, next)
  lastOtherHostById.set(host.id, next)
  return next
}

/**
 * Effective label for this computer in sidebar headers and host selectors:
 * uses the explicit custom local name (`remote.name`) when set, otherwise the system name when
 * `bySystemName` (`appearance.thisComputerName`), else the localized default label (such as
 * "This computer").
 */
export function localHostLabel(
  customName: string | null | undefined,
  self: Pick<HostsStatus['self'], 'name' | 'systemName'> | null | undefined,
  fallback: string,
  bySystemName = false,
): string {
  // In a browser the page's own host is another computer, which goes by its name.
  if (isWeb && self?.name) return self.name
  const trimmed = customName?.trim()
  if (trimmed) return trimmed
  const selfName = self?.name?.trim()
  const systemName = self?.systemName?.trim()
  if (selfName && systemName && selfName !== systemName) return selfName
  if (bySystemName && systemName) return systemName
  return fallback
}

/**
 * Computes the next `remote.name` value from user input: clears to null when blank or equal to
 * the system hostname so the local computer name falls back cleanly.
 */
export function nextLocalHostName(
  currentCustomName: string | null,
  systemName: string,
  draft: string,
): { changed: boolean; value: string | null } {
  const { changed, value } = resolveLocalHostNameCommit(currentCustomName, systemName, draft)
  return { changed, value }
}

/**
 * The page's own host in a browser, as the other hosts are shown; null in the desktop app, whose
 * own is this computer.
 */
export function useHomeHost(): OtherHost | null {
  const host = useWebHostStore((s) => (isWeb ? s.host : null))
  return useMemo(
    () =>
      host && {
        id: host.id,
        name: host.name,
        platform: host.platform ?? 'linux',
        ...(host.version ? { version: host.version } : {}),
        connection: host.connection,
        lastOnlineAt: host.lastOnlineAt,
      },
    [host],
  )
}

/** Reactive label for this computer across sidebar headers and host selectors. */
export function useLocalHostLabel(fallback: string): string {
  const customName = useSettingsStore((s) => s.settings.remote.name)
  const bySystemName = useSettingsStore(
    (s) => s.settings.appearance.thisComputerName === 'systemName',
  )
  const self = useHostsStore((s) => s.status?.self ?? null)
  return localHostLabel(customName, self, fallback, bySystemName)
}

const sortedStatusHostsCache = new WeakMap<readonly HostStatus[], OtherHost[]>()
const sortedKeptHostsCache = new WeakMap<readonly OtherHost[], OtherHost[]>()
let lastSortedStatusHosts: OtherHost[] | null = null

/** The other hosts, sorted by display name: as reported, or as kept until they are. */
export function otherHosts(state: HostsStore): OtherHost[] {
  const reported = state.status?.hosts
  if (reported) {
    let cached = sortedStatusHostsCache.get(reported)
    if (!cached) {
      const next = reported.map(toOtherHost).sort((a, b) => a.name.localeCompare(b.name))
      if (
        lastSortedStatusHosts &&
        lastSortedStatusHosts.length === next.length &&
        lastSortedStatusHosts.every((host, index) => host === next[index])
      ) {
        cached = lastSortedStatusHosts
      } else {
        cached = next
        lastSortedStatusHosts = next
      }
      sortedStatusHostsCache.set(reported, cached)
    }
    return cached
  }
  let cached = sortedKeptHostsCache.get(state.kept)
  if (!cached) {
    cached = [...state.kept].sort((a, b) => a.name.localeCompare(b.name))
    sortedKeptHostsCache.set(state.kept, cached)
  }
  return cached
}

export function useOtherHosts(): OtherHost[] {
  return useHostsStore(otherHosts)
}

/** Another host by its id, or null once this computer no longer knows it. */
export function useOtherHost(hostId: string | null): OtherHost | null {
  return useHostsStore((s) =>
    hostId === null ? null : (otherHosts(s).find((h) => h.id === hostId) ?? null),
  )
}

/**
 * Resolves a host's live UI display label from `useHostsStore` (or a provided store snapshot),
 * preferring live `hostDisplayName` over any stale snapshot string. When `homeHostId` is non-null,
 * a null `hostId` resolves that remote home host's own display name.
 */
export function resolveHostLabel(
  hostId: string | null | undefined,
  fallback?: string | null,
  options?: {
    homeHostId?: string | null
    state?: Pick<HostsStore, 'status' | 'kept'>
  },
): string {
  const state = options?.state ?? useHostsStore.getState()
  return resolveHostDisplayLabel(
    {
      self: state.status?.self ?? null,
      hosts: state.status?.hosts ?? null,
      kept: state.kept,
    },
    hostId,
    fallback,
    options?.homeHostId ?? null,
  )
}

/** Reactive live display label for a host id; re-renders only when the resolved label changes. */
export function useResolvedHostLabel(
  hostId: string | null | undefined,
  fallback?: string | null,
  homeHostId: string | null = null,
): string {
  return useHostsStore((state) => resolveHostLabel(hostId, fallback, { homeHostId, state }))
}

/** Reactive label resolver for lists of targets or grants sharing a Bot home host. */
export function useResolveHostLabel(
  homeHostId: string | null = null,
): (hostId: string | null | undefined, fallback?: string | null) => string {
  const status = useHostsStore((s) => s.status)
  const kept = useHostsStore((s) => s.kept)
  return useCallback(
    (hostId: string | null | undefined, fallback?: string | null) =>
      resolveHostLabel(hostId, fallback, { homeHostId, state: { status, kept } }),
    [homeHostId, status, kept],
  )
}

/**
 * 计算侧边栏当前应展示的主机列表（本机为 `null`，其余为远端 `hostId`）：
 * - `null`：全部电脑，按用户拖拽顺序排列；
 * - `ONLINE_HOSTS`：动态筛选仅保留本机与当前在线（`connection.state === 'online'`）的远端主机；
 * - `THIS_COMPUTER` 或具体远端 ID：仅展示该单台主机，若远端已移除则安全回退为全部电脑。
 */
export function shownHosts(
  hosts: readonly OtherHost[],
  filter: string | null,
  order: readonly string[] = [],
  workspaces: readonly HostWorkspace[] = useSettingsStore.getState().settings.hostWorkspaces,
): (string | null)[] {
  const orderedAll = orderedHosts([null, ...hosts.map((h) => h.id)], order)
  const onlineRemoteIds = new Set(
    hosts.filter((host) => isHostOnline(host.connection)).map((host) => host.id),
  )
  return resolveShownHostIds({
    orderedAll,
    onlineRemoteIds,
    filter,
    workspaces,
  })
}

export type ActiveWorkspaceNewSessionScope = WorkspaceNewSessionScope<
  OtherHost & { online: boolean; connecting: boolean }
>

function buildWorkspaceNewSessionScope(
  hosts: readonly OtherHost[],
  filter: string | null,
  workspaces: readonly HostWorkspace[],
): ActiveWorkspaceNewSessionScope | null {
  if (hosts.length === 0) return null
  const workspace = findHostWorkspace(workspaces, filter)
  if (!workspace) return null
  return resolveWorkspaceNewSessionScope(
    workspace,
    hosts.map((host) => ({
      ...host,
      online: isHostOnline(host.connection),
      connecting: host.connection.state === 'connecting',
    })),
  )
}

/** Active workspace's New Session host scope, or null when no workspace is active. */
export function activeWorkspaceNewSessionScope(): ActiveWorkspaceNewSessionScope | null {
  return buildWorkspaceNewSessionScope(
    otherHosts(useHostsStore.getState()),
    useViewStore.getState().hostFilter,
    useSettingsStore.getState().settings.hostWorkspaces,
  )
}

/** Reactive subscription to the active workspace's New Session host scope. */
export function useActiveWorkspaceNewSessionScope(): ActiveWorkspaceNewSessionScope | null {
  const filter = useViewStore((s) => s.hostFilter)
  const workspaces = useSettingsStore((s) => s.settings.hostWorkspaces)
  const hosts = useOtherHosts()
  return useMemo(
    () => buildWorkspaceNewSessionScope(hosts, filter, workspaces),
    [hosts, filter, workspaces],
  )
}

/**
 * 在当前可见主机列表内将 `from` 位置的主机拖到 `to` 位置，同时保留未展示主机在既有 `hostOrder` 中的相对槽位。
 */
export function reorderHostOrder(
  currentOrder: readonly string[],
  visibleHosts: readonly (string | null)[],
  from: number,
  to: number,
): string[] {
  const visible = visibleHosts.map((hostId) => hostId ?? THIS_COMPUTER)
  if (from === to || from < 0 || to < 0 || from >= visible.length || to >= visible.length) {
    return currentOrder.length > 0 ? [...currentOrder] : visible
  }
  const reordered = [...visible]
  const [moved] = reordered.splice(from, 1)
  reordered.splice(to, 0, moved!)
  if (currentOrder.length === 0) return reordered
  const visibleSet = new Set(visible)
  const nextVisible = reordered.values()
  const merged = [...new Set([...currentOrder, ...visible])]
  return merged.map((key) => (visibleSet.has(key) ? (nextVisible.next().value ?? key) : key))
}

/** `hosts` in the user's `order`, by id or `THIS_COMPUTER`; those it does not name keep theirs, last. */
export function orderedHosts(
  hosts: readonly (string | null)[],
  order: readonly string[],
): (string | null)[] {
  const place = (id: string | null) => {
    const at = order.indexOf(id ?? THIS_COMPUTER)
    return at < 0 ? order.length : at
  }
  return hosts
    .map((id, index) => ({ id, index }))
    .sort((a, b) => place(a.id) - place(b.id) || a.index - b.index)
    .map(({ id }) => id)
}

/** The hosts the sidebar lists as it lays them out, or null with no other host to group by. */
export function sidebarHosts(): (string | null)[] | null {
  const hosts = otherHosts(useHostsStore.getState())
  const { hostFilter, hostOrder } = useViewStore.getState()
  if (hosts.length === 0) return null
  const shown = shownHosts(hosts, hostFilter, hostOrder)
  return useSettingsStore.getState().settings.appearance.sidebarArrangement === 'flat'
    ? flatHostOrder(shown, hosts)
    : shown
}

/**
 * The order the Flat arrangement lists computers' projects in: this computer, then the other
 * computers by name, the ones offline last.
 */
export function flatHostOrder(
  ids: readonly (string | null)[],
  hosts: readonly OtherHost[],
): (string | null)[] {
  const byId = new Map(hosts.map((host) => [host.id, host]))
  const rank = (id: string | null) =>
    id === null ? 0 : isAway(byId.get(id)?.connection ?? null) ? 2 : 1
  const name = (id: string | null) => (id === null ? '' : (byId.get(id)?.name ?? id))
  return [...ids].sort(
    (a, b) =>
      rank(a) - rank(b) || name(a).localeCompare(name(b), undefined, { sensitivity: 'base' }),
  )
}

/** The other hosts whose sessions show greyed now. */
export function awayHosts(): string[] {
  return otherHosts(useHostsStore.getState())
    .filter((host) => isAway(host.connection))
    .map((host) => host.id)
}

export { isHostOnline }

/** Whether a host's sessions show greyed: it is neither connected nor connecting. */
export function isAway(connection: HostConnection | null): boolean {
  return connection !== null && connection.state !== 'online' && connection.state !== 'connecting'
}

const pendingWakes = new Map<string, Promise<unknown>>()

/**
 * Transparently wakes an `on_demand` SSH or WSL host (from idle standby or after a failed wake);
 * returns true when a wake was started or is already in flight. Never wakes `manual` hosts or
 * hosts the user explicitly disconnected.
 */
export function wakeOnDemandHost(hostId: string | null | undefined): boolean {
  if (!hostId) return false
  const target = otherHosts(useHostsStore.getState()).find((h) => h.id === hostId)
  if (!isHostOnDemandWakeable(target)) return false
  if (pendingWakes.has(hostId)) return true
  const raw = target!.wsl
    ? window.kettu.hosts.wakeWsl(hostId)
    : window.kettu.hosts.reconnect(hostId)
  const promise = Promise.resolve(raw)
    .catch(() => undefined)
    .finally(() => {
      if (pendingWakes.get(hostId) === promise) pendingWakes.delete(hostId)
    })
  pendingWakes.set(hostId, promise)
  return true
}

registerOnDemandHostWaker(wakeOnDemandHost)

/** In-flight wake promise started by `wakeOnDemandHost(hostId)`, or null when none is pending. */
export function pendingHostWake(hostId: string | null | undefined): Promise<unknown> | null {
  return hostId ? (pendingWakes.get(hostId) ?? null) : null
}

/**
 * The hosts whose owner allowed devices the terminal when this computer was last connected to
 * them; kept while a host connects again, so a pane open on it does not close for a dropped
 * connection.
 */
const terminalHosts = new Set<string>()
/** The hosts connected now that do not allow it. */
const refusingHosts = new Set<string>()

/**
 * Notes which hosts allow the terminal, as a status reports them; returns those that allow it again
 * on the same connection, whose terminals were closed meanwhile.
 */
export function noteTerminalHosts(hosts: readonly HostStatus[] | null): string[] {
  const listed = new Set<string>()
  const again: string[] = []
  for (const { id, connection } of hosts ?? []) {
    listed.add(id)
    const online = connection.state === 'online'
    if (online && !connection.terminal) refusingHosts.add(id)
    else if (refusingHosts.delete(id) && online) again.push(id)
    if (connection.state === 'connecting') continue
    if (online && connection.terminal) terminalHosts.add(id)
    else terminalHosts.delete(id)
  }
  for (const id of terminalHosts) if (!listed.has(id)) terminalHosts.delete(id)
  for (const id of refusingHosts) if (!listed.has(id)) refusingHosts.delete(id)
  return again
}

/** Whether a host's terminal opens: this computer's (null) always, another's while it allows it. */
export function allowsTerminal(hostId: string | null): boolean {
  return hostId === null || terminalHosts.has(hostId)
}

/** Whether a project's terminal opens, as `allowsTerminal` says of its host. */
export function useTerminalAllowed(projectPath: string | null): boolean {
  const hostId = projectPath ? hostOfPath(projectPath) : null
  // Read again on each change of the status, which the set follows.
  return useHostsStore((s) => (s.status, projectPath !== null && allowsTerminal(hostId)))
}

/**
 * Whether `hostId` advertises `SESSION_EXISTING_WORKTREE_FEATURE` so `sessions.create` accepts
 * `worktree: { path }`. Local desktop host always supports it; older remote/web hosts hide the UI.
 */
export function hostSupportsExistingWorktree(hostId: string | null): boolean {
  const webConn = isWeb ? useWebHostStore.getState().host?.connection : undefined
  const remoteHosts = useHostsStore.getState().status?.hosts?.map((host) => ({
    id: host.id,
    online: host.connection.state === 'online',
    features: host.connection.state === 'online' ? host.connection.features : undefined,
  }))
  return hostAdvertisesExistingWorktree({
    isWeb,
    hostId,
    webOnline: webConn?.state === 'online',
    webFeatures: webConn?.state === 'online' ? webConn.features : undefined,
    remoteHosts,
  })
}

/** Reactive subscription to whether `hostId` supports starting a new session on an existing worktree. */
export function useHostSupportsExistingWorktree(hostId: string | null): boolean {
  const webSupports = useWebHostStore((state) => {
    if (!isWeb || hostId !== null) return false
    const conn = state.host?.connection
    return hostAdvertisesExistingWorktree({
      isWeb: true,
      hostId: null,
      webOnline: conn?.state === 'online',
      webFeatures: conn?.state === 'online' ? conn.features : undefined,
    })
  })
  const remoteSupports = useHostsStore((state) => {
    if (hostId === null) return false
    const remoteHosts = state.status?.hosts?.map((host) => ({
      id: host.id,
      online: host.connection.state === 'online',
      features: host.connection.state === 'online' ? host.connection.features : undefined,
    }))
    return hostAdvertisesExistingWorktree({ isWeb, hostId, remoteHosts })
  })
  if (hostId === null) return isWeb ? webSupports : true
  return remoteSupports
}

/** Whether `hostId` settles sessions now: this computer's host, or one online that says so. */
export function hostSupportsSessionOrganization(hostId: string | null): boolean {
  const webConn = isWeb ? useWebHostStore.getState().host?.connection : undefined
  return hostAdvertisesSessionOrganization({
    isWeb,
    hostId,
    webOnline: webConn?.state === 'online',
    webFeatures: webConn?.state === 'online' ? webConn.features : undefined,
    remoteHosts: remoteFeatureRows(useHostsStore.getState().status),
  })
}

/** The same as `hostSupportsSessionOrganization`, followed. */
export function useHostSupportsSessionOrganization(hostId: string | null): boolean {
  const web = useWebHostStore((state) => (hostId === null ? state.host?.connection : undefined))
  // Only the answer, so a remote row renders again when it changes, not with every host status.
  const remote = useHostsStore(
    (state) =>
      hostId !== null &&
      hostAdvertisesSessionOrganization({
        isWeb,
        hostId,
        remoteHosts: remoteFeatureRows(state.status),
      }),
  )
  if (hostId !== null) return remote
  return hostAdvertisesSessionOrganization({
    isWeb,
    hostId,
    webOnline: web?.state === 'online',
    webFeatures: web?.state === 'online' ? web.features : undefined,
  })
}

function remoteFeatureRows(status: HostsStatus | null) {
  return status?.hosts?.map((host) => ({
    id: host.id,
    online: host.connection.state === 'online',
    features: host.connection.state === 'online' ? host.connection.features : undefined,
  }))
}

/** A session or task whose unread mark is to change. */
export interface UnreadMarkTarget {
  hostId: string | null
  /** It is in view, where a host from before `MANUAL_UNREAD_FEATURE` drops the mark at once. */
  shown: boolean
}

/** Why a host cannot change an unread mark now: it is not connected, or its Kettu is too old. */
export interface UnreadMarkBlock {
  hostId: string | null
  reason: 'offline' | 'outdated'
}

function unreadMarkBlock(
  targets: readonly UnreadMarkTarget[],
  unread: boolean,
): UnreadMarkBlock | null {
  for (const { hostId, shown } of targets) {
    if (hostId === null && !isWeb) continue
    const connection =
      hostId === null
        ? useWebHostStore.getState().host?.connection
        : useHostsStore.getState().status?.hosts?.find((host) => host.id === hostId)?.connection
    if (connection?.state !== 'online') return { hostId, reason: 'offline' }
    if (unread && shown && !connection.features?.includes(MANUAL_UNREAD_FEATURE)) {
      return { hostId, reason: 'outdated' }
    }
  }
  return null
}

/** The first thing that keeps `targets` from being marked `unread`, or read; null when all can. */
export function useUnreadMarkBlock(
  targets: readonly UnreadMarkTarget[],
  unread: boolean,
): UnreadMarkBlock | null {
  const find = () => unreadMarkBlock(targets, unread)
  useWebHostStore(useShallow(find))
  return useHostsStore(useShallow(find))
}

function mergeHostsStatus(prev: HostsStatus | null, incoming: HostsStatus): HostsStatus {
  if (!prev) return incoming
  const self = mergeStructural(prev.self, incoming.self)
  const relayNodes =
    prev.relayNodes && incoming.relayNodes
      ? mergeStructural(prev.relayNodes, incoming.relayNodes)
      : incoming.relayNodes

  let hosts: HostStatus[] | null = incoming.hosts
  if (prev.hosts && incoming.hosts) {
    const prevById = new Map<string, HostStatus>()
    for (const host of prev.hosts) prevById.set(host.id, host)
    let allSame = prev.hosts.length === incoming.hosts.length
    const merged = incoming.hosts.map((nextHost, index) => {
      const prevHost = prevById.get(nextHost.id)
      const shared = prevHost ? mergeStructural(prevHost, nextHost) : nextHost
      if (allSame && shared !== prev.hosts![index]) allSame = false
      return shared
    })
    hosts = allSame ? prev.hosts : merged
  }

  if (
    self === prev.self &&
    hosts === prev.hosts &&
    incoming.plainTextKey === prev.plainTextKey &&
    incoming.keyFailed === prev.keyFailed &&
    incoming.otherAccount === prev.otherAccount &&
    relayNodes === prev.relayNodes
  ) {
    return prev
  }

  return {
    self,
    hosts,
    plainTextKey: incoming.plainTextKey,
    keyFailed: incoming.keyFailed,
    ...(incoming.otherAccount !== undefined ? { otherAccount: incoming.otherAccount } : {}),
    ...(relayNodes !== undefined ? { relayNodes } : {}),
  }
}

function noteStatus(incoming: HostsStatus): HostsStatus {
  const prev = useHostsStore.getState().status
  const status = mergeHostsStatus(prev, incoming)
  for (const hostId of noteTerminalHosts(status.hosts)) void reattachTerminals(hostId)
  if (status !== prev) {
    useHostsStore.setState({ status })
  }
  return status
}

let lastKeptJson: string | null = null

/** Follows main's changes; called once at bootstrap. */
export function initHosts(): void {
  window.kettu.hosts.onChanged((incoming) => {
    const prevHosts = useHostsStore.getState().status?.hosts ?? null
    const status = noteStatus(incoming)
    if (!status.hosts || (lastKeptJson !== null && status.hosts === prevHosts)) return
    const kept = status.hosts.map((host) => {
      const original = hostOriginalName(host)
      return {
        id: host.id,
        name: hostDisplayName(host),
        ...(original ? { hostName: original } : {}),
        platform: host.platform,
        version: host.version,
        lastOnlineAt: host.lastOnlineAt,
      }
    })
    const serialized = JSON.stringify(kept)
    if (serialized === lastKeptJson) return
    lastKeptJson = serialized
    // A browser keeps its hosts with their keys, which the lock screen encrypts.
    if (!isWeb) writeJson(KEPT_KEY, kept)
  })
}

/** Reads the status, as Settings does when it opens, which also reads the computer's model. */
export async function loadHosts(): Promise<void> {
  if (!multiHost) return
  try {
    noteStatus(await window.kettu.hosts.status())
  } catch (error) {
    console.error('Could not read the hosts', error)
  }
}

let discovering: Promise<void> | null = null
// Asked again while a read was under way, which may have started before what changed.
let rediscover = false

/** Lists the account's hosts again. */
export function loadDiscovered(): Promise<void> {
  // A browser lists them on its pairing page.
  if (isWeb) return Promise.resolve()
  if (discovering) {
    rediscover = true
    return discovering
  }
  discovering = window.kettu.hosts
    .discover()
    .catch((error: unknown): DiscoveredHosts => {
      console.error('Could not list the account hosts', error)
      return { state: 'unavailable' }
    })
    .then((discovered) => useHostsStore.setState({ discovered }))
    .finally(() => {
      discovering = null
      if (!rediscover) return
      rediscover = false
      void loadDiscovered()
    })
  return discovering
}

/**
 * Opens the pairing dialog for one of the account's hosts, or for several under one code, or
 * closes it with null.
 */
export function connectTo(host: DiscoveredHost | DiscoveredHost[] | null): void {
  useHostsStore.setState({ connecting: host })
}
