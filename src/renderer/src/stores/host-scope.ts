// The host Settings' host sections show: this computer, which its main and agent host serve, or
// another host this computer connects to, whose parent answers its owner's calls over the
// encrypted channel and checks them as its own Settings page does. Another host's part is kept in
// stores of its own, so the rest of the window never mixes it with this computer's.

import { createContext, useContext } from 'react'
import { create, type StoreApi, type UseBoundStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import type { AgentStatus, HostEvent } from '@shared/agent-host'
import type { ComputerUseStatus } from '@shared/computer-use'
import type { GitTools } from '@shared/git'
import type { AppInfo, KettuApi } from '@shared/ipc'
import type { Platform } from '@shared/platform'
import { toPortRequestError } from '@shared/port-rpc'
import { normalizeDeviceName } from '@shared/remote/device'
import {
  hostSettingsPart,
  isHostAdminEvent,
  parseJoined,
  readOnlyHostKeys,
  splitSettingsPatch,
  withHostSettings,
  type DiagnosticsStatus,
  type DiagnosticsStopRecordingResult,
  type HostAdminArgs,
  type HostAdminEvent,
  type HostAdminMethod,
  type HostAdminResult,
  type HostInfo,
  type HostSettingsPart,
} from '@shared/remote/host-admin'
import { parseDiscoveryEvent } from '@shared/remote/discovery'
import {
  applyListEdit,
  DEFAULT_SETTINGS,
  normalizeNewSessionWorkspace,
  type NewSessionWorkspace,
  type SettingsFile,
  type SettingsPatch,
} from '@shared/settings'
import { filterValidAgentStatuses } from '@shared/agents'
import { sortAgentIds, type AgentId, type HarnessId } from '@shared/thread'
import type {
  InstalledTheme,
  ThemeInstallResult,
  ThemeMarketplaceInstallResult,
} from '@shared/themes'
import type { UsageStatus } from '@shared/usage'
import { copyPath } from '@renderer/lib/copy-path'
import { errorMessage, host, hostAt, type HostRequest } from '@renderer/lib/host'
import { folderOf, homeStart } from '@renderer/web/host-path'
import { askHostPath, type HostPathPurpose } from '@renderer/web/host-path-request'
import {
  createAgentsStore,
  setHostAgentOrder,
  setHostAgents,
  useAgentsStore,
  type AgentsStoreHook,
} from './agents'
import { useDebugStore } from './debug'
import { useLocalDiagnosticsStore, type DiagnosticsStore } from './diagnostics'
import { hostGitOf, loadGitTools, receiveGitTools, useGitStore } from './git'
import { otherHosts, useHostsStore } from './hosts'
import {
  createMarketplaceStore,
  marketConnectionChanged,
  marketKeysChanged,
  pluginProgressed,
  skillProgressed,
  marketPluginsChanged,
  useMarketplaceStore,
  type MarketplaceStoreHook,
} from './marketplace'
import { marketPublishedChanged } from './market-published'
import { createMcpStore, useMcpStore, type McpStoreHook } from './mcp'
import { useRemoteStore, type RemoteStore } from './remote'
import { useReportStore } from './report'
import { startingAgent } from '@shared/agent-availability'
import { useSettingsStore, type SettingsStore } from './settings'
import { createSharing, localSharing, type Sharing } from './sharing'
import { receiveSshForwards, receiveSshLeases, receiveSshVault } from './ssh-vault'
import { providersHostOpened, receiveProvidersChanged } from './providers'
import { notifyProjectConfigConsentsChanged } from './project-config-events'
import {
  loadLocalThemes,
  localThemesPushVersion,
  syncLocalThemesAfterMutation,
  useThemesStore,
} from './themes'
import { useUsageStore } from './usage'
import { useWebHostStore } from './web-host'

/** What the host sections ask of their host beyond its agent host. */
export interface ScopeApi {
  settings: Pick<
    KettuApi['settings'],
    'addAgent' | 'renameAgent' | 'setAgentColor' | 'setAgentSharedConfig' | 'removeAgent'
  >
  remote: KettuApi['remote']
  dialogs: Pick<
    KettuApi['dialogs'],
    | 'chooseAgentFolder'
    | 'chooseMcpbFile'
    | 'chooseExtensionFile'
    | 'droppedPath'
    | 'choosePublishZip'
    | 'choosePath'
    | 'chooseAgentBinary'
    | 'useFoundBinary'
    | 'chooseShell'
    | 'openProject'
    | 'chooseScratchRoot'
    | 'chooseMigrationFolder'
    | 'chooseMigrationPackage'
  >
  /** Shows a file of the host in this computer's file manager, or copies a path it cannot show. */
  showItem(path: string): Promise<void>
  getInfo(): Promise<AppInfo>
  restart(process: 'agent' | 'terminal'): Promise<void>
  /** Read-only computer use status of the host (driver and system permissions). */
  computerStatus(): Promise<ComputerUseStatus>
  /** Host diagnostics actions (recording, detailed records cleanup, normal restart). */
  diagnostics: {
    startRecording(): Promise<DiagnosticsStatus>
    stopRecording(): Promise<DiagnosticsStopRecordingResult>
    startPerfRecording(): Promise<DiagnosticsStatus>
    stopPerfRecording(): Promise<DiagnosticsStopRecordingResult>
    clearVerbose(): Promise<void>
    restartNormally(): Promise<void>
  }
  /** Lossless local storage scanning and safe cleanup on this host. */
  storage: KettuApi['storage']
  /** Sets or clears a variable an agent of the host starts with; the value is never read back. */
  setAgentEnv: KettuApi['marketplace']['setAgentEnv']
  /** Host-local Managed SSH Servers vault, shared credentials, import and audit log. */
  sshVault: KettuApi['sshVault']
}

/** A store the host sections only read. */
export type ReadStore<S> = (<T>(selector: (state: S) => T) => T) & { getState(): S }

export interface HostScope {
  /** Another host the sections show, or null for this computer's own. */
  hostId: string | null
  /** The Bot whose settings the Marketplace's installs run in: they are for it alone. */
  forBot?: { id: string; name: string }
  request: HostRequest
  api: ScopeApi
  useSettingsStore: UseBoundStore<StoreApi<SettingsStore>>
  useAgentsStore: AgentsStoreHook
  useRemoteStore: ReadStore<RemoteStore>
  sharing: Sharing
  useUsageStore: ReadStore<{ status: UsageStatus | null }>
  useGitStore: ReadStore<{ tools: GitTools | null; toolsError: string | null }>
  loadGitTools(): Promise<void>
  /** What the host offers beyond its sessions, as it said; null until it has. */
  useInfoStore: ReadStore<{ info: HostInfo | null }>
  /** The host's live diagnostics state (recording, debug mode and supported actions). */
  useDiagnosticsStore: ReadStore<DiagnosticsStore>
  /** The Marketplace's reads of the host and what it is changing there. */
  useMarketplaceStore: MarketplaceStoreHook
  /** The host's MCP servers, Kettu's own among them, as Marketplace › Installed shows them. */
  useMcpStore: McpStoreHook
}

function gitToolsStore(
  hostId: string | null,
): ReadStore<{ tools: GitTools | null; toolsError: string | null }> {
  const useScopedGitStore = <T>(
    selector: (state: { tools: GitTools | null; toolsError: string | null }) => T,
  ): T => useGitStore((s) => selector(hostGitOf(s, hostId)))
  return Object.assign(useScopedGitStore, {
    getState: () => {
      const { tools, toolsError } = hostGitOf(useGitStore.getState(), hostId)
      return { tools, toolsError }
    },
  })
}

/** This computer's own, which the rest of the window shows too. */
export const LOCAL_SCOPE: HostScope = {
  hostId: null,
  request: host,
  api: {
    get settings() {
      return window.kettu.settings
    },
    get remote() {
      return window.kettu.remote
    },
    get dialogs() {
      return window.kettu.dialogs
    },
    showItem: (path) => window.kettu.shell.showItem(path),
    getInfo: () => window.kettu.app.getInfo(),
    restart: (process) =>
      process === 'agent' ? window.kettu.agents.restart() : window.kettu.terminals.restart(),
    computerStatus: () => window.kettu.computer.status(),
    diagnostics: {
      startRecording: async () => {
        const recording = await window.kettu.report.record(true)
        const current = useLocalDiagnosticsStore.getState().status
        return (
          current ?? {
            recording,
            debug: useDebugStore.getState().status,
            canRecord: true,
            canClearVerbose: true,
            canRestartNormally: true,
          }
        )
      },
      stopRecording: async () => {
        await window.kettu.report.record(false)
        const current = useLocalDiagnosticsStore.getState().status
        return {
          status: current ?? {
            recording: null,
            perfRecording: useReportStore.getState().perfRecording,
            debug: useDebugStore.getState().status,
            canRecord: true,
            canPerfRecord: true,
            canClearVerbose: true,
            canRestartNormally: true,
          },
          span: null,
        }
      },
      startPerfRecording: async () => {
        const perfRecording = await window.kettu.diagnostics.recordPerfSession(true)
        const current = useLocalDiagnosticsStore.getState().status
        return (
          current ?? {
            recording: useReportStore.getState().recording,
            perfRecording,
            debug: useDebugStore.getState().status,
            canRecord: true,
            canPerfRecord: true,
            canClearVerbose: true,
            canRestartNormally: true,
          }
        )
      },
      stopPerfRecording: async () => {
        await window.kettu.diagnostics.recordPerfSession(false)
        const current = useLocalDiagnosticsStore.getState().status
        return {
          status: current ?? {
            recording: useReportStore.getState().recording,
            perfRecording: null,
            debug: useDebugStore.getState().status,
            canRecord: true,
            canPerfRecord: true,
            canClearVerbose: true,
            canRestartNormally: true,
          },
          span: null,
        }
      },
      clearVerbose: () => window.kettu.diagnostics.clearVerbose(),
      restartNormally: () => window.kettu.debug.restart(false),
    },
    get storage() {
      return window.kettu.storage
    },
    setAgentEnv: (agentId, variable, value) =>
      window.kettu.marketplace.setAgentEnv(agentId, variable, value),
    get sshVault() {
      return window.kettu.sshVault
    },
  },
  useSettingsStore,
  useAgentsStore,
  useRemoteStore,
  sharing: localSharing,
  useUsageStore,
  useGitStore: gitToolsStore(null),
  loadGitTools: () => loadGitTools(null),
  useInfoStore: useWebHostStore,
  useDiagnosticsStore: useLocalDiagnosticsStore,
  useMarketplaceStore,
  useMcpStore,
}

export const HostScopeContext = createContext<HostScope>(LOCAL_SCOPE)

/** The host the section showing this component belongs to. */
export function useHostScope(): HostScope {
  return useContext(HostScopeContext)
}

interface HostThemesState {
  installed: InstalledTheme[]
  loaded: boolean
}

interface OtherScope {
  scope: HostScope
  part: UseBoundStore<StoreApi<{ part: HostSettingsPart | null }>>
  remote: UseBoundStore<StoreApi<RemoteStore>>
  remoteSync: { rev: number }
  usage: UseBoundStore<StoreApi<{ status: UsageStatus | null }>>
  info: UseBoundStore<StoreApi<{ info: HostInfo | null }>>
  diagnostics: UseBoundStore<StoreApi<DiagnosticsStore>>
  themes: UseBoundStore<StoreApi<HostThemesState>>
  themesLoading: {
    promise: Promise<void> | null
    force: boolean
    pendingForce: Promise<void> | null
  }
  adminListeners: Set<(event: HostAdminEvent) => void>
}

const scopes = new Map<string, OtherScope>()

/** The scope of another host if already initialized, without triggering remote loads during render. */
export function cachedHostScopeOf(hostId: string): HostScope | null {
  return scopes.get(hostId)?.scope ?? null
}

/** Pushes fresh remote agent statuses into an already-open HostScope without duplicating global writes. */
export function syncHostScopeAgents(hostId: string, statuses: AgentStatus[]): void {
  const other = scopes.get(hostId)
  if (!other) return
  const valid = filterValidAgentStatuses<AgentStatus>(statuses)
  const preferredOrder = other.scope.useSettingsStore.getState().settings.agentOrder
  other.scope.useAgentsStore.setState({
    byId: Object.fromEntries(valid.map((s) => [s.id, s])),
    order: sortAgentIds(
      valid.map((s) => s.id),
      preferredOrder,
    ),
    loaded: true,
    loadStatus: 'loaded',
    loadError: null,
  })
}

function ensureScope(hostId: string): OtherScope {
  let other = scopes.get(hostId)
  if (!other) {
    other = createScope(hostId)
    scopes.set(hostId, other)
    void load(other)
  }
  return other
}

/** Subscribes to another host's `HostInfo`, initializing its remote scope if needed. */
export function subscribeHostInfo(
  hostId: string,
  listener: (info: HostInfo | null) => void,
): () => void {
  const other = ensureScope(hostId)
  const off = other.info.subscribe((state) => listener(state.info))
  if (other.info.getState().info !== null) {
    void Promise.resolve().then(() => listener(other.info.getState().info))
  }
  return off
}

/** The scope of another host this computer connects to, made the first time it is asked for. */
export function hostScope(hostId: string): HostScope {
  return ensureScope(hostId).scope
}

/** The scope for `hostId`, or `LOCAL_SCOPE` for this computer (`null`). */
export function scopeOfHost(hostId: string | null): HostScope {
  return hostId === null ? LOCAL_SCOPE : hostScope(hostId)
}

const EMPTY_THEMES: readonly InstalledTheme[] = []

/** Reads cached installed themes for `hostId` without triggering remote loads during render. */
export function getInstalledThemesForHost(hostId: string | null): readonly InstalledTheme[] {
  if (hostId === null) return useThemesStore.getState().state.installed
  return scopes.get(hostId)?.themes.getState().installed ?? EMPTY_THEMES
}

/** Subscribes to changes in installed themes on `hostId`. */
export function subscribeHostThemes(hostId: string | null, listener: () => void): () => void {
  if (hostId === null) {
    return useThemesStore.subscribe((next, prev) => {
      if (
        next.state.installed !== prev.state.installed ||
        next.state.chosen !== prev.state.chosen
      ) {
        listener()
      }
    })
  }
  const other = ensureScope(hostId)
  return other.themes.subscribe(() => listener())
}

/** Subscribes to changes in usage scan status on `hostId`, initializing its remote scope if needed. */
export function subscribeHostUsageStatus(hostId: string | null, listener: () => void): () => void {
  if (hostId === null) {
    return useUsageStore.subscribe((next, prev) => {
      if (next.status !== prev.status) listener()
    })
  }
  const other = ensureScope(hostId)
  return other.usage.subscribe(() => listener())
}

/** Loads a host's installed themes list once (deduplicating concurrent reads). */
export async function loadHostThemes(hostId: string | null, force = false): Promise<void> {
  if (hostId === null) {
    try {
      await loadLocalThemes({ force })
    } catch {
      // Local themes are already bootstrapped at startup.
    }
    return
  }
  const other = ensureScope(hostId)
  if (!force && other.themes.getState().loaded) return
  const runRemote = (forced: boolean): Promise<void> => {
    const run = adminCall(hostId)('themes.get', forced ? { force: true } : undefined)
      .then((res) => {
        other.themes.setState({ installed: res.installed, loaded: true })
      })
      .catch(() => {
        // Older hosts or transient disconnects leave cached themes intact.
      })
      .finally(() => {
        if (other.themesLoading.promise === run) {
          other.themesLoading.promise = null
          other.themesLoading.force = false
        }
      })
    other.themesLoading.promise = run
    other.themesLoading.force = forced
    return run
  }
  if (other.themesLoading.promise) {
    if (!force || other.themesLoading.force) {
      await other.themesLoading.promise
      return
    }
    if (!other.themesLoading.pendingForce) {
      const waitFor = other.themesLoading.promise
      const followUp = waitFor
        .catch(() => undefined)
        .then(() => {
          if (other.themesLoading.pendingForce === followUp) {
            other.themesLoading.pendingForce = null
          }
          return runRemote(true)
        })
      other.themesLoading.pendingForce = followUp
    }
    await other.themesLoading.pendingForce
    return
  }
  if (other.themesLoading.pendingForce) {
    await other.themesLoading.pendingForce
    return
  }
  await runRemote(force)
}

/** Installs or updates a Marketplace theme listing on `hostId` (local or paired remote host). */
export async function installMarketplaceThemeOnHost(
  hostId: string | null,
  listingId: string,
  options?: { update?: boolean; use?: boolean },
): Promise<ThemeMarketplaceInstallResult> {
  if (hostId === null) {
    const pushVersion = localThemesPushVersion()
    const result = await window.kettu.themes.installMarketplace(listingId, options)
    if (result.status === 'installed') {
      await syncLocalThemesAfterMutation(pushVersion)
    }
    return result
  }
  const other = ensureScope(hostId)
  const answer = await adminCall(hostId)('themes.installMarketplace', {
    listingId,
    ...(options?.update !== undefined ? { update: options.update } : {}),
    ...(options?.use !== undefined ? { use: options.use } : {}),
  })
  if (answer.status === 'installed') {
    try {
      const res = await adminCall(hostId)('themes.get')
      other.themes.setState({ installed: res.installed, loaded: true })
    } catch {
      // themes.changed event also keeps the remote themes list fresh.
    }
  }
  return answer
}

/** Replaces a conflicting theme installation token on `hostId`. */
export async function replaceThemeOnHost(
  hostId: string | null,
  token: string,
): Promise<ThemeInstallResult> {
  if (hostId === null) {
    const pushVersion = localThemesPushVersion()
    const result = await window.kettu.themes.replace(token)
    if (result.status === 'installed') {
      await syncLocalThemesAfterMutation(pushVersion)
    }
    return result
  }
  const other = ensureScope(hostId)
  const answer = await adminCall(hostId)('themes.replace', { token })
  if (answer.status === 'installed') {
    try {
      const res = await adminCall(hostId)('themes.get')
      other.themes.setState({ installed: res.installed, loaded: true })
    } catch {
      // themes.changed event also keeps the remote themes list fresh.
    }
  }
  return answer
}

/** Removes an installed theme by id from `hostId`. */
export async function removeThemeOnHost(hostId: string | null, id: string): Promise<void> {
  if (hostId === null) {
    const pushVersion = localThemesPushVersion()
    await window.kettu.themes.remove(id)
    await syncLocalThemesAfterMutation(pushVersion)
    return
  }
  const other = ensureScope(hostId)
  await adminCall(hostId)('themes.remove', { id })
  const res = await adminCall(hostId)('themes.get')
  other.themes.setState({ installed: res.installed, loaded: true })
}

/**
 * Whether Kettu's cloud services are off on `hostId` (null for this computer's host, or the
 * connected host in the web client). Defaults to false until a remote host reports otherwise.
 */
export function useHostCloudOff(hostId: string | null): boolean {
  const scope = hostId === null ? LOCAL_SCOPE : hostScope(hostId)
  return scope.useSettingsStore((s) => !s.settings.cloud.enabled)
}

/**
 * Reads a host's currently cached settings without creating a new remote scope on demand.
 * Returns `loaded: false` when a remote host's scope has not been initialized yet.
 */
export function cachedHostSettingsStateOf(hostId: string | null): {
  settings: SettingsFile
  loaded: boolean
} {
  if (hostId === null) {
    const state = LOCAL_SCOPE.useSettingsStore.getState()
    return { settings: state.settings, loaded: state.loaded }
  }
  const other = scopes.get(hostId)
  if (!other) return { settings: DEFAULT_SETTINGS, loaded: false }
  const state = other.scope.useSettingsStore.getState()
  return { settings: state.settings, loaded: state.loaded }
}

/** Reactive read of the agent a target host's settings start new sessions with, and whether it is off. */
export function useHostDefaultAgent(hostId: string | null): {
  defaultAgent: AgentId | null
  chosen: boolean
  loaded: boolean
  disabled: boolean
} {
  const scope = hostId === null ? LOCAL_SCOPE : hostScope(hostId)
  return scope.useSettingsStore(
    useShallow((s) => {
      const defaultAgent = startingAgent(s.settings.general)
      return {
        defaultAgent,
        chosen: s.settings.general.defaultAgent !== null,
        loaded: s.loaded,
        disabled: defaultAgent !== null && s.settings.disabledAgents.includes(defaultAgent),
      }
    }),
  )
}

/** Reactive read of a target host's default workspace policy for new project sessions. */
export function useHostNewSessionWorkspace(hostId: string | null): NewSessionWorkspace {
  const scope = hostId === null ? LOCAL_SCOPE : hostScope(hostId)
  return scope.useSettingsStore((s) =>
    normalizeNewSessionWorkspace(s.settings.git.newSessionWorkspace),
  )
}

/** One of another host's events, for its scope, if Settings has shown it. */
export function hostScopeEvent(hostId: string, event: HostEvent | HostAdminEvent): void {
  if (isHostAdminEvent(event) && event.type === 'settings.changed') {
    setHostAgentOrder(hostId, event.settings.agentOrder ?? [])
  }
  const other = scopes.get(hostId)
  if (!other) return
  if (isHostAdminEvent(event)) return adminEvent(other, event)
  const agents = other.scope.useAgentsStore
  switch (event.type) {
    case 'agent.status':
      agents.getState().setOne(event.status)
      break
    case 'agent.removed':
      agents.getState().remove(event.agentId)
      break
    case 'environment.changed':
      agents.setState({ environment: event.info })
      break
    case 'git.tools':
      receiveGitTools(hostId, event.tools)
      break
    case 'usage.status':
      other.usage.setState({ status: event.status })
      break
    case 'market.discoveryChanged':
      if (other.scope.useMarketplaceStore.getState().discovery)
        void other.scope.useMarketplaceStore.getState().loadDiscovery()
      if (other.scope.useMarketplaceStore.getState().terminal)
        void other.scope.useMarketplaceStore.getState().loadTerminal()
      break
    case 'market.skillProgress':
      skillProgressed(event, other.scope.useMarketplaceStore)
      break
    case 'market.pluginProgress':
      pluginProgressed(event, other.scope.useMarketplaceStore)
      break
    case 'market.skillTerminalChanged':
      if (other.scope.useMarketplaceStore.getState().skillTerminal)
        void other.scope.useMarketplaceStore.getState().loadSkillTerminal()
      break
    case 'market.mcpCheckChanged':
      other.scope.useMarketplaceStore.getState().mcpCheckChanged(event.serverId, event.check)
      break
    case 'market.mcpToolsChanged':
      other.scope.useMarketplaceStore.getState().mcpToolsChanged(event.serverId, event.changes)
      break
    case 'market.keysChanged':
      marketKeysChanged(other.scope.useMarketplaceStore)
      break
    case 'market.connectionChanged':
      marketConnectionChanged(event, other.scope.useMarketplaceStore)
      break
    case 'market.publishedChanged':
      marketPublishedChanged(other.scope.hostId)
      break
    case 'plugins.changed':
      marketPluginsChanged(other.scope.useMarketplaceStore)
      break
    case 'ssh.leases':
      receiveSshLeases(hostId, event.leases)
      break
    case 'ssh.forwards':
      receiveSshForwards(hostId, event.forwards)
      break
    case 'providers.changed':
      receiveProvidersChanged(hostId)
      break
    case 'projectConfig.consentsChanged':
      notifyProjectConfigConsentsChanged(hostId, event)
      break
  }
}

/** A new session with the host opened: what changed while away is read again. */
export function hostScopeOpened(hostId: string): void {
  const other = scopes.get(hostId)
  if (other) void load(other)
  providersHostOpened(hostId)
}

/** Reads another host's settings again after they could not be read. */
export async function retryHostScope(hostId: string): Promise<void> {
  const other = scopes.get(hostId)
  if (other) await load(other)
}

function adminEvent(other: OtherScope, event: HostAdminEvent): void {
  if (event.type === 'settings.changed') other.part.setState({ part: event.settings })
  else if (event.type === 'remote.changed') {
    other.remoteSync.rev += 1
    other.remote.setState({ status: event.status })
  } else if (event.type === 'sharing.changed') {
    other.scope.sharing.useSharingStore.setState({ status: event.status })
  } else if (event.type === 'diagnostics.changed') {
    other.diagnostics.setState({ status: event.status })
  } else if (event.type === 'themes.changed') {
    other.themes.setState({ installed: event.themes.installed, loaded: true })
  } else if (event.type === 'sshVault.changed') {
    receiveSshVault(other.scope.hostId, event.snapshot)
  }
  for (const listener of other.adminListeners) listener(event)
}

async function load(other: OtherScope): Promise<void> {
  const { scope } = other
  const admin = adminCall(scope.hostId!)
  const reads: Promise<unknown>[] = [
    admin('settings.get').then(
      (part) => other.part.setState({ part }),
      (error: unknown) => {
        // Settings says why instead of showing the defaults as what the host has.
        if (other.part.getState().part === null) {
          scope.useSettingsStore.setState({ loaded: true, error: errorMessage(error) })
        }
        throw error
      },
    ),
    admin('host.info').then(async (info) => {
      other.info.setState({ info })
      const extra: Promise<unknown>[] = []
      if (info.sharing) {
        extra.push(
          admin('sharing.status').then((status) => {
            scope.sharing.useSharingStore.setState({ status })
          }),
        )
      }
      if (info.diagnostics) {
        extra.push(
          admin('diagnostics.status').then((status) => {
            other.diagnostics.setState({ status })
          }),
        )
      } else {
        other.diagnostics.setState({ status: null })
      }
      if (extra.length > 0) {
        for (const result of await Promise.allSettled(extra)) {
          if (result.status === 'rejected') console.warn('Could not read a host', result.reason)
        }
      }
    }),
    scope.useAgentsStore.getState().refresh(),
    (() => {
      const remoteAt = other.remoteSync.rev
      return admin('remote.status').then((status) => {
        if (other.remoteSync.rev === remoteAt) other.remote.setState({ status })
      })
    })(),
    scope.request('usage.status', undefined).then((status) => other.usage.setState({ status })),
    scope.loadGitTools(),
  ]
  marketPluginsChanged(scope.useMarketplaceStore)
  for (const result of await Promise.allSettled(reads)) {
    if (result.status === 'rejected') console.warn('Could not read a host', result.reason)
  }
}

type AdminCall = <M extends HostAdminMethod>(
  method: M,
  ...params: HostAdminArgs<M>
) => Promise<HostAdminResult<M>>

function adminCall(hostId: string): AdminCall {
  return (method, ...params) =>
    window.kettu.hosts.request(hostId, method, params[0]).catch((error: unknown) => {
      throw toPortRequestError(error)
    }) as Promise<HostAdminResult<typeof method>>
}

async function done(call: Promise<unknown>): Promise<void> {
  await call
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The kept servers and skills with a patch's lists and edits over them, as the host applies them. */
function overlayMarketplace(
  shown: SettingsFile['marketplace'],
  patch: NonNullable<SettingsPatch['marketplace']>,
): SettingsFile['marketplace'] {
  let mcp = patch.mcp ?? shown.mcp
  let skills = patch.skills ?? shown.skills
  if (patch.mcpEdit) mcp = applyListEdit(mcp, patch.mcpEdit)
  if (patch.skillsEdit) skills = applyListEdit(skills, patch.skillsEdit)
  const disabledBuiltinSkills =
    patch.disabledBuiltinSkills !== undefined
      ? patch.disabledBuiltinSkills.length > 0
        ? patch.disabledBuiltinSkills
        : undefined
      : shown.disabledBuiltinSkills
  return structuredClone({
    mcp,
    skills,
    ...(disabledBuiltinSkills ? { disabledBuiltinSkills } : {}),
  })
}

/** A value with a patch's keys over it, objects key by key; lists and `proxy` replaced whole. */
function overlay(value: unknown, patch: unknown, key = ''): unknown {
  if (key === 'marketplace' && isRecord(value) && isRecord(patch)) {
    return overlayMarketplace(
      value as unknown as SettingsFile['marketplace'],
      patch as NonNullable<SettingsPatch['marketplace']>,
    )
  }
  if (key === 'atLimit' && isRecord(value) && isRecord(patch)) {
    const next: Record<string, unknown> = { ...value }
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) delete next[k]
      else if (v !== undefined) next[k] = structuredClone(v)
    }
    return next
  }
  if (key === 'proxy' || !isRecord(value) || !isRecord(patch)) return structuredClone(patch)
  const next: Record<string, unknown> = { ...value }
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined) next[k] = overlay(value[k], v, key === '' ? k : `${key}.${k}`)
  }
  return next
}

function createScope(hostId: string): OtherScope {
  const admin = adminCall(hostId)
  const request: HostRequest = (method, params) => hostAt(hostId, method, params)
  const part = create<{ part: HostSettingsPart | null }>()(() => ({ part: null }))
  const remote = create<RemoteStore>()(() => ({ status: null }))
  const remoteSync = { rev: 0 }
  const usage = create<{ status: UsageStatus | null }>()(() => ({ status: null }))
  const info = create<{ info: HostInfo | null }>()(() => ({ info: null }))
  const diagnostics = create<DiagnosticsStore>()(() => ({ status: null }))
  const themes = create<HostThemesState>()(() => ({ installed: [], loaded: false }))
  const themesLoading: OtherScope['themesLoading'] = {
    promise: null,
    force: false,
    pendingForce: null,
  }
  const adminListeners = new Set<(event: HostAdminEvent) => void>()
  const listen = <T extends HostAdminEvent['type']>(
    type: T,
    listener: (event: Extract<HostAdminEvent, { type: T }>) => void,
  ): (() => void) => {
    const each = (event: HostAdminEvent): void => {
      if (event.type === type) listener(event as Extract<HostAdminEvent, { type: T }>)
    }
    adminListeners.add(each)
    return () => adminListeners.delete(each)
  }

  // Changes sent to the host and not answered yet, which show at once over what it last said.
  const pending: SettingsPatch[] = []
  // The window's own keys stay this computer's; the host's come from the host, at their
  // defaults until it answers, never this computer's values in their place.
  const merged = (): SettingsFile =>
    withHostSettings(
      useSettingsStore.getState().settings,
      pending.reduce<HostSettingsPart>(
        (shown, patch) => overlay(shown, patch) as HostSettingsPart,
        part.getState().part ?? hostSettingsPart(DEFAULT_SETTINGS),
      ),
    )
  const takePart = (next: HostSettingsPart): void => part.setState({ part: next })
  const settings = create<SettingsStore>()(() => ({
    settings: merged(),
    loaded: false,
    async update(patch) {
      const readOnly = readOnlyHostKeys(patch as Record<string, unknown>)
      if (readOnly.length > 0) {
        throw new Error(`Only the host itself can change these settings: ${readOnly.join(', ')}`)
      }
      const split = splitSettingsPatch(patch)
      if (split.host) {
        const sent = split.host
        pending.push(sent)
        follow()
        try {
          const answer = await admin('settings.update', { patch: sent })
          pending.splice(pending.indexOf(sent), 1)
          takePart(answer)
        } catch (error) {
          // Refused: the control goes back to what the host has.
          pending.splice(pending.indexOf(sent), 1)
          follow()
          throw error
        }
      }
      if (split.client) await useSettingsStore.getState().update(split.client)
    },
  }))
  const agents = createAgentsStore(request, {
    onStatuses: (statuses) => setHostAgents(hostId, statuses),
    getAgentOrder: () => settings.getState().settings.agentOrder,
  })
  const follow = (): void => {
    const nextSettings = merged()
    const hasRemoteSettings = part.getState().part !== null || pending.length > 0
    settings.setState({
      settings: nextSettings,
      loaded: part.getState().part !== null || settings.getState().loaded,
      ...(part.getState().part !== null ? { error: null } : {}),
    })
    if (hasRemoteSettings) {
      agents.getState().setAgentOrder(nextSettings.agentOrder)
      setHostAgentOrder(hostId, nextSettings.agentOrder)
    }
  }
  part.subscribe(follow)
  useSettingsStore.subscribe((state, previous) => {
    if (state.settings !== previous.settings) follow()
  })

  const on = (): { hostId: string; name: string; platform: Platform } => {
    const known = otherHosts(useHostsStore.getState()).find((h) => h.id === hostId)
    return { hostId, name: known?.name ?? '', platform: known?.platform ?? 'linux' }
  }
  const askPath = (
    purpose: HostPathPurpose,
    initial: string | null,
    commit?: (path: string) => Promise<void>,
  ): Promise<string | null> => {
    const where = on()
    return askHostPath({
      purpose,
      initial: initial === null ? homeStart(where.platform) : folderOf(initial, where.platform),
      on: where,
      ...(commit ? { commit } : {}),
    })
  }

  const remoteApi: KettuApi['remote'] = {
    status: () => admin('remote.status'),
    pair: () => admin('remote.pair'),
    closePairing: (codeId) => done(admin('remote.closePairing', { codeId })),
    answerPairing: (codeId, add, name, attempt) =>
      done(
        admin('remote.answerPairing', {
          codeId,
          add,
          name,
          ...(attempt !== undefined ? { attempt } : {}),
        }),
      ),
    createShortCode: (link, expiresAt) => window.kettu.remote.createShortCode(link, expiresAt),
    redeemShortCode: (code) => window.kettu.remote.redeemShortCode(code),
    revokeShortCode: (code) => window.kettu.remote.revokeShortCode(code),
    pendingDiscovery: () => admin('remote.pendingDiscovery'),
    answerDiscovery: (requestId, add, name) =>
      admin('remote.answerDiscovery', { requestId, add, name }),
    onDiscovery: (listener) =>
      listen('remote.discovery', (event) => {
        const parsed = parseDiscoveryEvent(event.event)
        if (parsed) listener(parsed)
      }),
    onDeviceJoined: (listener) =>
      listen('remote.deviceJoined', (event) => {
        const joined = parseJoined(event)
        if (joined) listener(joined)
      }),
    // Each desktop app asks about itself in its own window.
    offer: () => Promise.resolve(null),
    answerOffer: () => Promise.reject(new Error('Answered on the host itself')),
    onOffer: () => () => {},
    renameDevice: async (id, name) => {
      const failed = await admin('remote.renameDevice', { id, name })
      if (failed === null) {
        const renamed = normalizeDeviceName(name)
        const at = ++remoteSync.rev
        if (renamed) {
          const current = remote.getState().status
          if (current) {
            remote.setState({
              status: {
                ...current,
                devices: current.devices.map((device) =>
                  device.id === id ? { ...device, name: renamed } : device,
                ),
              },
            })
          }
        }
        void admin('remote.status')
          .then((status) => {
            if (remoteSync.rev !== at) return
            // An older daemon may reply before its remote-host flushes devices.json; preserve the
            // renamed value until remote.changed delivers the persisted state.
            if (
              renamed &&
              !status.devices.some((device) => device.id === id && device.name === renamed)
            ) {
              remote.setState({
                status: {
                  ...status,
                  devices: status.devices.map((device) =>
                    device.id === id ? { ...device, name: renamed } : device,
                  ),
                },
              })
              return
            }
            remote.setState({ status })
          })
          .catch(() => {})
      }
      return failed
    },
    removeDevice: (id) => admin('remote.removeDevice', { id }),
    disconnectDevice: (id) => admin('remote.disconnectDevice', { id }),
    activity: (id) => admin('remote.activity', { id }),
    reset: () => done(admin('remote.reset')),
    retryDirect: () => done(admin('remote.retryDirect')),
    // Where another computer listens is only shown here, never changed.
    listenChoices: () => Promise.resolve([]),
    retryRelay: () => done(admin('remote.retryRelay')),
    measureRelays: () => done(admin('remote.measureRelays')),
    useOwnRelay: (input) => admin('remote.useOwnRelay', input),
    addOwnRelay: (input) => admin('remote.addOwnRelay', input),
    updateOwnRelay: (input) => admin('remote.updateOwnRelay', input),
    removeOwnRelay: (id) => done(admin('remote.removeOwnRelay', { id })),
    reorderRelays: (order) => done(admin('remote.reorderRelays', { order })),
    setRelayMode: (mode) => done(admin('remote.setRelayMode', { mode })),
    userForwardsStatus: () =>
      admin('forwards.status').catch(() => ({
        enabled: settings.getState().settings.remote.allowUserForwards,
        activeTunnels: [],
      })),
    disconnectAllUserForwards: () => admin('forwards.disconnectAll'),
    inboxStatus: () =>
      admin('inbox.status').catch(() => {
        const inbox = settings.getState().settings.remote.inbox
        const resolvedDir = inbox.dir?.trim() || '~/Downloads/Kettu Drop'
        return {
          resolvedDir,
          defaultDir: '~/Downloads/Kettu Drop',
          isCustomDir: inbox.dir !== null && inbox.dir.trim().length > 0,
          freeBytes: null,
          requireConfirm: inbox.requireConfirm,
          minFreeBytes: inbox.minFreeBytes,
          activeTransfers: 0,
          recent: [],
        }
      }),
    chooseInboxDir: () =>
      Promise.reject(new Error('Native folder picker is only available on the host itself')),
    openInboxDir: () =>
      Promise.reject(new Error('Opening file manager is only available on the host itself')),
    // Only the windows of the receiving computer itself are asked.
    pendingInboxAsks: () => Promise.resolve([]),
    answerInboxAsk: () => Promise.reject(new Error('Answered on the host itself')),
    listHostPorts: () => admin('forwards.listPorts').catch(() => []),
    downloadFile: (input) => window.kettu.remote.downloadFile(input),
    downloadArchive: (input) => window.kettu.remote.downloadArchive(input),
    uploadFile: (input) => window.kettu.remote.uploadFile(input),
    cancelTransfer: (transferId) => window.kettu.remote.cancelTransfer(transferId),
    openTunnel: (input) => window.kettu.remote.openTunnel(input),
    closeTunnel: (tunnelId) => window.kettu.remote.closeTunnel(tunnelId),
    listTunnels: (filterHostId) => window.kettu.remote.listTunnels(filterHostId ?? hostId),
    discoverPorts: (targetHostId) => window.kettu.remote.discoverPorts(targetHostId ?? hostId),
    onChanged: (listener) => listen('remote.changed', (event) => listener(event.status)),
    onUserForwardsChanged: (listener) =>
      listen('forwards.changed', (event) => listener(event.status)),
    onInboxChanged: (listener) => listen('inbox.changed', (event) => listener(event.status)),
    onInboxAsks: () => () => {},
    onTransferEvent: (listener) => window.kettu.remote.onTransferEvent(listener),
    onPairing: (listener) => listen('remote.pairing', (event) => listener(event.event)),
  }
  const sharingApi: KettuApi['sharing'] = {
    status: () => admin('sharing.status'),
    refresh: () => admin('sharing.refresh'),
    connect: (token, accountId) => admin('sharing.connect', { token, accountId }),
    remove: () => admin('sharing.remove'),
    publish: (id, version, target, access, code) =>
      admin('sharing.publish', {
        id,
        version,
        target,
        access,
        ...(code ? { code } : {}),
      }),
    update: (id, version) => admin('sharing.update', { id, version }),
    setAccess: (id, access, code) =>
      admin('sharing.setAccess', { id, access, ...(code ? { code } : {}) }),
    setCode: (id, code) => admin('sharing.setCode', { id, code }),
    newCode: (id) => admin('sharing.newCode', { id }),
    openLink: (id) => admin('sharing.openLink', { id }),
    visitors: (id) => admin('sharing.visitors', { id }),
    unpublish: (id) => admin('sharing.unpublish', { id }),
    openPage: (ref) => admin('sharing.openPage', { ref }),
    stopPage: (ref) => admin('sharing.stopPage', { ref }),
    setAuto: (enabled) => admin('sharing.setAuto', { enabled }),
    onChanged: (listener) => listen('sharing.changed', (event) => listener(event.status)),
  }

  const scope: HostScope = {
    hostId,
    request,
    api: {
      settings: {
        addAgent: (harnessId, name, folder, options) =>
          admin('settings.addAgent', {
            harnessId,
            name,
            folder,
            ...(options?.sharedConfig !== undefined ? { sharedConfig: options.sharedConfig } : {}),
          }),
        renameAgent: (agentId, name) => done(admin('settings.renameAgent', { agentId, name })),
        setAgentColor: (agentId, color) =>
          done(admin('settings.setAgentColor', { agentId, color })),
        setAgentSharedConfig: (agentId, sharedConfig) =>
          done(admin('settings.setAgentSharedConfig', { agentId, sharedConfig })),
        removeAgent: (agentId, trash, options) =>
          done(
            admin('settings.removeAgent', {
              agentId,
              trash,
              ...(options?.permanent ? { permanent: true } : {}),
            }),
          ),
      },
      remote: remoteApi,
      dialogs: {
        chooseAgentFolder: () => askPath('agentFolder', null),
        chooseMcpbFile: () => Promise.resolve(null),
        chooseExtensionFile: () => Promise.resolve(null),
        droppedPath: () => null,
        choosePublishZip: () => Promise.resolve(null),
        choosePath: (kind, current = null) => askPath(kind, current),
        openProject: () => askPath('project', null),
        chooseScratchRoot: (defaultPath = null) => askPath('scratchRoot', defaultPath ?? null),
        chooseMigrationFolder: (defaultPath = null) => askPath('folder', defaultPath ?? null),
        chooseMigrationPackage: (mode) => askPath(mode === 'file' ? 'file' : 'folder', null),
        chooseAgentBinary: (harnessId: HarnessId) =>
          askPath(
            'agentProgram',
            settings.getState().settings.agents[harnessId]?.binaryPath ?? null,
            async (path) => takePart(await admin('settings.setAgentBinary', { harnessId, path })),
          ),
        useFoundBinary: async (harnessId, path) =>
          takePart(await admin('settings.setAgentBinary', { harnessId, path })),
        chooseShell: () =>
          askPath('shell', settings.getState().settings.terminal.shellPath ?? null, async (path) =>
            takePart(await admin('settings.setShellPath', { path })),
          ),
      },
      showItem: (path) => copyPath(path),
      getInfo: async () => {
        const read = await admin('host.info')
        info.setState({ info: read })
        return read
      },
      restart: (process) => done(admin('host.restart', { process })),
      computerStatus: () => admin('computer.status'),
      diagnostics: {
        startRecording: async () => {
          const status = await admin('diagnostics.startRecording')
          diagnostics.setState({ status })
          return status
        },
        stopRecording: async () => {
          const result = await admin('diagnostics.stopRecording')
          diagnostics.setState({ status: result.status })
          return result
        },
        startPerfRecording: async () => {
          const status = await admin('diagnostics.startPerfRecording')
          diagnostics.setState({ status })
          return status
        },
        stopPerfRecording: async () => {
          const result = await admin('diagnostics.stopPerfRecording')
          diagnostics.setState({ status: result.status })
          return result
        },
        clearVerbose: () => done(admin('diagnostics.clearVerbose')),
        restartNormally: () => done(admin('diagnostics.restartNormally')),
      },
      storage: {
        scan: () => admin('storage.scan'),
        clean: (categories) => admin('storage.clean', { categories }),
      },
      setAgentEnv: (agentId, variable, value) =>
        admin('marketplace.setAgentEnv', { agentId, variable, value }),
      sshVault: {
        get: () => admin('sshVault.get'),
        setEnabled: (enabled) => admin('sshVault.setEnabled', { enabled }),
        upsertServer: (input) => admin('sshVault.upsertServer', { input }),
        bulkUpdateServers: (ids, patch) => admin('sshVault.bulkUpdateServers', { ids, patch }),
        deleteServers: (ids) => admin('sshVault.deleteServers', { ids }),
        trustHostKeys: (entries) => admin('sshVault.trustHostKeys', { entries }),
        upsertCredential: (input) => admin('sshVault.upsertCredential', { input }),
        deleteCredential: (id) => admin('sshVault.deleteCredential', { id }),
        discoverConfig: () => admin('sshVault.discoverConfig'),
        importServers: (candidates, options) =>
          admin('sshVault.importServers', { candidates, options }),
        queryAudit: (query) => admin('sshVault.queryAudit', { query }),
        exportAudit: () => admin('sshVault.exportAudit'),
        openConfig: () => Promise.resolve(),
        chooseKeyFile: () => Promise.resolve(null),
        inspectKeyFile: (filePath) => admin('sshVault.inspectKeyFile', { filePath }),
        onChanged: (listener) => listen('sshVault.changed', (event) => listener(event.snapshot)),
      },
    },
    useSettingsStore: settings,
    useAgentsStore: agents,
    useRemoteStore: remote,
    sharing: createSharing(() => sharingApi),
    useUsageStore: usage,
    useGitStore: gitToolsStore(hostId),
    loadGitTools: () => loadGitTools(hostId),
    useInfoStore: info,
    useDiagnosticsStore: diagnostics,
    useMarketplaceStore: createMarketplaceStore(request, (patch) =>
      admin('marketplace.setKeys', { patch }),
    ),
    useMcpStore: createMcpStore(request),
  }
  return {
    scope,
    part,
    remote,
    remoteSync,
    usage,
    info,
    diagnostics,
    themes,
    themesLoading,
    adminListeners,
  }
}

/** Which host Settings' host sections show; null for this computer. */
export const useSettingsHostStore = create<{ hostId: string | null }>()(() => ({ hostId: null }))
