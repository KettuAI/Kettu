// What an owner's device asks of a host beyond its sessions: the host's part of the settings and the
// host-level actions of the Settings page. The remote host hands each call to its parent, the
// desktop app's main process or the daemon, which runs it with the checks of the local page.

import type { ThemeComponentSource } from '../theme-components/files'
import type { ThumbnailPage, ThumbnailPart } from '../artifacts'
import { DEFAULT_CLI_SETTINGS, resolveCliSettings, type CliSettings } from '../cli-agents'
import {
  isComputerApp,
  isStopShortcut,
  normalizeComputerApp,
  normalizeComputerAppId,
  sameComputerAppGrant,
  sameComputerAppId,
  type ComputerApp,
  type ComputerUseStatus,
} from '../computer-use'
import { PortRequestError } from '../port-rpc'
import { DEFAULT_REMOTE_DESKTOP_SETTINGS, isRemoteDesktopQuality } from '../remote-desktop'
import type { DebugStatus } from '../debug'
import type { HostToMain } from '../host-control'
import type { AppInfo, RemotePairingEvent, ReportRecording, RunningWork } from '../ipc'
import type { MarketKeysPatch, MarketKeyState } from '../marketplace'
import {
  DEFAULT_REMOTE_INBOX_SETTINGS,
  DEFAULT_SETTINGS,
  isRemotePreventSleep,
  isValidInboxMinFreeBytes,
  normalizeNewSessionWorkspace,
  normalizeRelayOrder,
  syncLegacyRelayFields,
  type AgentColor,
  type OwnRelayConfig,
  type RelayChoice,
  type RelayRoutingMode,
  type RemoteInboxSettings,
  type SettingsFile,
  type SettingsPatch,
} from '../settings'
import type {
  ShareAccess,
  SharingConnectResult,
  SharingOpenResult,
  SharingResult,
  SharingStatus,
  SharingTarget,
} from '../sharing'
import type { ReportFileInfo, ReportRequest, ReportSubmitResult } from '../report'
import type {
  ManagedSshServer,
  SshAuditQuery,
  SshAuditRecord,
  SshBatchImportOptions,
  SshBulkUpdatePatch,
  SshCredentialMeta,
  SshCredentialUpsertInput,
  SshConfigDiscoveryResult,
  SshImportCandidate,
  SshKeyFileInspection,
  SshServerUpsertInput,
  SshTrustHostKeyEntry,
  SshVaultSnapshot,
} from '../ssh-vault'
import type { AgentId, HarnessId } from '../thread'
import type {
  ThemePackageExportMetadata,
  ThemeTweak,
  ThemeTweakAssetCategory,
  ThemeTweakRecord,
} from '../theme-tweaks'
import type {
  FailedPluginTheme,
  InstalledTheme,
  ThemeFileError,
  ThemeInstallResult,
  ThemeLoadFailure,
  ThemeMarketplaceInstallResult,
  ThemeMarketplaceSource,
} from '../themes'
import type {
  ReleaseHighlightLang,
  ReleaseHighlightTheme,
  ReleaseNotes,
  ReleaseNotesRange,
  UpdateConfirmationAction,
  UpdateStatus,
} from '../updates'
import type { DeviceActivity } from './activity'
import type { DiscoveryRequestEvent, ReverseGrant, ReverseHost } from './discovery'
import type {
  ConfigSyncBotTakeoverFallback,
  ConfigSyncDomainKey,
  ConfigSyncState,
  ConfigSyncTakeoverBotResult,
} from '../config-sync'
import type {
  CleanableStorageCategoryId,
  StorageCleanResult,
  StorageScanResult,
} from '../storage-cleanup'
import type { HostInboxStatus } from './inbox'
import type {
  AddOwnRelayInput,
  OwnRelayCheck,
  OwnRelayInput,
  UpdateOwnRelayInput,
} from './own-relay'
import { isOwnRelayId, isRelayRoutingMode, MAX_REGIONS } from './relay'
import { isRegionId } from './relay-regions'
import type { RemoteStatus } from './status'
import type { DiscoveredLoopbackPort, UserForwardsStatus } from './user-forwards'

/**
 * The settings that take effect on the host, by section: all of it, or the keys in it. A client
 * keeps the rest, which only changes the window showing them.
 */
export const HOST_SETTING_KEYS = {
  general: [
    'defaultAgent',
    'defaultAgentUnset',
    'lastUsedAgent',
    'sessionTitles',
    'promptSuggestions',
    'continueAfterLimit',
    'autoResumeAfterUpdate',
    'autoSwitchAccountOnLimit',
    'autoArchiveFinishedSessions',
    'autoArchiveFinishedBotWork',
    'archiveInactiveDays',
    'archiveInactiveConfirmedDays',
    'agentPasswords',
    'strictPermissions',
    'toolLoopAbortCap',
    'documentProjectFiles',
    'replyCards',
    'lightModel',
    'localizeUpstreamTitles',
    'sessionTitleConstraints',
    'thinkingTranslationModel',
    'scratchRoot',
    'scratchSessionSubdirs',
  ],
  agents: 'all',
  addedAgents: 'all',
  disabledAgents: 'all',
  agentOrder: 'all',
  proxy: 'all',
  agentProxies: 'all',
  terminal: ['shellPath'],
  git: 'all',
  mcp: 'all',
  marketplace: 'all',
  startModes: 'all',
  atLimit: 'all',
  idleSessions: 'all',
  workflow: 'all',
  startedSessions: 'all',
  bots: 'all',
  updates: 'all',
  diagnostics: 'all',
  computerUse: ['enabled', 'allowedApps', 'blockedApps', 'pauseOnUse', 'stopShortcut'],
  remoteDesktop: 'all',
  notifications: ['subSessions', 'botWork'],
  usage: ['fromComputer', 'disabledLogAgents', 'customLogPaths'],
  remote: ['name', 'relayRegions', 'allowUserForwards', 'allowLanForwards', 'inbox'],
} as const satisfies Partial<Record<keyof SettingsFile, 'all' | readonly string[]>>

/**
 * Host settings a paired device reads through `settings.get` and `settings.changed`, but cannot
 * change over the channel; only the host itself switches them.
 */
export const READ_ONLY_HOST_SETTING_KEYS = {
  cloud: ['enabled', 'marketplaceCatalog'],
  cli: ['agents'],
  computerUse: ['allowRemoteAgentAutomation'],
  remote: [
    'enabled',
    'terminal',
    'direct',
    'relay',
    'relayMode',
    'officialRelay',
    'communityRelay',
    'ownRelays',
    'relayOrder',
    'webhookRelayId',
    'ownRelayEnabled',
    'ownRelay',
    'discoverable',
    'webRemoteAdmin',
    'preventSleep',
  ],
} as const satisfies Partial<Record<keyof SettingsFile, 'all' | readonly string[]>>

/**
 * Host remote-access keys that stay read-only by default, but an authenticated web client may
 * update on a headless daemon when `webRemoteAdmin` is explicitly enabled on that host.
 */
export const WEB_REMOTE_ADMIN_SETTING_KEYS = {
  remote: [
    'relay',
    'relayMode',
    'officialRelay',
    'communityRelay',
    'relayOrder',
    'webhookRelayId',
    'ownRelayEnabled',
    'discoverable',
  ],
} as const satisfies Partial<Record<keyof SettingsFile, readonly string[]>>

/** Options controlling whether delegated web-admin remote settings are treated as writable. */
export interface HostSettingPatchOptions {
  webRemoteAdmin?: boolean
}

/** The host's part of the settings file. */
export interface HostSettingsPart {
  general: Pick<
    SettingsFile['general'],
    'sessionTitles' | 'promptSuggestions' | 'continueAfterLimit' | 'agentPasswords' | 'lightModel'
  > & {
    /** Require confirmation cards for non-dangerous guardrails; absent from older hosts (defaults to false). */
    strictPermissions?: SettingsFile['general']['strictPermissions']
    /** Opt-in hard abort cap for consecutive identical tool-call loops; absent from older hosts (defaults to null). */
    toolLoopAbortCap?: SettingsFile['general']['toolLoopAbortCap']
    /** Absent from older hosts, which save no document into its project by themselves. */
    documentProjectFiles?: SettingsFile['general']['documentProjectFiles']
    /** Default agent for new sessions on this host; absent from older hosts, which ask each time. */
    defaultAgent?: SettingsFile['general']['defaultAgent']
    /** What new sessions start with while no default agent is chosen; absent from older hosts, which ask. */
    defaultAgentUnset?: SettingsFile['general']['defaultAgentUnset']
    /** The agent the user last used on this host; absent from older hosts. */
    lastUsedAgent?: SettingsFile['general']['lastUsedAgent']
    /** Whether to localize upstream English titles for non-English UI; absent from older hosts. */
    localizeUpstreamTitles?: SettingsFile['general']['localizeUpstreamTitles']
    /** Optional custom naming constraints appended to session title prompts; absent from older hosts. */
    sessionTitleConstraints?: SettingsFile['general']['sessionTitleConstraints']
    /** Dedicated model override for thinking translations; absent from older hosts, which follow lightModel. */
    thinkingTranslationModel?: SettingsFile['general']['thinkingTranslationModel']
    /** Custom default root directory for no-project sessions; absent from older hosts (defaults to null). */
    scratchRoot?: SettingsFile['general']['scratchRoot']
    /** Whether new no-project sessions create isolated `scratch-*` subfolders under a custom root; absent from older hosts (defaults to true). */
    scratchSessionSubdirs?: SettingsFile['general']['scratchSessionSubdirs']
    /** Whether to auto-resume interrupted sessions after an update restart; absent from older hosts. */
    autoResumeAfterUpdate?: SettingsFile['general']['autoResumeAfterUpdate']
    /** 遇限额时自动切换至同 Harness 同模型就绪备用账号；旧版主机缺省时关闭。 */
    autoSwitchAccountOnLimit?: SettingsFile['general']['autoSwitchAccountOnLimit']
    /** 允许智能体在完成后自动归档普通顶层会话；旧版主机缺省时开启。 */
    autoArchiveFinishedSessions?: SettingsFile['general']['autoArchiveFinishedSessions']
    /** 允许自动归档已完成的 Bot 工作会话；旧版主机缺省时关闭。 */
    autoArchiveFinishedBotWork?: SettingsFile['general']['autoArchiveFinishedBotWork']
    /** Days without activity after which sessions are archived; absent from older hosts, which never do. */
    archiveInactiveDays?: SettingsFile['general']['archiveInactiveDays']
    archiveInactiveConfirmedDays?: SettingsFile['general']['archiveInactiveConfirmedDays']
    /** Whether agents draw cards in their replies; absent from older hosts, which know none. */
    replyCards?: SettingsFile['general']['replyCards']
  }
  agents: SettingsFile['agents']
  addedAgents: SettingsFile['addedAgents']
  disabledAgents: SettingsFile['disabledAgents']
  /** User-defined display order of agents on this host; absent from older hosts (defaults to []). */
  agentOrder?: SettingsFile['agentOrder']
  proxy: SettingsFile['proxy']
  /** Per-agent proxy overrides; absent from older hosts, which follow global. */
  agentProxies?: SettingsFile['agentProxies']
  terminal: Pick<SettingsFile['terminal'], 'shellPath'>
  git: SettingsFile['git']
  mcp: SettingsFile['mcp']
  marketplace: SettingsFile['marketplace']
  startModes: SettingsFile['startModes']
  /** Per-agent quota-exhausted rules; absent from older hosts. */
  atLimit?: SettingsFile['atLimit']
  idleSessions: SettingsFile['idleSessions']
  workflow: Pick<SettingsFile['workflow'], 'maxWorkingSteps'> & {
    /** Workflow 功能总开关；旧版宿主缺省时默认开启。 */
    enabled?: SettingsFile['workflow']['enabled']
    /** Default agent strategy for unpinned workflow steps; absent from older hosts, which use session. */
    defaultStepAgent?: SettingsFile['workflow']['defaultStepAgent']
    /** 各 Agent 自定义/中转模型 ID 列表；旧版宿主缺省时为空对象。 */
    customModels?: SettingsFile['workflow']['customModels']
    /** 自定义模型能力档位映射；旧版宿主缺省时为空对象。 */
    customModelTiers?: SettingsFile['workflow']['customModelTiers']
  }
  startedSessions: Pick<SettingsFile['startedSessions'], 'working' | 'reports'> & {
    /** Optional unarchived child limit; absent from older hosts, which fall back to default (null). */
    unarchived?: SettingsFile['startedSessions']['unarchived']
  }
  /** Host-wide Bot concurrency cap and agent handoff toggle; absent from older hosts. */
  bots?: SettingsFile['bots']
  updates: SettingsFile['updates']
  /** Detailed records window of the host; absent from older hosts, which default to off. */
  diagnostics?: SettingsFile['diagnostics']
  usage: Pick<SettingsFile['usage'], 'fromComputer' | 'disabledLogAgents' | 'customLogPaths'>
  /**
   * `relay` holds the official Kettu relay boolean; `ownRelayEnabled` holds the independent own-relay
   * boolean (absent from older hosts, which encoded both in `relayChoice`). `relayRegions` holds
   * explicit official relay region ids or null for automatic selection (absent from older hosts).
   */
  remote: Omit<
    SettingsFile['remote'],
    | 'relay'
    | 'relayMode'
    | 'officialRelay'
    | 'communityRelay'
    | 'ownRelays'
    | 'relayOrder'
    | 'webhookRelayId'
    | 'relayRegions'
    | 'relayPreference'
    | 'autoUpdateSshDaemons'
    | 'ownRelay'
    | 'ownRelayEnabled'
    | 'webRemoteAdmin'
    | 'preventSleep'
    | 'allowUserForwards'
    | 'allowLanForwards'
    | 'inbox'
  > & {
    relay: boolean
    relayMode?: RelayRoutingMode
    officialRelay?: boolean
    communityRelay?: boolean
    ownRelays?: OwnRelayConfig[]
    relayOrder?: string[]
    webhookRelayId?: string | null
    relayRegions?: SettingsFile['remote']['relayRegions']
    ownRelayEnabled?: boolean
    relayChoice?: RelayChoice
    ownRelay?: SettingsFile['remote']['ownRelay']
    /** Headless daemon explicit opt-in for web management of relays, discovery, and pairing. */
    webRemoteAdmin?: boolean
    /** Idle sleep policy on the host; absent from older hosts, which default to off. */
    preventSleep?: SettingsFile['remote']['preventSleep']
    /** 是否开启受控端口转发；旧版主机缺省时按默认关闭处理。 */
    allowUserForwards?: SettingsFile['remote']['allowUserForwards']
    /** 是否开启局域网端口转发；旧版主机缺省时按默认关闭处理。 */
    allowLanForwards?: SettingsFile['remote']['allowLanForwards']
    /** 主机流式文件收件箱配置；旧版主机缺省时使用默认配置。 */
    inbox?: SettingsFile['remote']['inbox']
  }
  /**
   * Whether Kettu's cloud services and the Local-mode public Marketplace catalog switch are on for
   * the host; absent from older hosts, which are treated as cloud on and catalog switch off.
   * Read-only for paired devices.
   */
  cloud?: Pick<SettingsFile['cloud'], 'enabled'> &
    Partial<Pick<SettingsFile['cloud'], 'marketplaceCatalog'>>
  /**
   * 主机的 Computer use 设置；在旧版主机或不支持桌面控制的无头 daemon 上缺省为关闭。
   */
  computerUse?: SettingsFile['computerUse']
  /** Remote desktop host settings; absent from older hosts or headless daemons without desktop support. */
  remoteDesktop?: SettingsFile['remoteDesktop']
  /** Host-side notification filtering switches; absent from older hosts (defaults to false). */
  notifications?: Partial<Pick<SettingsFile['notifications'], 'subSessions' | 'botWork'>>
  /** Local CLI opt-in settings; read-only for paired devices, off by default. */
  cli?: CliSettings
}

type Keys = 'all' | readonly string[]

function hostKeys(section: string): Keys | undefined {
  return (HOST_SETTING_KEYS as Record<string, Keys>)[section]
}

function writableHostKeys(section: string, webRemoteAdmin: boolean): Keys | undefined {
  const base = hostKeys(section)
  if (!webRemoteAdmin || base === 'all') return base
  const extra = (WEB_REMOTE_ADMIN_SETTING_KEYS as Partial<Record<string, readonly string[]>>)[
    section
  ]
  if (!extra) return base
  return base ? [...base, ...extra] : extra
}

function pick(value: object, keys: readonly string[], kept: boolean): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(([key, v]) => v !== undefined && keys.includes(key) === kept),
  )
}

/** The host's part of a settings file. */
export function hostSettingsPart(file: SettingsFile): HostSettingsPart {
  const part: Record<string, unknown> = {}
  for (const [section, keys] of [
    ...Object.entries(HOST_SETTING_KEYS),
    ...Object.entries(READ_ONLY_HOST_SETTING_KEYS),
  ] as [keyof SettingsFile, Keys][]) {
    const rawValue = file[section]
    const value = rawValue === undefined && section === 'cli' ? DEFAULT_CLI_SETTINGS : rawValue
    if (value === undefined) continue
    if (keys === 'all') {
      part[section] = structuredClone(value)
    } else {
      const picked = structuredClone(pick(value as object, keys, true))
      const existing = part[section]
      part[section] =
        typeof existing === 'object' && existing !== null
          ? { ...(existing as Record<string, unknown>), ...picked }
          : picked
    }
  }
  const remote = part.remote as SettingsFile['remote']
  part.remote = {
    ...remote,
    relay: remote.relay,
    ownRelayEnabled: remote.ownRelayEnabled,
    relayChoice: remote.relay ? 'kettu' : remote.ownRelayEnabled ? 'own' : 'off',
  }
  return part as unknown as HostSettingsPart
}

/** The host's remote section as a client keeps it, from a host of any version. */
function remoteOf(
  part: HostSettingsPart['remote'] | undefined,
  localPreference: string,
  localAutoUpdateSshDaemons: boolean,
): SettingsFile['remote'] {
  if (!part) {
    return {
      ...structuredClone(DEFAULT_SETTINGS.remote),
      relayPreference: localPreference,
      autoUpdateSshDaemons: localAutoUpdateSshDaemons,
    }
  }
  const {
    relayChoice,
    relay,
    relayMode,
    officialRelay,
    communityRelay,
    ownRelays,
    relayOrder,
    webhookRelayId,
    relayRegions,
    ownRelay,
    ownRelayEnabled,
    webRemoteAdmin,
    preventSleep,
    allowUserForwards,
    allowLanForwards,
    inbox,
    ...rest
  } = part
  const hasDual = ownRelayEnabled !== undefined
  const cloudActive = hasDual
    ? Boolean(relay)
    : relayChoice === 'kettu'
      ? true
      : relayChoice === 'own' || relayChoice === 'off'
        ? false
        : Boolean(relay)
  const resolvedOfficial =
    hasDual && cloudActive && typeof officialRelay === 'boolean' ? officialRelay : false
  const resolvedCommunity = !cloudActive
    ? false
    : !hasDual
      ? true
      : typeof communityRelay === 'boolean'
        ? communityRelay || !resolvedOfficial
        : typeof officialRelay === 'boolean'
          ? !resolvedOfficial
          : true
  const ownOn = hasDual
    ? ownRelayEnabled && Boolean(ownRelay)
    : relayChoice === 'own' && Boolean(ownRelay)
  const resolvedOwnRelays: OwnRelayConfig[] =
    hasDual && Array.isArray(ownRelays) && ownRelays.length > 0
      ? structuredClone(ownRelays)
      : ownRelay
        ? [{ id: 'default', name: null, url: ownRelay.url, pin: ownRelay.pin, enabled: ownOn }]
        : []
  const resolvedMode: RelayRoutingMode = isRelayRoutingMode(relayMode)
    ? relayMode
    : (resolvedOfficial || resolvedCommunity) && resolvedOwnRelays.some((r) => r.enabled)
      ? 'auto'
      : 'priority'
  const resolvedOrder = Array.isArray(relayOrder)
    ? normalizeRelayOrder(relayOrder, resolvedOwnRelays)
    : normalizeRelayOrder(DEFAULT_SETTINGS.remote.relayOrder, resolvedOwnRelays)
  const resolvedWebhookRelayId =
    webhookRelayId === null || isOwnRelayId(webhookRelayId) ? webhookRelayId : null
  const selectedRegions: string[] | null = Array.isArray(relayRegions)
    ? [
        ...new Set(relayRegions.filter((id): id is string => isRegionId(id) && id !== 'main')),
      ].slice(0, MAX_REGIONS - 1)
    : null
  const direct = rest.direct
    ? { ...structuredClone(rest.direct), web: rest.direct.web === true }
    : structuredClone(DEFAULT_SETTINGS.remote.direct)
  const resolvedInbox: RemoteInboxSettings =
    inbox && typeof inbox === 'object' && !Array.isArray(inbox)
      ? {
          dir:
            typeof inbox.dir === 'string' && inbox.dir.length > 0 && !inbox.dir.includes('\0')
              ? inbox.dir
              : null,
          requireConfirm:
            typeof inbox.requireConfirm === 'boolean'
              ? inbox.requireConfirm
              : DEFAULT_REMOTE_INBOX_SETTINGS.requireConfirm,
          minFreeBytes: isValidInboxMinFreeBytes(inbox.minFreeBytes)
            ? inbox.minFreeBytes
            : DEFAULT_REMOTE_INBOX_SETTINGS.minFreeBytes,
        }
      : { ...DEFAULT_REMOTE_INBOX_SETTINGS }
  const out: SettingsFile['remote'] = {
    ...structuredClone(rest),
    direct,
    relay: resolvedOfficial || resolvedCommunity,
    relayMode: resolvedMode,
    officialRelay: resolvedOfficial,
    communityRelay: resolvedCommunity,
    ownRelays: resolvedOwnRelays,
    relayOrder: resolvedOrder,
    webhookRelayId: resolvedWebhookRelayId,
    relayRegions: selectedRegions && selectedRegions.length > 0 ? selectedRegions : null,
    relayPreference: localPreference,
    autoUpdateSshDaemons: localAutoUpdateSshDaemons,
    ownRelayEnabled: ownOn,
    ownRelay: ownRelay ?? null,
    webRemoteAdmin: webRemoteAdmin === true,
    preventSleep: isRemotePreventSleep(preventSleep)
      ? preventSleep
      : DEFAULT_SETTINGS.remote.preventSleep,
    allowUserForwards: allowUserForwards === true,
    allowLanForwards: allowLanForwards === true,
    inbox: resolvedInbox,
  }
  syncLegacyRelayFields(out)
  return out
}

/** The host's cloud section as a client keeps it, from a host of any version. */
function cloudOf(part: HostSettingsPart['cloud'] | undefined): SettingsFile['cloud'] {
  return typeof part?.enabled === 'boolean'
    ? {
        enabled: part.enabled,
        marketplaceCatalog:
          typeof part.marketplaceCatalog === 'boolean'
            ? part.marketplaceCatalog
            : DEFAULT_SETTINGS.cloud.marketplaceCatalog,
      }
    : structuredClone(DEFAULT_SETTINGS.cloud)
}

function sanitizeAllowedApps(raw: unknown): ComputerApp[] {
  if (!Array.isArray(raw)) return []
  const out: ComputerApp[] = []
  for (const app of raw) {
    if (!isComputerApp(app)) continue
    if (out.some((known) => sameComputerAppGrant(known, app))) continue
    const clean = normalizeComputerApp(app)
    out.push({
      id: app.id,
      name: app.name,
      ...(clean.installRoot ? { installRoot: clean.installRoot } : {}),
      ...(clean.publisher ? { publisher: clean.publisher } : {}),
      ...(clean.path ? { path: clean.path } : {}),
    })
  }
  return out
}

function sanitizeBlockedApps(raw: unknown): ComputerApp[] {
  if (!Array.isArray(raw)) return []
  const out: ComputerApp[] = []
  for (const app of raw) {
    if (!isComputerApp(app)) continue
    const id = normalizeComputerAppId(app.id)
    if (!id || out.some((known) => sameComputerAppId(known.id, id))) continue
    out.push({ id, name: app.name.trim() || id })
  }
  return out
}

/** The host's computer use section as a client keeps it, from a host of any version. */
function computerUseOf(
  part: HostSettingsPart['computerUse'] | undefined,
): SettingsFile['computerUse'] {
  if (!part || typeof part.enabled !== 'boolean') {
    return structuredClone(DEFAULT_SETTINGS.computerUse)
  }
  return {
    enabled: part.enabled,
    allowRemoteAgentAutomation:
      typeof part.allowRemoteAgentAutomation === 'boolean'
        ? part.allowRemoteAgentAutomation
        : DEFAULT_SETTINGS.computerUse.allowRemoteAgentAutomation,
    allowedApps: sanitizeAllowedApps(part.allowedApps),
    blockedApps: sanitizeBlockedApps(part.blockedApps),
    pauseOnUse:
      typeof part.pauseOnUse === 'boolean'
        ? part.pauseOnUse
        : DEFAULT_SETTINGS.computerUse.pauseOnUse,
    stopShortcut:
      typeof part.stopShortcut === 'string' && isStopShortcut(part.stopShortcut)
        ? part.stopShortcut
        : DEFAULT_SETTINGS.computerUse.stopShortcut,
  }
}

/** The host's remote desktop section as a client keeps it, from a host of any version. */
function remoteDesktopOf(
  part: HostSettingsPart['remoteDesktop'] | undefined,
): SettingsFile['remoteDesktop'] {
  if (!part || typeof part !== 'object') {
    return structuredClone(DEFAULT_REMOTE_DESKTOP_SETTINGS)
  }
  return {
    enabled:
      typeof part.enabled === 'boolean' ? part.enabled : DEFAULT_REMOTE_DESKTOP_SETTINGS.enabled,
    defaultQuality: isRemoteDesktopQuality(part.defaultQuality)
      ? part.defaultQuality
      : DEFAULT_REMOTE_DESKTOP_SETTINGS.defaultQuality,
    autoLockOnDisconnect:
      typeof part.autoLockOnDisconnect === 'boolean'
        ? part.autoLockOnDisconnect
        : DEFAULT_REMOTE_DESKTOP_SETTINGS.autoLockOnDisconnect,
    smartModifierMap:
      typeof part.smartModifierMap === 'boolean'
        ? part.smartModifierMap
        : DEFAULT_REMOTE_DESKTOP_SETTINGS.smartModifierMap,
    shareClipboard:
      typeof part.shareClipboard === 'boolean'
        ? part.shareClipboard
        : DEFAULT_REMOTE_DESKTOP_SETTINGS.shareClipboard,
  }
}

/**
 * Security guard for remote `settings.update` patches: a paired remote device may disable
 * remote desktop or tune its quality, but may never transition `remoteDesktop.enabled` from
 * `false` to `true`. Only the local desktop host itself can enable remote desktop access.
 */
export function assertRemoteSettingsPatchAllowed(
  current: SettingsFile,
  patch: Record<string, unknown>,
): void {
  const rd = patch.remoteDesktop
  if (typeof rd === 'object' && rd !== null && !Array.isArray(rd)) {
    const enabled = (rd as Record<string, unknown>).enabled
    if (enabled === true && !current.remoteDesktop.enabled) {
      throw new PortRequestError({
        code: 'forbidden',
        message: 'Remote desktop can only be enabled locally on the host computer',
      })
    }
  }
  const cu = patch.computerUse
  if (typeof cu === 'object' && cu !== null && !Array.isArray(cu)) {
    const allowRemote = (cu as Record<string, unknown>).allowRemoteAgentAutomation
    if (
      allowRemote !== undefined &&
      allowRemote !== current.computerUse.allowRemoteAgentAutomation
    ) {
      throw new PortRequestError({
        code: 'forbidden',
        message: 'Remote Agent automation can only be changed locally on the host computer',
      })
    }
  }
}

/** The host's diagnostics section as a client keeps it, from a host of any version. */
function diagnosticsOf(
  part: HostSettingsPart['diagnostics'] | undefined,
): SettingsFile['diagnostics'] {
  if (!part || typeof part !== 'object') return structuredClone(DEFAULT_SETTINGS.diagnostics)
  const { verboseUntil } = part
  return {
    verboseUntil:
      typeof verboseUntil === 'number' && Number.isFinite(verboseUntil) && verboseUntil >= 0
        ? verboseUntil
        : null,
  }
}

/** A client's settings file with the host's part in place of its own. */
export function withHostSettings(file: SettingsFile, part: HostSettingsPart): SettingsFile {
  const next = structuredClone(file) as unknown as Record<string, unknown>
  for (const [section, keys] of Object.entries(HOST_SETTING_KEYS) as [string, Keys][]) {
    const value = (part as unknown as Record<string, unknown>)[section]
    if (section === 'remote') {
      next.remote = remoteOf(
        value as HostSettingsPart['remote'] | undefined,
        file.remote.relayPreference,
        file.remote.autoUpdateSshDaemons,
      )
      continue
    }
    if (section === 'diagnostics') {
      next.diagnostics = diagnosticsOf(value as HostSettingsPart['diagnostics'] | undefined)
      continue
    }
    if (section === 'computerUse') {
      next.computerUse = computerUseOf(value as HostSettingsPart['computerUse'] | undefined)
      continue
    }
    if (section === 'remoteDesktop') {
      next.remoteDesktop = remoteDesktopOf(value as HostSettingsPart['remoteDesktop'] | undefined)
      continue
    }
    if (section === 'atLimit') {
      if (value === undefined) delete next.atLimit
      else next.atLimit = structuredClone(value)
      continue
    }
    if (keys === 'all') {
      // A host older than a section or newer field works with defaults for missing keys.
      const fallback = DEFAULT_SETTINGS[section as keyof SettingsFile]
      if (
        (section === 'git' ||
          section === 'workflow' ||
          section === 'startedSessions' ||
          section === 'bots') &&
        typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value)
      ) {
        const merged = {
          ...(structuredClone(fallback) as unknown as Record<string, unknown>),
          ...structuredClone(value as Record<string, unknown>),
        }
        if (section === 'git') {
          merged.newSessionWorkspace = normalizeNewSessionWorkspace(merged.newSessionWorkspace)
        }
        next[section] = merged
      } else {
        next[section] = structuredClone(value === undefined ? fallback : value)
      }
      continue
    }
    // A key the host's part leaves out is unset there, as an unpicked shell is.
    const own = pick(next[section] as object, keys, false)
    if (section === 'general') {
      const hostGeneral = (value as Partial<HostSettingsPart['general']> | undefined) ?? {}
      next.general = {
        ...own,
        ...hostGeneral,
        defaultAgent:
          hostGeneral.defaultAgent !== undefined
            ? hostGeneral.defaultAgent
            : DEFAULT_SETTINGS.general.defaultAgent,
        lightModel: hostGeneral.lightModel
          ? structuredClone(hostGeneral.lightModel)
          : structuredClone(DEFAULT_SETTINGS.general.lightModel),
        autoResumeAfterUpdate:
          hostGeneral.autoResumeAfterUpdate ?? DEFAULT_SETTINGS.general.autoResumeAfterUpdate,
        autoArchiveFinishedSessions:
          hostGeneral.autoArchiveFinishedSessions ??
          DEFAULT_SETTINGS.general.autoArchiveFinishedSessions,
        autoArchiveFinishedBotWork:
          hostGeneral.autoArchiveFinishedBotWork ??
          DEFAULT_SETTINGS.general.autoArchiveFinishedBotWork,
        archiveInactiveDays: hostGeneral.archiveInactiveDays ?? null,
        archiveInactiveConfirmedDays: hostGeneral.archiveInactiveConfirmedDays ?? null,
        toolLoopAbortCap: hostGeneral.toolLoopAbortCap ?? null,
        localizeUpstreamTitles:
          hostGeneral.localizeUpstreamTitles ?? DEFAULT_SETTINGS.general.localizeUpstreamTitles,
        sessionTitleConstraints:
          hostGeneral.sessionTitleConstraints ?? DEFAULT_SETTINGS.general.sessionTitleConstraints,
        thinkingTranslationModel: hostGeneral.thinkingTranslationModel
          ? structuredClone(hostGeneral.thinkingTranslationModel)
          : structuredClone(DEFAULT_SETTINGS.general.thinkingTranslationModel),
        scratchRoot:
          hostGeneral.scratchRoot !== undefined
            ? hostGeneral.scratchRoot
            : DEFAULT_SETTINGS.general.scratchRoot,
        scratchSessionSubdirs:
          hostGeneral.scratchSessionSubdirs ?? DEFAULT_SETTINGS.general.scratchSessionSubdirs,
      }
      continue
    }
    if (section === 'notifications') {
      const hostNotifications = (value as HostSettingsPart['notifications'] | undefined) ?? {}
      next.notifications = {
        ...own,
        subSessions: hostNotifications.subSessions ?? DEFAULT_SETTINGS.notifications.subSessions,
        botWork: hostNotifications.botWork ?? DEFAULT_SETTINGS.notifications.botWork,
      }
      continue
    }
    if (section === 'usage') {
      const hostUsage = (value as HostSettingsPart['usage'] | undefined) ?? {
        fromComputer: DEFAULT_SETTINGS.usage.fromComputer,
      }
      const nextUsage: Record<string, unknown> = {
        ...own,
        fromComputer: hostUsage.fromComputer,
      }
      if (hostUsage.disabledLogAgents && hostUsage.disabledLogAgents.length > 0) {
        nextUsage.disabledLogAgents = [...hostUsage.disabledLogAgents]
      }
      if (hostUsage.customLogPaths && Object.keys(hostUsage.customLogPaths).length > 0) {
        nextUsage.customLogPaths = structuredClone(hostUsage.customLogPaths)
      }
      next.usage = nextUsage
      continue
    }
    next[section] = { ...own, ...(value as object) }
  }
  next.cloud = cloudOf(part.cloud)
  if (part.cli !== undefined) {
    next.cli = resolveCliSettings(part.cli)
  }
  return next as unknown as SettingsFile
}

/** Read-only host setting sections or keys touched by `patch`, which paired devices may not change. */
export function readOnlyHostKeys(
  patch: Record<string, unknown>,
  options?: HostSettingPatchOptions,
): string[] {
  const allowWebAdmin = options?.webRemoteAdmin === true
  const touched: string[] = []
  for (const [section, keys] of Object.entries(READ_ONLY_HOST_SETTING_KEYS) as [string, Keys][]) {
    const value = patch[section]
    if (value === undefined) continue
    if (keys === 'all' || typeof value !== 'object' || value === null || Array.isArray(value)) {
      touched.push(section)
      continue
    }
    const entries = Object.entries(value as Record<string, unknown>).filter(
      ([, v]) => v !== undefined,
    )
    const writable = writableHostKeys(section, allowWebAdmin)
    if (entries.length === 0) {
      if (!writable) touched.push(section)
      continue
    }
    const delegated = allowWebAdmin
      ? (WEB_REMOTE_ADMIN_SETTING_KEYS as Partial<Record<string, readonly string[]>>)[section]
      : undefined
    const matched = entries
      .filter(([key]) => keys.includes(key) && !delegated?.includes(key))
      .map(([key]) => key)
    if (matched.length === 0) continue
    if (writable) {
      for (const key of matched) touched.push(`${section}.${key}`)
    } else {
      touched.push(section)
    }
  }
  return touched
}

/** A patch split into what the host keeps and what the client keeps; null for an empty side. */
export function splitSettingsPatch(
  patch: SettingsPatch,
  options?: HostSettingPatchOptions,
): {
  host: SettingsPatch | null
  client: SettingsPatch | null
} {
  const allowWebAdmin = options?.webRemoteAdmin === true
  const host: Record<string, unknown> = {}
  const client: Record<string, unknown> = {}
  for (const [section, value] of Object.entries(patch) as [string, unknown][]) {
    if (value === undefined) continue
    const keys = writableHostKeys(section, allowWebAdmin)
    if (keys === 'all') host[section] = value
    else if (!keys) client[section] = value
    else if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      host[section] = value
    } else {
      const kept = pick(value as object, keys, true)
      const rest = pick(value as object, keys, false)
      if (Object.keys(kept).length > 0) host[section] = kept
      if (Object.keys(rest).length > 0) client[section] = rest
    }
  }
  return {
    host: Object.keys(host).length > 0 ? (host as SettingsPatch) : null,
    client: Object.keys(client).length > 0 ? (client as SettingsPatch) : null,
  }
}

/** A finished recording's time span in Unix milliseconds, matching a `span` report range. */
export interface RecordedSpan {
  from: number
  to: number
}

/**
 * The host's live diagnostics state and which diagnostics actions this host supports. Turning
 * debug mode on stays strictly local on the host computer itself and is never exposed remotely.
 */
export interface DiagnosticsStatus {
  /** Active reproduction recording, or null when idle. */
  recording: ReportRecording | null
  /** Active independent performance recording (no verbose/debug ports), or null when idle. */
  perfRecording?: ReportRecording | null
  /** Current debug mode status and open local debugging ports of this host. */
  debug: DebugStatus
  /** Whether this host supports starting and stopping a reproduction recording remotely. */
  canRecord: boolean
  /** Whether this host supports independent performance recording without verbose/debug ports. */
  canPerfRecord?: boolean
  /** Whether this host can delete detailed records while verbose logging is off. */
  canClearVerbose: boolean
  /** Whether this host can restart normally (exiting debug mode; never enabling it). */
  canRestartNormally: boolean
}

/** Answer to `diagnostics.stopRecording`: updated diagnostics state and the recorded span, if any. */
export interface DiagnosticsStopRecordingResult {
  status: DiagnosticsStatus
  span: RecordedSpan | null
}

/** A bundle built for an owner's device, or why there is none. */
export type DeviceReport =
  /** `ref`: the bundle as the host keeps it a while, for `host.submitReport`. */
  | { ok: true; zip: string; files: ReportFileInfo[]; size: number; ref: string }
  | { ok: false; reason: 'too_large' | 'failed' }

/**
 * Why a host cannot perform automatic/remote updates (`updates: false`); absent from older hosts,
 * which clients treat as legacy daemons that only accept manual `kettu update`.
 */
export type HostUpdatesUnavailableReason =
  'container' | 'foreground' | 'development' | 'package_manager'

/** The host's own facts, and what it can do beyond its sessions. */
export interface HostInfo extends AppInfo {
  /** Publishing artifacts, which the desktop app has and the daemon does not. */
  sharing: boolean
  /** Updating Kettu from Settings, which the desktop app has and the daemon does not. */
  updates: boolean
  /**
   * Why remote updates are unavailable when `updates` is false; absent from older hosts (treated
   * as a legacy daemon without remote update RPC).
   */
  updatesUnavailableReason?: HostUpdatesUnavailableReason
  /**
   * Rich remote update lifecycle status and timing confirmation (`updates.confirm`); absent from
   * older hosts.
   */
  remoteUpdateFlow?: boolean
  /**
   * Turning remote access off, which the desktop app allows; the daemon is reached only through
   * it, so it always serves it.
   */
  remoteSwitch: boolean
  /**
   * Opening pairing codes remotely from a paired native desktop app, which headless daemons allow
   * so users can pair phones without running `kettu pair` over SSH; absent from older hosts.
   */
  remotePair?: boolean
  /**
   * Explicit headless daemon opt-in allowing authenticated web clients to manage this host's
   * relays, discoverability, and device pairing; false on desktop hosts and absent from older hosts.
   */
  webRemoteAdmin?: boolean
  /** Resetting remote access to a new identity, which both hosts have; false from older daemons. */
  remoteReset: boolean
  /** Capturing artifact previews, which the desktop app does and the daemon cannot. */
  thumbnails: boolean
  /** Choosing the owner's own relay, with `remote.useOwnRelay`; absent from hosts before it. */
  ownRelay?: boolean
  /** Supporting independent official and own relay toggles; absent from older hosts. */
  dualRelay?: boolean
  /** Supporting multi-relay combinations (official/community pools + up to 5 own relays); absent from older hosts. */
  multiRelay?: boolean
  /** Measuring official relay region latency and selecting host relay regions; absent from older hosts. */
  relayMeasure?: boolean
  /**
   * Capturing a preview of one frame, one slide, or a document in one theme, as
   * `artifacts.partThumbnail`; absent from hosts before it.
   */
  partThumbnails?: boolean
  /**
   * Setting an agent's pinned models in order, with `agents.setPinnedModels`; absent from hosts
   * before it.
   */
  pinnedModels?: boolean
  /** Reading an agent's models by hand, with `agents.refreshOptions`; absent from older hosts. */
  refreshOptions?: boolean
  /** The most models an agent may have pinned; hosts before it take four. */
  maxPinnedModels?: number
  /**
   * Session Import 2.0 host engine (`sessions.discoverImportable`, `sessions.previewImportable`,
   * `sessions.importBatch`, `sessions.registerImportConfigDir`); absent from older hosts.
   */
  sessionImportV2?: boolean
  /** External workbench migration engine (`migration.*`); absent from older hosts. */
  migration?: boolean
  /** Listing a Windows host's drives, with `paths.drives`; absent from hosts before it. */
  drives?: boolean
  /** Listing the home folder and data disks with `paths.places`; absent from hosts before it. */
  places?: boolean
  /** Creating a folder on the host with `paths.mkdir`; absent from hosts before it. */
  mkdir?: boolean
  /**
   * Attaching an existing folder on the host to a session prompt via `attachments.add` with
   * `{ folderPath }`; absent from hosts before it.
   */
  folderAttachments?: boolean
  /**
   * Attaching an existing file on the host to a session prompt via `attachments.add` with
   * `{ filePath }`; absent from hosts before it.
   */
  fileAttachments?: boolean
  /**
   * Reading the host's computer use state (`computer.status` and read-only `computerUse` in
   * `settings.get`), which the desktop app has and the daemon does not; absent from hosts before
   * it.
   */
  computerUse?: boolean
  /** Whether this host supports optional Remote Desktop streaming (`remoteDesktop.*`); false on headless daemons. */
  remoteDesktop?: boolean
  /**
   * Reaching the host's diagnostics (`diagnostics.verboseUntil` in settings, `diagnostics.status`,
   * `diagnostics.clearVerbose`, `diagnostics.startRecording`, `diagnostics.stopRecording`,
   * `diagnostics.restartNormally` and `diagnostics.changed` events); absent from hosts before it.
   */
  diagnostics?: boolean
  /**
   * What the host's agent host keeps of its artifacts beyond the versions, as its requests and
   * fields name them; absent from hosts before any of them.
   */
  artifactRecords?: ArtifactRecord[]
  /** Supports host-local Managed SSH Servers vault and audit APIs; absent from older hosts. */
  sshVault?: boolean
  /** Fetches trusted GitHub/Gravatar avatar images as data URLs (`avatars.load`); absent from older hosts. */
  avatars?: boolean
  /** Supports remote control of port forwards & file inbox (`forwards.*`, `inbox.status`, writable `allowUserForwards`/`inbox`); absent from older hosts. */
  remoteDataControl?: boolean
  /** Supports remote E2EE Cloud Sync management (`sync.*`, `sync.changed`); absent from older hosts. */
  configSync?: boolean
  /** Supports lossless storage scanning and safe cleanup (`storage.scan`, `storage.clean`); absent from older hosts. */
  storage?: boolean
}

/**
 * `seen`: the owner's seen version (`artifacts.seen`, `seen` in summaries and reads). `changes`:
 * `artifacts.changes`. `held`: direct edits refused for what an agent's running turn wrote, and
 * `held` in presence. `links`: `places` in the artifact tools' results. `pageErrors`: the page
 * script the host serves its pages with reports their uncaught errors. `documentSheet`: comment
 * threads anchor on a document's blocks in its Markdown, and the page script passes on what the
 * document viewer reports of its layout. `repin`: `artifacts.repin`. `deleteComment`:
 * `artifacts.deleteComment`. `deleteCommentMessage`: `artifacts.deleteCommentMessage` and
 * per-message `n` / `sentAt` fields on `ArtifactComment`. `projectFiles`:
 * `artifacts.saveToProject`, `artifacts.stopSync` and `projectFile` in summaries. `officeFiles`:
 * `artifacts.openOfficeFile`, `artifacts.saveBack` and `officeFile` in summaries.
 */
export const ARTIFACT_RECORDS = [
  'seen',
  'changes',
  'held',
  'links',
  'pageErrors',
  'documentSheet',
  'repin',
  'deleteComment',
  'deleteCommentMessage',
  'commentBatches',
  'projectFiles',
  'officeFiles',
] as const
export type ArtifactRecord = (typeof ARTIFACT_RECORDS)[number]

/** The host's themes folder: the themes it holds, why others fail, and per-theme tweaks. */
export interface HostThemes {
  installed: InstalledTheme[]
  failed: { id: string; failure: ThemeLoadFailure; marketplace?: ThemeMarketplaceSource }[]
  /** Plugin themes that failed validation, shown to the user rather than silently dropped. */
  failedPlugins?: FailedPluginTheme[]
  /** Per-theme user tweaks keyed by theme id (including `kettu` for the built-in theme). */
  tweaks?: Record<string, ThemeTweakRecord>
}

export type HostThemeTweakSaveResult =
  { ok: true; themes: HostThemes } | { ok: false; error: ThemeFileError }

export type HostThemeTweakAssetResult =
  | { status: 'added'; asset: string; themes: HostThemes }
  | { status: 'failed'; file: string; error: ThemeFileError | { code: 'unreadable' } }

export type HostThemePackageExportResult =
  | { status: 'exported'; fileName: string; zipBase64: string; fileCount: number }
  | { status: 'failed'; error: ThemeFileError }

/**
 * An install's answer to a device: whether the device now shows the theme, as a window does after
 * installing one, and not after updating it from the catalog.
 */
export type DeviceThemeInstall<R> = R extends { status: 'installed' } ? R & { show: boolean } : R

type AttentionMessage = Extract<HostToMain, { type: 'host:attention' }>

/** What the host would notify its own window about, sent to its owner's devices. */
export type HostAttention = AttentionMessage extends infer M
  ? M extends unknown
    ? Omit<M, 'type'>
    : never
  : never

/** 经加密通道向未登录的 daemon 挂载账号凭证的请求参数。 */
export interface AccountAttachParams {
  account: {
    id: string
    email: string
    name: string | null
    avatarUrl: string | null
  }
  subscription: string
  refreshToken: string
}

/** daemon 执行 `account.attach` 后的状态回报。 */
export interface AccountAttachResult {
  status: 'attached' | 'already_signed_in' | 'other_account' | 'unsupported'
  accountId: string | null
  clientId: string | null
}

/** The calls an owner's device makes of the host's parent, by method. */
export interface HostAdminContract {
  'settings.get': { params: undefined; result: HostSettingsPart }
  /** Refused unless every key it sets is the host's. */
  'settings.update': { params: { patch: SettingsPatch }; result: HostSettingsPart }
  /** Adds an agent to a multi-agent harness, in a folder on the host or a new one. */
  'settings.addAgent': {
    params: { harnessId: HarnessId; name: string; folder: string | null; sharedConfig?: boolean }
    result: AgentId
  }
  'settings.renameAgent': { params: { agentId: AgentId; name: string }; result: null }
  'settings.setAgentColor': { params: { agentId: AgentId; color: AgentColor }; result: null }
  'settings.setAgentSharedConfig': {
    params: { agentId: AgentId; sharedConfig: boolean }
    result: null
  }
  'settings.removeAgent': {
    params: { agentId: AgentId; trash: boolean; permanent?: boolean }
    result: null
  }
  /** A program on the host for the harness; the host checks it is a file it may run. */
  'settings.setAgentBinary': {
    params: { harnessId: HarnessId; path: string }
    result: HostSettingsPart
  }
  /** A shell on the host; the host checks it is a file it may run. */
  'settings.setShellPath': { params: { path: string }; result: HostSettingsPart }
  /**
   * Fills or clears inputs of a server in the host's `marketplace.mcp`, as `marketplace.setKeys`
   * of the window does; answers which inputs are set, never their values.
   */
  'marketplace.setKeys': { params: { patch: MarketKeysPatch }; result: MarketKeyState }
  'marketplace.setAgentEnv': {
    params: { agentId: string; variable: string; value: string | null }
    result: void
  }
  'remote.status': { params: undefined; result: RemoteStatus }
  /** Allowed for paired desktop apps on daemons, or authenticated web clients when `webRemoteAdmin` is on. */
  'remote.pair': { params: undefined; result: number | null }
  /** Closes an active pairing code owned by the calling device. */
  'remote.closePairing': { params: { codeId: number }; result: null }
  /** Answers a pairing confirmation owned by the calling device. */
  'remote.answerPairing': {
    params: { codeId: number; add: boolean; name: string; attempt?: string }
    result: null
  }
  /**
   * The request of a device of the account that waits now, if any; returned only to paired native
   * mobile clients permitted to approve discovery requests, and null to other device kinds.
   */
  'remote.pendingDiscovery': { params: undefined; result: DiscoveryRequestEvent | null }
  /**
   * Answers a pending same-account discovery request from a paired native mobile client
   * (`ios`, `android`, or `harmonyos`) or desktop app; web clients receive `forbidden`. A no from
   * the client whose yes counted takes that back until the device is stored; older hosts say
   * `gone` to it and may still add the device.
   */
  'remote.answerDiscovery': {
    params: { requestId: number; add: boolean; name: string }
    result: 'gone' | null
  }
  /**
   * Keeps the calling computer's own host as a host of this computer's client, after this host
   * added it; `unsupported` where there is no client, as under the daemon.
   */
  'remote.addReverseHost': { params: ReverseHost; result: ReverseGrant | 'unsupported' }
  'remote.renameDevice': { params: { id: string; name: string }; result: 'not_renamed' | null }
  /** A paired device may only remove itself (`id === calling deviceId`); other ids are forbidden. */
  'remote.removeDevice': { params: { id: string }; result: 'not_removed' | null }
  /** Host-only: forbidden for every paired device over host-admin RPC, itself included. */
  'remote.disconnectDevice': { params: { id: string }; result: 'not_disconnected' | null }
  'remote.activity': { params: { id: string }; result: DeviceActivity[] }
  /** Host-only: forbidden for paired devices over host-admin RPC. */
  'remote.reset': { params: undefined; result: null }
  'remote.retryDirect': { params: undefined; result: null }
  'remote.retryRelay': { params: undefined; result: null }
  /** Measures latency to every available official relay region on the host. */
  'remote.measureRelays': { params: undefined; result: null }
  /** Allowed only for authenticated web clients on headless daemons with `webRemoteAdmin` enabled. */
  'remote.useOwnRelay': { params: OwnRelayInput; result: OwnRelayCheck }
  'remote.addOwnRelay': { params: AddOwnRelayInput; result: OwnRelayCheck }
  'remote.updateOwnRelay': { params: UpdateOwnRelayInput; result: OwnRelayCheck }
  'remote.removeOwnRelay': { params: { id: string }; result: null }
  'remote.reorderRelays': { params: { order: string[] }; result: null }
  'remote.setRelayMode': { params: { mode: RelayRoutingMode }; result: null }
  'host.info': { params: undefined; result: HostInfo }
  'host.restart': { params: { process: 'agent' | 'terminal' }; result: null }
  'sharing.status': { params: undefined; result: SharingStatus }
  'sharing.refresh': { params: undefined; result: SharingStatus }
  'sharing.connect': {
    params: { token: string; accountId: string | null }
    result: SharingConnectResult
  }
  'sharing.remove': { params: undefined; result: SharingStatus }
  'sharing.publish': {
    params: {
      id: string
      version: number
      target: SharingTarget
      access: ShareAccess
      code?: string | null
    }
    result: SharingResult
  }
  'sharing.update': { params: { id: string; version: number }; result: SharingResult }
  'sharing.setAccess': {
    params: { id: string; access: ShareAccess; code?: string | null }
    result: SharingResult
  }
  'sharing.setCode': { params: { id: string; code: string }; result: SharingResult }
  'sharing.newCode': { params: { id: string }; result: SharingResult }
  'sharing.openLink': { params: { id: string }; result: SharingOpenResult }
  /** How many people look at the artifact's page on Kettu now; null when nobody can say. */
  'sharing.visitors': { params: { id: string }; result: number | null }
  'sharing.unpublish': { params: { id: string }; result: SharingResult }
  /** Since 0.1.102, with `unlinked` in the status: a page no artifact is known to have. */
  'sharing.openPage': { params: { ref: string }; result: SharingOpenResult }
  'sharing.stopPage': { params: { ref: string }; result: SharingResult }
  'sharing.setAuto': { params: { enabled: boolean }; result: SharingResult }
  'updates.status': { params: undefined; result: UpdateStatus }
  /** 查询当前宿主上受重启/更新影响的活跃会话、活跃内置终端与后台进程摘要。 */
  'updates.runningWork': { params: undefined; result: RunningWork }
  'updates.check': { params: undefined; result: UpdateStatus }
  'updates.download': { params: undefined; result: UpdateStatus }
  'updates.cancel': { params: undefined; result: UpdateStatus }
  'updates.restart': { params: undefined; result: UpdateStatus }
  'updates.confirm': {
    params: { requestId: string; action: UpdateConfirmationAction }
    result: UpdateStatus
  }
  'updates.dismiss': { params: undefined; result: null }
  /** Skips a version on this computer, or with null stops; `UpdateStatus.skipped` says it can. */
  'updates.skip': { params: { version: string | null }; result: UpdateStatus }
  'updates.releaseNotes': {
    params: { version: string; revalidate?: boolean }
    result: ReleaseNotes
  }
  'updates.releaseNotesRange': {
    params: { version: string; fromVersion?: string | null; revalidate?: boolean; limit?: number }
    result: ReleaseNotesRange
  }
  'updates.releaseNotesHighlight': {
    params: {
      version: string
      lang: ReleaseHighlightLang
      theme: ReleaseHighlightTheme
      revalidate?: boolean
    }
    result: string | null
  }
  /** Read-only computer use status of the host (driver and system permissions). */
  'computer.status': { params: undefined; result: ComputerUseStatus }
  /** Current diagnostics state (recording, debug mode status and supported diagnostics actions). */
  'diagnostics.status': { params: undefined; result: DiagnosticsStatus }
  /** Starts recording steps to reproduce on the host; desktop hosts only. */
  'diagnostics.startRecording': { params: undefined; result: DiagnosticsStatus }
  /** Stops recording steps to reproduce and returns the recorded span; desktop hosts only. */
  'diagnostics.stopRecording': { params: undefined; result: DiagnosticsStopRecordingResult }
  /** Starts independent local performance recording (no verbose/debug ports) on desktop or daemon. */
  'diagnostics.startPerfRecording': { params: undefined; result: DiagnosticsStatus }
  /** Stops independent local performance recording and returns the recorded span. */
  'diagnostics.stopPerfRecording': { params: undefined; result: DiagnosticsStopRecordingResult }
  /** Deletes detailed record log files on the host; refused while detailed records are on. */
  'diagnostics.clearVerbose': { params: undefined; result: null }
  /**
   * Restarts the desktop app normally (leaving debug mode); takes no parameters and never enables
   * debug mode.
   */
  'diagnostics.restartNormally': { params: undefined; result: null }
  'themes.get': { params: { force?: boolean } | undefined; result: HostThemes }
  /** Installs a theme file or zip package the device read, named `file`, or names what it replaces. */
  'themes.add': {
    params: { file: string; text?: string; zipBase64?: string }
    result: DeviceThemeInstall<ThemeInstallResult>
  }
  'themes.replace': { params: { token: string }; result: DeviceThemeInstall<ThemeInstallResult> }
  'themes.remove': { params: { id: string }; result: null }
  /** Where an installed theme's file is on the host. */
  'themes.path': { params: { id: string }; result: string }
  'themes.installMarketplace': {
    params: { listingId: string; update?: boolean; use?: boolean }
    result: DeviceThemeInstall<ThemeMarketplaceInstallResult>
  }
  /** Validated `theme.css` text (base + tweak) for an installed or tweaked theme on the host. */
  'themes.css': { params: { id: string }; result: string | null }
  'themes.components': { params: { id: string }; result: ThemeComponentSource[] }
  /** User's tweak `theme.css` text for `id` on the host, or empty string when absent. */
  'themes.readTweakCss': { params: { id: string }; result: string }
  /** Validated package or tweak asset bytes (base64) and MIME type for a theme on the host. */
  'themes.asset': {
    params: { id: string; asset: string }
    result: { mimeType: string; dataBase64: string } | null
  }
  /** Validates and persists per-theme tweaks on the host without mutating base theme files. */
  'themes.setTweak': {
    params: { id: string; tweak: ThemeTweak; cssText?: string | null }
    result: HostThemeTweakSaveResult
  }
  /** Clears all per-theme tweaks, CSS, and tweak assets for `id` on the host. */
  'themes.clearTweak': { params: { id: string }; result: HostThemes }
  /** Validates and stores a user-picked tweak asset uploaded from a client. */
  'themes.addTweakAsset': {
    params: {
      id: string
      category: ThemeTweakAssetCategory
      fileName: string
      dataBase64: string
    }
    result: HostThemeTweakAssetResult
  }
  /** Removes a stored tweak asset under `assets/tweaks/` on the host. */
  'themes.removeTweakAsset': { params: { id: string; asset: string }; result: HostThemes }
  /** Exports a theme merged with its active tweaks as a validated format 2 `.zip` package. */
  'themes.exportPackage': {
    params: { id: string; metadata: ThemePackageExportMetadata }
    result: HostThemePackageExportResult
  }
  /** An artifact version's preview as a data URL; null when it cannot be captured. */
  'artifacts.thumbnail': {
    params: { id: string; version: number; layout: ThumbnailPage[] | null }
    result: string | null
  }
  /** One frame, one slide or a document in one theme as a data URL; null when it cannot be. */
  'artifacts.partThumbnail': {
    params: { id: string; version: number; part: ThumbnailPart }
    result: string | null
  }
  /** A page of a version at its own size as a PNG `data:` URL; null when it cannot render. */
  'artifacts.png': {
    params: {
      id: string
      version: number
      page: { group: number; index: number } | null
      size: { width: number; height: number }
    }
    result: string | null
  }
  /** A typed version printed by its viewer, as a PDF in base64, which only a desktop app prints. */
  'artifacts.printPdf': { params: { id: string; version: number }; result: string }
  /** A problem report's bundle, which the host builds with its own logs: the zip in base64. */
  'host.report': { params: { request: ReportRequest }; result: DeviceReport }
  /** Submits a bundle `host.report` gave, as the device reviewed it, with the host's sign-in. */
  'host.submitReport': { params: { ref: string }; result: ReportSubmitResult }
  /** Attaches pre-issued account credentials to an unsigned-in daemon; desktop returns unsupported. */
  'account.attach': { params: AccountAttachParams; result: AccountAttachResult }
  /** Host-local Managed SSH Servers vault, credentials, import and audit log operations. */
  'sshVault.get': { params: undefined; result: SshVaultSnapshot }
  'sshVault.setEnabled': { params: { enabled: boolean }; result: SshVaultSnapshot }
  'sshVault.upsertServer': { params: { input: SshServerUpsertInput }; result: ManagedSshServer }
  'sshVault.bulkUpdateServers': {
    params: { ids: string[]; patch: SshBulkUpdatePatch }
    result: SshVaultSnapshot
  }
  'sshVault.deleteServers': { params: { ids: string[] }; result: SshVaultSnapshot }
  'sshVault.trustHostKeys': {
    params: { entries: SshTrustHostKeyEntry[] }
    result: SshVaultSnapshot
  }
  'sshVault.upsertCredential': {
    params: { input: SshCredentialUpsertInput }
    result: SshCredentialMeta
  }
  'sshVault.deleteCredential': { params: { id: string }; result: SshVaultSnapshot }
  'sshVault.discoverConfig': {
    params: undefined
    result: SshConfigDiscoveryResult
  }
  'sshVault.importServers': {
    params: { candidates: SshImportCandidate[]; options?: SshBatchImportOptions }
    result: { imported: ManagedSshServer[]; skipped: string[] }
  }
  'sshVault.queryAudit': { params: { query?: SshAuditQuery }; result: SshAuditRecord[] }
  'sshVault.exportAudit': { params: undefined; result: string }
  'sshVault.inspectKeyFile': { params: { filePath: string }; result: SshKeyFileInspection }
  /** Fetches a trusted GitHub or Gravatar avatar image on the host and returns a data: URL. */
  'avatars.load': { params: { url: string }; result: string | null }
  /** Remote management of port forwards and file inbox for paired owner devices. */
  'forwards.status': { params: undefined; result: UserForwardsStatus }
  'forwards.disconnectAll': { params: undefined; result: UserForwardsStatus }
  'forwards.listPorts': { params: undefined; result: DiscoveredLoopbackPort[] }
  'inbox.status': { params: undefined; result: HostInboxStatus }
  /** Remote E2EE Cloud Sync management for paired owner devices. */
  'sync.status': { params: undefined; result: ConfigSyncState }
  'sync.now': { params: undefined; result: ConfigSyncState }
  'sync.setEnabled': { params: { enabled: boolean }; result: ConfigSyncState }
  'sync.setDomain': {
    params: { domain: ConfigSyncDomainKey; enabled: boolean }
    result: ConfigSyncState
  }
  'sync.setBotPersonasBackupOnly': { params: { backupOnly: boolean }; result: ConfigSyncState }
  'sync.takeoverBot': {
    params: { botId: string; fallback?: ConfigSyncBotTakeoverFallback }
    result: ConfigSyncTakeoverBotResult
  }
  'sync.setAutoTrustHandoff': { params: { enabled: boolean }; result: ConfigSyncState }
  'sync.setRequireExecutableGate': { params: { enabled: boolean }; result: ConfigSyncState }
  'sync.setBackend': { params: { backendId: string }; result: ConfigSyncState }
  'sync.handoff': { params: { targetHostId?: string }; result: ConfigSyncState }
  /** Scans local storage breakdown and executes lossless cleanup on cleanable categories only. */
  'storage.scan': { params: undefined; result: StorageScanResult }
  'storage.clean': {
    params: { categories: CleanableStorageCategoryId[] }
    result: StorageCleanResult
  }
}

export type HostAdminMethod = keyof HostAdminContract
export type HostAdminParams<M extends HostAdminMethod> = HostAdminContract[M]['params']
export type HostAdminArgs<M extends HostAdminMethod> =
  HostAdminParams<M> extends undefined
    ? []
    : undefined extends HostAdminParams<M>
      ? [params?: HostAdminParams<M>]
      : [params: HostAdminParams<M>]
export type HostAdminResult<M extends HostAdminMethod> = HostAdminContract[M]['result']

const METHODS: Record<HostAdminMethod, true> = {
  'settings.get': true,
  'settings.update': true,
  'settings.addAgent': true,
  'settings.renameAgent': true,
  'settings.setAgentColor': true,
  'settings.setAgentSharedConfig': true,
  'settings.removeAgent': true,
  'settings.setAgentBinary': true,
  'settings.setShellPath': true,
  'marketplace.setKeys': true,
  'marketplace.setAgentEnv': true,
  'remote.status': true,
  'remote.pair': true,
  'remote.closePairing': true,
  'remote.answerPairing': true,
  'remote.pendingDiscovery': true,
  'remote.answerDiscovery': true,
  'remote.addReverseHost': true,
  'remote.renameDevice': true,
  'remote.removeDevice': true,
  'remote.disconnectDevice': true,
  'remote.activity': true,
  'remote.reset': true,
  'remote.retryDirect': true,
  'remote.retryRelay': true,
  'remote.measureRelays': true,
  'remote.useOwnRelay': true,
  'remote.addOwnRelay': true,
  'remote.updateOwnRelay': true,
  'remote.removeOwnRelay': true,
  'remote.reorderRelays': true,
  'remote.setRelayMode': true,
  'host.info': true,
  'host.restart': true,
  'sharing.status': true,
  'sharing.refresh': true,
  'sharing.connect': true,
  'sharing.remove': true,
  'sharing.publish': true,
  'sharing.update': true,
  'sharing.unpublish': true,
  'sharing.openPage': true,
  'sharing.stopPage': true,
  'sharing.setAuto': true,
  'sharing.setAccess': true,
  'sharing.setCode': true,
  'sharing.newCode': true,
  'sharing.openLink': true,
  'sharing.visitors': true,
  'updates.status': true,
  'updates.runningWork': true,
  'updates.check': true,
  'updates.download': true,
  'updates.cancel': true,
  'updates.restart': true,
  'updates.confirm': true,
  'updates.dismiss': true,
  'updates.skip': true,
  'updates.releaseNotes': true,
  'updates.releaseNotesRange': true,
  'updates.releaseNotesHighlight': true,
  'computer.status': true,
  'diagnostics.status': true,
  'diagnostics.startRecording': true,
  'diagnostics.stopRecording': true,
  'diagnostics.startPerfRecording': true,
  'diagnostics.stopPerfRecording': true,
  'diagnostics.clearVerbose': true,
  'diagnostics.restartNormally': true,
  'themes.get': true,
  'themes.add': true,
  'themes.replace': true,
  'themes.remove': true,
  'themes.path': true,
  'themes.installMarketplace': true,
  'themes.css': true,
  'themes.components': true,
  'themes.readTweakCss': true,
  'themes.asset': true,
  'themes.setTweak': true,
  'themes.clearTweak': true,
  'themes.addTweakAsset': true,
  'themes.removeTweakAsset': true,
  'themes.exportPackage': true,
  'artifacts.thumbnail': true,
  'artifacts.partThumbnail': true,
  'artifacts.png': true,
  'artifacts.printPdf': true,
  'host.report': true,
  'host.submitReport': true,
  'account.attach': true,
  'sshVault.get': true,
  'sshVault.setEnabled': true,
  'sshVault.upsertServer': true,
  'sshVault.bulkUpdateServers': true,
  'sshVault.deleteServers': true,
  'sshVault.trustHostKeys': true,
  'sshVault.upsertCredential': true,
  'sshVault.deleteCredential': true,
  'sshVault.discoverConfig': true,
  'sshVault.importServers': true,
  'sshVault.queryAudit': true,
  'sshVault.exportAudit': true,
  'sshVault.inspectKeyFile': true,
  'avatars.load': true,
  'forwards.status': true,
  'forwards.disconnectAll': true,
  'forwards.listPorts': true,
  'inbox.status': true,
  'sync.status': true,
  'sync.now': true,
  'sync.setEnabled': true,
  'sync.setDomain': true,
  'sync.setBotPersonasBackupOnly': true,
  'sync.takeoverBot': true,
  'sync.setAutoTrustHandoff': true,
  'sync.setRequireExecutableGate': true,
  'sync.setBackend': true,
  'sync.handoff': true,
  'storage.scan': true,
  'storage.clean': true,
}

export function isHostAdminMethod(method: string): method is HostAdminMethod {
  return Object.hasOwn(METHODS, method)
}

/**
 * What the host tells its owner's devices as it changes, as `event` messages beside the agent
 * host's. A pairing's progress goes only to the device that opened the code.
 */
export type HostAdminEvent =
  | { type: 'settings.changed'; settings: HostSettingsPart }
  | { type: 'remote.changed'; status: RemoteStatus }
  | { type: 'remote.pairing'; event: RemotePairingEvent }
  | { type: 'remote.discovery'; event: DiscoveryRequestEvent }
  | { type: 'remote.deviceJoined'; device: JoinedDevice; via: JoinedVia }
  | { type: 'sharing.changed'; status: SharingStatus }
  | { type: 'updates.changed'; status: UpdateStatus }
  | { type: 'diagnostics.changed'; status: DiagnosticsStatus }
  | { type: 'themes.changed'; themes: HostThemes }
  | { type: 'sshVault.changed'; snapshot: SshVaultSnapshot }
  | { type: 'forwards.changed'; status: UserForwardsStatus }
  | { type: 'inbox.changed'; status: HostInboxStatus }
  | { type: 'sync.changed'; state: ConfigSyncState }
  | { type: 'attention'; attention: HostAttention }

/** How a device joined the host: a pairing code, the account, SSH, or a host it added in turn. */
export type JoinedVia = 'code' | 'account' | 'ssh' | 'reverse'

export interface JoinedDevice {
  id: string
  name: string
  platform?: string
}

const EVENTS: Record<HostAdminEvent['type'], true> = {
  'settings.changed': true,
  'remote.changed': true,
  'remote.pairing': true,
  'remote.discovery': true,
  'remote.deviceJoined': true,
  'sharing.changed': true,
  'updates.changed': true,
  'diagnostics.changed': true,
  'themes.changed': true,
  'sshVault.changed': true,
  'forwards.changed': true,
  'inbox.changed': true,
  'sync.changed': true,
  attention: true,
}

export function isHostAdminEvent(event: { type?: unknown }): event is HostAdminEvent {
  return typeof event.type === 'string' && Object.hasOwn(EVENTS, event.type)
}

/** What `paths.complete` lists: the entries of a folder on the host that start as typed. */
export interface PathCompletion {
  /** The folder the typed path's last part is looked up in, absolute and normalized. */
  folder: string
  /** `repo`: a folder that holds a Git repository; hosts before it was added leave it out. */
  entries: { name: string; kind: 'folder' | 'file'; executable: boolean; repo?: boolean }[]
  /** Whether the typed path itself exists, and what it is. */
  exact: { kind: 'folder' | 'file'; executable: boolean } | null
  /**
   * Why `folder` could not be listed: `'denied'` for permission errors (EACCES/EPERM), `'missing'`
   * when it does not exist or is not a folder, `'unreadable'` for other fs errors. Absent when
   * `folder` was listed cleanly or on older hosts.
   */
  error?: 'denied' | 'missing' | 'unreadable'
}

/** A mounted data disk of a host, or a drive of a Windows host. */
export interface PathVolume {
  name: string
  path: string
}

/** What `paths.places` lists. */
export interface PathPlaces {
  home: string
  volumes: PathVolume[]
}

const VIAS: readonly string[] = ['code', 'account', 'ssh', 'reverse']

/** A joined device as the remote host reports it, or null when it is not one. */
export function parseJoined(message: {
  device?: unknown
  via?: unknown
}): { device: JoinedDevice; via: JoinedVia } | null {
  const { device, via } = message
  if (typeof via !== 'string' || !VIAS.includes(via)) return null
  if (typeof device !== 'object' || device === null) return null
  const { id, name, platform } = device as Record<string, unknown>
  if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) return null
  if (typeof name !== 'string' || name.length === 0 || name.length > 200) return null
  const kept: JoinedDevice = { id, name }
  if (typeof platform === 'string' && platform.length > 0 && platform.length <= 64) {
    kept.platform = platform
  }
  return { device: kept, via: via as JoinedVia }
}
