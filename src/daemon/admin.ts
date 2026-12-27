// The daemon's answers to its owner's devices beyond their sessions, as main's, from its own
// settings, hosts and themes folder. It publishes no artifacts, captures no previews and is not
// updated from Settings, and every change of the settings reaches the hosts that read them.

import { mkdir, rename } from 'node:fs/promises'
import path from 'node:path'
import { MAX_PINNED_MODELS } from '@shared/agent-host'
import { logFolder } from '@shared/log/process-log'
import { ARTIFACT_RECORDS, type HostUpdatesUnavailableReason } from '@shared/remote/host-admin'
import { AGENTS_FOLDER, KETTU_HOME_FOLDER } from '@shared/storage'
import { PLUGIN_THEMES_FILE } from '@shared/plugin-themes'
import { BUILTIN_THEME_ID } from '@shared/themes'
import { AgentFolders } from '../main/agent-folders'
import { Avatars } from '../main/avatars'
import {
  AdminError,
  HostAdmin,
  type AdminRemote,
  type AdminUpdates,
  type HostAdminDeps,
} from '../main/host-admin'
import { t } from '../main/i18n'
import type { SettingsListener, SettingsStore } from '../main/settings'
import { nodeSystemNameForRun } from '../main/system-name'
import {
  readPluginThemes,
  readThemeFolder,
  readThemeSources,
  readThemeTweaksFolder,
  ThemeStore,
} from '../main/themes'
import { ControlError } from './control'
import type { Hosts } from './hosts'
import { safeHome } from './paths'
import { ownRelayBypassUrls, proxiedFetch } from './proxy'

/** What of the hosts the owner's calls and the settings reach. */
export type DaemonHosts = Pick<
  Hosts,
  | 'remoteAccess'
  | 'onRemoteChanged'
  | 'pair'
  | 'closePairing'
  | 'answerPairing'
  | 'pendingDiscovery'
  | 'answerDiscovery'
  | 'addReverseHost'
  | 'renameDevice'
  | 'removeDevice'
  | 'activity'
  | 'resetRemote'
  | 'retryDirect'
  | 'retryRelay'
  | 'measureRelays'
  | 'restart'
  | 'adminEvent'
  | 'settingsChanged'
  | 'onAttention'
  | 'userForwardsStatus'
  | 'disconnectAllUserForwards'
  | 'listListeningPorts'
  | 'inboxStatus'
  | 'onForwardsChanged'
  | 'onInboxChanged'
> &
  Partial<Pick<Hosts, 'prepareAgentRemove'>>

export interface DaemonAdminOptions {
  dataPath: string
  version: string
  settings: SettingsStore
  hosts: DaemonHosts
  /** The daemon's environment, whose proxy variables apply unless the settings name a proxy. */
  env: NodeJS.ProcessEnv
  /** The home folder Kettu keeps its agent folders under; the system's unless a test picks one. */
  home?: string
  /** A problem report's bundle for the owner's device. */
  report?: HostAdminDeps['report']
  /** Submits a bundle `report` gave, with the daemon's sign-in. */
  submitReport?: HostAdminDeps['submitReport']
  /** 为未登录的 daemon 挂载代签发账号凭证。 */
  attachAccount?: HostAdminDeps['attachAccount']
  /** Daemon diagnostics state and verbose record cleanup (no desktop recording or restart). */
  diagnostics?: HostAdminDeps['diagnostics']
  /** Lossless local storage scanning and safe cleanup on this daemon host. */
  storage?: HostAdminDeps['storage']
  /** Remote self-updater when this daemon runs as an install-script service. */
  updates?:
    | (AdminUpdates & {
        supported?: boolean
        unavailableReason?: HostUpdatesUnavailableReason | null
      })
    | null
  /** 查询当前守护进程上受重启影响的活跃会话、内置终端与 cgroup 后台进程。 */
  runningWork?: HostAdminDeps['runningWork']
  marketKeys: HostAdminDeps['marketKeys']
  sshVault?: HostAdminDeps['sshVault']
  sshAudit?: HostAdminDeps['sshAudit']
  /** 可选：与本 daemon 共享的主题存储实例（供云同步复用并实时通知主题变更）。 */
  themes?: ThemeStore
  /** 可选：本 daemon 托管的 E2EE 配置云同步服务，供已配对客户端远程管理。 */
  sync?: HostAdminDeps['sync']
  /** Optional callback invoked once the daemon's `AgentFolders` instance is initialized. */
  onAgentFolders?: (folders: AgentFolders) => void
  /** Optional settings subscription hook (used to consolidate broadcasts during unread recovery). */
  subscribeSettings?: (listener: SettingsListener) => () => void
  /** Checks the owner's own relay and switches to it once it passed. */
  useOwnRelay: AdminRemote['useOwnRelay']
  addOwnRelay?: AdminRemote['addOwnRelay']
  updateOwnRelay?: AdminRemote['updateOwnRelay']
  removeOwnRelay?: AdminRemote['removeOwnRelay']
  reorderRelays?: AdminRemote['reorderRelays']
  setRelayMode?: AdminRemote['setRelayMode']
}

/** A server has no trash, so a folder Kettu made moves into one of the daemon's own. */
async function setAside(folder: string, into: string): Promise<void> {
  await mkdir(into, { recursive: true, mode: 0o700 })
  await rename(folder, path.join(into, `${path.basename(folder)}-${Date.now()}`))
}

/** Null for what the hosts refuse because remote access does not run. */
function unlessStopped<T>(run: () => T): T | null {
  try {
    return run()
  } catch (error) {
    if (error instanceof ControlError) return null
    throw error
  }
}

/** Answers the owner's devices, and passes every change of the settings to the hosts. */
export async function startDaemonAdmin({
  dataPath,
  version,
  settings,
  hosts,
  env,
  home = safeHome(env),
  report,
  submitReport,
  attachAccount,
  diagnostics,
  onAgentFolders,
  subscribeSettings,
  storage = null,
  updates = null,
  runningWork,
  marketKeys,
  sshVault = null,
  sshAudit = null,
  themes: sharedThemes,
  sync = null,
  useOwnRelay,
  addOwnRelay,
  updateOwnRelay,
  removeOwnRelay,
  reorderRelays,
  setRelayMode,
}: DaemonAdminOptions): Promise<HostAdmin> {
  const canUpdate = Boolean(updates && updates.supported !== false)
  const updatesUnavailableReason: HostUpdatesUnavailableReason | undefined = canUpdate
    ? undefined
    : (updates?.unavailableReason ?? undefined)
  const themesDir = path.join(dataPath, 'themes')
  const themeTweaksDir = path.join(dataPath, 'theme-tweaks')
  const sourcesFile = path.join(dataPath, 'theme-sources.json')
  const pluginFile = path.join(dataPath, PLUGIN_THEMES_FILE)
  let admin: HostAdmin | null = null
  const avatarFetch = proxiedFetch(
    () => settings.get().proxy,
    env,
    () => ownRelayBypassUrls(settings.get()),
  )
  const avatars = new Avatars(avatarFetch)
  const themes =
    sharedThemes ??
    (await (async () => {
      const [themeFolder, themeSources, pluginThemes] = await Promise.all([
        readThemeFolder(themesDir),
        readThemeSources(sourcesFile),
        readPluginThemes(pluginFile),
      ])
      const initialTweaks = await readThemeTweaksFolder(
        themeTweaksDir,
        (id) =>
          themeFolder.installed.find((item) => item.id === id) ??
          pluginThemes.installed.find((item) => item.id === id) ??
          null,
        (id) => themeFolder.packageRoots?.get(id) ?? pluginThemes.packageRoots?.get(id) ?? null,
      )
      return new ThemeStore(themeFolder, themeSources, pluginThemes, BUILTIN_THEME_ID, {
        dir: themesDir,
        tweaksDir: themeTweaksDir,
        initialTweaks,
        sourcesFile,
        pluginFile,
        // The daemon has no window to show a theme in; each device shows the one it chose.
        select: () => {},
        changed: () => admin?.themesChanged(themes.hostThemes()),
      })
    })())
  const removed = path.join(dataPath, 'removed-agent-config')
  const agentFolders = new AgentFolders(
    settings,
    path.join(home ?? dataPath, KETTU_HOME_FOLDER, AGENTS_FOLDER),
    (folder) => setAside(folder, removed),
    undefined,
    home,
    {
      beforeRemove: (id) => hosts.prepareAgentRemove?.(id) ?? Promise.resolve(),
      onRemoveFailed: (id) =>
        hosts.prepareAgentRemove?.(id, { release: true }) ?? Promise.resolve(),
    },
  )
  onAgentFolders?.(agentFolders)
  await agentFolders.moveCreatedAgents(path.join(dataPath, 'agent-config'))
  admin = new HostAdmin({
    settings,
    agentFolders,
    platform: process.platform,
    remote: {
      pair: (listener) => unlessStopped(() => hosts.pair(listener)),
      closePairing: (codeId) => hosts.closePairing(codeId),
      answerPairing: (codeId, add, name, attempt) =>
        void unlessStopped(() => hosts.answerPairing(codeId, add, name, attempt)),
      pendingDiscovery: () => hosts.pendingDiscovery(),
      answerDiscovery: (requestId, add, name, by) =>
        hosts.answerDiscovery(requestId, add, name, by),
      addReverseHost: (host) => hosts.addReverseHost(host),
      renameDevice: async (id, name) => hosts.renameDevice(id, name),
      removeDevice: async (id) => {
        try {
          await hosts.removeDevice(id)
          return true
        } catch (error) {
          if (error instanceof ControlError) return false
          throw error
        }
      },
      activity: (id) => hosts.activity(id),
      reset: async () => {
        try {
          await hosts.resetRemote()
        } catch (error) {
          if (error instanceof ControlError) {
            throw new AdminError('unavailable', t('remoteHost.resetFailed'))
          }
          throw error
        }
      },
      retryDirect: () => hosts.retryDirect(),
      retryRelay: () => hosts.retryRelay(),
      measureRelays: () => hosts.measureRelays(),
      useOwnRelay,
      ...(addOwnRelay ? { addOwnRelay } : {}),
      ...(updateOwnRelay ? { updateOwnRelay } : {}),
      ...(removeOwnRelay ? { removeOwnRelay } : {}),
      ...(reorderRelays ? { reorderRelays } : {}),
      ...(setRelayMode ? { setRelayMode } : {}),
    },
    remoteStatus: () => hosts.remoteAccess(),
    info: async () => {
      const logs = logFolder()
      return {
        name: 'Kettu',
        version,
        system: await nodeSystemNameForRun(),
        userDataPath: dataPath,
        ...(logs ? { logsPath: logs } : {}),
        isPackaged: true,
        sharing: false,
        updates: canUpdate,
        ...(updatesUnavailableReason ? { updatesUnavailableReason } : {}),
        remoteUpdateFlow: canUpdate,
        remoteSwitch: false,
        remotePair: true,
        webRemoteAdmin: settings.get().remote.webRemoteAdmin,
        remoteReset: true,
        ownRelay: true,
        dualRelay: true,
        multiRelay: true,
        relayMeasure: true,
        thumbnails: false,
        partThumbnails: false,
        pinnedModels: true,
        refreshOptions: true,
        maxPinnedModels: MAX_PINNED_MODELS,
        sessionImportV2: true,
        migration: true,
        drives: true,
        places: true,
        mkdir: true,
        folderAttachments: true,
        fileAttachments: true,
        computerUse: false,
        remoteDesktop: false,
        diagnostics: Boolean(diagnostics),
        artifactRecords: [...ARTIFACT_RECORDS],
        sshVault: Boolean(sshVault),
        avatars: true,
        remoteDataControl: true,
        configSync: Boolean(sync),
        storage: Boolean(storage),
      }
    },
    restart: (which) => void hosts.restart(which),
    sharing: null,
    updates: canUpdate ? updates : null,
    runningWork,
    computerStatus: null,
    remoteDesktopSupported: false,
    diagnostics: diagnostics ?? null,
    storage,
    themes,
    marketKeys,
    sshVault,
    sshAudit,
    avatars,
    forwards: {
      status: () => hosts.userForwardsStatus(),
      disconnectAll: () => hosts.disconnectAllUserForwards(),
      listPorts: () => hosts.listListeningPorts(),
    },
    inbox: {
      status: () => hosts.inboxStatus(),
    },
    sync,
    thumbnail: null,
    png: null,
    remoteAlwaysOn: true,
    remotePair: true,
    allowWebRemoteAdmin: true,
    cloudAlwaysOn: true,
    report,
    submitReport,
    attachAccount,
    send: (event, deviceId, except) => hosts.adminEvent(event, deviceId, except),
  })
  const subscribe =
    subscribeSettings ?? ((listener: SettingsListener) => settings.onChange(listener))
  subscribe((next, changed) => {
    hosts.settingsChanged(changed)
    admin.settingsChanged(next)
    if (changed.has('proxy')) avatars.resetRetryState()
    // The remote host reports no change of the host's name, which the settings hold.
    if (changed.has('remote')) admin.remoteChanged(hosts.remoteAccess())
  })
  hosts.onRemoteChanged(() => admin.remoteChanged(hosts.remoteAccess()))
  hosts.onAttention((message) => admin.attention(message))
  hosts.onForwardsChanged((status) => admin.forwardsChanged(status))
  hosts.onInboxChanged((status) => admin.inboxChanged(status))
  return admin
}
