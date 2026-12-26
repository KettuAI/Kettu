// 工作环境配置端到端加密同步的共享契约：同步域、密文元数据、冲突副本、
// 新机可执行资产审批门禁、本地回滚快照、可插拔存储后端以及在线对端热推通知接口。

import { sha256 } from '@noble/hashes/sha2.js'
import type { HarnessId } from './agents'
import type { BotAvatar, BotLimits, BotSyncMode } from './bots'

/** 默认与可选配置同步域的稳定枚举顺序（与 cloud#299 及 relay#38 全 13 域严格对齐）。 */
export const CONFIG_SYNC_DOMAINS = [
  'settings',
  'themes',
  'skills',
  'mcp',
  'workflows',
  'commands-roles',
  'plugins',
  'optional',
  'memory',
  'secrets',
  'hosts-network',
  'tasks-board',
  'client-prefs',
] as const

export type ConfigSyncDomain = (typeof CONFIG_SYNC_DOMAINS)[number]

/** 除标量 `settings` 外的所有集合同步域类型。 */
export type ConfigSyncCollectionDomain = Exclude<ConfigSyncDomain, 'settings'>

/** 除标量 `settings` 外的全部集合同步域（由 `CONFIG_SYNC_DOMAINS` 单一真源动态派生）。 */
export const CONFIG_SYNC_COLLECTION_DOMAINS: readonly ConfigSyncCollectionDomain[] =
  CONFIG_SYNC_DOMAINS.filter(
    (domain): domain is ConfigSyncCollectionDomain => domain !== 'settings',
  )

/** 当前配置同步条目的默认协议版本。 */
export const CONFIG_SYNC_SCHEMA_VERSION = 1

/** 集合删除墓碑的保留有效期（90 天），防止长期离线设备重新上线时复活已删条目。 */
export const SYNC_TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000

/** 应用远端变更前默认保留的本地增量回滚快照上限。 */
export const SYNC_MAX_BACKUPS = 10

/** 校验给定值是否为受支持的配置同步域。 */
export function isConfigSyncDomain(value: unknown): value is ConfigSyncDomain {
  return (CONFIG_SYNC_DOMAINS as readonly unknown[]).includes(value)
}

/** 云端（kettu-cloud）与自建中继（KettuAI/relay）强制校验的同步条目 ID 最大长度。 */
export const SYNC_ITEM_ID_MAX_LENGTH = 128

/** 与 kettu-cloud / KettuAI/relay 校验规则严格一致的同步条目 ID 字符集与长度正则。 */
export const SYNC_ITEM_ID_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/

/** 确定性可逆编码后的传输层 `itemId` 前缀（用于含非法字符且编码后不超过 128 字符的逻辑键）。 */
export const SYNC_ENCODED_ITEM_ID_PREFIX = '_e1_'

/** 超 128 字符逻辑键经可读前缀 + 短 SHA-256 哈希截断后的传输层 `itemId` 前缀。 */
export const SYNC_HASHED_ITEM_ID_PREFIX = '_h1_'

const SYNC_HASH_BYTES = 16 // 128-bit SHA-256 前缀（32 位小写十六进制字符）
const syncItemTextEncoder = new TextEncoder()
const syncItemTextDecoder = new TextDecoder('utf-8', { fatal: true })

/**
 * 校验给定字符串是否严格满足 kettu-cloud 与 KettuAI/relay 的同步条目 ID 契约：
 * 仅允许 `[a-zA-Z0-9._-]`、长度 1..128，且禁止 `.`、`..` 或包含 `..`（防路径穿越）。
 */
export function isValidSyncItemId(value: string): boolean {
  return (
    SYNC_ITEM_ID_PATTERN.test(value) && value !== '.' && value !== '..' && !value.includes('..')
  )
}

function hexNibble(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10
  return -1
}

function encodeReversibleSyncItemBody(bytes: Uint8Array): string {
  let out = ''
  let prevWasDot = false
  for (const byte of bytes) {
    // 安全 ASCII 字符直接保留（A-Z、a-z、0-9、'-'），保持传输键高可读性
    if (
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      (byte >= 0x30 && byte <= 0x39) ||
      byte === 0x2d
    ) {
      out += String.fromCharCode(byte)
      prevWasDot = false
    } else if (byte === 0x2e) {
      // '.' 允许透传，但紧跟在 '.' 之后时转义为 `_2e`，确保结果绝不包含 `..`
      if (prevWasDot) {
        out += '_2e'
        prevWasDot = false
      } else {
        out += '.'
        prevWasDot = true
      }
    } else if (byte === 0x5f) {
      // '_' 作为转义引导符自身双写为 `__`
      out += '__'
      prevWasDot = false
    } else {
      out += `_${byte.toString(16).padStart(2, '0')}`
      prevWasDot = false
    }
  }
  return out
}

function decodeReversibleSyncItemBody(body: string): string | null {
  if (body.length === 0) return null
  const bytes: number[] = []
  for (let i = 0; i < body.length; i++) {
    const code = body.charCodeAt(i)
    if (code === 0x5f) {
      if (i + 1 >= body.length) return null
      const next = body.charCodeAt(i + 1)
      if (next === 0x5f) {
        bytes.push(0x5f)
        i += 1
        continue
      }
      if (i + 2 >= body.length) return null
      const hi = hexNibble(next)
      const lo = hexNibble(body.charCodeAt(i + 2))
      if (hi < 0 || lo < 0) return null
      bytes.push((hi << 4) | lo)
      i += 2
      continue
    }
    if (
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      (code >= 0x30 && code <= 0x39) ||
      code === 0x2d ||
      code === 0x2e
    ) {
      bytes.push(code)
      continue
    }
    return null
  }
  try {
    return syncItemTextDecoder.decode(new Uint8Array(bytes))
  } catch {
    return null
  }
}

function encodeHashedSyncItemId(raw: string, utf8Bytes: Uint8Array): string {
  const digest = sha256(utf8Bytes)
  let hashHex = ''
  for (let i = 0; i < SYNC_HASH_BYTES; i++) {
    hashHex += digest[i]!.toString(16).padStart(2, '0')
  }
  const maxPrefixLen =
    SYNC_ITEM_ID_MAX_LENGTH - SYNC_HASHED_ITEM_ID_PREFIX.length - 1 - hashHex.length
  const readable = raw
    .replace(/[^a-zA-Z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxPrefixLen)
    .replace(/-+$/g, '')
  return readable.length > 0
    ? `${SYNC_HASHED_ITEM_ID_PREFIX}${readable}_${hashHex}`
    : `${SYNC_HASHED_ITEM_ID_PREFIX}${hashHex}`
}

/**
 * 将任意逻辑业务 `itemId` 确定性地映射为严格满足 `^[a-zA-Z0-9._-]{1,128}$`（且不含 `..`）的传输层键：
 * - 已满足契约的纯安全短键原样透传（天然幂等，完全兼容历史已同步数据）；
 * - 含 `:`、`/`、URL、空格、Unicode、`.`/`..` 且可逆编码后 ≤128 字符的键映射为可读可逆的 `_e1_...`；
 * - 编码后超过 128 字符的超长键映射为可读安全前缀 + 32 位 SHA-256 哈希 `_h1_<prefix>_<hash>`，
 *   并在加密 payload 内保留完整原始业务 ID 以供解密后无损还原。
 */
export function encodeSyncItemId(itemId: string): string {
  if (typeof itemId !== 'string' || itemId.length === 0) {
    throw new Error('Sync itemId must be a non-empty string')
  }
  if (isValidSyncItemId(itemId)) {
    return itemId
  }
  const utf8Bytes = syncItemTextEncoder.encode(itemId)
  const reversible = `${SYNC_ENCODED_ITEM_ID_PREFIX}${encodeReversibleSyncItemBody(utf8Bytes)}`
  if (reversible.length <= SYNC_ITEM_ID_MAX_LENGTH && isValidSyncItemId(reversible)) {
    return reversible
  }
  return encodeHashedSyncItemId(itemId, utf8Bytes)
}

/**
 * 将传输层 `itemId` 逆向还原为原始逻辑业务键：
 * - `_e1_...` 确定性无损解码为原始 UTF-8 逻辑键；
 * - `_h1_...` 为超长哈希截断键，无法仅凭键名逆推，返回 `null`（调用方应从解密载荷或本地状态索引还原）；
 * - 普通安全短键及历史未编码键原样返回；空串或畸形 `_e1_` 返回 `null`。
 */
export function decodeSyncItemId(itemId: string): string | null {
  if (typeof itemId !== 'string' || itemId.length === 0) return null
  if (itemId.startsWith(SYNC_HASHED_ITEM_ID_PREFIX)) {
    return null
  }
  if (itemId.startsWith(SYNC_ENCODED_ITEM_ID_PREFIX)) {
    return decodeReversibleSyncItemBody(itemId.slice(SYNC_ENCODED_ITEM_ID_PREFIX.length))
  }
  return itemId
}

/** 单条同步记录的元数据视图（不包含任何明文密钥或内容体）。 */
export interface SyncItemMetadata {
  domain: ConfigSyncDomain
  itemId: string
  schemaVersion: number
  etag: string | null
  revision: number
  updatedAt: number
  deleted: boolean
  sizeBytes?: number
  deviceId?: string | null
  checksum?: string | null
}

/** 端到端加密后的同步对象载荷，用于传输与存储层交互。 */
export interface EncryptedSyncBlob {
  domain: ConfigSyncDomain
  itemId: string
  schemaVersion: number
  vaultGeneration: number
  ciphertext: Uint8Array
  aad: string
}

/** 并发编辑冲突记录，完整保留本机与远端两份副本以防静默丢失。 */
export interface SyncConflictCopy {
  id: string
  domain: ConfigSyncDomain
  itemId: string
  /** The names that lead to the entry in conflict, when it is one entry of a setting. */
  entry?: string[]
  detectedAt: number
  localUpdatedAt: number
  remoteUpdatedAt: number
  localDeviceId: string | null
  remoteDeviceId: string | null
  localValue: unknown
  remoteValue: unknown
  localChecksum: string
  remoteChecksum: string
  /** The item the other version came as, when that is the same memory under another project name. */
  fromItemId?: string
  resolved: boolean
}

/** 新机需要经过本地确认门禁的可执行资产类别。 */
export type PendingExecutableKind = 'mcp_stdio' | 'plugin_code' | 'workflow'

/** 可执行资产门禁的审批状态。 */
export type PendingExecutableStatus = 'pending' | 'approved' | 'rejected'

/** 同步到新机后暂存待用户显式确认的可执行资产条目。 */
export interface PendingExecutableApproval {
  id: string
  kind: PendingExecutableKind
  domain: ConfigSyncDomain
  itemId: string
  sourceDevice: string | null
  summary: string
  command?: string
  args?: string[]
  permissions?: string[]
  checksum: string
  status: PendingExecutableStatus
  createdAt: number
  updatedAt: number
  decidedAt?: number | null
}

/** 应用远端同步变更前落盘的本地增量备份快照摘要。 */
export interface SyncBackupSnapshot {
  id: string
  createdAt: number
  reason: string
  domains: ConfigSyncDomain[]
  /** 创建快照时启用的可选扩展域开关，回滚时用于精准限定可清理范围，避免误删未启用同步的数据。 */
  optionalDomains?: SyncOptionalDomains
  itemCount: number
  sizeBytes: number
  /** Taken by a sync the user did not start. These have a limit of their own. */
  automatic?: true
}

/** 可选同步扩展域的显式开关（模型服务商结构默认关闭）。 */
export interface SyncOptionalDomains {
  botPersonas: boolean
  routines: boolean
  sshBookmarks: boolean
  /** 默认关闭：开启后仅同步服务商端点、模型列表与价格，绝不包含 API Key 或网关密钥。 */
  modelProviders: boolean
}

export const DEFAULT_SYNC_OPTIONAL_DOMAINS: Readonly<SyncOptionalDomains> = {
  botPersonas: false,
  routines: false,
  sshBookmarks: false,
  modelProviders: false,
}

/** 同步引擎的整体运行态。 */
export type SyncStateKind =
  'disabled' | 'locked' | 'idle' | 'syncing' | 'pro_required' | 'generation_mismatch' | 'error'

/** Sync errors the settings page explains instead of showing their text. */
export type SyncErrorCode =
  /** Data in the cloud does not decrypt with this device's master key. */
  'key_mismatch'

/** 暴露给主进程与客户端的同步状态总览。 */
export interface SyncStatusSummary {
  state: SyncStateKind
  backendId: string
  keyInitialized: boolean
  vaultGeneration: number
  cursor: number
  lastSyncAt: number | null
  usedBytes: number | null
  quotaBytes: number | null
  pendingApprovals: number
  unresolvedConflicts: number
  /** Items automatic syncs leave out for having gone back and forth between computers. */
  pausedItems: Array<{ domain: ConfigSyncDomain; itemId: string; value: unknown }>
  backupCount: number
  enabledDomains: ConfigSyncDomain[]
  optionalDomains: SyncOptionalDomains
  error: string | null
  errorCode?: SyncErrorCode
}

/** 远端密文库的状态响应。 */
export interface SyncRemoteStatus {
  enabled: boolean
  proRequired?: boolean
  vaultGeneration: number
  cursor: number
  usedBytes: number
  quotaBytes: number | null
  itemCount?: number
}

/** 远端密文库列表接口返回的条目摘要。 */
export interface SyncRemoteItemMeta {
  domain: ConfigSyncDomain
  itemId: string
  schemaVersion: number
  etag: string
  revision: number
  updatedAt: number
  deleted: boolean
  sizeBytes: number
  deviceId?: string | null
}

/** 远端密文库返回的未删除加密对象。 */
export interface SyncRemoteObject {
  deleted: false
  domain: ConfigSyncDomain
  itemId: string
  schemaVersion: number
  vaultGeneration: number
  etag: string
  revision: number
  updatedAt: number
  ciphertext: Uint8Array
  deviceId?: string | null
}

/** 远端单条对象墓碑响应（对应 HTTP 410）。 */
export interface SyncRemoteTombstone {
  deleted: true
  revision: number
  updatedAt: number
  etag?: string | null
}

export type SyncRemoteGetResult = SyncRemoteObject | SyncRemoteTombstone | null

/** 远端条件写入结果（支持乐观锁 412、代次冲突 409、订阅门禁 403 与配额超限）。 */
export type SyncPutResult =
  | {
      ok: true
      etag: string
      revision: number
      updatedAt: number
      vaultGeneration: number
      usedBytes?: number
    }
  | { ok: false; reason: 'etag_mismatch'; currentEtag?: string | null }
  | { ok: false; reason: 'vault_generation_mismatch'; serverGeneration: number }
  | { ok: false; reason: 'pro_required' }
  | {
      ok: false
      reason: 'quota_exceeded'
      usedBytes?: number
      quotaBytes?: number | null
      message?: string
    }

/** 远端条件删除结果。 */
export type SyncDeleteResult =
  | {
      ok: true
      revision: number
      updatedAt: number
      vaultGeneration: number
      usedBytes?: number
    }
  | { ok: false; reason: 'etag_mismatch'; currentEtag?: string | null }
  | { ok: false; reason: 'vault_generation_mismatch'; serverGeneration: number }
  | { ok: false; reason: 'pro_required' }
  | { ok: false; reason: 'not_found' }

/**
 * 可插拔密文对象存储后端契约：官方云后端与第三方（Git / WebDAV / S3 等）插件共用同一套驱动接口。
 */
export interface SyncStorageBackend {
  readonly id: string
  status(): Promise<SyncRemoteStatus>
  list(params?: { domain?: ConfigSyncDomain; since?: number; includeDeleted?: boolean }): Promise<{
    vaultGeneration: number
    nextCursor: number
    items: SyncRemoteItemMeta[]
  }>
  get(domain: ConfigSyncDomain, itemId: string): Promise<SyncRemoteGetResult>
  put(params: {
    domain: ConfigSyncDomain
    itemId: string
    schemaVersion: number
    vaultGeneration: number
    ciphertext: Uint8Array
    ifMatch?: string
    ifNoneMatch?: '*'
    deviceId?: string
  }): Promise<SyncPutResult>
  delete(params: {
    domain: ConfigSyncDomain
    itemId: string
    vaultGeneration: number
    ifMatch?: string
  }): Promise<SyncDeleteResult>
  reset(): Promise<{ vaultGeneration: number; usedBytes: number }>
}

/** 在线已配对设备间经加密通道广播的单条变更摘要（可选内联端到端密文）。 */
export interface SyncPeerChangeEntry {
  domain: ConfigSyncDomain
  itemId: string
  revision: number
  deleted: boolean
  etag?: string | null
  schemaVersion?: number
  ciphertext?: Uint8Array
  updatedAt: number
}

/** 在线主机间热推的配置同步通知载荷。 */
export interface SyncPeerChangeNotification {
  accountId: string
  sourceDeviceId: string
  vaultGeneration: number
  changes: SyncPeerChangeEntry[]
  sentAt: number
}

/**
 * 可选的在线主机热推通知接口：供中继流式通道在无需改动同步内核的情况下接入实时推送。
 */
export interface SyncPeerNotifier {
  notify(notification: SyncPeerChangeNotification): Promise<void>
  subscribe(listener: (notification: SyncPeerChangeNotification) => void): () => void
}

/** 已配对在线设备间通过加密通道移交同步主密钥的信封载荷。 */
export interface SyncKeyHandoffEnvelope {
  version: 1
  accountId: string
  sourceDeviceId: string
  targetDeviceId: string
  nonce: string
  issuedAt: number
  expiresAt: number
  masterKeyBase64: string
  keyFingerprint: string
}

/** 核心配置同步域枚举（含全量记忆、E2EE 凭据库、主机网络、任务项目元数据与跨端客户端偏好）。 */
export const CONFIG_SYNC_CORE_DOMAINS = [
  'settings',
  'themes',
  'skills',
  'mcp',
  'workflows',
  'commands-roles',
  'plugins',
  'memory',
  'secrets',
  'hosts-network',
  'tasks-board',
  'client-prefs',
] as const

export type ConfigSyncCoreDomain = (typeof CONFIG_SYNC_CORE_DOMAINS)[number]

/** 4 个可选扩展同步域键名。 */
export const CONFIG_SYNC_OPTIONAL_KEYS = [
  'botPersonas',
  'routines',
  'sshBookmarks',
  'modelProviders',
] as const

export type ConfigSyncOptionalDomainKey = (typeof CONFIG_SYNC_OPTIONAL_KEYS)[number]

/** 设置页可切换的 11 个同步域键名（7 核心域 + 4 可选扩展域）。 */
export type ConfigSyncDomainKey = ConfigSyncCoreDomain | ConfigSyncOptionalDomainKey

/** 校验是否为合法的 11 个可切换配置同步域键名。 */
export function isConfigSyncDomainKey(value: unknown): value is ConfigSyncDomainKey {
  return (
    (CONFIG_SYNC_CORE_DOMAINS as readonly unknown[]).includes(value) ||
    (CONFIG_SYNC_OPTIONAL_KEYS as readonly unknown[]).includes(value)
  )
}

/** 账号订阅在云同步页中的档位分类。 */
export type ConfigSyncPlanKind = 'pro' | 'free' | 'signedOut'

/** 自建中继离线密文存储后端暂不可选时的结构化原因。 */
export type SyncBackendUnavailableReason =
  'missing_access_key' | 'sync_unsupported' | 'probe_failed'

/** 可插拔同步密文存储后端选项摘要。 */
export interface ConfigSyncBackendOption {
  id: string
  name: string
  kind: 'official' | 'own-relay' | 'plugin'
  /** 当 `kind === 'plugin'` 时指向提供该存储后端的已安装插件 ID。 */
  pluginId?: string
  /** Changes with the settings and secrets of the plugin. */
  settingsRevision?: number
  description?: string
  requiresPro?: boolean
  /** 为 `true` 时在后端选择器中以禁用态展示，不可切换至该后端。 */
  disabled?: boolean
  /** 后端当前暂不可选的结构化原因（供设置页展示中英双语说明）。 */
  unavailableReason?: SyncBackendUnavailableReason
}

/** 在线已配对设备间经 Noise 通道进行同步主密钥转交的当前会话状态。 */
export interface ConfigSyncKeyHandoffRequest {
  requestId: string
  direction: 'incoming' | 'outgoing'
  peerDeviceId: string
  peerDeviceName: string
  viaLabel: string
  /** 6 位分组安全核对码（如 `482 917`），源设备与新设备计算结果一致。 */
  sasCode: string
  createdAt: number
  expiresAt: number
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'completed' | 'failed'
  error?: string
}

/** 可用于发起在线密钥转交的已配对在线主机摘要。 */
export interface ConfigSyncOnlinePeer {
  hostId: string
  name: string
  platform: string
}

/** 面向设置弹窗展示的文本并发冲突条目。 */
export interface ConfigSyncConflictItem {
  id: string
  domain: ConfigSyncDomain
  itemId: string
  /** Set when only one entry of a setting is in conflict. */
  entry?: string[]
  /** Whether both versions can be kept; otherwise the strategy `both` is refused. */
  canKeepBoth: boolean
  title: string
  detectedAt: number
  localUpdatedAt: number
  remoteUpdatedAt: number
  localDeviceName: string
  /** Empty when the other computer has not told its name, as versions before 0.1.99. */
  remoteDeviceName: string
  localPreview: string
  remotePreview: string
  /** The fingerprints, when it is an SSH bookmark with another host key on each side. */
  hostKeys?: { local: string; remote: string }
}

/** 导出给用户备份的同步恢复码结果。 */
export interface ConfigSyncRecoveryCodeResult {
  recoveryCode: string
  /** 按 4 字符切分的格式化分段数组（便于等宽网格展示）。 */
  segments: string[]
  fingerprint: string
  verifiedAt: number
}

/** S6 可执行资产门禁批量确认请求。 */
export interface ConfigSyncResolveGateInput {
  approveIds: string[]
  rejectIds: string[]
}

/** 文本并发冲突解决请求。 */
export type ConfigSyncConflictStrategy = 'local' | 'remote' | 'both'

export interface ConfigSyncResolveConflictInput {
  id: string
  strategy: ConfigSyncConflictStrategy
}

/**
 * Summary of a Bot persona backed up in E2EE config sync that lives on another Home Host
 * (not auto-instantiated locally). Used to show offline availability and explicit local takeover.
 */
export interface SyncedRemoteBotBackup {
  id: string
  name: string
  handle: string
  description: string
  avatar: Exclude<BotAvatar, { kind: 'image' }>
  agentId: HarnessId
  model: string | null
  effort: string | null
  syncMode: BotSyncMode
  homeHostId: string | null
  homeHostName: string | null
  homeDeviceId: string | null
  homeClaimedAt?: number
  updatedAt: number
}

/**
 * Optional fallback persona snapshot passed by the renderer when taking over an offline
 * single-host Bot whose Home Host is away and cloud sync has not yet cached its backup.
 */
export interface ConfigSyncBotTakeoverFallback {
  name: string
  handle: string
  description: string
  avatar: Exclude<BotAvatar, { kind: 'image' }>
  agentId: HarnessId
  model: string | null
  effort: string | null
  roleMarkdown: string
  limits?: BotLimits
}

/** Result returned after explicitly taking over a Bot onto the current host. */
export interface ConfigSyncTakeoverBotResult {
  botId: string
  state: ConfigSyncState
}

/** 面向渲染层的配置 E2EE 云同步完整状态快照。 */
export interface ConfigSyncState {
  enabled: boolean
  status: SyncStateKind
  plan: ConfigSyncPlanKind
  cloudOff: boolean
  keyInitialized: boolean
  keyFingerprint: string | null
  lastKeyVerifiedAt: number | null
  lastSyncAt: number | null
  vaultGeneration: number
  objectCount: number
  syncedDomainCount: number
  usedBytes: number
  quotaBytes: number | null
  coreDomains: Record<ConfigSyncCoreDomain, boolean>
  optionalDomains: SyncOptionalDomains
  /**
   * When true, Bot personas from other devices are backed up in the vault only and never
   * auto-instantiated locally (even for `replica` Bots) until explicitly taken over.
   */
  botPersonasBackupOnly?: boolean
  /** Deferred Bot personas owned by other hosts cached in the local sync state. */
  remoteBotBackups?: SyncedRemoteBotBackup[]
  backendId: string
  availableBackends: ConfigSyncBackendOption[]
  relayPushEnabled: boolean
  /** 已配对设备高信任策略：开启后经 Noise 认证的配对设备自动接收同步主密钥（默认开启）。 */
  autoTrustPairedKeyHandoff: boolean
  /** 新机可执行资产审批门禁：默认关闭（高信任），开启后按 S6 逐项确认。 */
  requireExecutableGate: boolean
  pendingApprovals: PendingExecutableApproval[]
  conflicts: ConfigSyncConflictItem[]
  /**
   * The names of the items automatic sync leaves out for having gone back and forth between
   * computers; versions before 0.1.105 leave it out.
   */
  pausedItems?: string[]
  snapshots: SyncBackupSnapshot[]
  maxSnapshots: number
  handoff: ConfigSyncKeyHandoffRequest | null
  onlinePeers: ConfigSyncOnlinePeer[]
  managePlanUrl: string
  error: string | null
  /** Set when `error` has one; hosts before it was added leave it out. */
  errorCode?: SyncErrorCode
}

/** 渲染层 `window.kettu.configSync` 统一接口契约。 */
export interface ConfigSyncApi {
  getState(): Promise<ConfigSyncState>
  enableFresh(): Promise<{ state: ConfigSyncState; recovery: ConfigSyncRecoveryCodeResult }>
  restoreWithRecoveryCode(code: string): Promise<ConfigSyncState>
  requestKeyHandoff(targetHostId?: string): Promise<ConfigSyncState>
  approveKeyHandoff(requestId: string): Promise<ConfigSyncState>
  rejectKeyHandoff(requestId: string): Promise<ConfigSyncState>
  getRecoveryCode(): Promise<ConfigSyncRecoveryCodeResult>
  setEnabled(enabled: boolean): Promise<ConfigSyncState>
  setDomainEnabled(domain: ConfigSyncDomainKey, enabled: boolean): Promise<ConfigSyncState>
  setBotPersonasBackupOnly(backupOnly: boolean): Promise<ConfigSyncState>
  takeoverBot(
    botId: string,
    fallback?: ConfigSyncBotTakeoverFallback,
  ): Promise<ConfigSyncTakeoverBotResult>
  setRelayPushEnabled(enabled: boolean): Promise<ConfigSyncState>
  setAutoTrustKeyHandoff(enabled: boolean): Promise<ConfigSyncState>
  setRequireExecutableGate(enabled: boolean): Promise<ConfigSyncState>
  setBackend(backendId: string): Promise<ConfigSyncState>
  syncNow(): Promise<ConfigSyncState>
  resolveGateItems(input: ConfigSyncResolveGateInput): Promise<ConfigSyncState>
  resolveConflict(input: ConfigSyncResolveConflictInput): Promise<ConfigSyncState>
  restoreSnapshot(snapshotId: string): Promise<ConfigSyncState>
  resetCloudVault(): Promise<ConfigSyncState>
  onChange(listener: (state: ConfigSyncState) => void): () => void
}

/** Placeholder sync account ID used in local (unauthenticated / cloud-off) mode with self-hosted or plugin backends. */
export const LOCAL_SYNC_ACCOUNT_ID = '__local__'

/** 官方默认云端密文存储后端 ID。 */
export const OFFICIAL_SYNC_BACKEND_ID = 'kettu-cloud'

/** Legacy single self-hosted relay sync backend ID (resolves to `'default'` or first enabled sync-capable relay). */
export const OWN_RELAY_SYNC_BACKEND_ID = 'own-relay'

/** Prefix for per-entry self-hosted relay sync backend IDs (`own-relay:<id>`). */
export const OWN_RELAY_SYNC_BACKEND_PREFIX = 'own-relay:'

/** Builds the sync backend ID for a specific self-hosted relay entry. */
export function ownRelaySyncBackendId(relayId: string): string {
  return `${OWN_RELAY_SYNC_BACKEND_PREFIX}${relayId}`
}

/** Extracts the self-hosted relay entry ID from a sync backend ID, or null if not an own-relay backend. */
export function parseOwnRelaySyncBackendId(backendId: string): string | null {
  if (backendId === OWN_RELAY_SYNC_BACKEND_ID) return 'default'
  if (backendId.startsWith(OWN_RELAY_SYNC_BACKEND_PREFIX)) {
    const id = backendId.slice(OWN_RELAY_SYNC_BACKEND_PREFIX.length)
    return id.length > 0 ? id : null
  }
  return null
}

/** True when `backendId` targets any self-hosted relay sync backend (`own-relay` or `own-relay:<id>`). */
export function isOwnRelaySyncBackendId(backendId: string): boolean {
  return parseOwnRelaySyncBackendId(backendId) !== null
}

/** 云同步设置页三种视图形态：开启态 / 首次引导态 / 未登录（需登录或选后端）引导态。 */
export type SyncPageMode = 'active' | 'onboarding' | 'free'

/** Free / 未登录态下「自选存储后端插件」行的交互状态摘要。 */
export interface FreePluginBackendRowState {
  /** 是否至少已安装一个第三方同步存储后端插件。 */
  hasInstalledPlugins: boolean
  /** 所有已安装的 `kind === 'plugin'` 存储后端列表。 */
  pluginBackends: ConfigSyncBackendOption[]
  /** 下拉选择控件当前匹配的插件后端 ID（未选中或原插件已卸载时为空串以显示占位提示）。 */
  selectedBackendId: string
}

/** 面向后端选择控件的存储后端选项结构。 */
export interface SyncBackendSelectOption {
  value: string
  label: string
  hint?: string
  disabled?: boolean
}

/** 判断当前是否已选定一个已安装且可用的第三方插件存储后端。 */
export function isUsingPluginSyncBackend(state: ConfigSyncState | null): boolean {
  if (!state) return false
  return (
    state.backendId !== OFFICIAL_SYNC_BACKEND_ID &&
    !isOwnRelaySyncBackendId(state.backendId) &&
    state.availableBackends.some(
      (item) => item.id === state.backendId && item.kind === 'plugin' && !item.disabled,
    )
  )
}

/** Returns whether the state's currently configured `backendId` is installed and available. */
export function isConfiguredSyncBackendAvailable(state: ConfigSyncState | null): boolean {
  if (!state) return false
  if (state.backendId === OFFICIAL_SYNC_BACKEND_ID) return true
  if (isOwnRelaySyncBackendId(state.backendId)) return isUsingOwnRelaySyncBackend(state)
  return isUsingPluginSyncBackend(state)
}

/** Returns whether an available self-hosted relay sync backend (`'own-relay'` or `'own-relay:<id>'`) is active. */
export function isUsingOwnRelaySyncBackend(state: ConfigSyncState | null): boolean {
  if (!state || !isOwnRelaySyncBackendId(state.backendId)) return false
  const exact = state.availableBackends.find(
    (item) => item.id === state.backendId && item.kind === 'own-relay' && !item.disabled,
  )
  if (exact) return true
  if (state.backendId === OWN_RELAY_SYNC_BACKEND_ID) {
    return state.availableBackends.some((item) => item.kind === 'own-relay' && !item.disabled)
  }
  return false
}

/** 列出当前已安装的第三方同步存储后端插件选项。 */
export function listInstalledPluginBackends(
  state: ConfigSyncState | null,
): ConfigSyncBackendOption[] {
  if (!state) return []
  return state.availableBackends.filter((item) => item.kind === 'plugin')
}

/** Structured error code thrown by enableFresh when this device already has a sync master key. */
export const SYNC_MASTER_KEY_EXISTS_CODE = 'master_key_exists' as const

/** Canonical error message for `master_key_exists` (also matched after Electron IPC strips error properties). */
export const SYNC_MASTER_KEY_EXISTS_MESSAGE =
  'A sync master key is already initialized on this computer. Re-enable sync or reset the cloud vault before creating a new master key.'

/** Detects `master_key_exists` errors both in-process (via `.code`) and across Electron IPC (via `.message`). */
export function isSyncMasterKeyExistsError(error: unknown): boolean {
  if (!error) return false
  if (typeof error === 'object') {
    const rec = error as { code?: unknown; cause?: unknown }
    if (rec.code === SYNC_MASTER_KEY_EXISTS_CODE) return true
    if (rec.cause && isSyncMasterKeyExistsError(rec.cause)) return true
  }
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return (
    message.includes(SYNC_MASTER_KEY_EXISTS_CODE) ||
    message.includes(SYNC_MASTER_KEY_EXISTS_MESSAGE)
  )
}

/** Status dot tone for the cloud sync management header row. */
export type SyncMasterStatusTone = 'danger' | 'warn' | 'info' | 'ok' | 'muted'

/** Headline state variant for the cloud sync management header row. */
export type SyncMasterStatusHeadline =
  'error' | 'generation_mismatch' | 'syncing' | 'paused' | 'synced_with_relay' | 'synced_cloud_only'

/** Reason why the "Sync now" action is currently disabled, or null when enabled. */
export type SyncNowDisabledReason = 'syncing' | 'backend_unavailable' | 'paused' | null

/** Derived presentation and interaction state for the master status row on the management page. */
export interface SyncMasterStatusRowView {
  dotTone: SyncMasterStatusTone
  headline: SyncMasterStatusHeadline
  isPaused: boolean
  isSyncing: boolean
  syncNowDisabled: boolean
  syncNowDisabledReason: SyncNowDisabledReason
  masterSwitchDisabled: boolean
}

/** Derives status indicator, headline, and control availability for the management header row. */
export function resolveSyncMasterStatusRowView(
  state: ConfigSyncState,
  options?: { busy?: string | null },
): SyncMasterStatusRowView {
  const busy = options?.busy ?? null
  const backendAvailable = isConfiguredSyncBackendAvailable(state)
  const isSyncing = state.status === 'syncing' || busy === 'sync-now'
  const isError = state.status === 'error'
  const isGenerationMismatch = state.status === 'generation_mismatch'
  const isPaused = !state.enabled && !isError && !isSyncing

  const dotTone: SyncMasterStatusTone = isError
    ? 'danger'
    : isGenerationMismatch
      ? 'warn'
      : isSyncing
        ? 'info'
        : state.enabled
          ? 'ok'
          : 'muted'

  const headline: SyncMasterStatusHeadline = isError
    ? 'error'
    : isGenerationMismatch
      ? 'generation_mismatch'
      : isSyncing
        ? 'syncing'
        : !state.enabled
          ? 'paused'
          : state.relayPushEnabled
            ? 'synced_with_relay'
            : 'synced_cloud_only'

  const syncNowDisabledReason: SyncNowDisabledReason = isSyncing
    ? 'syncing'
    : !backendAvailable
      ? 'backend_unavailable'
      : !state.enabled
        ? 'paused'
        : null

  return {
    dotTone,
    headline,
    isPaused,
    isSyncing,
    syncNowDisabled: syncNowDisabledReason !== null,
    syncNowDisabledReason,
    masterSwitchDisabled: busy === 'set-enabled' || !backendAvailable,
  }
}

/** Role of the key handoff dialog: sending the key to a new device or receiving from a peer. */
export type SyncHandoffDialogRole = 'send' | 'receive'

/** Derived view state for the Noise key handoff dialog, isolating historical receive records. */
export interface SyncHandoffDialogViewState {
  role: SyncHandoffDialogRole
  outgoingHandoff: ConfigSyncKeyHandoffRequest | null
  pendingIncomingHandoff: ConfigSyncKeyHandoffRequest | null
  showPeerList: boolean
  showWaitingNewDeviceHint: boolean
}

/**
 * Resolves the handoff dialog view without leaking historical outgoing receive-completed state
 * into the "Transfer to new device" source view.
 */
export function resolveSyncHandoffDialogView(
  state: ConfigSyncState | null,
  preferredRole?: SyncHandoffDialogRole,
): SyncHandoffDialogViewState {
  const keyInitialized = state?.keyInitialized ?? false
  const handoff = state?.handoff ?? null
  const hasLiveOutgoingCompletion =
    preferredRole === 'receive' &&
    keyInitialized &&
    handoff?.direction === 'outgoing' &&
    handoff.status === 'completed'
  // A device that has a key receives another one only when asked to, or while a request runs.
  const receives =
    preferredRole === 'receive' ||
    (preferredRole === undefined &&
      handoff?.direction === 'outgoing' &&
      handoff.status === 'pending')
  const role: SyncHandoffDialogRole = !keyInitialized || receives ? 'receive' : 'send'
  const pendingIncomingHandoff =
    handoff?.direction === 'incoming' && handoff.status === 'pending' ? handoff : null
  const outgoingHandoff =
    role === 'receive' &&
    handoff?.direction === 'outgoing' &&
    (handoff.status !== 'completed' || keyInitialized)
      ? handoff
      : null

  return {
    role,
    outgoingHandoff,
    pendingIncomingHandoff,
    showPeerList: role === 'receive' && !hasLiveOutgoingCompletion,
    showWaitingNewDeviceHint: role === 'send' && pendingIncomingHandoff === null,
  }
}

/** Resolves the sync settings page mode strictly from keyInitialized once a backend is available. */
export function resolveSyncPageMode(state: ConfigSyncState | null): SyncPageMode {
  if (!state) return 'onboarding'
  if (
    state.plan === 'pro' ||
    state.plan === 'free' ||
    isUsingOwnRelaySyncBackend(state) ||
    isUsingPluginSyncBackend(state)
  ) {
    return state.keyInitialized ? 'active' : 'onboarding'
  }
  return 'free'
}

/**
 * Returns whether Settings should show the live relay push acceleration toggle.
 * Relay push only accelerates change wake-ups on top of an active sync backend with an
 * initialized master key, so signed-out and onboarding views must not show it standalone.
 */
export function shouldShowSyncRelayPushRow(state: ConfigSyncState | null): boolean {
  return resolveSyncPageMode(state) === 'active'
}

/** 推导未登录态下「自选存储后端」行应展示引导还是后端选择器。 */
export function resolveFreePluginBackendRowState(
  state: ConfigSyncState | null,
): FreePluginBackendRowState {
  const pluginBackends = listInstalledPluginBackends(state)
  const matched = state ? pluginBackends.find((item) => item.id === state.backendId) : undefined
  return {
    hasInstalledPlugins: pluginBackends.length > 0,
    pluginBackends,
    selectedBackendId: matched?.id ?? '',
  }
}

/** 判断引导态是否应展示存储后端选择行（存在自建 Relay 或第三方插件后端时展示）。 */
export function shouldShowOnboardingBackendRow(state: ConfigSyncState | null): boolean {
  if (!state) return false
  return (
    state.backendId !== OFFICIAL_SYNC_BACKEND_ID ||
    state.availableBackends.some((item) => item.id !== OFFICIAL_SYNC_BACKEND_ID)
  )
}

/** 构造存储后端下拉选择控件的选项列表（支持全部后端或仅第三方插件后端）。 */
export function buildSyncBackendOptions(
  state: ConfigSyncState | null,
  labels: {
    officialOption: string
    officialProHint?: string
    ownRelayOption?: string
    ownRelayUnavailableHints?: Partial<Record<SyncBackendUnavailableReason, string>>
  },
  options?: { pluginsOnly?: boolean },
): SyncBackendSelectOption[] {
  if (!state) return []
  const source = options?.pluginsOnly ? listInstalledPluginBackends(state) : state.availableBackends
  return source.map((backend) => {
    if (backend.id === OFFICIAL_SYNC_BACKEND_ID) {
      return {
        value: backend.id,
        label: labels.officialOption,
      }
    }
    if (backend.kind === 'own-relay' || isOwnRelaySyncBackendId(backend.id)) {
      const reasonHint =
        backend.disabled && backend.unavailableReason
          ? labels.ownRelayUnavailableHints?.[backend.unavailableReason]?.trim()
          : undefined
      const hint = reasonHint || backend.description?.trim()
      const label =
        backend.id === OWN_RELAY_SYNC_BACKEND_ID
          ? (labels.ownRelayOption ?? backend.name)
          : backend.name
      return {
        value: backend.id,
        label,
        ...(hint ? { hint } : {}),
        ...(backend.disabled ? { disabled: true } : {}),
      }
    }
    const hint = backend.description?.trim()
    return {
      value: backend.id,
      label: backend.name,
      ...(hint ? { hint } : {}),
      ...(backend.disabled ? { disabled: true } : {}),
    }
  })
}

/** Surfaces on Settings > Sync where a failed ConfigSyncStore action displays its error. */
export type SyncActionErrorTarget =
  | 'master'
  | `domain:${ConfigSyncDomainKey}`
  | 'bot-personas-backup-only'
  | 'remote-bot-backups'
  | 'auto-trust-handoff'
  | 'require-executable-gate'
  | 'backend'
  | 'relay-push'
  | 'reset-vault'
  | 'onboarding-hero'
  | 'free-hero'
  | 'free-plugin-backend'
  | 'dialog-gate'
  | 'dialog-key'
  | 'dialog-conflict'

/** Maps a ConfigSyncStore `actionErrorFor` identifier to the single UI surface that owns it. */
export function resolveSyncActionErrorTarget(
  action: string | null | undefined,
): SyncActionErrorTarget | null {
  if (!action) return null
  if (action === 'set-enabled' || action === 'sync-now') return 'master'
  if (action === 'bot-personas-backup-only') return 'bot-personas-backup-only'
  if (action.startsWith('takeover:') && action.length > 'takeover:'.length) {
    return 'remote-bot-backups'
  }
  if (action === 'auto-trust-handoff') return 'auto-trust-handoff'
  if (action === 'require-executable-gate') return 'require-executable-gate'
  if (action === 'set-backend') return 'backend'
  if (action === 'relay-push') return 'relay-push'
  if (action === 'reset-vault') return 'reset-vault'
  if (action === 'enable-fresh') return 'onboarding-hero'
  if (action === 'set-backend:own-relay') return 'free-hero'
  if (action === 'set-backend:plugin') return 'free-plugin-backend'
  if (action === 'resolve-gate') return 'dialog-gate'
  if (
    action === 'restore-code' ||
    action === 'request-handoff' ||
    action === 'approve-handoff' ||
    action === 'reject-handoff' ||
    action === 'get-recovery' ||
    action === 'copy-recovery'
  ) {
    return 'dialog-key'
  }
  if (
    (action.startsWith('conflict:') && action.length > 'conflict:'.length) ||
    (action.startsWith('snapshot:') && action.length > 'snapshot:'.length)
  ) {
    return 'dialog-conflict'
  }
  if (action.startsWith('domain:')) {
    const key = action.slice('domain:'.length)
    if (isConfigSyncDomainKey(key)) return `domain:${key}`
  }
  return null
}

/** Returns `actionError` only when `actionErrorFor` belongs to `target`, otherwise `null`. */
export function syncActionErrorForTarget(
  actionError: string | null,
  actionErrorFor: string | null,
  target: SyncActionErrorTarget,
): string | null {
  if (!actionError) return null
  return resolveSyncActionErrorTarget(actionErrorFor) === target ? actionError : null
}

/** Returns whether `actionErrorFor` belongs to a Sync modal dialog and should clear on close. */
export function isSyncDialogActionError(action: string | null | undefined): boolean {
  const target = resolveSyncActionErrorTarget(action)
  return target === 'dialog-gate' || target === 'dialog-key' || target === 'dialog-conflict'
}
