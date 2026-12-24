// 主进程配置 E2EE 云同步编排服务：
// 负责挂载与管理 ConfigSyncManager 生命周期、账号/Pro 档位联动、同步偏好持久化、
// 恢复码导出与恢复、基于 Noise 数据面的 6 位安全码主密钥转交、可执行资产门禁、
// 并发冲突处理、本地回滚快照及状态实时广播。

import { createHash, randomBytes } from 'node:crypto'
import { access, mkdir, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { AccountStatus } from '@shared/account'
import { ACCOUNT_URL } from '@shared/account-api'
import { DEFAULT_BOT_LIMITS } from '@shared/bots'
import {
  CONFIG_SYNC_CORE_DOMAINS,
  CONFIG_SYNC_OPTIONAL_KEYS,
  isOwnRelaySyncBackendId,
  LOCAL_SYNC_ACCOUNT_ID,
  OFFICIAL_SYNC_BACKEND_ID,
  OWN_RELAY_SYNC_BACKEND_ID,
  ownRelaySyncBackendId,
  parseOwnRelaySyncBackendId,
  SYNC_MASTER_KEY_EXISTS_CODE,
  SYNC_MASTER_KEY_EXISTS_MESSAGE,
  SYNC_MAX_BACKUPS,
  type ConfigSyncBackendOption,
  type ConfigSyncBotTakeoverFallback,
  type ConfigSyncConflictItem,
  type ConfigSyncCoreDomain,
  type ConfigSyncDomain,
  type ConfigSyncDomainKey,
  type ConfigSyncKeyHandoffRequest,
  type ConfigSyncOnlinePeer,
  type ConfigSyncPlanKind,
  type ConfigSyncRecoveryCodeResult,
  type ConfigSyncResolveConflictInput,
  type ConfigSyncResolveGateInput,
  type ConfigSyncState,
  type ConfigSyncTakeoverBotResult,
  type SyncBackendUnavailableReason,
  type SyncBackupSnapshot,
  type SyncConflictCopy,
  type SyncOptionalDomains,
  type SyncPeerChangeNotification,
  type SyncPeerNotifier,
  type SyncStorageBackend,
} from '@shared/config-sync'
import { SYNC_FEATURE } from '@shared/remote/relay'
import type { OwnRelayConfig } from '@shared/settings'
import type {
  RemoteSyncHandoffConfirmPrompt,
  RemoteSyncHandoffResult,
  RemoteSyncPeerNotificationWire,
} from '@shared/host-control'
import { USER_COMMANDS_DIR } from '../../agent-host/commands/service'
import { USER_ROLES_DIR } from '../../agent-host/roles/service'
import { computeHandoffSasCode } from '../../remote-host/sync-relay'
import { readJsonFile, UnreadFileError, writeFileAtomic } from '../json-file'
import { noteUnread } from '../unread-files'
import type { IdentityCipher } from '../remote-identity'
import { AutoSync, type AutoSyncEnvironment, type AutoSyncOutcome } from './auto-sync'
import { KettuCloudSyncBackend } from './cloud-backend'
import { canKeepBoth } from './conflict-copy'
import {
  encodeRecoveryCode,
  masterKeyFingerprint,
  SafeStorageSyncKeyStore,
  type SyncKeyStore,
} from './crypto'
import {
  ConfigSyncManager,
  type LocalSyncAdapter,
  type SyncRunOptions,
  type SyncRunResult,
} from './manager'
import type { DesktopBotSyncContext } from './local-adapter'
import type { LocalBotOwnerIdentity } from './provider'
import { differingHostKeys } from './ssh-bookmarks'

const CONFIG_FILE_VERSION = 1
const CONFIG_FILE_MODE = 0o600
const OFFICIAL_BACKEND_ID = OFFICIAL_SYNC_BACKEND_ID
const FREE_DEFAULT_QUOTA_BYTES = 1 * 1024 * 1024 * 1024
const PRO_DEFAULT_QUOTA_BYTES = 20 * 1024 * 1024 * 1024
const HANDOFF_TTL_MS = 60_000
const LOCAL_ACCOUNT_FALLBACK = LOCAL_SYNC_ACCOUNT_ID

const DEFAULT_CORE_DOMAINS: Record<ConfigSyncCoreDomain, boolean> = {
  settings: true,
  themes: true,
  skills: true,
  mcp: true,
  workflows: true,
  'commands-roles': true,
  plugins: true,
  memory: true,
  secrets: true,
  'hosts-network': true,
  'tasks-board': true,
  'client-prefs': true,
}

const DEFAULT_SERVICE_OPTIONAL_DOMAINS: SyncOptionalDomains = {
  botPersonas: true,
  routines: true,
  sshBookmarks: true,
  modelProviders: true,
}

interface PersistedSyncConfig {
  version: 1
  enabled: boolean
  coreDomains: Record<ConfigSyncCoreDomain, boolean>
  optionalDomains: SyncOptionalDomains
  botPersonasBackupOnly: boolean
  relayPushEnabled: boolean
  autoTrustPairedKeyHandoff: boolean
  requireExecutableGate: boolean
  backendId: string
  lastKeyVerifiedAt: number | null
}

/** Self-hosted relay zero-knowledge sync backend configuration (strictly isolated to its own key). */
export interface OwnRelaySyncConfig {
  /** Self-hosted relay entry ID (for `'own-relay:<id>'` multi-relay binding). */
  id?: string
  /** Optional display name shown in backend selectors. */
  name?: string | null
  url: string
  pin: string | null
  supportsSync: boolean
  /** Structured reason when `supportsSync === false`. */
  unavailableReason?: SyncBackendUnavailableReason
  getAccessKey: () => Promise<string | null>
  fetch?: typeof fetch
}

/** Builds sync backend configs for all enabled self-hosted relays in priority order. */
export function resolveOwnRelaySyncConfigs(input: {
  ownRelays: readonly OwnRelayConfig[]
  accessKeys: Readonly<Record<string, string>>
  featuresFor: (relay: OwnRelayConfig) => readonly string[] | null
  createFetch?: (pin: string | null) => typeof fetch
}): OwnRelaySyncConfig[] {
  const out: OwnRelaySyncConfig[] = []
  for (const entry of input.ownRelays) {
    if (!entry.enabled || !entry.url.trim()) continue
    const key = input.accessKeys[entry.id] ?? null
    const base = resolveOwnRelaySyncConfig({
      ownRelayEnabled: true,
      ownRelay: { url: entry.url, pin: entry.pin },
      accessKey: key,
      features: input.featuresFor(entry),
      ...(input.createFetch ? { createFetch: input.createFetch } : {}),
    })
    if (base) {
      out.push({ ...base, id: entry.id, name: entry.name })
    }
  }
  return out
}

/** 根据当前自建中继设置、访问密钥与能力缓存构造同步后端配置（未启用时返回 null；启用但暂不可用时保留禁用态原因）。 */
export function resolveOwnRelaySyncConfig(input: {
  ownRelayEnabled: boolean
  ownRelay: { url: string; pin: string | null } | null
  accessKey: string | null
  features: readonly string[] | null
  createFetch?: (pin: string | null) => typeof fetch
}): OwnRelaySyncConfig | null {
  const url = input.ownRelay?.url.trim() ?? ''
  if (!input.ownRelayEnabled || !url) return null
  const pin = input.ownRelay?.pin ?? null
  const fetchImpl = input.createFetch ? input.createFetch(pin) : undefined

  if (!input.accessKey) {
    return {
      url,
      pin,
      supportsSync: false,
      unavailableReason: 'missing_access_key',
      getAccessKey: async () => null,
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    }
  }
  if (input.features === null) {
    return {
      url,
      pin,
      supportsSync: false,
      unavailableReason: 'probe_failed',
      getAccessKey: async () => input.accessKey,
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    }
  }
  if (!input.features.includes(SYNC_FEATURE)) {
    return {
      url,
      pin,
      supportsSync: false,
      unavailableReason: 'sync_unsupported',
      getAccessKey: async () => input.accessKey,
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    }
  }
  return {
    url,
    pin,
    supportsSync: true,
    getAccessKey: async () => input.accessKey,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  }
}

function normalizeSyncEndpointUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    const pathname = parsed.pathname.replace(/\/+$/, '')
    return `${parsed.protocol}//${parsed.host}${pathname}${parsed.search}`
  } catch {
    return trimmed.replace(/\/+$/, '')
  }
}

function unavailableBackendErrorMessage(option: ConfigSyncBackendOption): string {
  switch (option.unavailableReason) {
    case 'missing_access_key':
      return 'Self-hosted relay sync backend requires an access key'
    case 'sync_unsupported':
      return 'Self-hosted relay does not advertise sync support'
    case 'probe_failed':
      return 'Could not reach self-hosted relay to verify sync support'
    default:
      return `Sync storage backend "${option.id}" is currently unavailable`
  }
}

/** `ConfigSyncService` 的可注入外部依赖（便于主进程挂载与隔离单测）。 */
export interface ConfigSyncServiceDeps {
  userDataPath: string
  /** 当前设备的稳定标识（用于写入同步记录与密钥交接信封）。 */
  getDeviceId: () => string
  /** 当前设备的友好显示名（用于冲突双栏对比中的本机名称）。 */
  getDeviceName: () => string
  /** Optional paired host ID derived from this computer's remote-host public key. */
  getHostId?: () => Promise<string | null> | string | null
  /** 返回当前账号登录态。 */
  getAccountStatus: () => AccountStatus
  /** 是否开启 Kettu 云服务（false 表示本地模式）。 */
  isCloudEnabled: () => boolean
  /** 获取有效 OAuth Access Token（未登录或本地模式返回 null）。 */
  getAccessToken: () => Promise<string | null>
  /** 账号服务基地址（默认 `https://www.kettu.sh`）。 */
  accountBaseUrl?: string
  /** Why the official backend cannot be used in this run; absent when it can. */
  officialUnavailable?: string
  /** 桌面端安全钥匙串加密器（未注入自定义 `keyStore` 时必填）。 */
  identityCipher?: IdentityCipher
  /** 可选自定义密钥存储（用于测试注入内存存储）。 */
  keyStore?: SyncKeyStore
  /** 本机工作区同步读写适配器。 */
  adapter: LocalSyncAdapter & {
    setBotSyncContext?: (context: DesktopBotSyncContext) => void
  }
  /** 可选：自定义后端工厂（测试或第三方插件存储后端注入）。 */
  createBackend?: (backendId: string, accountId: string) => SyncStorageBackend
  /** 可选：列出已安装的第三方同步后端插件选项。 */
  listPluginBackends?: () => ConfigSyncBackendOption[]
  /** Legacy single enabled self-hosted relay sync config callback. */
  getOwnRelaySyncConfig?: () => OwnRelaySyncConfig | null
  /** Lists all enabled self-hosted relay sync configs (each bound to `'own-relay:<id>'`). */
  listOwnRelaySyncConfigs?: () => OwnRelaySyncConfig[]
  /** On-demand capability re-probe for enabled self-hosted relays. */
  ensureOwnRelaySyncCapabilities?: () => Promise<void>
  /** 可选：列出当前在线、可发起 Noise 密钥转交的已配对主机。 */
  listOnlinePeers?: () => ConfigSyncOnlinePeer[]
  /** 可选：将本机变更经 remote-host 热推给在线配对主机。 */
  sendPeerNotification?: (notification: RemoteSyncPeerNotificationWire) => boolean
  /** 可选：经 remote-host 向目标在线主机发起 Noise 密钥交接拉取请求。 */
  requestRemoteKeyHandoff?: (params: {
    hostId: string
    accountId: string
    targetDeviceId: string
    nonce: string
    ttlMs?: number
  }) => Promise<RemoteSyncHandoffResult>
  /** 可选：回传源主机主人的入站密钥交接审批结果。 */
  answerRemoteKeyHandoffConfirm?: (
    confirmId: number,
    approved: boolean,
    masterKeyBase64?: string,
  ) => boolean
  /** 可选：注入 fetch（用于官方云后端）。 */
  fetch?: typeof fetch
  now?: () => number
  log?: {
    info(message: string): void
    warn(message: string): void
    error(message: string, error?: unknown): void
  }
}

interface PendingIncomingConfirm {
  requestId: string
  confirmId: number
  accountId: string
  timer: ReturnType<typeof setTimeout>
}

function defaultPersistedConfig(): PersistedSyncConfig {
  return {
    version: CONFIG_FILE_VERSION,
    enabled: false,
    coreDomains: { ...DEFAULT_CORE_DOMAINS },
    optionalDomains: { ...DEFAULT_SERVICE_OPTIONAL_DOMAINS },
    botPersonasBackupOnly: false,
    relayPushEnabled: true,
    autoTrustPairedKeyHandoff: true,
    requireExecutableGate: false,
    backendId: OFFICIAL_BACKEND_ID,
    lastKeyVerifiedAt: null,
  }
}

/** 判定账号在配置云同步中的档位（Pro / Free / SignedOut）。 */
export function resolveConfigSyncPlan(
  accountStatus: AccountStatus,
  cloudEnabled: boolean,
): ConfigSyncPlanKind {
  if (!cloudEnabled || accountStatus.state !== 'signed-in') return 'signedOut'
  const planId = accountStatus.plan?.id.toLowerCase() ?? ''
  const sub = accountStatus.subscription.toLowerCase()
  if (
    planId.includes('pro') ||
    planId.includes('team') ||
    planId.includes('enterprise') ||
    sub === 'active' ||
    sub === 'trialing' ||
    sub === 'pro' ||
    (accountStatus.plan?.storageBytes ?? 0) >= 10 * 1024 * 1024 * 1024
  ) {
    return 'pro'
  }
  return 'free'
}

function enabledDomainsFromConfig(config: PersistedSyncConfig): ConfigSyncDomain[] {
  const out: ConfigSyncDomain[] = []
  for (const domain of CONFIG_SYNC_CORE_DOMAINS) {
    if (config.coreDomains[domain]) out.push(domain)
  }
  if (CONFIG_SYNC_OPTIONAL_KEYS.some((key) => config.optionalDomains[key])) {
    out.push('optional')
  }
  return out
}

function extractConflictPreview(value: unknown): string {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>
    if (typeof rec.content === 'string') return rec.content
    try {
      return JSON.stringify(value, null, 2)
    } catch {
      return String(value)
    }
  }
  return value === null || value === undefined ? '' : String(value)
}

/** The name of an item, the title of a memory, or the alias of an SSH server. */
function nameIn(value: unknown): unknown {
  if (!value || typeof value !== 'object') return undefined
  const { kind, name, title, alias } = value as Record<string, unknown>
  return name ?? title ?? (kind === 'ssh_bookmark' ? alias : undefined)
}

function hostKeysOf(conflict: SyncConflictCopy): Pick<ConfigSyncConflictItem, 'hostKeys'> {
  const keys = differingHostKeys(conflict.localValue, conflict.remoteValue)
  if (!keys) return {}
  return { hostKeys: { local: keys.local.fingerprint, remote: keys.remote.fingerprint } }
}

function conflictTitleOf(
  conflict: Pick<SyncConflictCopy, 'domain' | 'itemId' | 'localValue' | 'remoteValue'>,
): string {
  const candidate = nameIn(conflict.localValue) ?? nameIn(conflict.remoteValue)
  if (typeof candidate === 'string' && candidate.trim().length > 0) {
    if (conflict.domain === 'commands-roles') {
      return conflict.itemId.startsWith('command:') ? `/${candidate}.md` : `${candidate}.md`
    }
    return candidate
  }
  return conflict.itemId
}

/** What automatic sync does after a sync that ended this way. */
function outcomeOf({ status, needsUser }: SyncRunResult): AutoSyncOutcome {
  if (status === 'ok') return 'ok'
  if (status === 'disabled') return 'skipped'
  return status === 'error' && !needsUser ? 'retry' : 'blocked'
}

export type ConfigSyncServiceErrorCode = typeof SYNC_MASTER_KEY_EXISTS_CODE

export class ConfigSyncServiceError extends Error {
  readonly code: ConfigSyncServiceErrorCode

  constructor(code: ConfigSyncServiceErrorCode, message: string) {
    super(message)
    this.name = 'ConfigSyncServiceError'
    this.code = code
  }
}

const MASTER_KEY_EXISTS_MESSAGE = SYNC_MASTER_KEY_EXISTS_MESSAGE

/**
 * 配置 E2EE 云同步主进程编排服务。
 */
export class ConfigSyncService {
  private readonly syncDir: string
  private readonly configPath: string
  private readonly keyStore: SyncKeyStore
  private readonly now: () => number
  private readonly listeners = new Set<(state: ConfigSyncState) => void>()
  private readonly peerListeners = new Set<(notification: SyncPeerChangeNotification) => void>()
  private config: PersistedSyncConfig = defaultPersistedConfig()
  private loaded = false
  private loadPromise: Promise<void> | null = null
  private stopped = false
  private manager: ConfigSyncManager | null = null
  private managerKey: string | null = null
  private activeHandoff: ConfigSyncKeyHandoffRequest | null = null
  private pendingIncoming: PendingIncomingConfirm | null = null
  private lastError: string | null = null
  private lastVaultGeneration = 0
  private syncing = false
  /** The plugin backend and its settings, as last seen. */
  private seenPlugin: string | null = null
  private auto: AutoSync | null = null
  /** The sync that runs by itself, which one the user asks for follows. */
  private automaticSync: Promise<void> | null = null
  private enableFreshInFlight = false
  private saveQueue: Promise<void> = Promise.resolve()
  private reconcileQueue: Promise<void> = Promise.resolve()

  constructor(private readonly deps: ConfigSyncServiceDeps) {
    this.syncDir = join(deps.userDataPath, 'sync')
    this.configPath = join(this.syncDir, 'config.json')
    this.now = deps.now ?? (() => Date.now())
    if (deps.keyStore) {
      this.keyStore = deps.keyStore
    } else if (deps.identityCipher) {
      this.keyStore = new SafeStorageSyncKeyStore(this.syncDir, deps.identityCipher)
    } else {
      throw new Error('ConfigSyncService requires either keyStore or identityCipher')
    }
    deps.adapter.setBotSyncContext?.({
      getSelf: () => this.resolveLocalBotOwner(),
      isBackupOnly: () => this.config.botPersonasBackupOnly,
    })
  }

  private async resolveLocalBotOwner(): Promise<LocalBotOwnerIdentity> {
    const rawHostId = this.deps.getHostId ? await this.deps.getHostId() : null
    const hostId =
      typeof rawHostId === 'string' && rawHostId.trim().length > 0 ? rawHostId.trim() : null
    const rawName = this.deps.getDeviceName()
    const hostName =
      typeof rawName === 'string' && rawName.trim().length > 0 ? rawName.trim() : null
    const rawDeviceId = this.deps.getDeviceId()
    const deviceId =
      typeof rawDeviceId === 'string' && rawDeviceId.trim().length > 0 ? rawDeviceId.trim() : null
    return { hostId, hostName, deviceId }
  }

  /** 启动时加载持久化配置并初始化当前账号上下文的同步管理器（未登录/Free 均安全降级）。 */
  async start(): Promise<void> {
    try {
      await this.ensureLoaded()
    } catch (error) {
      if (!(error instanceof UnreadFileError)) throw error
      this.deps.log?.warn(`Config sync waits for its settings: ${error.message}`)
      return
    }
    await this.reconcileManager()
    await this.emitChanged()
  }

  /**
   * Syncs by itself from now on, while sync is on. Each data folder has one process that calls
   * this: the app for its own, the daemon for the one it keeps apart from the app's.
   */
  startAutomatic(environment: AutoSyncEnvironment): void {
    if (this.stopped || this.auto) return
    this.auto = new AutoSync({
      ...environment,
      folders: [USER_COMMANDS_DIR, USER_ROLES_DIR, 'workflows'].map((folder) =>
        join(this.deps.userDataPath, folder),
      ),
      enabled: () => this.loaded && !this.stopped && this.config.enabled,
      ready: () => this.canSync(),
      changes: async () => (await this.manager?.pendingLocalChanges()) ?? null,
      sync: () => this.syncAutomatically(),
      warn: (message) => this.deps.log?.warn(message),
    })
    this.auto.update()
  }

  /** The computer woke up, so what others changed meanwhile is fetched. */
  resumed(): void {
    this.auto?.request()
  }

  /** Something in the workspace may have changed; whether it did is looked up once it is quiet. */
  localChanged(): void {
    this.auto?.localChanged()
  }

  /** Before a quit: uploads what still waits, for a few seconds at most, and ends automatic sync. */
  async flushAutomatic(): Promise<void> {
    await this.auto?.flush()
  }

  private async canSync(): Promise<boolean> {
    const plan = resolveConfigSyncPlan(this.deps.getAccountStatus(), this.deps.isCloudEnabled())
    if (this.config.backendId === OFFICIAL_BACKEND_ID && plan === 'signedOut') return false
    return this.keyStore.hasKey(this.storageAccountId())
  }

  private syncAutomatically(): Promise<void> {
    this.automaticSync ??= (async () => {
      let manager: ConfigSyncManager | null
      try {
        if (isOwnRelaySyncBackendId(this.config.backendId)) {
          await this.ensureOwnRelayCapabilitiesIfNeeded()
        }
        manager = await this.reconcileManager()
      } catch (error) {
        // No sync began that would report this; one that runs by hand reports itself.
        if (!this.syncing) this.auto?.ended('retry')
        throw error
      }
      // Its relay or plugin is not there yet, which the state already says.
      if (!manager) this.auto?.ended('retry')
      else await this.runSyncInternal(manager, { automatic: true })
      await this.emitChanged()
    })().finally(() => {
      this.automaticSync = null
    })
    return this.automaticSync
  }

  /** 退出应用时停止监听、拒绝未决密钥转交并清理定时器。 */
  stop(): void {
    this.stopped = true
    this.auto?.stop()
    const prev = this.manager
    this.manager = null
    this.managerKey = null
    void prev?.dispose()
    if (this.pendingIncoming) {
      clearTimeout(this.pendingIncoming.timer)
      this.deps.answerRemoteKeyHandoffConfirm?.(this.pendingIncoming.confirmId, false)
      this.pendingIncoming = null
    }
    this.listeners.clear()
    this.peerListeners.clear()
  }

  /** 订阅云同步完整状态变化，返回取消订阅函数。 */
  onChange(listener: (state: ConfigSyncState) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 账号登录态、订阅套餐或本地模式切换时重新校准同步引擎与状态推送。 */
  async onAccountChanged(): Promise<void> {
    if (this.stopped) return
    await this.ensureLoaded()
    await this.reconcileManager()
    await this.emitChanged()
    this.auto?.accountChanged()
  }

  /** 在线已配对主机列表变更时刷新 UI 中可选的密钥转交源主机列表。 */
  onOnlinePeersChanged(): void {
    if (this.stopped || this.listeners.size === 0) return
    void this.emitChanged()
  }

  /** 已安装或启停的第三方同步后端插件列表发生变化时，实时刷新并推送下拉列表状态。 */
  async onPluginBackendsChanged(): Promise<void> {
    if (this.stopped) return
    await this.ensureLoaded()
    await this.reconcileManager()
    await this.emitChanged()
    const { backendId } = this.config
    const plugin = this.deps.listPluginBackends?.().find(({ id }) => id === backendId)
    const seen = plugin && `${plugin.id} ${plugin.settingsRevision ?? 0}`
    // Its settings may hold the right password now. Not there, it is being loaded again.
    if (seen && seen !== this.seenPlugin) {
      this.seenPlugin = seen
      this.auto?.accountChanged()
    }
  }

  /** 接收来自 remote-host 的在线热推变更通知并触发本地同步合并。 */
  handleIncomingPeerNotification(wire: RemoteSyncPeerNotificationWire): void {
    if (
      this.stopped ||
      !this.config.enabled ||
      !this.config.relayPushEnabled ||
      !this.manager ||
      this.auto?.waitsForUser ||
      this.resolveConfiguredBackendUnavailableError() !== null
    ) {
      return
    }
    const notification: SyncPeerChangeNotification = {
      accountId: wire.accountId,
      sourceDeviceId: wire.sourceDeviceId,
      vaultGeneration: wire.vaultGeneration,
      sentAt: wire.sentAt,
      changes: wire.changes.map((entry) => ({
        domain: entry.domain,
        itemId: entry.itemId,
        revision: entry.revision,
        deleted: entry.deleted,
        ...(entry.etag !== undefined ? { etag: entry.etag } : {}),
        ...(entry.schemaVersion !== undefined ? { schemaVersion: entry.schemaVersion } : {}),
        ...(entry.ciphertextBase64 !== undefined
          ? { ciphertext: new Uint8Array(Buffer.from(entry.ciphertextBase64, 'base64')) }
          : {}),
        updatedAt: entry.updatedAt,
      })),
    }
    for (const listener of [...this.peerListeners]) {
      try {
        listener(notification)
      } catch (error) {
        this.deps.log?.warn(`Sync peer notification listener failed: ${String(error)}`)
      }
    }
  }

  /** 源主机收到新设备的 Noise 密钥转交请求：高信任模式下自动放行并记录，关闭时退回 6 位 SAS 人工确认。 */
  handleIncomingKeyHandoffConfirm(prompt: RemoteSyncHandoffConfirmPrompt): void {
    if (this.stopped) {
      this.deps.answerRemoteKeyHandoffConfirm?.(prompt.confirmId, false)
      return
    }
    if (!this.loaded) {
      void this.ensureLoaded()
        .then(() => {
          this.processIncomingKeyHandoffConfirm(prompt)
        })
        .catch(() => {
          this.deps.answerRemoteKeyHandoffConfirm?.(prompt.confirmId, false)
        })
      return
    }
    this.processIncomingKeyHandoffConfirm(prompt)
  }

  private processIncomingKeyHandoffConfirm(prompt: RemoteSyncHandoffConfirmPrompt): void {
    if (this.stopped) {
      this.deps.answerRemoteKeyHandoffConfirm?.(prompt.confirmId, false)
      return
    }
    const accountId = this.storageAccountId()
    if (accountId !== prompt.accountId) {
      this.deps.answerRemoteKeyHandoffConfirm?.(prompt.confirmId, false)
      return
    }
    if (this.config.autoTrustPairedKeyHandoff) {
      let answered = false
      void this.keyStore
        .loadKey(accountId)
        .then(async (loaded) => {
          if (
            this.stopped ||
            !loaded ||
            !this.config.autoTrustPairedKeyHandoff ||
            this.storageAccountId() !== prompt.accountId
          ) {
            this.deps.answerRemoteKeyHandoffConfirm?.(prompt.confirmId, false)
            return
          }
          const now = this.now()
          answered = true
          this.deps.answerRemoteKeyHandoffConfirm?.(
            prompt.confirmId,
            true,
            Buffer.from(loaded.masterKey).toString('base64'),
          )
          this.activeHandoff = {
            requestId: `handoff-in-${prompt.confirmId}`,
            direction: 'incoming',
            peerDeviceId: prompt.requestingDeviceId,
            peerDeviceName: prompt.requestingDeviceName,
            viaLabel: prompt.via === 'direct' ? 'direct' : 'noise',
            sasCode: prompt.sasCode,
            createdAt: prompt.createdAt,
            expiresAt: prompt.expiresAt,
            status: 'approved',
          }
          this.config.lastKeyVerifiedAt = now
          await this.saveConfig()
          this.deps.log?.info(
            `Auto-approved sync key handoff for paired device "${prompt.requestingDeviceName}" (${prompt.requestingDeviceId})`,
          )
          await this.emitChanged()
        })
        .catch(() => {
          if (!answered) {
            this.deps.answerRemoteKeyHandoffConfirm?.(prompt.confirmId, false)
          }
        })
      return
    }
    if (this.pendingIncoming) {
      clearTimeout(this.pendingIncoming.timer)
      this.deps.answerRemoteKeyHandoffConfirm?.(this.pendingIncoming.confirmId, false)
    }

    const requestId = `handoff-in-${prompt.confirmId}`
    const ttl = Math.max(1_000, prompt.expiresAt - this.now())
    const timer = setTimeout(() => {
      if (this.pendingIncoming?.requestId !== requestId) return
      this.pendingIncoming = null
      if (this.activeHandoff?.requestId === requestId && this.activeHandoff.status === 'pending') {
        this.activeHandoff = { ...this.activeHandoff, status: 'expired' }
      }
      this.deps.answerRemoteKeyHandoffConfirm?.(prompt.confirmId, false)
      void this.emitChanged()
    }, ttl)
    timer.unref?.()

    this.pendingIncoming = {
      requestId,
      confirmId: prompt.confirmId,
      accountId: prompt.accountId,
      timer,
    }
    this.activeHandoff = {
      requestId,
      direction: 'incoming',
      peerDeviceId: prompt.requestingDeviceId,
      peerDeviceName: prompt.requestingDeviceName,
      viaLabel: prompt.via === 'direct' ? 'direct' : 'noise',
      sasCode: prompt.sasCode,
      createdAt: prompt.createdAt,
      expiresAt: prompt.expiresAt,
      status: 'pending',
    }
    void this.emitChanged()
  }

  /** 返回完整的配置 E2EE 云同步状态快照（若已启用自建中继且能力未缓存或探败，先按需幂等重探）。 */
  async getState(): Promise<ConfigSyncState> {
    await this.ensureLoaded()
    await this.ensureOwnRelayCapabilitiesIfNeeded()
    await this.reconcileManager()
    return this.buildState()
  }

  private ownRelayConfigs(): OwnRelaySyncConfig[] {
    if (this.deps.listOwnRelaySyncConfigs) {
      return this.deps.listOwnRelaySyncConfigs().filter((cfg) => Boolean(cfg?.url))
    }
    const single = this.deps.getOwnRelaySyncConfig?.()
    return single?.url ? [single] : []
  }

  private resolveOwnRelayForBackend(backendId: string): OwnRelaySyncConfig | null {
    const relayId = parseOwnRelaySyncBackendId(backendId)
    if (relayId === null) return null
    const configs = this.ownRelayConfigs()
    if (configs.length === 0) return null
    if (backendId === OWN_RELAY_SYNC_BACKEND_ID) {
      // Legacy `'own-relay'` binds to `'default'` if present & sync-capable, else first sync-capable, else `'default'` or first.
      const defaultEntry = configs.find((cfg) => (cfg.id ?? 'default') === 'default')
      if (defaultEntry?.supportsSync) return defaultEntry
      const firstSupported = configs.find((cfg) => cfg.supportsSync)
      return firstSupported ?? defaultEntry ?? configs[0] ?? null
    }
    return configs.find((cfg) => (cfg.id ?? 'default') === relayId) ?? null
  }

  private async ensureOwnRelayCapabilitiesIfNeeded(): Promise<void> {
    if (!this.deps.ensureOwnRelaySyncCapabilities) return
    const configs = this.ownRelayConfigs()
    const needsProbe = configs.some(
      (cfg) => !cfg.supportsSync && cfg.unavailableReason !== 'missing_access_key',
    )
    if (!needsProbe) return
    try {
      await this.deps.ensureOwnRelaySyncCapabilities()
    } catch (error) {
      this.deps.log?.warn(`On-demand own-relay capability probe failed: ${String(error)}`)
    }
  }

  /** 首次开启全新同步（Free 与 Pro 登录账号均开放，自建 Relay / 插件后端支持本地模式）：生成 256-bit 主密钥并执行首轮推送。 */
  async enableFresh(): Promise<{
    state: ConfigSyncState
    recovery: ConfigSyncRecoveryCodeResult
  }> {
    if (this.enableFreshInFlight) {
      throw new ConfigSyncServiceError('master_key_exists', MASTER_KEY_EXISTS_MESSAGE)
    }
    this.enableFreshInFlight = true
    try {
      await this.ensureLoaded()
      const plan = resolveConfigSyncPlan(this.deps.getAccountStatus(), this.deps.isCloudEnabled())
      if (this.config.backendId === OFFICIAL_BACKEND_ID && plan === 'signedOut') {
        throw new Error(
          this.deps.officialUnavailable ??
            'Sign in to your Kettu account or choose a self-hosted / plugin sync backend',
        )
      }
      if (await this.keyStore.hasKey(this.storageAccountId())) {
        throw new ConfigSyncServiceError('master_key_exists', MASTER_KEY_EXISTS_MESSAGE)
      }
      const manager = await this.requireManager()
      // Re-check after manager reconciliation in case a recovery import or handoff completed meanwhile.
      if (await this.keyStore.hasKey(this.storageAccountId())) {
        throw new ConfigSyncServiceError('master_key_exists', MASTER_KEY_EXISTS_MESSAGE)
      }
      const { recoveryCode, fingerprint } = await manager.initializeNewKey()
      const verifiedAt = this.now()
      this.config.enabled = true
      this.config.lastKeyVerifiedAt = verifiedAt
      this.lastError = null
      if (this.activeHandoff?.direction === 'outgoing') {
        this.activeHandoff = null
      }
      this.reconcilePeerListening(manager)
      await this.saveConfig()

      await this.runSyncInternal(manager)
      const state = await this.buildState()
      this.broadcast(state)
      return {
        state,
        recovery: {
          recoveryCode,
          segments: recoveryCode.split('-'),
          fingerprint,
          verifiedAt,
        },
      }
    } finally {
      this.enableFreshInFlight = false
    }
  }

  /** 新设备输入格式化恢复码校验、写入安全存储、开启同步并立即拉取解密恢复。 */
  async restoreWithRecoveryCode(code: string): Promise<ConfigSyncState> {
    await this.ensureLoaded()
    const manager = await this.requireManager()
    await manager.importRecoveryCode(code)
    this.config.enabled = true
    this.config.lastKeyVerifiedAt = this.now()
    this.lastError = null
    if (this.activeHandoff?.direction === 'outgoing') {
      this.activeHandoff = null
    }
    this.reconcilePeerListening(manager)
    await this.saveConfig()

    await this.runSyncInternal(manager, { acceptGenerationReset: true })
    return this.emitChanged()
  }

  /** 导出当前账号已就绪的同步主密钥格式化恢复码与指纹供用户查看与复制。 */
  async getRecoveryCode(): Promise<ConfigSyncRecoveryCodeResult> {
    await this.ensureLoaded()
    const accountId = this.storageAccountId()
    const loaded = await this.keyStore.loadKey(accountId)
    if (!loaded) {
      throw new Error('Sync master key is not initialized on this computer')
    }
    const recoveryCode = encodeRecoveryCode(loaded.masterKey)
    const fingerprint = masterKeyFingerprint(loaded.masterKey)
    const verifiedAt = this.config.lastKeyVerifiedAt ?? this.now()
    if (this.config.lastKeyVerifiedAt === null) {
      this.config.lastKeyVerifiedAt = verifiedAt
      await this.saveConfig()
    }
    return {
      recoveryCode,
      segments: recoveryCode.split('-'),
      fingerprint,
      verifiedAt,
    }
  }

  /** 新设备向在线已配对源主机发起 Noise 密钥转交（支持云账号与本地模式自建 Relay）。 */
  async requestKeyHandoff(targetHostId?: string): Promise<ConfigSyncState> {
    await this.ensureLoaded()
    const accountId = this.storageAccountId()
    if (this.config.backendId === OFFICIAL_BACKEND_ID && accountId === LOCAL_ACCOUNT_FALLBACK) {
      throw new Error('Sign in to your Kettu account before requesting a key handoff')
    }
    const unavailable = this.resolveConfiguredBackendUnavailableError()
    if (unavailable) {
      throw new Error(unavailable)
    }
    const peers = this.deps.listOnlinePeers?.() ?? []
    const chosen = targetHostId ? peers.find((p) => p.hostId === targetHostId) : peers[0]
    if (!chosen) {
      throw new Error('No online paired computer is available for key handoff')
    }

    const nonce = randomBytes(16).toString('base64url')
    const targetDeviceId = this.deps.getDeviceId()
    const sasCode = computeHandoffSasCode({ accountId, targetDeviceId, nonce })
    const createdAt = this.now()
    const requestId = `handoff-out-${createdAt}-${nonce.slice(0, 8)}`

    this.activeHandoff = {
      requestId,
      direction: 'outgoing',
      peerDeviceId: chosen.hostId,
      peerDeviceName: chosen.name,
      viaLabel: 'noise',
      sasCode,
      createdAt,
      expiresAt: createdAt + HANDOFF_TTL_MS,
      status: 'pending',
    }
    const pendingState = await this.emitChanged()

    if (!this.deps.requestRemoteKeyHandoff) {
      return pendingState
    }

    void this.deps
      .requestRemoteKeyHandoff({
        hostId: chosen.hostId,
        accountId,
        targetDeviceId,
        nonce,
        ttlMs: HANDOFF_TTL_MS,
      })
      .then(async (result) => {
        if (this.stopped || this.activeHandoff?.requestId !== requestId) return
        if (!result.ok) {
          this.activeHandoff = {
            ...this.activeHandoff,
            status: result.code === 'forbidden' ? 'rejected' : 'failed',
            error: result.message,
          }
          await this.emitChanged()
          return
        }
        const manager = await this.requireManager()
        await manager.acceptKeyHandoff(JSON.stringify(result.envelope))
        this.config.enabled = true
        this.config.lastKeyVerifiedAt = this.now()
        this.lastError = null
        this.reconcilePeerListening(manager)
        await this.saveConfig()
        this.activeHandoff = { ...this.activeHandoff, status: 'completed' }
        await this.runSyncInternal(manager, { acceptGenerationReset: true })
        await this.emitChanged()
      })
      .catch(async (error: unknown) => {
        if (this.stopped || this.activeHandoff?.requestId !== requestId) return
        this.activeHandoff = {
          ...this.activeHandoff,
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        }
        await this.emitChanged()
      })

    return pendingState
  }

  /** 源主机主人核对 6 位安全码一致后批准转交主密钥。 */
  async approveKeyHandoff(requestId: string): Promise<ConfigSyncState> {
    await this.ensureLoaded()
    const pending = this.pendingIncoming
    if (!pending || pending.requestId !== requestId) {
      throw new Error('Key handoff request is no longer pending')
    }
    const loaded = await this.keyStore.loadKey(pending.accountId)
    if (!loaded) {
      throw new Error('Sync master key is not initialized on this computer')
    }
    clearTimeout(pending.timer)
    this.pendingIncoming = null
    this.deps.answerRemoteKeyHandoffConfirm?.(
      pending.confirmId,
      true,
      Buffer.from(loaded.masterKey).toString('base64'),
    )
    if (this.activeHandoff?.requestId === requestId) {
      this.activeHandoff = { ...this.activeHandoff, status: 'approved' }
    }
    this.config.lastKeyVerifiedAt = this.now()
    await this.saveConfig()
    return this.emitChanged()
  }

  /** 拒绝或取消当前进行中的密钥转交请求。 */
  async rejectKeyHandoff(requestId: string): Promise<ConfigSyncState> {
    await this.ensureLoaded()
    if (this.pendingIncoming?.requestId === requestId) {
      clearTimeout(this.pendingIncoming.timer)
      const confirmId = this.pendingIncoming.confirmId
      this.pendingIncoming = null
      this.deps.answerRemoteKeyHandoffConfirm?.(confirmId, false)
    }
    if (this.activeHandoff?.requestId === requestId) {
      this.activeHandoff = { ...this.activeHandoff, status: 'rejected' }
    }
    return this.emitChanged()
  }

  /** 切换配置云同步总开关。 */
  async setEnabled(enabled: boolean): Promise<ConfigSyncState> {
    await this.ensureLoaded()
    if (enabled) {
      const unavailable = this.resolveConfiguredBackendUnavailableError()
      if (unavailable) {
        throw new Error(unavailable)
      }
    }
    this.config.enabled = enabled
    if (!enabled) {
      this.lastError = null
      this.manager?.stopPeerListening()
    }
    await this.saveConfig()
    const manager = await this.reconcileManager()
    if (enabled && manager) {
      const hasKey = await this.keyStore.hasKey(this.storageAccountId())
      if (hasKey) await this.runSyncInternal(manager)
    }
    return this.emitChanged()
  }

  /** 切换核心域或可选扩展域中的单项开关（开启凭据库时自动联动开启模型服务商结构）。 */
  async setDomainEnabled(domain: ConfigSyncDomainKey, enabled: boolean): Promise<ConfigSyncState> {
    await this.ensureLoaded()
    if ((CONFIG_SYNC_CORE_DOMAINS as readonly string[]).includes(domain)) {
      this.config.coreDomains[domain as ConfigSyncCoreDomain] = enabled
      if (domain === 'secrets' && enabled && !this.config.optionalDomains.modelProviders) {
        this.config.optionalDomains.modelProviders = true
      }
    } else if ((CONFIG_SYNC_OPTIONAL_KEYS as readonly string[]).includes(domain)) {
      this.config.optionalDomains[domain as keyof SyncOptionalDomains] = enabled
    } else {
      throw new Error(`Unknown sync domain: ${String(domain)}`)
    }
    await this.saveConfig()
    this.manager?.updateDomainConfig(
      enabledDomainsFromConfig(this.config),
      this.config.optionalDomains,
    )
    this.localChanged()
    return this.emitChanged()
  }

  /** Toggles backup-only mode for Bot personas (never auto-instantiates remote Bots locally). */
  async setBotPersonasBackupOnly(backupOnly: boolean): Promise<ConfigSyncState> {
    await this.ensureLoaded()
    this.config.botPersonasBackupOnly = backupOnly
    await this.saveConfig()
    if (!backupOnly) {
      const manager = await this.reconcileManager()
      if (manager) {
        await manager.retryBackupOnlyBots()
        if (this.config.enabled && (await this.keyStore.hasKey(this.storageAccountId()))) {
          await this.runSyncInternal(manager)
        }
      }
    }
    return this.emitChanged()
  }

  /**
   * Explicitly takes over a single-host or backed-up Bot onto this computer, restoring its persona
   * and synced Bot memory locally and publishing the new Home Host claim to the sync vault.
   */
  async takeoverBot(
    botId: string,
    fallback?: ConfigSyncBotTakeoverFallback,
  ): Promise<ConfigSyncTakeoverBotResult> {
    await this.ensureLoaded()
    const owner = await this.resolveLocalBotOwner()
    const manager = await this.reconcileManager()
    if (manager) {
      await manager.takeoverBotPersona(botId, owner, fallback)
      if (this.config.enabled && (await this.keyStore.hasKey(this.storageAccountId()))) {
        await this.runSyncInternal(manager).catch((error: unknown) => {
          this.deps.log?.warn(`Post-takeover sync failed for Bot "${botId}": ${String(error)}`)
        })
      }
    } else if (fallback) {
      const now = this.now()
      const applyResult = await this.deps.adapter.applyRemoteChanges({
        settings: {},
        upserts: [
          {
            domain: 'optional',
            itemId: `bot-persona:${botId}`,
            value: {
              kind: 'bot_persona',
              id: botId,
              name: fallback.name,
              handle: fallback.handle,
              description: fallback.description,
              avatar: structuredClone(fallback.avatar),
              agentId: fallback.agentId,
              model: fallback.model,
              effort: fallback.effort,
              roleMarkdown: fallback.roleMarkdown,
              limits: structuredClone(fallback.limits ?? DEFAULT_BOT_LIMITS),
              syncMode: 'single_host',
              homeHostId: owner.hostId,
              homeHostName: owner.hostName,
              homeDeviceId: owner.deviceId,
              homeClaimedAt: now,
              forceInstantiate: true,
            },
          },
        ],
        deletes: [],
      })
      const outcome = applyResult?.upserts?.find(
        (u) => u.domain === 'optional' && u.itemId === `bot-persona:${botId}`,
      )
      if (outcome && outcome.status === 'failed') {
        throw new Error(outcome.reason || `Failed to take over Bot "${botId}"`)
      }
    } else {
      throw new Error(`No synced backup found for Bot "${botId}"`)
    }
    const state = await this.emitChanged()
    return { botId, state }
  }

  /** 切换已配对设备高信任自动密钥转交策略（默认开启）。 */
  async setAutoTrustKeyHandoff(enabled: boolean): Promise<ConfigSyncState> {
    await this.ensureLoaded()
    this.config.autoTrustPairedKeyHandoff = enabled
    await this.saveConfig()
    return this.emitChanged()
  }

  /** 切换新机可执行资产 S6 审批门禁（默认关闭，高信任直接放行）。 */
  async setRequireExecutableGate(enabled: boolean): Promise<ConfigSyncState> {
    await this.ensureLoaded()
    this.config.requireExecutableGate = enabled
    await this.saveConfig()
    this.manager?.setRequireExecutableGate(enabled)
    return this.emitChanged()
  }

  /** 切换在线设备中继热推开关（Free 与 Pro 账号均可独立开关）。 */
  async setRelayPushEnabled(enabled: boolean): Promise<ConfigSyncState> {
    await this.ensureLoaded()
    this.config.relayPushEnabled = enabled
    await this.saveConfig()
    this.reconcilePeerListening(this.manager)
    return this.emitChanged()
  }

  /** 切换离线密文存储后端（官方 Kettu Cloud、自建 Relay 或已安装的社区同步后端插件）。 */
  async setBackend(backendId: string): Promise<ConfigSyncState> {
    await this.ensureLoaded()
    if (isOwnRelaySyncBackendId(backendId)) {
      await this.ensureOwnRelayCapabilitiesIfNeeded()
    }
    const available = this.listAvailableBackends()
    let resolvedId = backendId
    let target = available.find((b) => b.id === backendId)
    if (!target && backendId === OWN_RELAY_SYNC_BACKEND_ID) {
      // Map legacy `'own-relay'` selection onto `'own-relay:default'` or first sync-capable own relay.
      const resolved = this.resolveOwnRelayForBackend(backendId)
      if (resolved?.id) {
        const candidateId = ownRelaySyncBackendId(resolved.id)
        target = available.find((b) => b.id === candidateId)
        if (target) resolvedId = candidateId
      }
    }
    if (!target) {
      throw new Error(`Unknown sync storage backend: ${backendId}`)
    }
    if (target.id === OFFICIAL_BACKEND_ID && this.deps.officialUnavailable !== undefined) {
      throw new Error(this.deps.officialUnavailable)
    }
    if (target.disabled) {
      throw new Error(unavailableBackendErrorMessage(target))
    }
    this.config.backendId = resolvedId
    this.lastError = null
    await this.saveConfig()
    await this.reconcileManager(true)
    return this.emitChanged()
  }

  /** 立即触发一轮端到端加密双向同步。 */
  async syncNow(options?: SyncRunOptions): Promise<ConfigSyncState> {
    await this.ensureLoaded()
    if (!this.config.enabled) return this.buildState()
    const manager = await this.requireManager()
    await this.runSyncInternal(manager, options)
    return this.emitChanged()
  }

  /** 批量批准或拒绝 S6 待确认可执行资产。 */
  async resolveGateItems(input: ConfigSyncResolveGateInput): Promise<ConfigSyncState> {
    await this.ensureLoaded()
    const manager = await this.requireManager()
    if (input.approveIds.length > 0) {
      await manager.approveExecutables(input.approveIds)
    }
    if (input.rejectIds.length > 0) {
      await manager.rejectExecutables(input.rejectIds)
    }
    this.localChanged()
    return this.emitChanged()
  }

  /** 解决一条文本并发冲突（保留本机 / 采用远端 / 两份都保留）。 */
  async resolveConflict(input: ConfigSyncResolveConflictInput): Promise<ConfigSyncState> {
    await this.ensureLoaded()
    const manager = await this.requireManager()
    await manager.resolveConflict(input.id, input.strategy)
    this.localChanged()
    return this.emitChanged()
  }

  /** 从指定的同步前本地自动快照一键回滚。 */
  async restoreSnapshot(snapshotId: string): Promise<ConfigSyncState> {
    await this.ensureLoaded()
    const manager = await this.requireManager()
    await manager.rollback(snapshotId)
    this.localChanged()
    return this.emitChanged()
  }

  /** 清空云端密文库并刷新加密代次（绝不删除本机现有配置文件）。 */
  async resetCloudVault(): Promise<ConfigSyncState> {
    await this.ensureLoaded()
    const manager = await this.requireManager()
    const prevGeneration = (await manager.getStatus()).vaultGeneration
    const prevConfig = {
      enabled: this.config.enabled,
      lastKeyVerifiedAt: this.config.lastKeyVerifiedAt,
    }
    let remoteCleared = false
    let configSaved = false
    try {
      const resetResult = await manager.resetVault({ rotateKey: false })
      remoteCleared = true
      this.lastVaultGeneration = resetResult.vaultGeneration
      const accountId = this.storageAccountId()
      await this.keyStore.deleteKey(accountId)
      this.config.enabled = false
      this.config.lastKeyVerifiedAt = null
      this.activeHandoff = null
      this.lastError = null
      await this.saveConfig()
      configSaved = true
      await this.disposeActiveManager()
      return this.emitChanged()
    } catch (error) {
      if (!configSaved) {
        this.config.enabled = prevConfig.enabled
        this.config.lastKeyVerifiedAt = prevConfig.lastKeyVerifiedAt
      }
      const afterGeneration =
        (await manager.getStatus().catch(() => null))?.vaultGeneration ?? prevGeneration
      if (remoteCleared || afterGeneration > prevGeneration) {
        this.lastVaultGeneration = Math.max(this.lastVaultGeneration, afterGeneration)
        manager.stopPeerListening()
        const detail = error instanceof Error ? error.message : String(error)
        const partialError = new Error(
          `Cloud vault was erased, but local cleanup did not finish: ${detail}`,
        )
        this.lastError = partialError.message
        await this.emitChanged().catch(() => {})
        throw partialError
      }
      throw error
    }
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    if (!this.loadPromise) {
      this.loadPromise = this.loadConfigInternal()
        .then(() => {
          this.loaded = true
        })
        .catch((error) => {
          this.loadPromise = null
          throw error
        })
    }
    await this.loadPromise
  }

  private async loadConfigInternal(): Promise<void> {
    const read = await readJsonFile(this.configPath)
    if (read.kind === 'failed') {
      noteUnread(this.configPath, async () => {
        await this.ensureLoaded()
        await this.start()
        this.auto?.update()
        return true
      })
      throw new UnreadFileError(this.configPath, read.reason)
    }
    if (read.kind === 'ok' && read.value && typeof read.value === 'object') {
      const parsed = read.value as Partial<PersistedSyncConfig>
      if (parsed.version === CONFIG_FILE_VERSION) {
        this.config = {
          version: CONFIG_FILE_VERSION,
          enabled: parsed.enabled === true,
          coreDomains: {
            ...DEFAULT_CORE_DOMAINS,
            ...(parsed.coreDomains && typeof parsed.coreDomains === 'object'
              ? parsed.coreDomains
              : {}),
          },
          optionalDomains: {
            ...DEFAULT_SERVICE_OPTIONAL_DOMAINS,
            ...(parsed.optionalDomains && typeof parsed.optionalDomains === 'object'
              ? parsed.optionalDomains
              : {}),
          },
          botPersonasBackupOnly: parsed.botPersonasBackupOnly === true,
          relayPushEnabled: parsed.relayPushEnabled !== false,
          autoTrustPairedKeyHandoff: parsed.autoTrustPairedKeyHandoff !== false,
          requireExecutableGate: parsed.requireExecutableGate === true,
          backendId:
            typeof parsed.backendId === 'string' && parsed.backendId.length > 0
              ? parsed.backendId
              : OFFICIAL_BACKEND_ID,
          lastKeyVerifiedAt:
            typeof parsed.lastKeyVerifiedAt === 'number' &&
            Number.isFinite(parsed.lastKeyVerifiedAt)
              ? parsed.lastKeyVerifiedAt
              : null,
        }
      }
    }
  }

  private async saveConfig(): Promise<void> {
    const serialized = `${JSON.stringify(this.config, null, 2)}\n`
    const run = async (): Promise<void> => {
      await mkdir(this.syncDir, { recursive: true, mode: 0o700 })
      await writeFileAtomic(this.configPath, serialized, CONFIG_FILE_MODE)
    }
    const next = this.saveQueue.then(run, run)
    this.saveQueue = next.catch(() => {})
    await next
  }

  private activeAccountId(): string | null {
    if (!this.deps.isCloudEnabled()) return null
    const status = this.deps.getAccountStatus()
    return status.state === 'signed-in' ? status.account.id : null
  }

  private storageAccountId(): string {
    return this.activeAccountId() ?? LOCAL_ACCOUNT_FALLBACK
  }

  private listAvailableBackends(): ConfigSyncBackendOption[] {
    const official: ConfigSyncBackendOption = {
      id: OFFICIAL_BACKEND_ID,
      name: 'Kettu Cloud',
      kind: 'official',
      requiresPro: false,
      ...(this.deps.officialUnavailable !== undefined ? { disabled: true } : {}),
    }
    const out: ConfigSyncBackendOption[] = [official]
    const seen = new Set<string>([official.id])
    if (this.deps.listOwnRelaySyncConfigs) {
      for (const ownRelay of this.ownRelayConfigs()) {
        const id = ownRelaySyncBackendId(ownRelay.id ?? 'default')
        if (seen.has(id)) continue
        seen.add(id)
        out.push({
          id,
          name: ownRelay.name?.trim() || ownRelay.url,
          kind: 'own-relay',
          description: ownRelay.url,
          requiresPro: false,
          ...(!ownRelay.supportsSync
            ? {
                disabled: true,
                unavailableReason: ownRelay.unavailableReason ?? 'sync_unsupported',
              }
            : {}),
        })
      }
    } else {
      const ownRelay = this.deps.getOwnRelaySyncConfig?.()
      if (ownRelay?.url) {
        out.push({
          id: OWN_RELAY_SYNC_BACKEND_ID,
          name: 'Self-hosted Relay',
          kind: 'own-relay',
          description: ownRelay.url,
          requiresPro: false,
          ...(!ownRelay.supportsSync
            ? {
                disabled: true,
                unavailableReason: ownRelay.unavailableReason ?? 'sync_unsupported',
              }
            : {}),
        })
        seen.add(OWN_RELAY_SYNC_BACKEND_ID)
      }
    }
    const plugins = this.deps.listPluginBackends?.() ?? []
    for (const item of plugins) {
      if (!seen.has(item.id)) {
        seen.add(item.id)
        out.push(item)
      }
    }
    return out
  }

  private shouldListenForPeerNotifications(): boolean {
    return !this.stopped && this.config.enabled && this.config.relayPushEnabled
  }

  private reconcilePeerListening(manager: ConfigSyncManager | null): void {
    if (!manager) return
    if (this.shouldListenForPeerNotifications()) {
      manager.startPeerListening((error) => {
        this.deps.log?.warn(`Peer-triggered config sync failed: ${String(error)}`)
      })
    } else {
      manager.stopPeerListening()
    }
  }

  private createPeerNotifier(): SyncPeerNotifier {
    return {
      notify: async (notification) => {
        if (
          this.stopped ||
          !this.config.enabled ||
          !this.config.relayPushEnabled ||
          !this.deps.sendPeerNotification
        ) {
          return
        }
        const wire: RemoteSyncPeerNotificationWire = {
          accountId: notification.accountId,
          sourceDeviceId: notification.sourceDeviceId,
          vaultGeneration: notification.vaultGeneration,
          sentAt: notification.sentAt,
          changes: notification.changes.map((entry) => ({
            domain: entry.domain,
            itemId: entry.itemId,
            revision: entry.revision,
            deleted: entry.deleted,
            ...(entry.etag !== undefined ? { etag: entry.etag } : {}),
            ...(entry.schemaVersion !== undefined ? { schemaVersion: entry.schemaVersion } : {}),
            ...(entry.ciphertext !== undefined
              ? { ciphertextBase64: Buffer.from(entry.ciphertext).toString('base64') }
              : {}),
            updatedAt: entry.updatedAt,
          })),
        }
        this.deps.sendPeerNotification(wire)
      },
      subscribe: (listener) => {
        this.peerListeners.add(listener)
        return () => {
          this.peerListeners.delete(listener)
        }
      },
    }
  }

  private runReconcile<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.reconcileQueue.then(fn, fn)
    this.reconcileQueue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private disposeActiveManager(): Promise<void> {
    return this.runReconcile(async () => {
      const prev = this.manager
      this.manager = null
      this.managerKey = null
      await prev?.dispose()
    })
  }

  private resolveConfiguredBackendUnavailableError(
    availableBackends?: readonly ConfigSyncBackendOption[],
  ): string | null {
    const backendId = this.config.backendId
    if (backendId === OFFICIAL_BACKEND_ID) return this.deps.officialUnavailable ?? null
    if (isOwnRelaySyncBackendId(backendId)) {
      if (!this.deps.listOwnRelaySyncConfigs && !this.deps.getOwnRelaySyncConfig) {
        return null
      }
      const ownRelay = this.resolveOwnRelayForBackend(backendId)
      if (ownRelay?.supportsSync) return null
      const backends = availableBackends ?? this.listAvailableBackends()
      const option =
        backends.find((item) => item.id === backendId && item.kind === 'own-relay') ??
        (backendId === OWN_RELAY_SYNC_BACKEND_ID
          ? backends.find((item) => item.kind === 'own-relay')
          : undefined)
      if (option) return unavailableBackendErrorMessage(option)
      return 'Self-hosted relay sync backend is not available or lacks sync support'
    }
    const backends = availableBackends ?? this.deps.listPluginBackends?.() ?? []
    const pluginOption = backends.find((item) => item.id === backendId && item.kind === 'plugin')
    if (!pluginOption) {
      return `Sync backend plugin "${backendId}" is not installed or enabled`
    }
    if (pluginOption.disabled) {
      return unavailableBackendErrorMessage(pluginOption)
    }
    return null
  }

  private reconcileManager(forceRebuild = false): Promise<ConfigSyncManager | null> {
    return this.runReconcile(async () => {
      if (this.stopped) {
        const prev = this.manager
        this.manager = null
        this.managerKey = null
        await prev?.dispose()
        return null
      }
      const accountId = this.storageAccountId()
      const backendId = this.config.backendId
      const targetsOwnRelay = isOwnRelaySyncBackendId(backendId)
      const ownRelay = targetsOwnRelay ? this.resolveOwnRelayForBackend(backendId) : null
      if (this.resolveConfiguredBackendUnavailableError() !== null) {
        const prev = this.manager
        this.manager = null
        this.managerKey = null
        this.lastError = null
        await prev?.dispose()
        return null
      }
      const normalizedOwnRelayUrl =
        targetsOwnRelay && ownRelay ? normalizeSyncEndpointUrl(ownRelay.url) : ''
      const ownRelaySuffix =
        targetsOwnRelay && ownRelay
          ? `\0${ownRelay.id ?? 'default'}\0${normalizedOwnRelayUrl}\0${ownRelay.pin ?? ''}`
          : ''
      const key = `${accountId}\0${backendId}${ownRelaySuffix}`
      if (!forceRebuild && this.manager && this.managerKey === key) {
        this.manager.updateDomainConfig(
          enabledDomainsFromConfig(this.config),
          this.config.optionalDomains,
        )
        this.reconcilePeerListening(this.manager)
        return this.manager
      }

      const prev = this.manager
      this.manager = null
      this.managerKey = null
      await prev?.dispose()
      if (this.stopped) return null

      const backend: SyncStorageBackend = this.deps.createBackend
        ? this.deps.createBackend(backendId, accountId)
        : targetsOwnRelay && ownRelay?.supportsSync
          ? new KettuCloudSyncBackend({
              id: backendId,
              syncBaseUrl: `${ownRelay.url.replace(/\/+$/, '')}/v1/sync`,
              getAccessToken: () => ownRelay.getAccessKey(),
              deviceId: this.deps.getDeviceId(),
              ...((ownRelay.fetch ?? this.deps.fetch)
                ? { fetch: ownRelay.fetch ?? this.deps.fetch }
                : {}),
            })
          : new KettuCloudSyncBackend({
              accountUrl: this.deps.accountBaseUrl ?? ACCOUNT_URL,
              getAccessToken: () => this.deps.getAccessToken(),
              deviceId: this.deps.getDeviceId(),
              ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
            })

      const accountDir = join(
        this.syncDir,
        accountId === LOCAL_ACCOUNT_FALLBACK ? 'local' : accountId,
      )
      // Isolate cursor, ETag, and backup state per storage endpoint so editing a self-hosted relay's
      // URL under the same relay ID never reuses a stale cursor against a different vault.
      const backendIdentity =
        targetsOwnRelay && normalizedOwnRelayUrl
          ? `${backendId}\0${normalizedOwnRelayUrl}`
          : backendId
      const backendDir =
        backendId === OFFICIAL_BACKEND_ID
          ? accountDir
          : join(
              accountDir,
              'backends',
              createHash('sha256').update(backendIdentity).digest('hex').slice(0, 16),
            )
      if (backendId !== OFFICIAL_BACKEND_ID && backendIdentity !== backendId) {
        const legacyDir = join(
          accountDir,
          'backends',
          createHash('sha256').update(backendId).digest('hex').slice(0, 16),
        )
        await this.migrateLegacyBackendDirIfNeeded(legacyDir, backendDir)
      }
      if (this.stopped) return null

      const nextManager = new ConfigSyncManager({
        accountId,
        deviceId: this.deps.getDeviceId(),
        getDeviceName: this.deps.getDeviceName,
        dataDir: backendDir,
        keyStore: this.keyStore,
        backend,
        adapter: this.deps.adapter,
        peerNotifier: this.createPeerNotifier(),
        enabledDomains: enabledDomainsFromConfig(this.config),
        optionalDomains: this.config.optionalDomains,
        requireExecutableGate: this.config.requireExecutableGate,
        isSyncEnabled: () => !this.stopped && this.config.enabled,
        maxBackups: SYNC_MAX_BACKUPS,
        now: this.now,
        ...(this.deps.log ? { log: this.deps.log } : {}),
      })

      this.reconcilePeerListening(nextManager)

      this.manager = nextManager
      this.managerKey = key
      return nextManager
    })
  }

  private async migrateLegacyBackendDirIfNeeded(
    legacyDir: string,
    targetDir: string,
  ): Promise<void> {
    if (legacyDir === targetDir) return
    try {
      await access(targetDir)
      return
    } catch {
      // Target endpoint directory does not exist yet; check for legacy ID-only state to migrate.
    }
    try {
      await access(legacyDir)
    } catch {
      return
    }
    try {
      await mkdir(dirname(targetDir), { recursive: true, mode: 0o700 })
      await rename(legacyDir, targetDir)
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'EEXIST' || code === 'ENOTEMPTY') return
      this.deps.log?.warn(`Failed to migrate legacy sync backend directory: ${String(error)}`)
    }
  }

  private async requireManager(): Promise<ConfigSyncManager> {
    const manager = await this.reconcileManager()
    if (!manager) {
      throw new Error(
        this.resolveConfiguredBackendUnavailableError() ?? 'Config sync manager is unavailable',
      )
    }
    return manager
  }

  private async runSyncInternal(
    manager: ConfigSyncManager,
    options: SyncRunOptions = {},
  ): Promise<void> {
    if (!options.automatic) await this.automaticSync?.catch(() => {})
    if (this.stopped || !this.config.enabled || this.syncing) return
    this.syncing = true
    this.auto?.began()
    let outcome: AutoSyncOutcome = 'retry'
    try {
      await this.emitChanged()
      const result = await manager.sync(options)
      outcome = outcomeOf(result)
      if (this.manager !== manager || this.stopped) return
      if (result.status === 'error') {
        this.lastError = result.error ?? 'Config sync failed'
      } else if (result.status === 'pro_required') {
        this.lastError = 'pro_required'
      } else if (result.status !== 'disabled') {
        this.lastError = null
      }
    } catch (error) {
      if (this.manager === manager && !this.stopped) {
        this.lastError = error instanceof Error ? error.message : String(error)
      }
    } finally {
      this.syncing = false
      this.auto?.ended(outcome)
    }
  }

  private async buildState(): Promise<ConfigSyncState> {
    const accountStatus = this.deps.getAccountStatus()
    const cloudEnabled = this.deps.isCloudEnabled()
    const plan = resolveConfigSyncPlan(accountStatus, cloudEnabled)
    const accountId = this.storageAccountId()
    const keyEntry = await this.keyStore.loadKey(accountId).catch(() => null)
    const keyInitialized = keyEntry !== null
    const keyFingerprint = keyEntry ? masterKeyFingerprint(keyEntry.masterKey) : null
    const manager = this.manager
    const summary = manager ? await manager.getStatus() : null
    const stats = manager
      ? await manager.getObjectStats()
      : { objectCount: 0, syncedDomainCount: 0 }
    const rawConflicts = manager ? await manager.listConflicts() : []
    let snapshots: SyncBackupSnapshot[] = []
    let backupListError: string | null = null
    if (manager) {
      try {
        snapshots = await manager.listBackups()
      } catch (error) {
        backupListError = error instanceof Error ? error.message : String(error)
      }
    }
    const remoteBotBackups = manager ? await manager.listRemoteBotBackups() : []
    const localDeviceName = this.deps.getDeviceName()
    const deviceNames = manager?.deviceNames ?? {}
    const pendingApprovals = ((await manager?.listPendingApprovals()) ?? []).map((approval) => ({
      ...approval,
      sourceDevice: deviceNames[approval.sourceDevice ?? ''] ?? null,
    }))

    const conflicts: ConfigSyncConflictItem[] = rawConflicts.map((c) => ({
      ...hostKeysOf(c),
      id: c.id,
      domain: c.domain,
      itemId: c.itemId,
      ...(c.entry ? { entry: c.entry } : {}),
      canKeepBoth: canKeepBoth(c),
      title: conflictTitleOf(c),
      detectedAt: c.detectedAt,
      localUpdatedAt: c.localUpdatedAt,
      remoteUpdatedAt: c.remoteUpdatedAt,
      localDeviceName,
      remoteDeviceName: deviceNames[c.remoteDeviceId ?? ''] ?? '',
      localPreview: extractConflictPreview(c.localValue),
      remotePreview: extractConflictPreview(c.remoteValue),
    }))

    const quotaBytes =
      this.config.backendId !== OFFICIAL_BACKEND_ID
        ? (summary?.quotaBytes ?? null)
        : (summary?.quotaBytes ??
          (accountStatus.state === 'signed-in' && accountStatus.plan
            ? accountStatus.plan.storageBytes
            : plan === 'pro'
              ? PRO_DEFAULT_QUOTA_BYTES
              : plan === 'free'
                ? FREE_DEFAULT_QUOTA_BYTES
                : null))

    const managePlanUrl =
      accountStatus.state === 'signed-in'
        ? accountStatus.manageUrl
        : `${(this.deps.accountBaseUrl ?? ACCOUNT_URL).replace(/\/+$/, '')}/account/`

    const availableBackends = this.listAvailableBackends()
    const backendUnavailableError = this.resolveConfiguredBackendUnavailableError(availableBackends)
    const effectiveEnabled = this.config.enabled && backendUnavailableError === null
    const derivedStatus =
      this.config.enabled && backendUnavailableError !== null
        ? 'error'
        : this.syncing
          ? 'syncing'
          : !this.config.enabled
            ? 'disabled'
            : !keyInitialized
              ? 'locked'
              : (summary?.state ?? 'idle')

    const enabledCoreCount = CONFIG_SYNC_CORE_DOMAINS.filter(
      (d) => this.config.coreDomains[d],
    ).length

    return {
      enabled: effectiveEnabled,
      status: derivedStatus,
      plan,
      cloudOff: !cloudEnabled,
      keyInitialized,
      keyFingerprint,
      lastKeyVerifiedAt: this.config.lastKeyVerifiedAt,
      lastSyncAt: summary?.lastSyncAt ?? null,
      vaultGeneration: summary?.vaultGeneration || this.lastVaultGeneration,
      objectCount: stats.objectCount,
      syncedDomainCount: stats.syncedDomainCount > 0 ? stats.syncedDomainCount : enabledCoreCount,
      usedBytes: summary?.usedBytes ?? 0,
      quotaBytes,
      coreDomains: { ...this.config.coreDomains },
      optionalDomains: { ...this.config.optionalDomains },
      botPersonasBackupOnly: this.config.botPersonasBackupOnly,
      remoteBotBackups,
      backendId: this.config.backendId,
      availableBackends,
      relayPushEnabled: this.config.relayPushEnabled,
      autoTrustPairedKeyHandoff: this.config.autoTrustPairedKeyHandoff,
      requireExecutableGate: this.config.requireExecutableGate,
      pendingApprovals,
      conflicts,
      pausedItems: [
        ...new Map(
          (summary?.pausedItems ?? []).map(({ domain, itemId, value }) => [
            itemId,
            conflictTitleOf({ domain, itemId, localValue: value, remoteValue: null }),
          ]),
        ).values(),
      ],
      snapshots,
      maxSnapshots: SYNC_MAX_BACKUPS,
      handoff: this.activeHandoff ? { ...this.activeHandoff } : null,
      onlinePeers: this.deps.listOnlinePeers?.() ?? [],
      managePlanUrl,
      error:
        (this.config.enabled ? backendUnavailableError : null) ??
        (this.config.backendId === OFFICIAL_BACKEND_ID ? this.deps.officialUnavailable : null) ??
        this.lastError ??
        summary?.error ??
        backupListError ??
        null,
      ...(derivedStatus === 'error' && backendUnavailableError === null && summary?.errorCode
        ? { errorCode: summary.errorCode }
        : {}),
    }
  }

  private broadcast(state: ConfigSyncState): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(state)
      } catch (error) {
        this.deps.log?.warn(`Config sync listener failed: ${String(error)}`)
      }
    }
  }

  private async emitChanged(): Promise<ConfigSyncState> {
    const state = await this.buildState()
    if (!this.stopped) this.broadcast(state)
    this.auto?.update()
    return state
  }
}
