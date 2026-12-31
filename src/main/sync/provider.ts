// 白名单配置同步提供器：负责从本机状态中严格按白名单提取可移植资产、
// 彻底剥离密钥/凭据/本机路径/记忆/会话等红线数据，并在远端条目应用到本地前执行校验与安全降级。

import { basename } from 'node:path'
import { dedupeFailedSyncItems, type FailedSyncItem } from './item-scopes'
export type { FailedSyncItem }
import { harnessOf, isHarnessId, type AgentId, type HarnessId } from '@shared/agents'
import {
  botSyncMode,
  isBotSyncMode,
  type Bot,
  type BotAvatar,
  type BotSyncMode,
} from '@shared/bots'
import { normalizeBotFromTemplate, type BotFromTemplate } from '@shared/bot-templates'
import { syncedBotTools } from '@shared/bot-tools'
import {
  disambiguatedPortableProjectKey,
  isPortableAgent,
  normalizePortableProjectLabel,
  normalizePortableRepoId,
  type HostSyncInstalledPlugin,
  type HostSyncMemoryEntry,
  type HostSyncDeletedMemory,
  type HostSyncMemoryProject,
  type HostSyncProjectMetaItem,
  type SyncedModelEdits,
  type SyncUnavailableScope,
} from '@shared/config-sync-bridge'
import {
  CONFIG_SYNC_DOMAINS,
  decodeSyncItemId,
  DEFAULT_SYNC_OPTIONAL_DOMAINS,
  type ConfigSyncDomain,
  type SyncOptionalDomains,
} from '@shared/config-sync'
import { syncedModelEdits } from '@shared/model-edits'
import type { KettuBuiltinGroup } from '@shared/kettu-builtin'
import { syncedKeptRuns } from '@shared/kept-runs'
import { HANDLE, LISTING_ID, VERSION } from '@shared/market-publish'
import type { MarketServer, MarketSkill, McpRun, McpSpec, McpValue } from '@shared/marketplace'
import type { McpProjects } from '@shared/mcp-insight'
import {
  declaredSettings,
  type InstalledKettuPlugin,
  type PluginSettingValue,
} from '@shared/plugins'
import { settingTravels } from '@shared/plugin-settings'
import { normalizeMemoryProvidersConfig, type MemoryProvidersConfig } from '@shared/plugin-memory'
import {
  PROVIDER_PROTOCOLS,
  type ModelPrice,
  type ModelProvider,
  type ProviderAuthKind,
  type ProviderBudget,
  type ProviderEndpoints,
  type ProviderKind,
  type ProviderModel,
  type ProviderProtocol,
} from '@shared/providers'
import type {
  PermissionScope,
  Routine,
  RoutineOption,
  Schedule,
  TimeLimitMinutes,
} from '@shared/routines'
import { routineHoldOf } from '@shared/routine-hold'
import type { HostRelayRoute } from '@shared/remote/hosts'
import { isOwnRelayId } from '@shared/remote/relay'
import type { OwnRelayConfig, RelayRoutingMode, SettingsFile } from '@shared/settings'
import type {
  ManagedSshServer,
  SshCredentialMeta,
  SshCredentialSecret,
  SshServerTier,
  SshSignInMode,
} from '@shared/ssh-vault'
import {
  BUILTIN_THEME_ID,
  parseStandaloneThemeFile,
  serializeThemeManifest,
  THEME_ID,
  THEME_PACKAGE_MAX_BYTES,
  THEME_PACKAGE_MAX_FILES,
  themeField,
  type Theme,
  type ThemeMarketplaceSource,
} from '@shared/themes'
import type { ThemeAssetKind } from '@shared/theme-css'
import {
  validateThemeAssetBytes,
  validateThemePackage,
  type ThemePackageFile,
} from '@shared/theme-package'
import { isThemeTweakAssetPath } from '@shared/theme-protocol'
import {
  collectTweakAssetRefs,
  isEmptyThemeTweak,
  pruneEmptyThemeTweak,
  validateThemeTweak,
  type ThemeBackgroundsTweak,
  type ThemeIconsTweak,
  type ThemeTweak,
} from '@shared/theme-tweaks'
import type { WorkflowDefaultStepAgent } from '@shared/workflow'
import { keepSplitParts, splitSetting, withoutSplitParts } from './split-settings'
import { portableAtLimit, withPortableAtLimit } from './at-limit'
import { portableHostKey, type PortableHostKey } from './ssh-bookmarks'

/** 单个自定义 Skill 文件的体积上限（128 KB）。 */
export const MAX_SKILL_FILE_BYTES = 128 * 1024
/** 单个自定义 Skill 目录所有文件的总体积上限（512 KB）。 */
export const MAX_SKILL_TOTAL_BYTES = 512 * 1024
/** 单条斜杠命令 / 角色 Markdown 体积上限（128 KB）。 */
export const MAX_COMMAND_ROLE_BYTES = 128 * 1024
/** 单条 Workflow 定义体积上限（256 KB）。 */
export const MAX_WORKFLOW_SYNC_BYTES = 256 * 1024
/** Per-theme tweak sync payload cap (matches format 2 theme package budget). */
export const MAX_THEME_TWEAK_SYNC_BYTES = THEME_PACKAGE_MAX_BYTES
/** Item id prefix used for per-theme tweaks inside the `themes` sync domain. */
export const THEME_TWEAK_SYNC_PREFIX = 'tweak:'

/**
 * 允许跨机同步的 settings 白名单字段（采用点分键以便字段级 LWW 合并）。
 * What a setting here gains after a release needs a key of its own: see `SPLIT_SETTINGS`.
 */
export const PORTABLE_SETTINGS_KEYS = [
  'general.language',
  'general.defaultAgent',
  'general.defaultAgentUnset',
  'general.sendKey',
  'general.runningSend',
  'general.runningSend.choice',
  'general.restoreLastSession',
  'general.newSessionList',
  'general.confirmQuitWhileRunning',
  'general.background',
  'general.minimizeOnClose',
  'general.trayIcon',
  'general.sessionTitles',
  'general.promptSuggestions',
  'general.continueAfterLimit',
  'general.autoResumeAfterUpdate',
  'general.autoSwitchAccountOnLimit',
  'general.autoArchiveFinishedSessions',
  'general.autoArchiveFinishedBotWork',
  // Note: general.archiveInactiveConfirmedDays stays local-only, so a computer that gets this choice
  // from another archives nothing until its own user saw how many sessions would go.
  'general.archiveInactiveDays',
  'general.documentProjectFiles',
  'general.replyCards',
  'general.lightModel',
  'general.localizeUpstreamTitles',
  'general.sessionTitleConstraints',
  'general.thinkingTranslationModel',
  'appearance.theme',
  'appearance.colorTheme',
  'appearance.themeMix',
  'appearance.themeComponents',
  'appearance.trustInKettuLook',
  'appearance.appIcon',
  'appearance.appIcon.choice',
  // Note: appearance.macSyncAppBundleIcon stays local-only because writing custom icon metadata
  // onto a macOS .app bundle affects strict codesign verification and must be opted into per Mac.
  // Note: appearance.trayIconStyle and appearance.trayIconColor stay local-only so a Windows
  // colored tray choice does not overwrite a macOS monochrome template preference across machines.
  // Note: appearance.backgroundMotion and appearance.powerSaving stay local-only: they depend on
  // what each computer can spare.
  // Note: appearance.uiSize stays local-only: it depends on each computer's screen.
  'appearance.effortStyle',
  'appearance.effortGlow',
  'appearance.effortTranslated',
  'appearance.modelLine',
  'appearance.textSize',
  'appearance.codeSize',
  'appearance.codeLigatures',
  'appearance.conversationWidth',
  'appearance.codeBlockWrap',
  'appearance.codeBlockExpand',
  'appearance.newSessionGlow',
  'appearance.reduceMotion',
  'appearance.zoom',
  'appearance.alwaysOnTop',
  'appearance.sidebarStyle',
  'appearance.sidebarHover',
  'appearance.sidebarAutoFollow',
  'appearance.sidebarActivityTime',
  'appearance.closeSidePanelWithLastTab',
  'appearance.sidebarArrangement',
  'appearance.projectSort',
  'appearance.thisComputerName',
  'appearance.sidebarOrder',
  'appearance.sidebarHidden',
  'appearance.pluginSlots',
  'appearance.trayWidgets',
  'appearance.fonts',
  'thread.outlineSummaries',
  'thread.autoTranslateThoughts',
  'thread.promptCacheExpiryNotice',
  'thread.promptCacheDropNotice',
  'thread.questionLayout',
  'thread.guidedQuestions',
  'thread.autoHideFloatingBoard',
  'thread.restorePromptOnCancel',
  'thread.restoreAttachmentsOnCancel',
  'thread.autoExpandTools',
  'thread.autoExpandDepth',
  'thread.thoughtExpand',
  'thread.autoCollapseAfterTurn',
  'thread.confirmLinks',
  'thread.openLinksIn',
  'thread.alwaysOpenIn',
  'thread.webLinkPreviews',
  'notifications.permission',
  'notifications.turnEnded',
  'notifications.error',
  'notifications.routines',
  'notifications.subSessions',
  'notifications.botWork',
  'notifications.updates',
  'notifications.planLimits',
  'notifications.plugins',
  'notifications.pluginKinds',
  'notifications.sound',
  'notifications.soundTiming',
  'notifications.sounds',
  'notifications.toastDuration',
  'notifications.badge',
  'notifications.island',
  'terminal.fontSize',
  'terminal.fontFamily',
  'terminal.ctrlCopyPaste',
  'git.backgroundFetch',
  'git.newSessionWorkspace',
  'git.autoFixMaxFailures',
  'browser.defaultEngine',
  'browser.isolateTabs',
  'browser.autoCloseTabs',
  'browser.idleDetach',
  'workflow.enabled',
  'workflow.maxWorkingSteps',
  'workflow.defaultStepAgent',
  'workflow.customModels',
  'workflow.customModelTiers',
  'startModes',
  'atLimit',
  'idleSessions',
  'idleSessions.compact',
  'idleSessions.compactMinPercent',
  'idleSessions.compactLeadMinutes',
  'idleSessions.compactShortCache',
  'startedSessions',
  'bots',
  'usage.sidebar',
  'usage.limits',
  'usage.tokenUnit',
  'usage.turnDisplay',
  'usage.indicators',
  'usage.indicators.cacheHit',
  'updates.automatic',
  'updates.source',
  // Note: updates.channel stays machine-local so opting one computer into beta never switches
  // other synced computers away from stable.
  'updates.autoUpdateSafeExtensions',
  'updates.checkAgents',
  'memory.providers',
] as const

export type PortableSettingKey = (typeof PORTABLE_SETTINGS_KEYS)[number]
const PORTABLE_SETTINGS_SET = new Set<string>(PORTABLE_SETTINGS_KEYS)

/** Portable settings without a default: clearing one removes its key from the settings. */
const CLEARABLE_SETTINGS_KEYS: ReadonlySet<string> = new Set<PortableSettingKey>([
  'terminal.fontFamily',
])

/**
 * Whether a synced value marks its setting as cleared. The mark is `null` rather than a `deleted`
 * record because 0.1.94 and earlier apply it, while they would answer a `deleted` one by uploading
 * their own value again.
 */
export function isClearedSetting(key: string, value: unknown): boolean {
  return value === null && CLEARABLE_SETTINGS_KEYS.has(key)
}

const BINARY_EXTENSIONS = new Set([
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.wasm',
  '.node',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.7z',
  '.rar',
  '.dmg',
  '.pkg',
  '.msi',
  '.app',
  '.elf',
  '.class',
  '.jar',
  '.pyc',
  '.o',
  '.a',
  '.lib',
])

const SENSITIVE_NAME_RE =
  /(?:^|[_-])(?:api[_-]?key|apikey|token|secret|password|passwd|passphrase|credential|private[_-]?key|auth|authorization|bearer|cookie|session[_-]?key|gateway[_-]?key|access[_-]?key|client[_-]?secret|pat|jwt)(?:$|[_-])/i

const SENSITIVE_QUERY_KEYS = new Set([
  'api_key',
  'apikey',
  'key',
  'token',
  'access_token',
  'refresh_token',
  'secret',
  'client_secret',
  'password',
  'auth',
  'authorization',
  'bearer',
])

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /^[ \t>]*-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/m,
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----(?:(?:\\r)?\\n|\s)+(?:Proc-Type:[ \t]*[^\s\\]{1,64}(?:(?:\\r)?\\n|\s)+)?(?:DEK-Info:[ \t]*[^\s\\]{1,128}(?:(?:\\r)?\\n|\s)+)?[A-Za-z0-9+/=]{32,}/,
  /^Bearer\s+\S{8,}/i,
  /^Basic\s+[A-Za-z0-9+/=]{8,}/i,
  /^sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}/,
  /^gh[pousr]_[A-Za-z0-9]{20,}/,
  /^github_pat_[A-Za-z0-9_]{20,}/,
  /^xox[baprs]-[A-Za-z0-9-]{10,}/,
  /^AIza[0-9A-Za-z_-]{20,}/,
  /^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
]

const SENSITIVE_CLI_FLAG_RE =
  /^--?(?:api[-_]?key|token|access[-_]?token|secret|password|passwd|auth[-_]?token|bearer|client[-_]?secret)(?:=(.*))?$/i

const FORBIDDEN_SECRET_KEYS = new Set([
  'apikey',
  'api_key',
  'gatewaykey',
  'gateway_key',
  'privatekey',
  'private_key',
  'oauthtoken',
  'oauth_token',
  'oauthtokens',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'password',
  'passphrase',
  'sshkey',
  'ssh_key',
  'clientsecret',
  'client_secret',
  'secrets',
  'secretvalues',
])

const FORBIDDEN_HOST_LOCAL_KEYS = new Set([
  'memory',
  'memories',
  'conversations',
  'sessions',
  'threads',
  'worktreeroot',
  'shellpath',
  'binarypath',
  'configdir',
  'windowbounds',
  'keyfilepath',
  'agentsocketpath',
])

const FORBIDDEN_LEAK_KEYS = new Set([...FORBIDDEN_SECRET_KEYS, ...FORBIDDEN_HOST_LOCAL_KEYS])

/** 跨机归一化后的项目作用域标识（绝不含本机绝对路径）。 */
export interface PortableProjectRef {
  kind: 'repo' | 'name'
  value: string
}

export interface PortableProjectScope {
  mode: 'only' | 'except'
  targets: PortableProjectRef[]
}

export type ProjectPathNormalizer = (absolutePath: string) => PortableProjectRef | null

export interface PortableThemePackageFile {
  path: string
  dataBase64: string
}

export interface LocalThemeInput {
  id: string
  catalogVersion?: string | null
  /** 随插件附带的主题不单独同步。 */
  pluginId?: string | null
  /** 自定义主题的原始 JSON 文本或对象。 */
  rawJson?: string
  theme?: Theme
  packageFiles?: PortableThemePackageFile[]
  /** Marketplace origin when installed from the Kettu Marketplace. */
  marketplace?: ThemeMarketplaceSource
}

export interface LocalThemeTweakInput {
  themeId: string
  tweak: ThemeTweak
  cssText?: string | null
  assets?: PortableThemePackageFile[]
}

export type PortableThemeItem =
  | { kind: 'catalog'; id: string; catalogVersion: string }
  | {
      kind: 'custom'
      id: string
      theme: Theme
      packageFiles?: PortableThemePackageFile[]
      marketplace?: ThemeMarketplaceSource
    }
  | {
      kind: 'tweak'
      themeId: string
      tweak: ThemeTweak
      cssText?: string
      assets?: PortableThemePackageFile[]
    }

export interface LocalSkillFileInput {
  relativePath: string
  content: string
  isSymlink?: boolean
  isBinary?: boolean
}

export interface LocalCustomSkillInput {
  id: string
  name: string
  description: string
  agents: 'all' | AgentId[]
  on: boolean
  isSymlink?: boolean
  files: LocalSkillFileInput[]
}

export type PortableSkillItem =
  | { kind: 'builtin_disabled'; disabledBuiltinSkills: string[] }
  | {
      kind: 'ref'
      id: string
      name: string
      description: string
      source: 'catalog' | 'github' | 'kettu'
      origin: string
      version: string | null
      agents: 'all' | HarnessId[]
      on: boolean
    }
  | {
      kind: 'custom'
      id: string
      name: string
      description: string
      agents: 'all' | HarnessId[]
      on: boolean
      files: Array<{ relativePath: string; content: string }>
    }

export type PortableMcpItem =
  | {
      kind: 'kettu_builtin'
      off: HarnessId[]
      disabledGroups: KettuBuiltinGroup[]
      disabledTools: string[]
    }
  | {
      kind: 'server'
      id: string
      name: string
      title: string
      source: 'registry' | 'manual' | 'kettu'
      version: string | null
      spec: McpSpec
      agents: 'all' | HarnessId[]
      on: boolean
      run?: McpRun
      toolsOff?: string[]
      projects?: PortableProjectScope
      terminal?: boolean
      needsCredentials: boolean
      requiresLocalApproval: boolean
    }

export interface LocalWorkflowInput {
  id: string
  name: string
  description?: string
  format?: number
  content: string
  source?: { kind: 'kettu' | 'github' | 'custom'; ref?: string }
  defaultStepAgent?: WorkflowDefaultStepAgent
}

export interface PortableWorkflowItem {
  id: string
  name: string
  description: string
  format: number
  content: string
  source?: { kind: 'kettu' | 'github' | 'custom'; ref?: string }
  defaultStepAgent?: WorkflowDefaultStepAgent
}

export interface LocalCommandRoleInput {
  id: string
  kind: 'command' | 'role'
  name: string
  content: string
}

export interface PortableCommandRoleItem {
  id: string
  kind: 'command' | 'role'
  name: string
  content: string
}

export interface PortablePluginItem {
  id: string
  source: { kind: 'kettu'; id: string } | { kind: 'github'; url: string }
  name: string
  title: string
  version: string | null
  revision: string | null
  origin: string | null
  enabled: boolean
  values: Record<string, PluginSettingValue>
  toolAgents?: 'all' | HarnessId[]
  channelKinds?: Record<string, string[]>
  hasScript: boolean
  hasNativeBinary?: boolean
  permissions: string[]
  needsCredentials: boolean
}

export interface LocalBotOwnerIdentity {
  hostId: string | null
  hostName: string | null
  deviceId: string | null
}

export interface LocalBotPersonaInput {
  bot: Bot
  roleMarkdown: string
}

export interface PortableBotPersonaItem {
  kind: 'bot_persona'
  id: string
  name: string
  handle: string
  description: string
  avatar: Exclude<BotAvatar, { kind: 'image' }>
  agentId: HarnessId
  model: string | null
  effort: string | null
  roleMarkdown: string
  limits: Bot['limits']
  chatLevel?: Bot['chatLevel']
  notify?: Bot['notify']
  collab?: Bot['collab']
  showWorkInProjects?: Bot['showWorkInProjects']
  ownTools?: Bot['ownTools']
  installedTools?: boolean
  syncMode?: BotSyncMode
  homeHostId?: string | null
  homeHostName?: string | null
  homeDeviceId?: string | null
  homeClaimedAt?: number
  fromTemplate?: BotFromTemplate
}

export interface PortableRoutineItem {
  kind: 'routine'
  id: string
  name: string
  prompt: string
  agentId: HarnessId
  projectName: string | null
  options: RoutineOption[]
  trigger: { kind: 'schedule'; schedule: Schedule }
  scope: PermissionScope
  permissionMode?: Routine['permissionMode']
  allowSubsessions?: boolean
  reportPolicy?: Routine['reportPolicy']
  timeLimitMinutes: TimeLimitMinutes
  keptRunSessions: Routine['keptRunSessions']
  keepAllRunSessions?: boolean
  /** The turn that made or changed it, null for the owner's own; an older Kettu omits it. */
  hold?: Routine['hold'] | null
  /** 远端模板恒为 false，跨机应用时绝不允许自动激活重复触发。 */
  enabled: false
}

export interface PortableSshBookmarkItem {
  kind: 'ssh_bookmark'
  id: string
  alias: string
  host: string
  port: number
  username: string
  groups: string[]
  tier: SshServerTier
  note: string
  signIn?: SshSignInMode
  credentialId?: string
  jumpServerId?: string
  hostKey?: PortableHostKey
}

export interface PortableSshCredentialItem {
  kind: 'ssh_credential'
  id: string
  name: string
  authType: 'managed_key' | 'managed_password'
  keyAlgorithm?: string
  keyFingerprint?: string
  hasPassphrase?: boolean
}

export interface PortableOwnRelayItem {
  kind: 'own_relay'
  id: string
  name: string | null
  url: string
  pin: string | null
  enabled: boolean
}

export interface PortableProviderModel {
  id: string
  name?: string
  contextWindow: number | null
  maxOutputTokens?: number | null
  reasoning?: boolean
  reasoningLevels?: readonly NonNullable<ProviderModel['reasoningLevels']>[number][]
  protocols?: readonly ProviderProtocol[]
  price: ModelPrice | null
  /** The user took the price out (see `ProviderModel.priceCleared`). */
  priceCleared?: boolean
  enabled: boolean
  recommended?: boolean
  source: ProviderModel['source']
}

export interface PortableModelProviderItem {
  kind: 'model_provider'
  id: string
  name: string
  icon: string
  providerKind: ProviderKind
  presetId: string | null
  followPresetUpdates: boolean
  /** Whether the addresses are the user's own and not the preset's; 0.1.94 and earlier omit it. */
  endpointsModified?: boolean
  /** The preset's route the user chose. */
  routeId?: string
  endpoints: ProviderEndpoints
  authKind: ProviderAuthKind
  headers: Record<string, string>
  currency: string | null
  budget: ProviderBudget | null
  models: PortableProviderModel[]
  /** True once the user has ticked or unticked a model (see `ModelProvider.modelsPicked`). */
  modelsPicked?: boolean
  /** What the user edited of the models (see `ProviderModel`); 0.1.99 and earlier omit it. */
  modelEdits?: SyncedModelEdits[]
  needsCredentials: boolean
}

export type PortableOptionalItem =
  | PortableBotPersonaItem
  | PortableRoutineItem
  | PortableSshBookmarkItem
  | PortableSshCredentialItem
  | PortableModelProviderItem

/**
 * 轻量跨端客户端偏好键白名单（Desktop / Web / Mobile 共享，单对象解密即用）。
 * Never add a key. The object syncs as one item, which a released version sends back without the
 * keys it does not know, and the two versions then answer each other without end. A new setting
 * syncs through `PORTABLE_SETTINGS_KEYS`.
 */
export const CLIENT_PREFS_KEYS = [
  'general.language',
  'general.defaultAgent',
  'general.sendKey',
  'appearance.theme',
  'appearance.colorTheme',
  'appearance.themeMix',
  'appearance.effortStyle',
  'appearance.effortGlow',
  'appearance.textSize',
  'appearance.codeSize',
  'appearance.conversationWidth',
  'appearance.zoom',
  'appearance.reduceMotion',
  'appearance.sidebarActivityTime',
  'usage.tokenUnit',
  'usage.indicators',
] as const

export type PortableMemoryItem = HostSyncMemoryEntry

export interface PortableProviderKeyItem {
  kind: 'provider_key'
  providerId: string
  apiKey: string
  /** The addresses the key was entered for; absent when unknown, as from 0.1.94 and earlier. */
  addresses?: string[]
}

export type PortableSecretItem =
  | PortableProviderKeyItem
  | { kind: 'mcp_values'; serverId: string; values: Record<string, string> }
  | { kind: 'mcp_oauth'; serverId: string; state: string }
  | { kind: 'agent_env'; agentId: string; env: Record<string, string> }
  | { kind: 'plugin_secret'; pluginId: string; values: Record<string, string> }
  | { kind: 'bot_webhook_secret'; entryId: string; secret: string }
  | { kind: 'bot_channel_secret'; connectionId: string; values: Record<string, string> }
  | { kind: 'ssh_secret'; credentialId: string; secret: SshCredentialSecret }
  | { kind: 'own_relay_key'; relayId?: string; accessKey: string }
  | { kind: 'cloudflare_token'; apiToken: string }

export type PortableHostsNetworkItem =
  | PortableSshBookmarkItem
  | PortableSshCredentialItem
  | PortableOwnRelayItem
  | {
      kind: 'relay_prefs'
      relayRegions?: string[] | null
      ownRelayEnabled?: boolean
      ownRelayUrl?: string | null
      ownRelayPin?: string | null
      ownRelays?: OwnRelayConfig[]
      relayMode?: RelayRoutingMode
      officialRelay?: boolean
      communityRelay?: boolean
      relayOrder?: string[]
      webhookRelayId?: string | null
      allowUserForwards?: boolean
      allowLanForwards?: boolean
      inboxRequireConfirm?: boolean
      inboxMinFreeBytes?: number
    }
  | {
      kind: 'host_alias'
      hostId: string
      displayName?: string | null
      relayRoute?: HostRelayRoute
    }

export type PortableTasksBoardItem = HostSyncProjectMetaItem

export interface PortableClientPrefsItem {
  kind: 'client_prefs'
  fields: Record<string, unknown>
}

/** 仅允许经显式 `secrets` 域端到端加密（HKDF 独立子密钥）的凭据库输入。 */
export interface LocalSecretsVaultInput {
  providerKeys?: Record<string, string>
  /** The addresses each provider key was entered for, where known. */
  providerKeyAddresses?: Record<string, string[]>
  mcpValues?: Record<string, Record<string, string>>
  mcpOauth?: Record<string, string>
  agentEnv?: Record<string, Record<string, string>>
  pluginSecrets?: Record<string, Record<string, string>>
  botWebhookSecrets?: Record<string, string>
  botChannelSecrets?: Record<string, Record<string, string>>
  sshSecrets?: Record<string, SshCredentialSecret>
  /** Legacy single self-hosted relay key (kept for older sync adapters). */
  ownRelayKey?: string | null
  /** Per-ID self-hosted relay access keys synced as `service:own-relay-key:<id>`. */
  ownRelayKeys?: Record<string, string>
  cloudflareToken?: string | null
}

/** 跨机可移植主机/网络/中继偏好输入（严禁含主机/设备私钥或中继密钥）。 */
export interface LocalHostsNetworkInput {
  sshBookmarks?: ManagedSshServer[]
  sshCredentials?: SshCredentialMeta[]
  ownRelays?: OwnRelayConfig[]
  relayPrefs?: {
    relayRegions?: string[] | null
    ownRelayEnabled?: boolean
    ownRelayUrl?: string | null
    ownRelayPin?: string | null
    ownRelays?: OwnRelayConfig[]
    relayMode?: RelayRoutingMode
    officialRelay?: boolean
    communityRelay?: boolean
    relayOrder?: string[]
    webhookRelayId?: string | null
    allowUserForwards?: boolean
    allowLanForwards?: boolean
    inboxRequireConfirm?: boolean
    inboxMinFreeBytes?: number
  }
  hostAliases?: Array<{
    hostId: string
    displayName?: string | null
    relayRoute?: HostRelayRoute
  }>
}

/** 本机待同步的原始输入集合（允许混入非白名单字段，提供器负责全部剥离）。 */
export interface LocalSyncInput {
  settings?: Partial<SettingsFile> | Record<string, unknown>
  themes?: LocalThemeInput[]
  /** Per-theme user tweaks (including built-in `kettu`) synced under the `themes` domain. */
  themeTweaks?: LocalThemeTweakInput[]
  skills?: {
    disabledBuiltinSkills?: string[]
    refs?: MarketSkill[]
    custom?: LocalCustomSkillInput[]
  }
  mcp?: {
    kettuBuiltin?: {
      off?: AgentId[]
      disabledGroups?: KettuBuiltinGroup[]
      disabledTools?: string[]
      external?: unknown
    }
    servers?: MarketServer[]
  }
  workflows?: LocalWorkflowInput[]
  commandsRoles?: LocalCommandRoleInput[]
  plugins?: ReadonlyArray<InstalledKettuPlugin | HostSyncInstalledPlugin>
  recoveringPluginIds?: string[]
  optional?: {
    botPersonas?: LocalBotPersonaInput[]
    botOwner?: LocalBotOwnerIdentity
    routines?: Routine[]
    sshBookmarks?: ManagedSshServer[]
    sshCredentials?: SshCredentialMeta[]
    modelProviders?: ModelProvider[]
  }
  /** 结构化全量记忆输入（Global / Project / Bot），导出至 `memory` 域。 */
  memories?: HostSyncMemoryEntry[]
  /** The memories that are gone because they were deleted. */
  deletedMemories?: HostSyncDeletedMemory[]
  /** The open projects, by which a memory from another computer finds its own. */
  memoryProjects?: HostSyncMemoryProject[]
  /** Memory backend routing config (`defaultBackend` + `layerOverrides`), exported under `settings`. */
  memoryProviders?: MemoryProvidersConfig
  /** 结构化 E2EE 凭据库输入，仅导出至独立 HKDF 子密钥加密的 `secrets` 域。 */
  secretsVault?: LocalSecretsVaultInput
  /** 结构化主机/SSH/中继偏好输入，导出至 `hosts-network` 域。 */
  hostsNetwork?: LocalHostsNetworkInput
  /** 结构化项目元数据与看板排序输入，导出至 `tasks-board` 域。 */
  tasksBoard?: HostSyncProjectMetaItem[]
  /** 当前轮次未能从 agent-host 或本地密钥库成功读取的子域列表（用于阻止误删云端对象）。 */
  unavailableScopes?: readonly SyncUnavailableScope[]
  /** 本地主题目录中存在文件但解析/读取失败的主题 ID 列表（阻止下次同步误推删除墓碑）。 */
  failedThemeIds?: readonly string[]
  /** Local collection items that failed to read with non-ENOENT errors (shielded from deletion tombstones). */
  failedItems?: readonly FailedSyncItem[]
  /** 以下红线数据即使意外传入也必须被彻底忽略。 */
  memory?: unknown
  conversations?: unknown
  sessions?: unknown
  threads?: unknown
  sshSecrets?: unknown
  credentials?: unknown
}

export interface SyncProviderOptions {
  enabledDomains?: readonly ConfigSyncDomain[]
  optionalDomains?: Partial<SyncOptionalDomains>
  projectNormalizer?: ProjectPathNormalizer
  maxSkillFileBytes?: number
  maxSkillTotalBytes?: number
  maxCommandRoleBytes?: number
  maxWorkflowBytes?: number
  maxThemeTweakBytes?: number
}

export interface SkippedSensitiveSyncItem {
  domain: ConfigSyncDomain
  itemId: string
}

export function memoryItemId({
  layer,
  id,
  projectKey,
  botId,
}: Pick<HostSyncMemoryEntry, 'layer' | 'id' | 'projectKey' | 'botId'>): string {
  if (layer === 'global') return `global:${id}`
  return layer === 'project'
    ? `project:${projectKey || 'default'}:${id}`
    : `bot:${botId || 'default'}:${id}`
}

export interface ExportedSyncItems {
  settings: Record<string, unknown>
  themes: Record<string, PortableThemeItem>
  skills: Record<string, PortableSkillItem>
  mcp: Record<string, PortableMcpItem>
  workflows: Record<string, PortableWorkflowItem>
  'commands-roles': Record<string, PortableCommandRoleItem>
  plugins: Record<string, PortablePluginItem>
  /** Local inventory gaps used only when deciding whether to send a plugin deletion. */
  recoveringPluginIds?: string[]
  optional: Record<string, PortableOptionalItem>
  memory: Record<string, PortableMemoryItem>
  secrets: Record<string, PortableSecretItem>
  'hosts-network': Record<string, PortableHostsNetworkItem>
  'tasks-board': Record<string, PortableTasksBoardItem>
  'client-prefs': Record<string, PortableClientPrefsItem>
  warnings: string[]
  /** 仅当存在未能读取的托管子域时附带，用于提醒同步管理器跳过对应子域的删除检测。 */
  unavailableScopes?: SyncUnavailableScope[]
  /** 仅当本地存在加载失败的主题文件时附带，用于跳过对应主题的删除墓碑判定。 */
  failedThemeIds?: string[]
  /** Local collection items that failed to read with non-ENOENT errors (shielded from deletion tombstones). */
  failedItems?: FailedSyncItem[]
  /** Items on disk that cannot be exported (secret-like content or size) so sync never tombstones remote copies. */
  skippedSensitiveItems?: SkippedSensitiveSyncItem[]
  /** The memories that are gone because they were deleted. */
  deletedMemories?: HostSyncDeletedMemory[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function defaultProjectNormalizer(absolutePath: string): PortableProjectRef | null {
  const cleaned = absolutePath.replace(/\\/g, '/').replace(/\/+$/, '')
  const name = basename(cleaned).trim()
  if (!name || name === '.' || name === '..' || name === '/') return null
  return { kind: 'name', value: name }
}

const AGENT_ENV_PREFIX = 'agent-env:'

/** Whether a secret is the environment of an agent added on some device, which never syncs. */
export function isAddedAgentEnv(itemId: string): boolean {
  const logical = decodeSyncItemId(itemId) ?? itemId
  return (
    logical.startsWith(AGENT_ENV_PREFIX) && !isPortableAgent(logical.slice(AGENT_ENV_PREFIX.length))
  )
}

function filterPortableAgents(agents: 'all' | AgentId[]): 'all' | HarnessId[] {
  return agents === 'all' ? 'all' : [...new Set(agents.filter(isPortableAgent))]
}

function agentOfModelKey(key: string): string {
  const colon = key.indexOf(':')
  return colon < 0 ? key : key.slice(0, colon)
}

/** The settings kept as one item per agent, with how an item's key names its agent. */
const AGENT_KEYED_SETTINGS: ReadonlyMap<string, (itemKey: string) => string> = new Map<
  PortableSettingKey,
  (itemKey: string) => string
>([
  ['startModes', (itemKey) => itemKey],
  ['atLimit', (itemKey) => itemKey],
  ['workflow.customModels', (itemKey) => itemKey],
  ['workflow.customModelTiers', agentOfModelKey],
])

/** The items of an agent-keyed setting that sync (`portable`), or those that stay on this device. */
function agentItems(
  value: Record<string, unknown>,
  agentOf: (itemKey: string) => string,
  portable: boolean,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(([itemKey]) => isPortableAgent(agentOf(itemKey)) === portable),
  )
}

function sanitizePinnedAgentObject(value: unknown): unknown {
  if (!isRecord(value)) return undefined
  if (value.mode === 'pinned') {
    const agentId = value.agentId
    if (typeof agentId !== 'string' || !isHarnessId(agentId)) return undefined
  }
  return cloneJson(value)
}

function getNestedValue(root: Record<string, unknown>, dottedKey: string): unknown {
  const parts = dottedKey.split('.')
  let current: unknown = root
  for (const part of parts) {
    if (!isRecord(current) || !Object.hasOwn(current, part)) return undefined
    current = current[part]
  }
  return current
}

function setNestedValue(root: Record<string, unknown>, dottedKey: string, value: unknown): void {
  const parts = dottedKey.split('.')
  let current = root
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]!
    const next = current[part]
    if (!isRecord(next)) {
      const created: Record<string, unknown> = {}
      current[part] = created
      current = created
    } else {
      current = next
    }
  }
  current[parts[parts.length - 1]!] = cloneJson(value)
}

/**
 * 严格按白名单从 `SettingsFile` 中提取可跨机移植的偏好设置，自动剥离窗口坐标、本机路径、
 * 代理、直连端口、本地模式开关、开机自启、诊断状态及本机添加 Agent 的随机 ID。
 */
export function extractPortableSettings(
  settings: Partial<SettingsFile> | Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!settings || !isRecord(settings)) return {}
  const out: Record<string, unknown> = {}

  for (const key of PORTABLE_SETTINGS_KEYS) {
    const split = splitSetting(key)
    const raw = split
      ? split.read(getNestedValue(settings, split.parent))
      : getNestedValue(settings, key)
    if (raw === undefined) {
      // Only a missing key is cleared: a value that cannot leave this device is left out instead.
      if (
        CLEARABLE_SETTINGS_KEYS.has(key) &&
        isRecord(getNestedValue(settings, key.slice(0, key.lastIndexOf('.'))))
      ) {
        out[key] = null
      }
      continue
    }

    if (key === 'general.defaultAgent') {
      if (raw === null) {
        out[key] = null
      } else if (typeof raw === 'string' && isHarnessId(raw)) {
        out[key] = raw
      }
      continue
    }

    if (
      key === 'general.lightModel' ||
      key === 'general.thinkingTranslationModel' ||
      key === 'workflow.defaultStepAgent'
    ) {
      const sanitized = sanitizePinnedAgentObject(raw)
      if (sanitized !== undefined) out[key] = sanitized
      continue
    }

    const agentOf = AGENT_KEYED_SETTINGS.get(key)
    if (agentOf) {
      if (isRecord(raw)) {
        out[key] =
          key === 'atLimit' ? portableAtLimit(raw) : cloneJson(agentItems(raw, agentOf, true))
      }
      continue
    }

    if (key === 'memory.providers') {
      if (!isRecord(raw)) continue
      out[key] = normalizeMemoryProvidersConfig(raw)
      continue
    }

    const value = withoutSplitParts(key, raw)
    if (value !== undefined) out[key] = cloneJson(value)
  }

  return out
}

/**
 * 将经过校验的便携设置映射合并回目标机当前 `SettingsFile`，不触碰目标机任何本机绑定字段。
 */
export function applyPortableSettings<T extends Record<string, unknown>>(
  currentSettings: T,
  portable: Record<string, unknown>,
): T {
  const next = cloneJson(currentSettings)
  // A part goes into its setting after the setting itself.
  const entries = Object.entries(portable).toSorted(
    ([a], [b]) => Number(splitSetting(a) !== undefined) - Number(splitSetting(b) !== undefined),
  )
  for (const [key, value] of entries) {
    if (!PORTABLE_SETTINGS_SET.has(key) || value === undefined) continue
    const split = splitSetting(key)
    if (split) {
      const setting = getNestedValue(next, split.parent)
      if (setting !== undefined) setNestedValue(next, split.parent, split.with(setting, value))
      continue
    }
    const agentOf = AGENT_KEYED_SETTINGS.get(key)
    if (agentOf && isRecord(value)) {
      const current = getNestedValue(next, key)
      if (key === 'atLimit') {
        setNestedValue(next, key, withPortableAtLimit(isRecord(current) ? current : {}, value))
        continue
      }
      setNestedValue(next, key, {
        ...agentItems(value, agentOf, true),
        ...(isRecord(current) ? agentItems(current, agentOf, false) : {}),
      })
      continue
    }
    setNestedValue(next, key, keepSplitParts(key, value, getNestedValue(next, key)))
  }
  return next
}

/** 检测键名（环境变量名、HTTP 请求头、插件设置键）是否疑似敏感凭据。 */
export function isSensitiveFieldName(name: string): boolean {
  const trimmed = name.trim()
  return FORBIDDEN_SECRET_KEYS.has(trimmed.toLowerCase()) || SENSITIVE_NAME_RE.test(trimmed)
}

/** 检测字符串值是否呈现私钥、Bearer/Basic 鉴权或常见 API 密钥格式特征。 */
export function looksLikeSecretValue(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed) return false
  return SECRET_VALUE_PATTERNS.some((re) => re.test(trimmed))
}

/** 剥离 URL 中的 userinfo 与敏感查询参数；返回脱敏后 URL 及是否发生了凭据剥离。 */
export function sanitizeUrlSecrets(rawUrl: string): { url: string; stripped: boolean } {
  try {
    const parsed = new URL(rawUrl)
    let stripped = false
    if (parsed.username || parsed.password) {
      parsed.username = ''
      parsed.password = ''
      stripped = true
    }
    const keysToDelete: string[] = []
    parsed.searchParams.forEach((val, key) => {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase()) || looksLikeSecretValue(val)) {
        keysToDelete.push(key)
      }
    })
    for (const key of keysToDelete) {
      parsed.searchParams.delete(key)
      stripped = true
    }
    return { url: parsed.toString(), stripped }
  } catch {
    return { url: rawUrl, stripped: false }
  }
}

function sanitizeMcpValues(values: readonly McpValue[]): {
  values: McpValue[]
  needsCredentials: boolean
} {
  let needsCredentials = false
  const out: McpValue[] = []
  for (const entry of values) {
    if ('input' in entry && entry.input) {
      if (entry.secret) needsCredentials = true
      out.push({
        name: entry.name,
        input: true,
        secret: entry.secret,
        required: entry.required,
        ...(entry.description !== undefined ? { description: entry.description } : {}),
        ...(entry.prefix !== undefined ? { prefix: entry.prefix } : {}),
        ...(entry.title !== undefined ? { title: entry.title } : {}),
        ...(entry.kind !== undefined ? { kind: entry.kind } : {}),
        ...(entry.default !== undefined && !entry.secret ? { default: entry.default } : {}),
        ...(entry.min !== undefined ? { min: entry.min } : {}),
        ...(entry.max !== undefined ? { max: entry.max } : {}),
      })
      continue
    }
    const fixed = entry as { name: string; value: string }
    if (isSensitiveFieldName(fixed.name) || looksLikeSecretValue(fixed.value)) {
      needsCredentials = true
      out.push({
        name: fixed.name,
        input: true,
        secret: true,
        required: true,
      })
    } else {
      out.push({ name: fixed.name, value: fixed.value })
    }
  }
  return { values: out, needsCredentials }
}

function sanitizeStdioArgs(args: readonly string[]): { args: string[]; stripped: boolean } {
  const out: string[] = []
  let stripped = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    const match = SENSITIVE_CLI_FLAG_RE.exec(arg)
    if (match) {
      if (match[1] !== undefined) {
        const flagName = arg.slice(0, arg.indexOf('='))
        out.push(`${flagName}=<REDACTED>`)
        stripped = true
      } else {
        out.push(arg)
        if (i + 1 < args.length) {
          out.push('<REDACTED>')
          i++
          stripped = true
        }
      }
      continue
    }
    if (looksLikeSecretValue(arg)) {
      out.push('<REDACTED>')
      stripped = true
      continue
    }
    out.push(arg)
  }
  return { args: out, stripped }
}

function normalizeProjectScope(
  projects: McpProjects | undefined,
  normalizer: ProjectPathNormalizer,
): PortableProjectScope | undefined {
  if (!projects) return undefined
  const seen = new Set<string>()
  const targets: PortableProjectRef[] = []
  for (const path of projects.paths) {
    const ref = normalizer(path)
    if (!ref) continue
    const key = `${ref.kind}:${ref.value}`
    if (!seen.has(key)) {
      seen.add(key)
      targets.push(ref)
    }
  }
  if (targets.length === 0) return undefined
  return { mode: projects.mode, targets }
}

/** 脱敏单个 MCP 服务器定义，剥离全部密钥、敏感头、OAuth 令牌与本机导入路径。 */
export function sanitizeMcpServer(
  server: MarketServer,
  normalizer: ProjectPathNormalizer = defaultProjectNormalizer,
): Extract<PortableMcpItem, { kind: 'server' }> | null {
  if (server.source === 'plugin') return null
  let needsCredentials = false
  let sanitizedSpec: McpSpec

  if (server.spec.type === 'http') {
    const { url, stripped: urlStripped } = sanitizeUrlSecrets(server.spec.url)
    const { values: headers, needsCredentials: headerNeedsCreds } = sanitizeMcpValues(
      server.spec.headers,
    )
    if (urlStripped || headerNeedsCreds || server.spec.oauth) {
      needsCredentials = true
    }
    sanitizedSpec = {
      type: 'http',
      transport: server.spec.transport,
      url,
      headers,
      ...(server.spec.oauth ? { oauth: { flow: server.spec.oauth.flow } } : {}),
    }
  } else {
    const { values: env, needsCredentials: envNeedsCreds } = sanitizeMcpValues(server.spec.env)
    const { args, stripped: argsStripped } = sanitizeStdioArgs(server.spec.args)
    if (envNeedsCreds || argsStripped) needsCredentials = true
    sanitizedSpec = {
      type: 'stdio',
      command: server.spec.command,
      args,
      env,
      ...(server.spec.runtime ? { runtime: server.spec.runtime } : {}),
    }
  }

  const projects = normalizeProjectScope(server.projects, normalizer)
  return {
    kind: 'server',
    id: server.id,
    name: server.name,
    title: server.title,
    source: server.source,
    version: server.version,
    spec: sanitizedSpec,
    agents: filterPortableAgents(server.agents),
    on: Boolean(server.on),
    ...(server.run ? { run: cloneJson(server.run) } : {}),
    ...(server.toolsOff && server.toolsOff.length > 0 ? { toolsOff: [...server.toolsOff] } : {}),
    ...(projects ? { projects } : {}),
    ...(server.terminal !== undefined ? { terminal: Boolean(server.terminal) } : {}),
    needsCredentials,
    requiresLocalApproval: sanitizedSpec.type === 'stdio',
  }
}

function sanitizeMarketplaceSource(
  raw: ThemeMarketplaceSource | undefined,
): ThemeMarketplaceSource | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  if (
    typeof raw.listingId !== 'string' ||
    !LISTING_ID.test(raw.listingId) ||
    typeof raw.version !== 'string' ||
    !VERSION.test(raw.version)
  ) {
    return undefined
  }
  const handle = typeof raw.handle === 'string' && HANDLE.test(raw.handle) ? raw.handle : undefined
  return {
    listingId: raw.listingId,
    version: raw.version,
    ...(handle ? { handle } : {}),
    ...(raw.official === true ? { official: true } : {}),
  }
}

/** Validates and exports a portable theme entry (catalog reference, format 1 file, or format 2 package). */
export function sanitizeThemeItem(
  input: LocalThemeInput,
): Exclude<PortableThemeItem, { kind: 'tweak' }> | null {
  if (input.pluginId) return null
  if (!THEME_ID.test(input.id) || input.id === BUILTIN_THEME_ID) return null
  if (input.catalogVersion && !input.rawJson && !input.theme && !input.packageFiles?.length) {
    const version = themeField('version', input.catalogVersion)
    if (version === null) return null
    return { kind: 'catalog', id: input.id, catalogVersion: version }
  }
  const marketplace = sanitizeMarketplaceSource(input.marketplace)
  if (input.packageFiles && input.packageFiles.length > 0) {
    if (input.packageFiles.length > THEME_PACKAGE_MAX_FILES) return null
    let totalBytes = 0
    const files: ThemePackageFile[] = []
    for (const file of input.packageFiles) {
      if (typeof file.path !== 'string' || typeof file.dataBase64 !== 'string') return null
      const estimated = Math.floor((file.dataBase64.length * 3) / 4)
      if (totalBytes + estimated > THEME_PACKAGE_MAX_BYTES + 4) return null
      const data = Buffer.from(file.dataBase64, 'base64')
      totalBytes += data.byteLength
      if (totalBytes > THEME_PACKAGE_MAX_BYTES) return null
      files.push({ path: file.path, data })
    }
    const checked = validateThemePackage(files)
    if (!checked.ok) return null
    return {
      kind: 'custom',
      id: input.id,
      theme: checked.pkg.theme,
      packageFiles: checked.pkg.files.map((f) => ({
        path: f.path,
        dataBase64: Buffer.from(f.data).toString('base64'),
      })),
      ...(marketplace ? { marketplace } : {}),
    }
  }
  const rawSource = input.rawJson ?? (input.theme ? serializeThemeManifest(input.theme) : null)
  if (!rawSource) return null
  const parsed = parseStandaloneThemeFile(rawSource)
  if (!parsed.ok) return null
  return {
    kind: 'custom',
    id: input.id,
    theme: parsed.theme,
    ...(marketplace ? { marketplace } : {}),
  }
}

function stripDroppedAssetsFromBackgrounds(
  backgrounds: ThemeBackgroundsTweak | undefined,
  dropped: ReadonlySet<string>,
): ThemeBackgroundsTweak | undefined {
  if (!backgrounds) return undefined
  const out: ThemeBackgroundsTweak = {}
  for (const [region, patch] of Object.entries(backgrounds)) {
    if (patch === null) {
      out[region as keyof ThemeBackgroundsTweak] = null
      continue
    }
    if (!patch) continue
    if (patch.src && dropped.has(patch.src)) continue
    out[region as keyof ThemeBackgroundsTweak] = { ...patch }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function stripDroppedAssetsFromIcons(
  icons: ThemeIconsTweak | undefined,
  dropped: ReadonlySet<string>,
): ThemeIconsTweak | undefined {
  if (!icons) return undefined
  const out: ThemeIconsTweak = {}
  if (icons.app !== undefined && (icons.app === null || !dropped.has(icons.app))) {
    out.app = icons.app
  }
  if (icons.tray !== undefined && (icons.tray === null || !dropped.has(icons.tray))) {
    out.tray = icons.tray
  }
  for (const group of ['ui', 'files', 'folders'] as const) {
    const map = icons[group]
    if (!map) continue
    const next: Record<string, string | null> = {}
    for (const [k, v] of Object.entries(map)) {
      if (v === null || !dropped.has(v)) next[k] = v
    }
    if (Object.keys(next).length > 0) out[group] = next
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function stripDroppedTweakAssets(tweak: ThemeTweak, dropped: ReadonlySet<string>): ThemeTweak {
  if (dropped.size === 0) return tweak
  const copy = cloneJson(tweak)
  if (copy.fonts?.faces) {
    const removedFamilies = new Set<string>()
    copy.fonts.faces = copy.fonts.faces.filter((face) => {
      if (!dropped.has(face.src)) return true
      removedFamilies.add(face.family)
      return false
    })
    if (copy.fonts.faces.length === 0) delete copy.fonts.faces
    for (const role of ['ui', 'prose', 'code', 'heading'] as const) {
      const val = copy.fonts[role]
      if (val && removedFamilies.has(val)) delete copy.fonts[role]
    }
  }
  copy.backgrounds = stripDroppedAssetsFromBackgrounds(copy.backgrounds, dropped)
  copy.icons = stripDroppedAssetsFromIcons(copy.icons, dropped)
  if (copy.sounds) {
    for (const [scenario, val] of Object.entries(copy.sounds)) {
      if (typeof val === 'string' && dropped.has(val)) {
        delete copy.sounds[scenario as keyof typeof copy.sounds]
      }
    }
  }
  for (const mode of ['light', 'dark'] as const) {
    const variant = copy[mode]
    if (!variant) continue
    if (typeof variant.code === 'string' && dropped.has(variant.code)) {
      delete variant.code
    }
    variant.backgrounds = stripDroppedAssetsFromBackgrounds(variant.backgrounds, dropped)
    variant.icons = stripDroppedAssetsFromIcons(variant.icons, dropped)
  }
  return pruneEmptyThemeTweak(copy)
}

/** Validates and exports a portable per-theme tweak entry, gracefully bounding oversized assets. */
export function sanitizeThemeTweakItem(
  input: LocalThemeTweakInput,
  options: { maxBytes?: number; warnings?: string[] } = {},
): Extract<PortableThemeItem, { kind: 'tweak' }> | null {
  if (!THEME_ID.test(input.themeId)) return null
  if (!isRecord(input.tweak)) return null

  const maxBytes = Math.min(THEME_PACKAGE_MAX_BYTES, options.maxBytes ?? MAX_THEME_TWEAK_SYNC_BYTES)
  const rawCss =
    typeof input.cssText === 'string' && input.cssText.trim().length > 0 ? input.cssText : undefined
  const baseTextBytes =
    Buffer.byteLength(JSON.stringify(input.tweak), 'utf8') +
    (rawCss ? Buffer.byteLength(rawCss, 'utf8') : 0)
  if (baseTextBytes > maxBytes) {
    options.warnings?.push(`Skipped oversized theme tweak for ${input.themeId}`)
    return null
  }

  let totalBytes = baseTextBytes
  const keptAssets: PortableThemePackageFile[] = []
  const tweakAssetsMap = new Map<string, ThemeAssetKind>()
  const droppedAssets = new Set<string>()
  const rawAssets = Array.isArray(input.assets) ? input.assets : []

  for (const file of rawAssets) {
    if (!file || typeof file.path !== 'string' || typeof file.dataBase64 !== 'string') return null
    if (!isThemeTweakAssetPath(file.path)) return null
    if (keptAssets.length >= THEME_PACKAGE_MAX_FILES - 2) {
      droppedAssets.add(file.path)
      options.warnings?.push(`Skipped theme tweak asset over file limit: ${file.path}`)
      continue
    }
    const estimated = Math.floor((file.dataBase64.length * 3) / 4)
    if (totalBytes + estimated > maxBytes + 4) {
      droppedAssets.add(file.path)
      options.warnings?.push(
        `Skipped oversized theme tweak asset for ${input.themeId}: ${file.path}`,
      )
      continue
    }
    const data = Buffer.from(file.dataBase64, 'base64')
    if (totalBytes + data.byteLength > maxBytes) {
      droppedAssets.add(file.path)
      options.warnings?.push(
        `Skipped oversized theme tweak asset for ${input.themeId}: ${file.path}`,
      )
      continue
    }
    const checkedAsset = validateThemeAssetBytes(file.path, data)
    if (!checkedAsset.ok) return null
    totalBytes += data.byteLength
    tweakAssetsMap.set(file.path, checkedAsset.kind)
    keptAssets.push({ path: file.path, dataBase64: data.toString('base64') })
  }

  const candidateTweak = stripDroppedTweakAssets(input.tweak, droppedAssets)
  let candidateCss = rawCss
  if (candidateCss && droppedAssets.size > 0) {
    const cssRefs = collectTweakAssetRefs({ version: 1 }, candidateCss)
    if ([...cssRefs].some((asset) => droppedAssets.has(asset))) {
      options.warnings?.push(
        `Skipped tweak CSS for ${input.themeId} because it references an oversized asset`,
      )
      candidateCss = undefined
    }
  }

  const checked = validateThemeTweak(candidateTweak, {
    file: 'tweak.json',
    ...(input.themeId === BUILTIN_THEME_ID
      ? { availableAssets: tweakAssetsMap }
      : { tweakAssets: tweakAssetsMap }),
    cssText: candidateCss ?? null,
  })
  if (!checked.ok) return null

  const cleanCss = candidateCss && candidateCss.trim().length > 0 ? candidateCss : undefined
  if (isEmptyThemeTweak(checked.tweak) && !cleanCss) return null

  // Keep only tweak assets actually referenced by the sanitized tweak or CSS.
  const referenced = collectTweakAssetRefs(checked.tweak, cleanCss)
  const finalAssets = keptAssets.filter((file) => referenced.has(file.path))

  return {
    kind: 'tweak',
    themeId: input.themeId,
    tweak: checked.tweak,
    ...(cleanCss ? { cssText: cleanCss } : {}),
    ...(finalAssets.length > 0 ? { assets: finalAssets } : {}),
  }
}

function normalizeSafeRelativePath(rawPath: string): string | null {
  const normalized = rawPath.replace(/\\/g, '/').trim()
  if (
    !normalized ||
    normalized.startsWith('/') ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.includes('\0')
  ) {
    return null
  }
  const segments = normalized.split('/')
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) return null
  return segments.join('/')
}

function isDisallowedBinaryFile(
  relativePath: string,
  content: string,
  isBinary?: boolean,
): boolean {
  if (isBinary) return true
  if (content.includes('\0')) return true
  const lower = relativePath.toLowerCase()
  const dot = lower.lastIndexOf('.')
  if (dot >= 0 && BINARY_EXTENSIONS.has(lower.slice(dot))) return true
  return false
}

/** 校验并导出用户自建 Skill 纯文本包，严格拦截符号链接、路径穿越、二进制文件与体积超限。 */
export function sanitizeCustomSkill(
  input: LocalCustomSkillInput,
  options: { maxFileBytes?: number; maxTotalBytes?: number } = {},
): Extract<PortableSkillItem, { kind: 'custom' }> | null {
  if (input.isSymlink) return null
  const maxFileBytes = options.maxFileBytes ?? MAX_SKILL_FILE_BYTES
  const maxTotalBytes = options.maxTotalBytes ?? MAX_SKILL_TOTAL_BYTES
  let totalBytes = 0
  const files: Array<{ relativePath: string; content: string }> = []

  for (const file of input.files) {
    if (file.isSymlink) return null
    const safePath = normalizeSafeRelativePath(file.relativePath)
    if (!safePath) return null
    if (isDisallowedBinaryFile(safePath, file.content, file.isBinary)) return null
    const byteLen = Buffer.byteLength(file.content, 'utf8')
    if (byteLen > maxFileBytes) return null
    totalBytes += byteLen
    if (totalBytes > maxTotalBytes) return null
    files.push({ relativePath: safePath, content: file.content })
  }

  if (files.length === 0) return null
  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
  return {
    kind: 'custom',
    id: input.id,
    name: input.name,
    description: input.description,
    agents: filterPortableAgents(input.agents),
    on: Boolean(input.on),
    files,
  }
}

/** 导出便携插件条目：彻底排除本机开发目录插件与所有密钥设置项。 */
export function sanitizePluginItem(
  plugin: InstalledKettuPlugin | HostSyncInstalledPlugin,
): PortablePluginItem | null {
  if (plugin.development || plugin.source.kind === 'local' || plugin.source.kind === 'git')
    return null

  let source: PortablePluginItem['source']
  if (plugin.source.kind === 'kettu') {
    source = { kind: 'kettu', id: plugin.source.id }
  } else {
    const { url } = sanitizeUrlSecrets(plugin.source.url)
    source = { kind: 'github', url }
  }

  const declared = plugin.contents ? declaredSettings(plugin.contents) : []
  const secretSettingKeys = new Set<string>(
    declared.filter((setting) => setting.type === 'secret').map((setting) => setting.key),
  )
  // A path, an agent or a shortcut is this computer's own.
  const localKeys = new Set(
    declared.filter((setting) => !settingTravels(setting.type)).map((setting) => setting.key),
  )

  const cleanValues: Record<string, PluginSettingValue> = {}
  let strippedSecretSetting = false
  for (const [key, val] of Object.entries(plugin.values ?? {})) {
    if (secretSettingKeys.has(key) || isSensitiveFieldName(key)) {
      strippedSecretSetting = true
      continue
    }
    if (localKeys.has(key) || val === null) continue
    const texts = Array.isArray(val) ? val : typeof val === 'string' ? [val] : []
    if (texts.some((text) => looksLikeSecretValue(text))) {
      strippedSecretSetting = true
      continue
    }
    cleanValues[key] = val
  }

  const needsCredentials =
    strippedSecretSetting || secretSettingKeys.size > 0 || (plugin.secretsSet?.length ?? 0) > 0

  const hasNativeBinary =
    ('hasNativeBinary' in plugin && plugin.hasNativeBinary === true) ||
    plugin.contents?.native === true ||
    (plugin.contents?.servers ?? []).some((server) => server.type === 'stdio')

  const stableId = source.kind === 'kettu' ? `kettu:${source.id}` : `github:${source.url}`

  return {
    id: stableId,
    source,
    name: plugin.contents.name,
    title: plugin.contents.title,
    version: plugin.contents.version,
    revision: plugin.revision,
    origin: plugin.origin,
    enabled: Boolean(plugin.enabled),
    values: cleanValues,
    ...(plugin.toolAgents !== undefined
      ? { toolAgents: filterPortableAgents(plugin.toolAgents) }
      : {}),
    ...(plugin.channelKinds ? { channelKinds: cloneJson(plugin.channelKinds) } : {}),
    hasScript: plugin.contents.script !== null,
    ...(hasNativeBinary ? { hasNativeBinary: true } : {}),
    permissions: [...(plugin.contents.permissions ?? [])],
    needsCredentials,
  }
}

/** Exports a Bot persona for E2EE sync, stripping credentials, webhooks, grants and sessions. */
export function sanitizeBotPersona(
  input: LocalBotPersonaInput,
  owner?: LocalBotOwnerIdentity,
): PortableBotPersonaItem {
  const { bot, roleMarkdown } = input
  const safeAvatar: Exclude<BotAvatar, { kind: 'image' }> =
    bot.avatar.kind === 'image'
      ? { kind: 'preset', preset: 'fox', palette: 'fox' }
      : cloneJson(bot.avatar)
  const syncMode = botSyncMode(bot)
  const cleanHostId =
    owner && typeof owner.hostId === 'string' && owner.hostId.trim().length > 0
      ? owner.hostId.trim()
      : null
  const cleanHostName =
    owner && typeof owner.hostName === 'string' && owner.hostName.trim().length > 0
      ? owner.hostName.trim()
      : null
  const cleanDeviceId =
    owner && typeof owner.deviceId === 'string' && owner.deviceId.trim().length > 0
      ? owner.deviceId.trim()
      : null
  return {
    kind: 'bot_persona',
    id: bot.id,
    name: bot.name,
    handle: bot.handle,
    description: bot.description,
    avatar: safeAvatar,
    agentId: harnessOf(bot.agentId),
    model: bot.model,
    effort: bot.effort,
    roleMarkdown,
    limits: cloneJson(bot.limits),
    ...(bot.chatLevel !== undefined ? { chatLevel: bot.chatLevel } : {}),
    ...(bot.notify !== undefined ? { notify: cloneJson(bot.notify) } : {}),
    ...(bot.collab !== undefined ? { collab: cloneJson(bot.collab) } : {}),
    ...(bot.showWorkInProjects === true ? { showWorkInProjects: true } : {}),
    ...syncedBotTools(bot),
    syncMode,
    ...(syncMode === 'single_host' && cleanHostId !== null ? { homeHostId: cleanHostId } : {}),
    ...(syncMode === 'single_host' && cleanHostName !== null
      ? { homeHostName: cleanHostName }
      : {}),
    ...(syncMode === 'single_host' && cleanDeviceId !== null
      ? { homeDeviceId: cleanDeviceId }
      : {}),
    ...(syncMode === 'single_host' &&
    typeof bot.homeClaimedAt === 'number' &&
    Number.isFinite(bot.homeClaimedAt)
      ? { homeClaimedAt: bot.homeClaimedAt }
      : {}),
    ...(normalizeBotFromTemplate(bot.fromTemplate)
      ? { fromTemplate: normalizeBotFromTemplate(bot.fromTemplate) }
      : {}),
  }
}

/**
 * Normalizes an incoming synced Bot persona before merge/apply, ensuring legacy payloads without
 * `syncMode` or `homeDeviceId` default to `'single_host'` attributed to `sourceDeviceId`.
 */
export function prepareBotPersonaForApply(
  item: PortableBotPersonaItem,
  context: { sourceDeviceId: string | null },
): PortableBotPersonaItem {
  const syncMode: BotSyncMode = isBotSyncMode(item.syncMode) ? item.syncMode : 'single_host'
  const copy = cloneJson(item)
  copy.syncMode = syncMode
  if (syncMode === 'single_host') {
    if (!copy.homeDeviceId && context.sourceDeviceId) {
      copy.homeDeviceId = context.sourceDeviceId
    }
  }
  return copy
}

/** 导出 Routine 模板：剥离本机绝对路径与执行历史，并强制置 `enabled: false` 防跨机重复触发。 */
export function sanitizeRoutineTemplate(routine: Routine): PortableRoutineItem {
  const projectName = routine.projectPath
    ? (defaultProjectNormalizer(routine.projectPath)?.value ?? null)
    : null
  return {
    kind: 'routine',
    id: routine.id,
    name: routine.name,
    prompt: routine.prompt,
    agentId: harnessOf(routine.agentId),
    projectName,
    options: cloneJson(routine.options),
    trigger: cloneJson(routine.trigger),
    scope: cloneJson(routine.scope),
    ...(routine.permissionMode !== undefined ? { permissionMode: routine.permissionMode } : {}),
    ...(routine.allowSubsessions !== undefined
      ? { allowSubsessions: Boolean(routine.allowSubsessions) }
      : {}),
    ...(routine.reportPolicy !== undefined ? { reportPolicy: routine.reportPolicy } : {}),
    timeLimitMinutes: routine.timeLimitMinutes,
    ...syncedKeptRuns(routine),
    hold: routineHoldOf(routine),
    enabled: false,
  }
}

/**
 * 将远端 Routine 模板应用到本机前的安全兜底：只要来源设备与当前设备不同，强制暂停（`enabled: false`）。
 */
export function prepareRoutineForApply(
  item: Omit<PortableRoutineItem, 'enabled'> & { enabled?: boolean },
  context: { sourceDeviceId: string | null; currentDeviceId: string },
): Omit<PortableRoutineItem, 'enabled'> & { enabled: boolean } {
  const fromAnotherDevice = context.sourceDeviceId !== context.currentDeviceId
  return {
    ...cloneJson(item),
    enabled: fromAnotherDevice ? false : Boolean(item.enabled),
  }
}

/**
 * Exports portable SSH credential metadata (`managed_key` / `managed_password` only).
 * Excludes host-local `key_file` and `ssh_agent` entries and never carries secret material.
 */
export function sanitizeSshCredential(cred: SshCredentialMeta): PortableSshCredentialItem | null {
  if (cred.deletedAt) return null
  if (cred.authType !== 'managed_key' && cred.authType !== 'managed_password') return null
  if (typeof cred.id !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(cred.id)) return null
  const name = typeof cred.name === 'string' ? cred.name.trim() : ''
  if (!name) return null
  if (cred.authType === 'managed_key') {
    return {
      kind: 'ssh_credential',
      id: cred.id,
      name,
      authType: 'managed_key',
      ...(typeof cred.keyAlgorithm === 'string' && cred.keyAlgorithm.trim().length > 0
        ? { keyAlgorithm: cred.keyAlgorithm.trim() }
        : {}),
      ...(typeof cred.keyFingerprint === 'string' && cred.keyFingerprint.trim().length > 0
        ? { keyFingerprint: cred.keyFingerprint.trim() }
        : {}),
      ...(typeof cred.hasPassphrase === 'boolean' ? { hasPassphrase: cred.hasPassphrase } : {}),
    }
  }
  return {
    kind: 'ssh_credential',
    id: cred.id,
    name,
    authType: 'managed_password',
  }
}

/**
 * Exports SSH bookmark metadata (host/port/user/alias/host key plus portable `signIn` and
 * `credentialId` references), stripping private keys, passwords, local config paths, and when and
 * where this computer verified the host key.
 */
export function sanitizeSshBookmark(
  server: ManagedSshServer,
  options?: { portableCredentialIds?: ReadonlySet<string> },
): PortableSshBookmarkItem | null {
  if (server.deletedAt) return null
  const signIn: SshSignInMode | undefined =
    server.signIn === 'ssh_config' || server.signIn === 'credential' ? server.signIn : undefined
  const rawCredentialId =
    signIn !== 'ssh_config' &&
    typeof server.credentialId === 'string' &&
    server.credentialId.trim().length > 0
      ? server.credentialId.trim()
      : undefined
  const credentialId =
    rawCredentialId &&
    (options?.portableCredentialIds === undefined ||
      options.portableCredentialIds.has(rawCredentialId))
      ? rawCredentialId
      : undefined
  const hostKey = portableHostKey(server.hostKey)
  return {
    kind: 'ssh_bookmark',
    id: server.id,
    alias: server.alias,
    host: server.host,
    port: server.port,
    username: server.username,
    groups: [...server.groups],
    tier: server.tier,
    note: server.note,
    ...(signIn ? { signIn } : {}),
    ...(credentialId ? { credentialId } : {}),
    ...(server.jumpServerId ? { jumpServerId: server.jumpServerId } : {}),
    ...(hostKey ? { hostKey } : {}),
  }
}

/** Exports a single self-hosted relay config entry for per-relay sync without access keys. */
export function sanitizeOwnRelay(entry: OwnRelayConfig): PortableOwnRelayItem | null {
  if (!entry || typeof entry !== 'object') return null
  if (typeof entry.id !== 'string' || !isOwnRelayId(entry.id)) return null
  const rawUrl = typeof entry.url === 'string' ? entry.url.trim() : ''
  if (!rawUrl) return null
  const url = sanitizeUrlSecrets(rawUrl).url
  const name = typeof entry.name === 'string' ? entry.name : null
  const pin = typeof entry.pin === 'string' && entry.pin.length > 0 ? entry.pin : null
  return {
    kind: 'own_relay',
    id: entry.id,
    name,
    url,
    pin,
    enabled: Boolean(entry.enabled),
  }
}

/** 导出模型服务商结构（仅在用户显式开启可选开关时调用；仅保留端点/模型/价格，绝不携带 API Key）。 */
export function portableProviderKey(
  vault: LocalSecretsVaultInput,
  providerId: string,
  apiKey: string,
): PortableProviderKeyItem {
  const addresses = vault.providerKeyAddresses?.[providerId] ?? []
  return {
    kind: 'provider_key',
    providerId,
    apiKey,
    ...(addresses.length > 0 ? { addresses: [...addresses] } : {}),
  }
}

export function sanitizeModelProviderStructure(provider: ModelProvider): PortableModelProviderItem {
  const endpoints: ProviderEndpoints = {}
  for (const protocol of PROVIDER_PROTOCOLS) {
    const raw = provider.endpoints[protocol]
    if (typeof raw === 'string' && raw.trim()) {
      endpoints[protocol] = sanitizeUrlSecrets(raw).url
    }
  }

  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(provider.headers ?? {})) {
    if (isSensitiveFieldName(name) || looksLikeSecretValue(value)) continue
    headers[name] = value
  }

  const models: PortableProviderModel[] = provider.models.map((model) => ({
    id: model.id,
    ...(model.name !== undefined ? { name: model.name } : {}),
    contextWindow: model.contextWindow,
    ...(model.maxOutputTokens !== undefined ? { maxOutputTokens: model.maxOutputTokens } : {}),
    ...(model.reasoning !== undefined ? { reasoning: model.reasoning } : {}),
    ...(model.reasoningLevels !== undefined ? { reasoningLevels: [...model.reasoningLevels] } : {}),
    ...(model.protocols !== undefined ? { protocols: [...model.protocols] } : {}),
    price: model.price ? cloneJson(model.price) : null,
    ...(model.priceCleared && !model.price ? { priceCleared: true } : {}),
    enabled: Boolean(model.enabled),
    ...(model.recommended !== undefined ? { recommended: model.recommended } : {}),
    source: model.source,
  }))

  return {
    kind: 'model_provider',
    id: provider.id,
    name: provider.name,
    icon: provider.icon,
    providerKind: provider.kind,
    presetId: provider.presetId,
    followPresetUpdates: Boolean(provider.followPresetUpdates),
    ...(provider.presetId ? { endpointsModified: provider.endpointsModified === true } : {}),
    ...(provider.presetId && provider.routeId ? { routeId: provider.routeId } : {}),
    endpoints,
    authKind: provider.authKind,
    headers,
    currency: provider.currency,
    budget: provider.budget ? cloneJson(provider.budget) : null,
    models,
    ...(provider.modelsPicked ? { modelsPicked: true } : {}),
    modelEdits: syncedModelEdits(provider.models),
    needsCredentials: provider.authKind !== 'none',
  }
}

export interface SensitiveLeakScanOptions {
  domain?: ConfigSyncDomain
}

function isPortablePluginRecord(node: Record<string, unknown>): boolean {
  if (typeof node.id !== 'string' || typeof node.name !== 'string') return false
  if (typeof node.enabled !== 'boolean' || typeof node.hasScript !== 'boolean') return false
  if (typeof node.needsCredentials !== 'boolean') return false
  if (!Array.isArray(node.permissions) || !isRecord(node.values)) return false
  if (!isRecord(node.source)) return false
  return node.source.kind === 'kettu' || node.source.kind === 'github'
}

/**
 * 深度扫描任意待同步载荷中是否意外残留红线字段名或密钥/私钥明文，返回所有命中路径。
 */
export function scanForSensitiveLeaks(
  payload: unknown,
  basePath = '$',
  options?: SensitiveLeakScanOptions,
): string[] {
  const findings: string[] = []
  const allowPluginMaps = options?.domain === undefined || options.domain === 'plugins'

  const visitPluginValues = (node: Record<string, unknown>, path: string): void => {
    for (const [key, val] of Object.entries(node)) {
      const childPath = `${path}.${key}`
      const lower = key.toLowerCase()
      if (FORBIDDEN_SECRET_KEYS.has(lower) || isSensitiveFieldName(key)) {
        findings.push(`${childPath}: forbidden key`)
        continue
      }
      if (typeof val === 'string') {
        if (looksLikeSecretValue(val)) {
          findings.push(`${childPath}: value matches secret pattern`)
        }
        continue
      }
      if (typeof val === 'boolean') {
        continue
      }
      if (FORBIDDEN_LEAK_KEYS.has(lower)) {
        findings.push(`${childPath}: forbidden key`)
        continue
      }
      visit(val, childPath)
    }
  }

  const visitPluginChannelKinds = (node: Record<string, unknown>, path: string): void => {
    for (const [key, val] of Object.entries(node)) {
      const childPath = `${path}.${key}`
      const lower = key.toLowerCase()
      if (FORBIDDEN_SECRET_KEYS.has(lower)) {
        findings.push(`${childPath}: forbidden key`)
        continue
      }
      if (Array.isArray(val) && val.every((entry) => typeof entry === 'string')) {
        val.forEach((entry, index) => {
          if (looksLikeSecretValue(entry)) {
            findings.push(`${childPath}[${index}]: value matches secret pattern`)
          }
        })
        continue
      }
      if (FORBIDDEN_LEAK_KEYS.has(lower)) {
        findings.push(`${childPath}: forbidden key`)
        continue
      }
      visit(val, childPath)
    }
  }

  const visit = (node: unknown, path: string): void => {
    if (typeof node === 'string') {
      if (looksLikeSecretValue(node)) {
        findings.push(`${path}: value matches secret pattern`)
      }
      return
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) => visit(item, `${path}[${index}]`))
      return
    }
    if (!isRecord(node)) return
    const isPluginItem = allowPluginMaps && isPortablePluginRecord(node)
    for (const [key, val] of Object.entries(node)) {
      const childPath = `${path}.${key}`
      const lower = key.toLowerCase()
      if (isPluginItem && key === 'values' && isRecord(val)) {
        visitPluginValues(val, childPath)
        continue
      }
      if (isPluginItem && key === 'channelKinds' && isRecord(val)) {
        visitPluginChannelKinds(val, childPath)
        continue
      }
      if (FORBIDDEN_LEAK_KEYS.has(lower)) {
        findings.push(`${childPath}: forbidden key`)
        continue
      }
      visit(val, childPath)
    }
  }
  visit(payload, basePath)
  return findings
}

const ALLOWED_SECRET_VAULT_KINDS = new Set([
  'provider_key',
  'mcp_values',
  'mcp_oauth',
  'agent_env',
  'plugin_secret',
  'bot_webhook_secret',
  'bot_channel_secret',
  'ssh_secret',
  'own_relay_key',
  'cloudflare_token',
])

const FORBIDDEN_VAULT_KEYS = new Set([
  'hostidentitykey',
  'host_identity_key',
  'deviceprivatekey',
  'device_private_key',
  'noiseprivatekey',
  'noise_private_key',
  'ed25519privatekey',
  'x25519privatekey',
  'backupkey',
  'backup_key',
  'masterkey',
  'master_key',
  'kettuaccesstoken',
  'ketturefreshtoken',
])

/** 校验 `secrets` 域单条 E2EE 凭据库载荷合法，严禁混入主机/设备身份私钥或同步主密钥。 */
export function assertSafeSecretsVaultItem(payload: unknown, context = 'secrets item'): void {
  if (!isRecord(payload)) {
    throw new Error(`Refusing to serialize ${context}: vault item must be an object`)
  }
  const kind = payload.kind
  if (typeof kind !== 'string' || !ALLOWED_SECRET_VAULT_KINDS.has(kind)) {
    throw new Error(`Refusing to serialize ${context}: unsupported vault kind "${String(kind)}"`)
  }
  const visit = (node: unknown, path: string): void => {
    if (!isRecord(node)) return
    for (const [k, v] of Object.entries(node)) {
      if (FORBIDDEN_VAULT_KEYS.has(k.toLowerCase())) {
        throw new Error(`Refusing to serialize ${context}: forbidden identity key at ${path}.${k}`)
      }
      if (isRecord(v)) visit(v, `${path}.${k}`)
    }
  }
  visit(payload, '$')
}

/** 断言待加密载荷零敏感泄漏；若检出红线内容立即阻断序列化。 */
export function assertNoSensitiveLeak(
  payload: unknown,
  context = 'sync payload',
  options?: SensitiveLeakScanOptions,
): void {
  const leaks = scanForSensitiveLeaks(payload, '$', options)
  if (leaks.length > 0) {
    throw new Error(`Refusing to serialize ${context}: ${leaks.join('; ')}`)
  }
}

const CLIENT_PREFS_KEY_SET = new Set<string>(CLIENT_PREFS_KEYS)

/**
 * 统一从本机状态导出全部白名单同步域的数据包，并在返回前执行全局安全防泄漏断言。
 */
export function exportPortableWorkspace(
  input: LocalSyncInput,
  options: SyncProviderOptions = {},
): ExportedSyncItems {
  const enabledDomains = new Set<ConfigSyncDomain>(options.enabledDomains ?? CONFIG_SYNC_DOMAINS)
  const optionalFlags: SyncOptionalDomains = {
    ...DEFAULT_SYNC_OPTIONAL_DOMAINS,
    ...options.optionalDomains,
  }
  const projectNormalizer = options.projectNormalizer ?? defaultProjectNormalizer
  const maxCommandRoleBytes = options.maxCommandRoleBytes ?? MAX_COMMAND_ROLE_BYTES
  const maxWorkflowBytes = options.maxWorkflowBytes ?? MAX_WORKFLOW_SYNC_BYTES
  const warnings: string[] = []
  const skippedSensitiveItems: SkippedSensitiveSyncItem[] = []

  const acceptExportedItem = <T>(
    domain: ConfigSyncDomain,
    itemId: string,
    item: T,
    label: string,
  ): T | null => {
    const leaks = scanForSensitiveLeaks(item, '$', { domain })
    if (leaks.length > 0) {
      skippedSensitiveItems.push({ domain, itemId })
      warnings.push(`Skipped ${label} (${itemId}) from sync because it contains sensitive content`)
      return null
    }
    return item
  }

  // 1. settings 域
  const portableSettings =
    enabledDomains.has('settings') || enabledDomains.has('client-prefs')
      ? extractPortableSettings(input.settings)
      : {}
  let skippedClientPrefSetting = false
  for (const [key, val] of Object.entries(portableSettings)) {
    const needed =
      enabledDomains.has('settings') ||
      (enabledDomains.has('client-prefs') && CLIENT_PREFS_KEY_SET.has(key))
    if (!needed) continue
    if (scanForSensitiveLeaks(val, '$', { domain: 'settings' }).length > 0) {
      delete portableSettings[key]
      if (CLIENT_PREFS_KEY_SET.has(key)) skippedClientPrefSetting = true
      warnings.push(`Skipped setting (${key}) from sync because it contains sensitive content`)
    }
  }
  const settings: Record<string, unknown> = enabledDomains.has('settings')
    ? { ...portableSettings }
    : {}
  if (enabledDomains.has('settings') && input.memoryProviders) {
    const normalized = normalizeMemoryProvidersConfig(input.memoryProviders)
    if (scanForSensitiveLeaks(normalized, '$', { domain: 'settings' }).length > 0) {
      warnings.push(
        'Skipped setting (memory.providers) from sync because it contains sensitive content',
      )
    } else {
      settings['memory.providers'] = normalized
    }
  }

  // 2. themes 域
  const themes: Record<string, PortableThemeItem> = {}
  if (enabledDomains.has('themes')) {
    for (const theme of input.themes ?? []) {
      const clean = sanitizeThemeItem(theme)
      if (!clean) {
        warnings.push(`Skipped invalid or plugin-owned theme: ${theme.id}`)
        continue
      }
      const checked = acceptExportedItem('themes', clean.id, clean, 'theme')
      if (checked) themes[clean.id] = checked
    }
    for (const tweak of input.themeTweaks ?? []) {
      const clean = sanitizeThemeTweakItem(tweak, {
        maxBytes: options.maxThemeTweakBytes,
        warnings,
      })
      if (!clean) {
        warnings.push(`Skipped invalid or empty theme tweak: ${tweak.themeId}`)
        continue
      }
      const itemId = `${THEME_TWEAK_SYNC_PREFIX}${clean.themeId}`
      const checked = acceptExportedItem('themes', itemId, clean, 'theme tweak')
      if (checked) themes[itemId] = checked
    }
  }

  // 3. skills 域
  const skills: Record<string, PortableSkillItem> = {}
  if (enabledDomains.has('skills')) {
    if (input.skills?.disabledBuiltinSkills) {
      const sorted = [...new Set(input.skills.disabledBuiltinSkills)].sort()
      const candidate: PortableSkillItem = {
        kind: 'builtin_disabled',
        disabledBuiltinSkills: sorted,
      }
      const checked = acceptExportedItem(
        'skills',
        '_builtin-disabled',
        candidate,
        'builtin skills config',
      )
      if (checked) skills['_builtin-disabled'] = checked
    }
    for (const ref of input.skills?.refs ?? []) {
      if (ref.source === 'plugin' || ref.source === 'local') {
        warnings.push(`Skipped non-portable skill ref (${ref.source}): ${ref.id}`)
        continue
      }
      const { url: cleanOrigin } =
        ref.source === 'github' ? sanitizeUrlSecrets(ref.origin) : { url: ref.origin }
      const itemId = `ref:${ref.id}`
      const candidate: PortableSkillItem = {
        kind: 'ref',
        id: ref.id,
        name: ref.name,
        description: ref.description,
        source: ref.source,
        origin: cleanOrigin,
        version: ref.version,
        agents: filterPortableAgents(ref.agents),
        on: Boolean(ref.on),
      }
      const checked = acceptExportedItem('skills', itemId, candidate, 'skill ref')
      if (checked) skills[itemId] = checked
    }
    for (const custom of input.skills?.custom ?? []) {
      const clean = sanitizeCustomSkill(custom, {
        maxFileBytes: options.maxSkillFileBytes,
        maxTotalBytes: options.maxSkillTotalBytes,
      })
      if (!clean) {
        skippedSensitiveItems.push({ domain: 'skills', itemId: `custom:${custom.id}` })
        warnings.push(`Skipped unsafe or oversized custom skill: ${custom.id}`)
        continue
      }
      const itemId = `custom:${clean.id}`
      const checked = acceptExportedItem('skills', itemId, clean, 'custom skill')
      if (checked) skills[itemId] = checked
    }
  }

  // 4. mcp 域
  const mcp: Record<string, PortableMcpItem> = {}
  if (enabledDomains.has('mcp')) {
    if (input.mcp?.kettuBuiltin) {
      const builtin = input.mcp.kettuBuiltin
      const candidate: PortableMcpItem = {
        kind: 'kettu_builtin',
        off: (builtin.off ?? []).filter(isPortableAgent),
        disabledGroups: [...new Set(builtin.disabledGroups ?? [])],
        disabledTools: [...new Set(builtin.disabledTools ?? [])],
      }
      const checked = acceptExportedItem('mcp', '_kettu-builtin', candidate, 'built-in MCP config')
      if (checked) mcp['_kettu-builtin'] = checked
    }
    for (const server of input.mcp?.servers ?? []) {
      const clean = sanitizeMcpServer(server, projectNormalizer)
      if (!clean) continue
      const itemId = `server:${clean.id}`
      const checked = acceptExportedItem('mcp', itemId, clean, 'MCP server')
      if (checked) mcp[itemId] = checked
    }
  }

  // 5. workflows 域
  const workflows: Record<string, PortableWorkflowItem> = {}
  if (enabledDomains.has('workflows')) {
    for (const wf of input.workflows ?? []) {
      if (wf.content.includes('\0') || Buffer.byteLength(wf.content, 'utf8') > maxWorkflowBytes) {
        skippedSensitiveItems.push({ domain: 'workflows', itemId: wf.id })
        warnings.push(`Skipped oversized or binary workflow: ${wf.id}`)
        continue
      }
      const defaultStepAgent = wf.defaultStepAgent
        ? (sanitizePinnedAgentObject(wf.defaultStepAgent) as WorkflowDefaultStepAgent | undefined)
        : undefined
      const candidate: PortableWorkflowItem = {
        id: wf.id,
        name: wf.name,
        description: wf.description ?? '',
        format: wf.format ?? 1,
        content: wf.content,
        ...(wf.source ? { source: cloneJson(wf.source) } : {}),
        ...(defaultStepAgent ? { defaultStepAgent } : {}),
      }
      const checked = acceptExportedItem('workflows', wf.id, candidate, 'workflow')
      if (checked) workflows[wf.id] = checked
    }
  }

  // 6. commands-roles 域
  const commandsRoles: Record<string, PortableCommandRoleItem> = {}
  if (enabledDomains.has('commands-roles')) {
    for (const entry of input.commandsRoles ?? []) {
      if (
        entry.content.includes('\0') ||
        Buffer.byteLength(entry.content, 'utf8') > maxCommandRoleBytes
      ) {
        skippedSensitiveItems.push({
          domain: 'commands-roles',
          itemId: `${entry.kind}:${entry.id}`,
        })
        warnings.push(`Skipped oversized or binary ${entry.kind}: ${entry.id}`)
        continue
      }
      const itemId = `${entry.kind}:${entry.id}`
      const candidate: PortableCommandRoleItem = {
        id: entry.id,
        kind: entry.kind,
        name: entry.name,
        content: entry.content,
      }
      const checked = acceptExportedItem('commands-roles', itemId, candidate, entry.kind)
      if (checked) commandsRoles[itemId] = checked
    }
  }

  // 7. plugins 域
  const plugins: Record<string, PortablePluginItem> = {}
  if (enabledDomains.has('plugins')) {
    for (const plugin of input.plugins ?? []) {
      const clean = sanitizePluginItem(plugin)
      if (!clean) {
        warnings.push(`Skipped local/dev plugin: ${plugin.id}`)
        continue
      }
      const checked = acceptExportedItem('plugins', clean.id, clean, 'plugin')
      if (checked) plugins[clean.id] = checked
    }
  }

  // 8. optional 域（仅当对应可选开关显式开启时导出）
  const optional: Record<string, PortableOptionalItem> = {}
  if (enabledDomains.has('optional')) {
    if (optionalFlags.botPersonas) {
      for (const botInput of input.optional?.botPersonas ?? []) {
        if (botInput.bot.relocatedTo) continue
        const clean = sanitizeBotPersona(botInput, input.optional?.botOwner)
        const itemId = `bot-persona:${clean.id}`
        const checked = acceptExportedItem('optional', itemId, clean, 'Bot persona')
        if (checked) optional[itemId] = checked
      }
    }
    if (optionalFlags.routines) {
      for (const routine of input.optional?.routines ?? []) {
        const clean = sanitizeRoutineTemplate(routine)
        const itemId = `routine:${clean.id}`
        const checked = acceptExportedItem('optional', itemId, clean, 'routine')
        if (checked) optional[itemId] = checked
      }
    }
    if (optionalFlags.sshBookmarks) {
      let portableCredentialIds: Set<string> | undefined
      if (input.optional?.sshCredentials !== undefined) {
        portableCredentialIds = new Set<string>()
        for (const cred of input.optional.sshCredentials) {
          const clean = sanitizeSshCredential(cred)
          if (clean) {
            const itemId = `ssh-credential:${clean.id}`
            const checked = acceptExportedItem('optional', itemId, clean, 'SSH credential')
            if (checked) {
              portableCredentialIds.add(clean.id)
              optional[itemId] = checked
            }
          }
        }
      }
      for (const server of input.optional?.sshBookmarks ?? []) {
        const clean = sanitizeSshBookmark(
          server,
          portableCredentialIds ? { portableCredentialIds } : undefined,
        )
        if (clean) {
          const itemId = `ssh-bookmark:${clean.id}`
          const checked = acceptExportedItem('optional', itemId, clean, 'SSH bookmark')
          if (checked) optional[itemId] = checked
        }
      }
    }
    if (optionalFlags.modelProviders) {
      for (const provider of input.optional?.modelProviders ?? []) {
        const clean = sanitizeModelProviderStructure(provider)
        const itemId = `model-provider:${clean.id}`
        const checked = acceptExportedItem('optional', itemId, clean, 'model provider')
        if (checked) optional[itemId] = checked
      }
    }
  }

  // Detect projectKey collisions across distinct projects (e.g. direct export callers without
  // AgentHostSyncBridge disambiguation) so sibling projects never overwrite each other.
  const projectDiscriminatorsByKey = new Map<string, Set<string>>()
  const discriminatorOfProjectEntry = (entry: {
    repoId?: string | null
    projectName?: string | null
    name?: string | null
  }): string | null => {
    const repoId = entry.repoId ? normalizePortableRepoId(entry.repoId) : null
    if (repoId) return `repo:${repoId}`
    const normalizedName = normalizePortableProjectLabel(entry.projectName ?? entry.name ?? '')
    return normalizedName ? `name:${normalizedName}` : null
  }
  const registerProjectKeyDiscriminator = (rawKey: string, disc: string | null): void => {
    if (!disc) return
    let set = projectDiscriminatorsByKey.get(rawKey)
    if (!set) {
      set = new Set<string>()
      projectDiscriminatorsByKey.set(rawKey, set)
    }
    set.add(disc)
  }
  if (enabledDomains.has('memory') || enabledDomains.has('tasks-board')) {
    for (const entry of input.memories ?? []) {
      if (!entry || entry.layer !== 'project' || typeof entry.id !== 'string' || !entry.id.trim()) {
        continue
      }
      registerProjectKeyDiscriminator(
        entry.projectKey || 'default',
        discriminatorOfProjectEntry(entry),
      )
    }
    for (const meta of input.tasksBoard ?? []) {
      if (!meta.key) continue
      registerProjectKeyDiscriminator(meta.key, discriminatorOfProjectEntry(meta))
    }
  }
  const collidingProjectKeys = new Set<string>()
  for (const [key, discs] of projectDiscriminatorsByKey) {
    if (discs.size > 1) collidingProjectKeys.add(key)
  }
  const resolveExportedProjectKey = (
    rawKey: string,
    folderName: string | null | undefined,
    disc: string | null,
  ): string => {
    if (!collidingProjectKeys.has(rawKey) || !disc) return rawKey
    return disambiguatedPortableProjectKey(folderName || rawKey, disc) || rawKey
  }

  // 9. memory 域（Global / Project / Bot 三层跨机记忆）
  const memory: Record<string, PortableMemoryItem> = {}
  if (enabledDomains.has('memory')) {
    for (const entry of input.memories ?? []) {
      if (!entry || typeof entry.id !== 'string' || !entry.id.trim()) continue
      if (entry.layer === 'project') {
        const rawKey = entry.projectKey || 'default'
        const resolvedKey = resolveExportedProjectKey(
          rawKey,
          entry.folderName,
          discriminatorOfProjectEntry(entry),
        )
        const cloned = cloneJson(entry)
        if (resolvedKey !== rawKey) cloned.projectKey = resolvedKey
        const itemId = memoryItemId(cloned)
        const checked = acceptExportedItem('memory', itemId, cloned, 'memory item')
        if (checked) memory[itemId] = checked
        continue
      }
      const itemId = memoryItemId(entry)
      const checked = acceptExportedItem('memory', itemId, cloneJson(entry), 'memory item')
      if (checked) memory[itemId] = checked
    }
  }

  // 10. secrets 域（E2EE 凭据库，由独立 HKDF 子密钥加密，绝不含主机/设备身份私钥）
  const secrets: Record<string, PortableSecretItem> = {}
  if (enabledDomains.has('secrets') && input.secretsVault) {
    const vault = input.secretsVault
    for (const [providerId, apiKey] of Object.entries(vault.providerKeys ?? {})) {
      if (providerId && apiKey) {
        secrets[`provider-key:${providerId}`] = portableProviderKey(vault, providerId, apiKey)
      }
    }
    for (const [serverId, values] of Object.entries(vault.mcpValues ?? {})) {
      if (serverId && Object.keys(values).length > 0) {
        secrets[`mcp-values:${serverId}`] = {
          kind: 'mcp_values',
          serverId,
          values: { ...values },
        }
      }
    }
    for (const [serverId, state] of Object.entries(vault.mcpOauth ?? {})) {
      if (serverId && state) {
        secrets[`mcp-oauth:${serverId}`] = { kind: 'mcp_oauth', serverId, state }
      }
    }
    for (const [agentId, env] of Object.entries(vault.agentEnv ?? {})) {
      if (isPortableAgent(agentId) && Object.keys(env).length > 0) {
        secrets[`${AGENT_ENV_PREFIX}${agentId}`] = { kind: 'agent_env', agentId, env: { ...env } }
      }
    }
    for (const [pluginId, values] of Object.entries(vault.pluginSecrets ?? {})) {
      if (pluginId && Object.keys(values).length > 0) {
        secrets[`plugin-secret:${pluginId}`] = {
          kind: 'plugin_secret',
          pluginId,
          values: { ...values },
        }
      }
    }
    for (const [entryId, secret] of Object.entries(vault.botWebhookSecrets ?? {})) {
      if (entryId && secret) {
        secrets[`bot-webhook-secret:${entryId}`] = {
          kind: 'bot_webhook_secret',
          entryId,
          secret,
        }
      }
    }
    for (const [connectionId, values] of Object.entries(vault.botChannelSecrets ?? {})) {
      if (connectionId && Object.keys(values).length > 0) {
        secrets[`bot-channel-secret:${connectionId}`] = {
          kind: 'bot_channel_secret',
          connectionId,
          values: { ...values },
        }
      }
    }
    for (const [credentialId, secret] of Object.entries(vault.sshSecrets ?? {})) {
      if (credentialId && (secret.privateKey || secret.passphrase || secret.password)) {
        secrets[`ssh-secret:${credentialId}`] = {
          kind: 'ssh_secret',
          credentialId,
          secret: { ...secret },
        }
      }
    }
    if (vault.ownRelayKeys) {
      for (const [relayId, accessKey] of Object.entries(vault.ownRelayKeys)) {
        if (relayId && accessKey) {
          secrets[`service:own-relay-key:${relayId}`] = {
            kind: 'own_relay_key',
            relayId,
            accessKey,
          }
        }
      }
    } else if (vault.ownRelayKey) {
      secrets['service:own-relay-key'] = { kind: 'own_relay_key', accessKey: vault.ownRelayKey }
    }
    if (vault.cloudflareToken) {
      secrets['service:cloudflare-token'] = {
        kind: 'cloudflare_token',
        apiToken: vault.cloudflareToken,
      }
    }
  }

  // 11. hosts-network domain (SSH bookmarks/managed credentials, per-ID own relays, relay prefs, host aliases)
  const hostsNetwork: Record<string, PortableHostsNetworkItem> = {}
  if (enabledDomains.has('hosts-network')) {
    let hostsPortableCredentialIds: Set<string> | undefined
    if (input.hostsNetwork?.sshCredentials !== undefined) {
      hostsPortableCredentialIds = new Set<string>()
      for (const cred of input.hostsNetwork.sshCredentials) {
        const clean = sanitizeSshCredential(cred)
        if (clean) {
          const itemId = `ssh-credential:${clean.id}`
          const checked = acceptExportedItem('hosts-network', itemId, clean, 'SSH credential')
          if (checked) {
            hostsPortableCredentialIds.add(clean.id)
            hostsNetwork[itemId] = checked
          }
        }
      }
    }
    for (const server of input.hostsNetwork?.sshBookmarks ?? []) {
      const clean = sanitizeSshBookmark(
        server,
        hostsPortableCredentialIds
          ? { portableCredentialIds: hostsPortableCredentialIds }
          : undefined,
      )
      if (clean) {
        const itemId = `ssh-bookmark:${clean.id}`
        const checked = acceptExportedItem('hosts-network', itemId, clean, 'SSH bookmark')
        if (checked) hostsNetwork[itemId] = checked
      }
    }
    const rawOwnRelays =
      input.hostsNetwork?.ownRelays ?? input.hostsNetwork?.relayPrefs?.ownRelays ?? []
    for (const entry of rawOwnRelays) {
      const clean = sanitizeOwnRelay(entry)
      if (clean) {
        const itemId = `own-relay:${clean.id}`
        const checked = acceptExportedItem('hosts-network', itemId, clean, 'own relay')
        if (checked) hostsNetwork[itemId] = checked
      }
    }
    if (input.hostsNetwork?.relayPrefs) {
      const {
        ownRelays: legacyOwnRelays,
        ownRelayEnabled,
        ownRelayUrl,
        ownRelayPin,
        ...restRelayPrefs
      } = cloneJson(input.hostsNetwork.relayPrefs)
      const hasPerRelaySource =
        input.hostsNetwork.ownRelays !== undefined || legacyOwnRelays !== undefined
      const candidate: PortableHostsNetworkItem = {
        kind: 'relay_prefs',
        ...restRelayPrefs,
        ...(!hasPerRelaySource && ownRelayEnabled !== undefined ? { ownRelayEnabled } : {}),
        ...(!hasPerRelaySource && ownRelayUrl !== undefined ? { ownRelayUrl } : {}),
        ...(!hasPerRelaySource && ownRelayPin !== undefined ? { ownRelayPin } : {}),
      }
      const checked = acceptExportedItem(
        'hosts-network',
        'relay-prefs:default',
        candidate,
        'relay preferences',
      )
      if (checked) hostsNetwork['relay-prefs:default'] = checked
    }
    for (const alias of input.hostsNetwork?.hostAliases ?? []) {
      if (!alias.hostId) continue
      const itemId = `host-alias:${alias.hostId}`
      const candidate: PortableHostsNetworkItem = {
        kind: 'host_alias',
        hostId: alias.hostId,
        ...(alias.displayName !== undefined ? { displayName: alias.displayName } : {}),
        ...(alias.relayRoute !== undefined ? { relayRoute: alias.relayRoute } : {}),
      }
      const checked = acceptExportedItem('hosts-network', itemId, candidate, 'host alias')
      if (checked) hostsNetwork[itemId] = checked
    }
  }

  // 12. tasks-board 域（跨机项目元数据、脚本、图标与置顶顺序）
  const tasksBoard: Record<string, PortableTasksBoardItem> = {}
  if (enabledDomains.has('tasks-board')) {
    for (const meta of input.tasksBoard ?? []) {
      if (!meta.key) continue
      const resolvedKey = resolveExportedProjectKey(
        meta.key,
        meta.folderName,
        discriminatorOfProjectEntry(meta),
      )
      const cloned = cloneJson(meta)
      if (resolvedKey !== meta.key) cloned.key = resolvedKey
      const itemId = `project:${resolvedKey}`
      const checked = acceptExportedItem('tasks-board', itemId, cloned, 'project metadata')
      if (checked) tasksBoard[itemId] = checked
    }
  }

  // 13. client-prefs 域（跨端轻量 UI 偏好，供 Web/移动端单对象快速解密读取）
  const clientPrefs: Record<string, PortableClientPrefsItem> = {}
  if (enabledDomains.has('client-prefs')) {
    const clientPrefFields: Record<string, unknown> = {}
    for (const key of CLIENT_PREFS_KEYS) {
      if (Object.hasOwn(portableSettings, key)) {
        clientPrefFields[key] = portableSettings[key]
      }
    }
    if (Object.keys(clientPrefFields).length > 0) {
      clientPrefs['prefs:default'] = { kind: 'client_prefs', fields: clientPrefFields }
    } else if (skippedClientPrefSetting) {
      skippedSensitiveItems.push({ domain: 'client-prefs', itemId: 'prefs:default' })
    }
  }

  const unavailableScopes =
    input.unavailableScopes && input.unavailableScopes.length > 0
      ? [...new Set(input.unavailableScopes)]
      : undefined
  const failedThemeIds =
    input.failedThemeIds && input.failedThemeIds.length > 0
      ? [...new Set(input.failedThemeIds.filter((id) => THEME_ID.test(id)))]
      : undefined
  const failedItems = dedupeFailedSyncItems(input.failedItems)

  const bundle: ExportedSyncItems = {
    settings,
    themes,
    skills,
    mcp,
    workflows,
    'commands-roles': commandsRoles,
    plugins,
    optional,
    memory,
    secrets,
    'hosts-network': hostsNetwork,
    'tasks-board': tasksBoard,
    'client-prefs': clientPrefs,
    warnings,
    ...(unavailableScopes ? { unavailableScopes } : {}),
    ...(failedThemeIds && failedThemeIds.length > 0 ? { failedThemeIds } : {}),
    ...(failedItems ? { failedItems } : {}),
    ...(skippedSensitiveItems.length > 0 ? { skippedSensitiveItems } : {}),
    ...(input.deletedMemories ? { deletedMemories: input.deletedMemories } : {}),
    ...(input.recoveringPluginIds ? { recoveringPluginIds: input.recoveringPluginIds } : {}),
  }

  // Second line of defense: assert zero sensitive leaks only across enabled domains.
  const nonSecretDomains: ReadonlyArray<
    Exclude<ConfigSyncDomain, 'secrets' | 'memory' | 'plugins'>
  > = [
    'settings',
    'themes',
    'skills',
    'mcp',
    'workflows',
    'commands-roles',
    'optional',
    'hosts-network',
    'tasks-board',
    'client-prefs',
  ]
  for (const domain of nonSecretDomains) {
    if (enabledDomains.has(domain)) {
      assertNoSensitiveLeak(bundle[domain], `exported sync bundle (${domain})`, { domain })
    }
  }
  if (enabledDomains.has('plugins')) {
    assertNoSensitiveLeak(bundle.plugins, 'exported sync bundle (plugins)', { domain: 'plugins' })
  }
  if (enabledDomains.has('memory')) {
    assertNoSensitiveLeak(bundle.memory, 'exported memory items', { domain: 'memory' })
  }
  if (enabledDomains.has('secrets')) {
    for (const [itemId, item] of Object.entries(bundle.secrets)) {
      assertSafeSecretsVaultItem(item, `secrets/${itemId}`)
    }
  }

  return bundle
}
