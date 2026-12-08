// 工作环境配置端到端加密同步的共享契约：同步域、密文元数据、冲突副本、
// 新机可执行资产审批门禁、本地回滚快照、可插拔存储后端以及在线对端热推通知接口。

/** 默认与可选配置同步域的稳定枚举顺序。 */
export const CONFIG_SYNC_DOMAINS = [
  'settings',
  'themes',
  'skills',
  'mcp',
  'workflows',
  'commands-roles',
  'plugins',
  'optional',
] as const

export type ConfigSyncDomain = (typeof CONFIG_SYNC_DOMAINS)[number]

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
  detectedAt: number
  localUpdatedAt: number
  remoteUpdatedAt: number
  localDeviceId: string | null
  remoteDeviceId: string | null
  localValue: unknown
  remoteValue: unknown
  localChecksum: string
  remoteChecksum: string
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
  itemCount: number
  sizeBytes: number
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
  backupCount: number
  enabledDomains: ConfigSyncDomain[]
  optionalDomains: SyncOptionalDomains
  error: string | null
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
  | { ok: false; reason: 'quota_exceeded'; usedBytes?: number; quotaBytes?: number | null }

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
