// 配置同步统一编排管理器：串联密钥存储、E2EE 加密内核、白名单提供器、
// 细粒度合并与本地备份、可执行资产确认门禁、可插拔存储后端以及在线主机热推通知。

import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DEFAULT_BOT_LIMITS, isBotSyncMode } from '@shared/bots'
import type { SyncUnavailableScope } from '@shared/config-sync-bridge'
import {
  CONFIG_SYNC_COLLECTION_DOMAINS,
  CONFIG_SYNC_DOMAINS,
  CONFIG_SYNC_OPTIONAL_KEYS,
  CONFIG_SYNC_SCHEMA_VERSION,
  decodeSyncItemId,
  DEFAULT_SYNC_OPTIONAL_DOMAINS,
  encodeSyncItemId,
  SYNC_HASHED_ITEM_ID_PREFIX,
  SYNC_MAX_BACKUPS,
  type ConfigSyncBotTakeoverFallback,
  type ConfigSyncDomain,
  type PendingExecutableApproval,
  type SyncBackupSnapshot,
  type SyncErrorCode,
  type SyncConflictCopy,
  type SyncedRemoteBotBackup,
  type SyncOptionalDomains,
  type SyncPeerChangeEntry,
  type SyncPeerChangeNotification,
  type SyncPeerNotifier,
  type SyncPutResult,
  type SyncRemoteItemMeta,
  type SyncStateKind,
  type SyncStatusSummary,
  type SyncStorageBackend,
} from '@shared/config-sync'
import { MAX_SESSION_TITLE_CONSTRAINTS_CHARS } from '@shared/settings'
import { readJsonFile, writeFileAtomic } from '../json-file'
import { SyncBackendError } from './cloud-backend'
import { buildConflictBothCopy, canKeepBoth, takenCopyIds } from './conflict-copy'
import {
  decodeKeyHandoff,
  decodeRecoveryCode,
  decryptSyncJson,
  encodeKeyHandoff,
  encodeRecoveryCode,
  encryptSyncJson,
  generateMasterKey,
  masterKeyFingerprint,
  SyncCryptoError,
  type SyncKeyStore,
} from './crypto'
import { ExecutableApprovalGate, inspectExecutableCandidate } from './gate'
import {
  computeSyncChecksum,
  createActiveRecord,
  createTombstoneRecord,
  mergeCollectionItem,
  pruneExpiredTombstones,
  SyncBackupStore,
  withoutLaterFields,
  type CollectionItemRecord,
} from './merge'
import { isProjectLeft, mayStillExist, projectsLeft } from './deletions'
import { MemoryVersions, replacedVersions, type KnownMemoryVersions } from './memory-versions'
import { formatQuotaExceededError } from './quota-error'
import {
  assertNoSensitiveLeak,
  assertSafeSecretsVaultItem,
  exportPortableWorkspace,
  isAddedAgentEnv,
  isClearedSetting,
  prepareBotPersonaForApply,
  prepareRoutineForApply,
  sanitizeOwnRelay,
  sanitizeSshCredential,
  sanitizeThemeItem,
  sanitizeThemeTweakItem,
  type ExportedSyncItems,
  type LocalBotOwnerIdentity,
  type LocalSyncInput,
  portableProviderKey,
  type PortableBotPersonaItem,
  type PortableCommandRoleItem,
  type PortableRoutineItem,
  type PortableSecretItem,
  type PortableTasksBoardItem,
  type PortableThemeItem,
  type PortableWorkflowItem,
  type SyncProviderOptions,
} from './provider'
import {
  entryAt,
  extendHistory,
  joiningFields,
  joinTexts,
  losesContent,
  mergeSettings,
  mergeSettingValue,
  mergesSetting,
  recordToUpload,
  sameValue,
  settingDefaults,
  withEntry,
  type EntryPath,
  type HeldEntries,
  type SettingConflict,
  type SettingFields,
  type SettingRecord,
} from './settings-merge'
import { splitRecords, splitSetting } from './split-settings'

const STATE_FILE_VERSION = 1
const STATE_FILE_MODE = 0o600
const DEFAULT_MAX_CONFLICT_RETRIES = 3
const MODEL_PROVIDER_PREFIX = 'model-provider:'
const PROVIDER_KEY_PREFIX = 'provider-key:'
/** Preferences every device has from the start, which a first sync takes from the cloud. */
const PREFERENCE_ITEM_IDS: ReadonlySet<string> = new Set([
  '_kettu-builtin',
  '_builtin-disabled',
  'relay-prefs:default',
  'prefs:default',
])

/** 应用到本机的增量变更批次（经脱敏、合并与可执行门禁过滤）。 */
export interface SyncApplyBatch {
  settings: Record<string, unknown>
  upserts: Array<{ domain: Exclude<ConfigSyncDomain, 'settings'>; itemId: string; value: unknown }>
  deletes: Array<{ domain: Exclude<ConfigSyncDomain, 'settings'>; itemId: string }>
}

/** Per-item apply status returned by a local sync adapter after applying remote changes. */
export type SyncApplyItemStatus = 'applied' | 'deferred' | 'failed'

/** Per-item outcome for an upsert or delete inside `SyncApplyBatch`. */
export interface SyncApplyItemOutcome {
  domain: Exclude<ConfigSyncDomain, 'settings'>
  itemId: string
  status: SyncApplyItemStatus
  reason?: string
}

/** Optional per-item result returned by `LocalSyncAdapter.applyRemoteChanges`. */
export interface SyncApplyResult {
  upserts?: SyncApplyItemOutcome[]
  deletes?: SyncApplyItemOutcome[]
}

/** Operation type performed for an item during backup rollback. */
export type SyncRollbackOperation = 'upsert' | 'delete'

/** Selector identifying a specific item operation to retry during backup rollback. */
export interface SyncRollbackItemRef {
  operation: SyncRollbackOperation
  domain: Exclude<ConfigSyncDomain, 'settings'>
  itemId: string
}

/** Per-item failed or deferred outcome reported by a backup rollback. */
export interface SyncRollbackItemOutcome extends SyncRollbackItemRef {
  status: Exclude<SyncApplyItemStatus, 'applied'>
  reason?: string
}

/** Non-success completion status reported by `SyncRollbackError`. */
export type SyncRollbackFailureStatus = 'failed' | 'partial' | 'deferred'

/** Options for `ConfigSyncManager.rollback`. */
export interface SyncRollbackOptions {
  /** Retry only the specified failed or deferred items without reapplying successful items. */
  retryItems?: readonly SyncRollbackItemRef[]
}

/**
 * Error thrown when a backup rollback reports failed or deferred item outcomes.
 * Distinguishes total failure or deferral from partial completion and lists items to retry.
 */
export class SyncRollbackError extends Error {
  readonly code: 'sync_rollback_failed' | 'sync_rollback_partial' | 'sync_rollback_deferred'
  readonly status: SyncRollbackFailureStatus
  readonly snapshot?: SyncBackupSnapshot
  readonly appliedCount: number
  readonly applied: SyncRollbackItemRef[]
  readonly failed: SyncRollbackItemOutcome[]
  readonly deferred: SyncRollbackItemOutcome[]
  readonly retryItems: SyncRollbackItemOutcome[]

  constructor(params: {
    status: SyncRollbackFailureStatus
    snapshot?: SyncBackupSnapshot
    appliedCount: number
    applied: readonly SyncRollbackItemRef[]
    failed: readonly SyncRollbackItemOutcome[]
    deferred: readonly SyncRollbackItemOutcome[]
    message?: string
  }) {
    const failed = params.failed.map((item) => ({ ...item }))
    const deferred = params.deferred.map((item) => ({ ...item }))
    super(
      params.message ??
        formatSyncRollbackErrorMessage({
          status: params.status,
          appliedCount: params.appliedCount,
          failed,
          deferred,
        }),
    )
    this.name = 'SyncRollbackError'
    this.status = params.status
    this.code =
      params.status === 'partial'
        ? 'sync_rollback_partial'
        : params.status === 'deferred'
          ? 'sync_rollback_deferred'
          : 'sync_rollback_failed'
    if (params.snapshot) {
      this.snapshot = structuredClone(params.snapshot)
    }
    this.appliedCount = params.appliedCount
    this.applied = params.applied.map((item) => ({ ...item }))
    this.failed = failed
    this.deferred = deferred
    this.retryItems = [...failed, ...deferred]
  }

  withSnapshot(snapshot: SyncBackupSnapshot): SyncRollbackError {
    return new SyncRollbackError({
      status: this.status,
      snapshot,
      appliedCount: this.appliedCount,
      applied: this.applied,
      failed: this.failed,
      deferred: this.deferred,
      message: this.message,
    })
  }
}

const ROLLBACK_OUTCOME_PRIORITY: Record<SyncApplyItemStatus, number> = {
  applied: 0,
  deferred: 1,
  failed: 2,
}

function formatSyncRollbackErrorMessage(params: {
  status: SyncRollbackFailureStatus
  appliedCount: number
  failed: readonly SyncRollbackItemOutcome[]
  deferred: readonly SyncRollbackItemOutcome[]
}): string {
  const counts: string[] = []
  if (params.appliedCount > 0) counts.push(`${params.appliedCount} applied`)
  if (params.failed.length > 0) counts.push(`${params.failed.length} failed`)
  if (params.deferred.length > 0) counts.push(`${params.deferred.length} deferred`)
  const retryItems = [...params.failed, ...params.deferred]
  const preview = retryItems
    .slice(0, 5)
    .map((item) => {
      const detail = item.reason ? `${item.status}: ${item.reason}` : item.status
      return `${item.domain}/${item.itemId} (${item.operation}, ${detail})`
    })
    .join(', ')
  const suffix = retryItems.length > 5 ? `, and ${retryItems.length - 5} more` : ''
  const heading =
    params.status === 'partial'
      ? 'Sync rollback partially completed'
      : params.status === 'deferred'
        ? 'Sync rollback deferred'
        : 'Sync rollback failed'
  return `${heading} (${counts.join(', ')}): ${preview}${suffix}`
}

function rollbackOutcomeLookupKeys(
  domain: Exclude<ConfigSyncDomain, 'settings'>,
  rawItemId: string,
): string[] {
  const keys = [itemKey(domain, rawItemId)]
  const decoded = decodeSyncItemId(rawItemId)
  if (decoded && decoded !== rawItemId) {
    keys.push(itemKey(domain, decoded))
  }
  if (rawItemId.length > 0) {
    const encoded = encodeSyncItemId(rawItemId)
    if (encoded !== rawItemId) {
      keys.push(itemKey(domain, encoded))
    }
  }
  return keys
}

function resolveRollbackOperationOutcomes(
  operation: SyncRollbackOperation,
  batchItems:
    readonly { domain: Exclude<ConfigSyncDomain, 'settings'>; itemId: string }[] | undefined,
  rawOutcomes: readonly SyncApplyItemOutcome[] | undefined,
  applied: SyncRollbackItemRef[],
  failed: SyncRollbackItemOutcome[],
  deferred: SyncRollbackItemOutcome[],
): void {
  const outcomes = rawOutcomes ?? []
  const matchedIndices = new Set<number>()
  const outcomeByKey = new Map<string, { index: number; outcome: SyncApplyItemOutcome }>()

  for (let i = 0; i < outcomes.length; i++) {
    const outcome = outcomes[i]!
    for (const key of rollbackOutcomeLookupKeys(outcome.domain, outcome.itemId)) {
      const existing = outcomeByKey.get(key)
      if (
        !existing ||
        ROLLBACK_OUTCOME_PRIORITY[outcome.status] >=
          ROLLBACK_OUTCOME_PRIORITY[existing.outcome.status]
      ) {
        outcomeByKey.set(key, { index: i, outcome })
      }
    }
  }

  const pushOutcome = (
    domain: Exclude<ConfigSyncDomain, 'settings'>,
    itemId: string,
    outcome: SyncApplyItemOutcome | undefined,
  ): void => {
    if (!outcome || outcome.status === 'applied') {
      applied.push({ operation, domain, itemId })
      return
    }
    const entry: SyncRollbackItemOutcome = {
      operation,
      domain,
      itemId,
      status: outcome.status,
      ...(outcome.reason ? { reason: outcome.reason } : {}),
    }
    if (outcome.status === 'failed') failed.push(entry)
    else deferred.push(entry)
  }

  if (batchItems) {
    const matchedBatchKeys = new Set<string>()
    for (const item of batchItems) {
      let matched: { index: number; outcome: SyncApplyItemOutcome } | undefined
      const keys = rollbackOutcomeLookupKeys(item.domain, item.itemId)
      for (const key of keys) {
        matchedBatchKeys.add(key)
        if (!matched) {
          matched = outcomeByKey.get(key)
        }
      }
      if (matched) matchedIndices.add(matched.index)
      pushOutcome(item.domain, item.itemId, matched?.outcome)
    }

    // Preserve any failed/deferred outcomes returned outside batchItems so none are dropped.
    const seenExtraKeys = new Set<string>()
    for (let i = 0; i < outcomes.length; i++) {
      if (matchedIndices.has(i)) continue
      const raw = outcomes[i]!
      const keys = rollbackOutcomeLookupKeys(raw.domain, raw.itemId)
      if (keys.some((key) => matchedBatchKeys.has(key) || seenExtraKeys.has(key))) continue
      for (const key of keys) seenExtraKeys.add(key)
      const resolved = keys.map((key) => outcomeByKey.get(key)?.outcome).find(Boolean) ?? raw
      if (resolved.status === 'applied') continue
      pushOutcome(resolved.domain, resolved.itemId, resolved)
    }
  } else {
    const seenKeys = new Set<string>()
    for (const raw of outcomes) {
      const keys = rollbackOutcomeLookupKeys(raw.domain, raw.itemId)
      if (keys.some((key) => seenKeys.has(key))) continue
      for (const key of keys) seenKeys.add(key)
      const resolved = keys.map((key) => outcomeByKey.get(key)?.outcome).find(Boolean) ?? raw
      pushOutcome(resolved.domain, resolved.itemId, resolved)
    }
  }
}

/**
 * Validates per-item rollback outcomes and throws `SyncRollbackError` whenever any upsert or
 * delete failed or was deferred.
 */
export function assertSyncRollbackSucceeded(
  result: SyncApplyResult | void,
  context?: { batch?: SyncApplyBatch; snapshot?: SyncBackupSnapshot },
): void {
  if (!result) return
  const applied: SyncRollbackItemRef[] = []
  const failed: SyncRollbackItemOutcome[] = []
  const deferred: SyncRollbackItemOutcome[] = []

  resolveRollbackOperationOutcomes(
    'upsert',
    context?.batch?.upserts,
    result.upserts,
    applied,
    failed,
    deferred,
  )
  resolveRollbackOperationOutcomes(
    'delete',
    context?.batch?.deletes,
    result.deletes,
    applied,
    failed,
    deferred,
  )

  if (failed.length === 0 && deferred.length === 0) return

  const appliedSettingsCount = context?.batch
    ? Object.keys(context.batch.settings).filter((key) => key !== 'memory.providers').length
    : 0
  const appliedCount = applied.length + appliedSettingsCount
  const status: SyncRollbackFailureStatus =
    appliedCount > 0 ? 'partial' : failed.length > 0 ? 'failed' : 'deferred'

  throw new SyncRollbackError({
    status,
    ...(context?.snapshot ? { snapshot: context.snapshot } : {}),
    appliedCount,
    applied,
    failed,
    deferred,
  })
}

/** 快照回滚上下文：显式限定参与回滚的同步域与可选扩展开关，防止误触未启用域。 */
export interface SyncRestoreContext {
  domains?: readonly ConfigSyncDomain[]
  optionalDomains?: Partial<SyncOptionalDomains>
  /** Optional item allowlist for retrying failed/deferred items without reapplying applied ones. */
  retryItems?: readonly SyncRollbackItemRef[]
}

/**
 * 本地工作区数据读写适配器：将主进程/host 的配置存储与配置同步引擎解耦。
 */
export interface LocalSyncAdapter {
  /** 读取当前本机待导出的数据源（由同步 provider 负责白名单提取与脱敏）。 */
  readLocalInput(): Promise<LocalSyncInput>
  /** 将经过合并与审批门禁的远端增量变更落盘到本机。 */
  applyRemoteChanges(batch: SyncApplyBatch): Promise<SyncApplyResult | void>
  /** The ids of all files of the domain here, also of those that are not exported. */
  listFileIds?(domain: 'commands-roles' | 'workflows'): Promise<string[]>
  /**
   * Gives a local model provider another id, along with its key and everything that refers to it.
   * Rejects, leaving the provider as it was, when it cannot.
   */
  moveModelProvider?(fromId: string, toId: string): Promise<void>
  /** 回滚时将快照中的完整导出状态写回本机。 */
  restoreBackupState(
    snapshotState: ExportedSyncItems,
    context?: SyncRestoreContext,
  ): Promise<SyncApplyResult | void>
}

interface SyncedSettingsGroupPayload {
  kind: 'settings_group'
  groupId: string
  fields: SettingFields
}

interface SyncedCollectionItemPayload {
  kind: 'collection_item'
  itemId: string
  value: unknown
  lamport: number
  updatedAt: number
  deviceId: string
  baseChecksum: string | null
  /** The versions of a memory this one replaces. Versions before 0.1.98 neither send nor read it. */
  replaces?: string[]
}

interface StagedExecutableEntry {
  approvalId: string
  domain: Exclude<ConfigSyncDomain, 'settings'>
  itemId: string
  value: unknown
  record: CollectionItemRecord
  /** True when the staged item is a local conflict copy that should be uploaded once approved. */
  pendingUpload?: boolean
}

interface PersistedSettingsGroupState {
  etag: string | null
  revision: number
  /** 远端实际存储使用的传输层键名（兼容编码键与历史未编码键）。 */
  remoteItemId?: string
  /** True while local field changes have not yet been confirmed by a successful remote PUT. */
  pendingUpload?: boolean
  /**
   * Remote-winning field records from a confirmed push conflict merge that have not yet been
   * applied to the local adapter. Replayed before local reconciliation on the next sync round so
   * unapplied local values are never mistaken for fresh user edits.
   */
  pendingApplyFields?: SettingFields
  /** The fields as last seen in the cloud, which a merge compares both sides with. */
  base?: { etag: string; fields: SettingFields }
  /** Earlier values in the cloud of settings that merge, newest first. */
  history?: Record<string, SettingRecord[]>
  fields: SettingFields
}

interface PersistedItemState {
  etag: string | null
  revision: number
  /** 远端实际存储使用的传输层键名（兼容 `_e1_`/`_h1_` 编码键、安全短键与历史插件后端未编码键）。 */
  remoteItemId?: string
  /** 为 true 时表示远端条目被门禁挂起/拒绝，未落盘到本机，绝不视为本机删除反向删云端。 */
  gated?: boolean
  /**
   * Set when a remote item could not be applied locally yet (`'deferred'` e.g. unmapped project,
   * `'failed'` for transient write failure). Never tombstoned as a local deletion; retried on
   * subsequent syncs until applied.
   */
  pendingApply?: 'deferred' | 'failed'
  /** Machine-readable reason recorded alongside `pendingApply` (e.g. `single_host_remote_owner`). */
  pendingApplyReason?: string
  /**
   * Set when a remote deletion tombstone could not be applied locally yet (`'deferred'` e.g.
   * external memory backend or unmapped project, `'failed'` for transient delete failure).
   * Retried on subsequent syncs and prevents `reconcileLocalCollections()` from resurrecting the
   * undeleted local item.
   */
  pendingDeleteApply?: 'deferred' | 'failed'
  /** Machine-readable reason recorded alongside `pendingDeleteApply`. */
  pendingDeleteApplyReason?: string
  /**
   * Checksum of the local item a pending apply or delete replaces, null when there was none. Other
   * local content by the time of the retry was never synced, so the retry must not touch it.
   */
  pendingLocalChecksum?: string | null
  /** True while local record changes or deletions have not yet been confirmed by the backend. */
  pendingUpload?: boolean
  /** True while an unresolved conflict holds this item from automatic reconcile, upload, or tombstone. */
  conflictHold?: boolean
  /**
   * AES-256-GCM ciphertext (base64) holding a pending `secrets` item value at rest so `state.json`
   * never persists plaintext secret payloads.
   */
  encryptedValue?: string
  record: CollectionItemRecord
}

interface PersistedConflictCopy extends SyncConflictCopy {
  /**
   * AES-256-GCM ciphertext (base64) holding `{ localValue, remoteValue }` for an unresolved
   * `secrets` conflict at rest so `state.json` never persists plaintext secret payloads.
   */
  encryptedValues?: string
}

interface PersistedSyncState {
  version: 1
  vaultGeneration: number
  cursor: number
  lamport: number
  lastSyncAt: number | null
  usedBytes: number | null
  quotaBytes: number | null
  settingsGroups: Record<string, PersistedSettingsGroupState>
  items: Record<string, PersistedItemState>
  conflicts: PersistedConflictCopy[]
  stagedExecutables: Record<string, StagedExecutableEntry>
  memoryVersions?: KnownMemoryVersions
}

export interface ConfigSyncManagerOptions {
  accountId: string
  deviceId: string
  dataDir: string
  keyStore: SyncKeyStore
  backend: SyncStorageBackend
  adapter: LocalSyncAdapter
  peerNotifier?: SyncPeerNotifier
  enabledDomains?: readonly ConfigSyncDomain[]
  optionalDomains?: Partial<SyncOptionalDomains>
  /** 是否对来自其他设备的可执行资产启用 S6 逐项确认门禁（引擎默认 true 兼容旧单测；主服务默认 false 高信任）。 */
  requireExecutableGate?: boolean
  /** Optional guard invoked at unified sync entrypoints; when false, sync and peer notifications are no-ops. */
  isSyncEnabled?: () => boolean
  providerOptions?: Omit<SyncProviderOptions, 'optionalDomains' | 'enabledDomains'>
  maxConflictRetries?: number
  maxBackups?: number
  now?: () => number
  log?: { warn(message: string): void }
}

export interface SyncRunOptions {
  /** 若服务端因其他设备重置库而提升了代次，传 true 接受新代次并重做全量同步。 */
  acceptGenerationReset?: boolean
  /** Set when the user did not start this sync: its snapshots count apart from the others. */
  automatic?: boolean
}

export interface SyncRunResult {
  status: 'ok' | 'disabled' | 'locked' | 'pro_required' | 'generation_mismatch' | 'error'
  vaultGeneration: number
  serverGeneration?: number
  pulled: number
  pushed: number
  deleted: number
  conflicts: SyncConflictCopy[]
  pendingApprovals: PendingExecutableApproval[]
  backupCreated: SyncBackupSnapshot | null
  error?: string
  /** Trying again cannot help: the sign-in was refused or the key is not the cloud's. */
  needsUser?: true
}

function itemKey(domain: ConfigSyncDomain, itemId: string): string {
  return `${domain}\0${itemId}`
}

interface LocalBotOwnerScope {
  deviceId: string
  hostId?: string | null
}

function isRemoteOwnedSingleHostBot(value: unknown, self: LocalBotOwnerScope): boolean {
  if (!value || typeof value !== 'object') return false
  const rec = value as Partial<PortableBotPersonaItem>
  if (rec.kind !== 'bot_persona') return false
  if (rec.syncMode === 'replica') return false
  if (rec.homeHostId && self.hostId) {
    return rec.homeHostId !== self.hostId
  }
  if (rec.homeDeviceId) {
    return rec.homeDeviceId !== self.deviceId
  }
  return false
}

function isSelfOwnedSingleHostBot(value: unknown, self: LocalBotOwnerScope): boolean {
  if (!value || typeof value !== 'object') return false
  const rec = value as Partial<PortableBotPersonaItem>
  if (rec.kind !== 'bot_persona') return false
  if (rec.syncMode === 'replica') return false
  if (rec.homeHostId && self.hostId) {
    return rec.homeHostId === self.hostId
  }
  if (rec.homeDeviceId) {
    return rec.homeDeviceId === self.deviceId
  }
  return false
}

/** 匹配带冒号前缀的逻辑键或其超长哈希截断传输键（`_h1_<stem>-...` / `_h1_<stem>_...`）。 */
function hasSyncPrefixToken(itemId: string, prefixWithColon: string): boolean {
  const logical = decodeSyncItemId(itemId) ?? itemId
  if (logical.startsWith(prefixWithColon)) return true
  if (itemId.startsWith(SYNC_HASHED_ITEM_ID_PREFIX)) {
    const stem = prefixWithColon.slice(0, -1).replace(/[^a-zA-Z0-9-]+/g, '-')
    const rest = itemId.slice(SYNC_HASHED_ITEM_ID_PREFIX.length)
    return rest.startsWith(`${stem}-`) || rest.startsWith(`${stem}_`)
  }
  return false
}

/** 解析 `optional` 域条目对应的 4 个可选扩展开关之一；无法识别时返回 null。 */
function optionalDomainKeyOf(itemId: string, value?: unknown): keyof SyncOptionalDomains | null {
  if (value && typeof value === 'object' && 'kind' in value) {
    const kind = (value as { kind?: unknown }).kind
    if (kind === 'bot_persona') return 'botPersonas'
    if (kind === 'routine') return 'routines'
    if (kind === 'ssh_bookmark' || kind === 'ssh_credential') return 'sshBookmarks'
    if (kind === 'model_provider') return 'modelProviders'
  }
  if (hasSyncPrefixToken(itemId, 'bot-persona:')) return 'botPersonas'
  if (hasSyncPrefixToken(itemId, 'routine:')) return 'routines'
  if (
    hasSyncPrefixToken(itemId, 'ssh-bookmark:') ||
    hasSyncPrefixToken(itemId, 'ssh-credential:')
  ) {
    return 'sshBookmarks'
  }
  if (hasSyncPrefixToken(itemId, 'model-provider:')) return 'modelProviders'
  return null
}

/** 判断某集合条目所属托管子域当前是否不可用（如 agent-host 暂未就绪或钥匙串不可读）。 */
function isScopeUnavailable(
  domain: Exclude<ConfigSyncDomain, 'settings'>,
  itemId: string,
  unavailableScopes: ReadonlySet<SyncUnavailableScope>,
): boolean {
  if (unavailableScopes.size === 0) return false
  if (domain === 'plugins') return unavailableScopes.has('plugins')
  if (domain === 'skills' && hasSyncPrefixToken(itemId, 'custom:')) {
    return unavailableScopes.has('skills.custom')
  }
  if (domain === 'memory') {
    if (unavailableScopes.has('memory')) return true
    if (hasSyncPrefixToken(itemId, 'global:')) return unavailableScopes.has('memory.global')
    if (hasSyncPrefixToken(itemId, 'project:')) return unavailableScopes.has('memory.project')
    if (hasSyncPrefixToken(itemId, 'bot:')) return unavailableScopes.has('memory.bot')
    return false
  }
  if (domain === 'tasks-board') return unavailableScopes.has('tasksBoard')
  if (domain === 'secrets') {
    if (hasSyncPrefixToken(itemId, 'ssh-secret:')) return unavailableScopes.has('secrets.ssh')
    const decodedSecretId = decodeSyncItemId(itemId) ?? itemId
    if (decodedSecretId === 'service:cloudflare-token') {
      return unavailableScopes.has('secrets.cloudflare')
    }
    if (
      decodedSecretId === 'service:own-relay-key' ||
      hasSyncPrefixToken(itemId, 'service:own-relay-key:')
    ) {
      return unavailableScopes.has('secrets.ownRelay')
    }
    if (
      hasSyncPrefixToken(itemId, 'provider-key:') ||
      hasSyncPrefixToken(itemId, 'mcp-values:') ||
      hasSyncPrefixToken(itemId, 'mcp-oauth:') ||
      hasSyncPrefixToken(itemId, 'agent-env:') ||
      hasSyncPrefixToken(itemId, 'plugin-secret:') ||
      hasSyncPrefixToken(itemId, 'bot-webhook-secret:') ||
      hasSyncPrefixToken(itemId, 'bot-channel-secret:')
    ) {
      return unavailableScopes.has('secrets.marketKeys')
    }
  }
  if (domain === 'hosts-network' && hasSyncPrefixToken(itemId, 'host-alias:')) {
    return unavailableScopes.has('hostsNetwork.hostAliases')
  }
  if (domain === 'optional') {
    const optKey = optionalDomainKeyOf(itemId)
    if (optKey === 'botPersonas') return unavailableScopes.has('optional.botPersonas')
    if (optKey === 'routines') return unavailableScopes.has('optional.routines')
    if (optKey === 'modelProviders') return unavailableScopes.has('optional.modelProviders')
  }
  return false
}

/** Settings applied item by item, where leaving an item out keeps it and only `null` removes it. */
const ITEM_MERGED_SETTINGS: ReadonlySet<string> = new Set(['startModes'])

/** A value as the local adapter takes it, with the items it takes from `previous` set to `null`. */
function settingToApply(key: string, previous: unknown, value: unknown): unknown {
  const next: unknown = structuredClone(value)
  if (!ITEM_MERGED_SETTINGS.has(key) || typeof next !== 'object' || next === null) return next
  const cleared = Object.keys(previous ?? {}).filter((id) => !Object.hasOwn(next, id))
  return { ...next, ...Object.fromEntries(cleared.map((id) => [id, null])) }
}

/**
 * The fields the cloud held when this device last saw them. A state from before they were kept has
 * them when nothing waits to be uploaded. An etag from another write means an older version ran
 * since.
 */
function cloudFieldsOf(group: PersistedSettingsGroupState): SettingFields | undefined {
  if (group.etag === null) return undefined
  if (group.base?.etag === group.etag) return group.base.fields
  return group.pendingUpload ? undefined : { ...group.fields, ...group.pendingApplyFields }
}

/** The fields to upload: what waits for the user keeps the cloud's value there. */
function fieldsToUpload(
  fields: SettingFields,
  held: HeldEntries,
  base: SettingFields | undefined,
): SettingFields {
  return Object.fromEntries(
    Object.entries(fields).flatMap(([key, record]) => {
      const sent = recordToUpload(record, held.get(key), base?.[key])
      return sent ? [[key, sent]] : []
    }),
  )
}

function entriesByKey(conflicts: readonly SettingConflict[]): HeldEntries {
  const entries = new Map<string, EntryPath[]>()
  for (const { key, entry } of conflicts) entries.set(key, [...(entries.get(key) ?? []), entry])
  return entries
}

/** 按功能顶级前缀把 settings 字段分组，减少跨功能区并发修改碰撞。 */
function settingsGroupOf(fieldKey: string): string {
  const path = splitSetting(fieldKey)?.parent ?? fieldKey
  const dot = path.indexOf('.')
  if (dot < 0) return 'agent-defaults'
  return path.slice(0, dot)
}

/** The local item's checksum as exported, or null when this device does not have it. */
function exportedChecksum(
  exported: ExportedSyncItems,
  domain: Exclude<ConfigSyncDomain, 'settings'>,
  itemId: string,
): string | null {
  const items = exported[domain] as Record<string, unknown>
  return Object.hasOwn(items, itemId) ? computeSyncChecksum(items[itemId]) : null
}

/** Whether a tracked local item never matched the cloud's, so only this device has it. */
function isNeverSynced(entry: PersistedItemState | undefined): boolean {
  if (!entry) return true
  return (
    entry.revision === 0 &&
    entry.record.baseChecksum === null &&
    !entry.record.deleted &&
    !entry.gated &&
    !entry.pendingApply &&
    !entry.conflictHold
  )
}

/** Whether a project was only opened here: named after its folder, with nothing else set. */
function isPlainProject(value: unknown): boolean {
  const project = value as PortableTasksBoardItem | undefined
  return (
    project !== undefined &&
    project.name === project.folderName &&
    project.icon === null &&
    project.scripts?.length === 0 &&
    (project.pinnedAt ?? null) === null &&
    project.groupName === null
  )
}

/** Whether the item is deleted in the cloud too, rather than only here and still to be sent. */
function isSettledDeletion(entry: PersistedItemState): boolean {
  return entry.record.deleted && entry.pendingUpload !== true
}

function emptyPersistedState(): PersistedSyncState {
  return {
    version: STATE_FILE_VERSION,
    vaultGeneration: 0,
    cursor: 0,
    lamport: 0,
    lastSyncAt: null,
    usedBytes: null,
    quotaBytes: null,
    settingsGroups: {},
    items: {},
    conflicts: [],
    stagedExecutables: {},
  }
}

export class ConfigSyncManager {
  private readonly statePath: string
  private readonly gate: ExecutableApprovalGate
  private readonly backupStore: SyncBackupStore<ExportedSyncItems>
  private readonly seenHandoffNonces = new Set<string>()
  private readonly now: () => number
  private readonly maxConflictRetries: number
  private readonly enabledDomains: Set<ConfigSyncDomain>
  private readonly optionalDomains: SyncOptionalDomains
  private readonly providerOptions: SyncProviderOptions
  private requireExecutableGate: boolean
  private state: PersistedSyncState = emptyPersistedState()
  private loaded = false
  private loadPromise: Promise<void> | null = null
  /** 当用户新开启了此前关闭的同步域或可选扩展开关时，需重置游标以拉回历史远端条目。 */
  private pendingCursorReset = false
  private cursorResetVersion = 0
  private runState: SyncStateKind = 'idle'
  private lastError: string | null = null
  private lastErrorCode: SyncErrorCode | null = null
  private keyInitialized = false
  private localHostId: string | null = null
  private peerUnsubscribe: (() => void) | null = null
  private operationQueue: Promise<void> = Promise.resolve()
  private activeOperations = 0
  private disposed = false
  /** Whether the operation that runs was started by the user or by itself. */
  private automaticRun = false
  private pendingPeerSync: {
    promise: Promise<SyncRunResult | null>
    resolve: (result: SyncRunResult | null) => void
    reject: (error: unknown) => void
  } | null = null

  constructor(private readonly options: ConfigSyncManagerOptions) {
    this.now = options.now ?? (() => Date.now())
    this.maxConflictRetries = options.maxConflictRetries ?? DEFAULT_MAX_CONFLICT_RETRIES
    this.statePath = join(options.dataDir, 'state.json')
    this.gate = new ExecutableApprovalGate(join(options.dataDir, 'approvals.json'), this.now)
    this.backupStore = new SyncBackupStore<ExportedSyncItems>(
      join(options.dataDir, 'backups'),
      options.maxBackups ?? SYNC_MAX_BACKUPS,
    )
    this.enabledDomains = new Set(options.enabledDomains ?? CONFIG_SYNC_DOMAINS)
    this.requireExecutableGate = options.requireExecutableGate !== false
    this.optionalDomains = {
      ...DEFAULT_SYNC_OPTIONAL_DOMAINS,
      ...options.optionalDomains,
    }
    this.providerOptions = {
      ...options.providerOptions,
      enabledDomains: [...this.enabledDomains],
      optionalDomains: this.optionalDomains,
    }
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.operationQueue.then(async () => {
      this.activeOperations += 1
      try {
        return await fn()
      } finally {
        this.activeOperations -= 1
      }
    })
    this.operationQueue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private disabledSyncResult(): SyncRunResult {
    return {
      status: 'disabled',
      vaultGeneration: this.state.vaultGeneration,
      pulled: 0,
      pushed: 0,
      deleted: 0,
      conflicts: [],
      pendingApprovals: this.loaded ? this.gate.listPending() : [],
      backupCreated: null,
    }
  }

  /**
   * Stops peer listening, prevents queued or future sync/state mutations from starting,
   * and waits for any currently active serialized operation to finish.
   */
  async dispose(): Promise<void> {
    this.disposed = true
    this.stopPeerListening()
    if (this.pendingPeerSync) {
      const pending = this.pendingPeerSync
      this.pendingPeerSync = null
      pending.resolve(null)
    }
    await this.operationQueue
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    if (!this.loadPromise) {
      this.loadPromise = this.loadInternal()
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

  private async loadInternal(): Promise<void> {
    await this.gate.load()
    this.keyInitialized = await this.options.keyStore.hasKey(this.options.accountId)
    let needsScrubSave = false
    let needsHydrate = false
    const read = await readJsonFile(this.statePath)
    if (read.kind === 'ok') {
      const parsed = read.value as Partial<PersistedSyncState> | null
      if (parsed && parsed.version === STATE_FILE_VERSION) {
        this.state = {
          ...emptyPersistedState(),
          ...parsed,
        }
        for (const entry of Object.values(this.state.items)) {
          if (entry.record.domain !== 'secrets') continue
          const hasPlaintext = entry.record.value !== null && entry.record.value !== undefined
          if (hasPlaintext) {
            needsScrubSave = true
            if (!entry.pendingApply || entry.record.deleted) {
              entry.record.value = null
            }
          }
          if (entry.encryptedValue) {
            if (entry.pendingApply && !entry.record.deleted) {
              needsHydrate = true
            } else {
              delete entry.encryptedValue
              needsScrubSave = true
            }
          }
        }
        for (const conflict of this.state.conflicts) {
          if (conflict.domain !== 'secrets') continue
          const hasPlaintext =
            (conflict.localValue !== null && conflict.localValue !== undefined) ||
            (conflict.remoteValue !== null && conflict.remoteValue !== undefined)
          if (hasPlaintext) {
            needsScrubSave = true
            if (conflict.resolved) {
              conflict.localValue = null
              conflict.remoteValue = null
            }
          }
          if (conflict.encryptedValues) {
            if (!conflict.resolved) {
              needsHydrate = true
            } else {
              delete conflict.encryptedValues
              needsScrubSave = true
            }
          }
        }
      }
    }
    let loadedMasterKey: Uint8Array | null = null
    if (this.keyInitialized && (needsHydrate || needsScrubSave)) {
      loadedMasterKey =
        (await this.options.keyStore.loadKey(this.options.accountId).catch(() => null))
          ?.masterKey ?? null
      if (loadedMasterKey && needsHydrate) {
        this.hydrateEncryptedSecretState(loadedMasterKey)
      }
    }
    if (needsScrubSave) {
      await this.saveState(loadedMasterKey ?? undefined)
    }
    if (this.pendingCursorReset) {
      this.state.cursor = 0
      this.pendingCursorReset = false
    }
    if (!this.keyInitialized) {
      this.runState = 'locked'
    }
  }

  private encryptStateSecretPayload(
    masterKey: Uint8Array,
    itemId: string,
    payload: unknown,
  ): string {
    const encrypted = encryptSyncJson({
      masterKey,
      accountId: this.options.accountId,
      domain: 'secrets',
      schemaVersion: CONFIG_SYNC_SCHEMA_VERSION,
      itemId,
      vaultGeneration: Math.max(1, this.state.vaultGeneration),
      payload,
    })
    return Buffer.from(encrypted.ciphertext).toString('base64')
  }

  private decryptStateSecretPayload<T>(
    masterKey: Uint8Array,
    itemId: string,
    encoded: string,
  ): T | null {
    try {
      const ciphertext = new Uint8Array(Buffer.from(encoded, 'base64'))
      return decryptSyncJson<T>({
        masterKey,
        accountId: this.options.accountId,
        domain: 'secrets',
        schemaVersion: CONFIG_SYNC_SCHEMA_VERSION,
        itemId,
        ciphertext,
      })
    } catch {
      return null
    }
  }

  private hydrateEncryptedSecretState(masterKey: Uint8Array): void {
    for (const entry of Object.values(this.state.items)) {
      if (
        entry.record.domain === 'secrets' &&
        entry.encryptedValue &&
        entry.pendingApply &&
        !entry.record.deleted &&
        entry.record.value === null
      ) {
        const decrypted = this.decryptStateSecretPayload(
          masterKey,
          `state-item:${entry.record.itemId}`,
          entry.encryptedValue,
        )
        if (decrypted !== null) {
          entry.record.value = decrypted
          delete entry.encryptedValue
        }
      }
    }
    for (const conflict of this.state.conflicts) {
      if (conflict.domain === 'secrets' && conflict.encryptedValues && !conflict.resolved) {
        const decrypted = this.decryptStateSecretPayload<{
          localValue: unknown
          remoteValue: unknown
        }>(masterKey, `state-conflict:${conflict.id}`, conflict.encryptedValues)
        if (decrypted) {
          conflict.localValue = decrypted.localValue ?? null
          conflict.remoteValue = decrypted.remoteValue ?? null
          delete conflict.encryptedValues
        }
      }
    }
  }

  private publicConflictCopy(conflict: PersistedConflictCopy): SyncConflictCopy {
    const copy = structuredClone(conflict)
    delete copy.encryptedValues
    return copy
  }

  private sanitizeBackupState(state: ExportedSyncItems): ExportedSyncItems {
    return {
      ...state,
      secrets: {},
    }
  }

  private async serializeStateForDisk(masterKeyOverride?: Uint8Array): Promise<PersistedSyncState> {
    const needsEncryptionKey =
      Object.values(this.state.items).some(
        (entry) =>
          entry.record.domain === 'secrets' &&
          Boolean(entry.pendingApply) &&
          !entry.record.deleted &&
          entry.record.value !== null &&
          entry.record.value !== undefined,
      ) ||
      this.state.conflicts.some(
        (conflict) =>
          conflict.domain === 'secrets' &&
          !conflict.resolved &&
          ((conflict.localValue !== null && conflict.localValue !== undefined) ||
            (conflict.remoteValue !== null && conflict.remoteValue !== undefined)),
      )

    let masterKey: Uint8Array | null = masterKeyOverride ?? null
    if (needsEncryptionKey && !masterKey) {
      masterKey =
        (await this.options.keyStore.loadKey(this.options.accountId).catch(() => null))
          ?.masterKey ?? null
    }

    const persistedItems: Record<string, PersistedItemState> = {}
    for (const [key, entry] of Object.entries(this.state.items)) {
      if (entry.record.domain !== 'secrets') {
        const rest: PersistedItemState = { ...entry }
        delete rest.encryptedValue
        persistedItems[key] = rest
        continue
      }
      const existingEncrypted = entry.encryptedValue
      const rest: PersistedItemState = { ...entry }
      delete rest.encryptedValue
      let encryptedValue: string | undefined
      if (entry.pendingApply && !entry.record.deleted) {
        if (entry.record.value !== null && entry.record.value !== undefined && masterKey) {
          encryptedValue = this.encryptStateSecretPayload(
            masterKey,
            `state-item:${entry.record.itemId}`,
            entry.record.value,
          )
        } else if (existingEncrypted) {
          encryptedValue = existingEncrypted
        }
      }
      persistedItems[key] = {
        ...rest,
        ...(encryptedValue ? { encryptedValue } : {}),
        record: {
          ...entry.record,
          value: null,
        },
      }
    }

    const persistedConflicts: PersistedConflictCopy[] = this.state.conflicts.map((conflict) => {
      if (conflict.domain !== 'secrets') {
        const rest: PersistedConflictCopy = { ...conflict }
        delete rest.encryptedValues
        return rest
      }
      const existingEncrypted = conflict.encryptedValues
      const rest: PersistedConflictCopy = { ...conflict }
      delete rest.encryptedValues
      let encryptedValues: string | undefined
      if (!conflict.resolved) {
        const hasValues =
          (conflict.localValue !== null && conflict.localValue !== undefined) ||
          (conflict.remoteValue !== null && conflict.remoteValue !== undefined)
        if (hasValues && masterKey) {
          encryptedValues = this.encryptStateSecretPayload(
            masterKey,
            `state-conflict:${conflict.id}`,
            { localValue: conflict.localValue, remoteValue: conflict.remoteValue },
          )
        } else if (existingEncrypted) {
          encryptedValues = existingEncrypted
        }
      }
      return {
        ...rest,
        localValue: null,
        remoteValue: null,
        ...(encryptedValues ? { encryptedValues } : {}),
      }
    })

    return {
      ...this.state,
      items: persistedItems,
      conflicts: persistedConflicts,
    }
  }

  private async saveState(masterKeyOverride?: Uint8Array): Promise<void> {
    const persisted = await this.serializeStateForDisk(masterKeyOverride)
    await writeFileAtomic(
      this.statePath,
      `${JSON.stringify(persisted, null, 2)}\n`,
      STATE_FILE_MODE,
    )
  }

  private async initializeNewKeyUnlocked(): Promise<{ recoveryCode: string; fingerprint: string }> {
    await this.ensureLoaded()
    const masterKey = generateMasterKey()
    await this.options.keyStore.saveKey(this.options.accountId, masterKey)
    this.keyInitialized = true
    if (this.runState === 'locked') this.runState = 'idle'
    return {
      recoveryCode: encodeRecoveryCode(masterKey),
      fingerprint: masterKeyFingerprint(masterKey),
    }
  }

  /** 为当前账号生成全新 256-bit 同步主密钥并存入安全密钥库，返回给用户保存的恢复码。 */
  async initializeNewKey(): Promise<{ recoveryCode: string; fingerprint: string }> {
    return this.runSerialized(async () => {
      if (this.disposed) throw new Error('Config sync manager has been disposed')
      return this.initializeNewKeyUnlocked()
    })
  }

  /** 通过用户输入的恢复码恢复本机同步主密钥。 */
  async importRecoveryCode(code: string): Promise<{ fingerprint: string }> {
    return this.runSerialized(async () => {
      if (this.disposed) throw new Error('Config sync manager has been disposed')
      await this.ensureLoaded()
      const masterKey = decodeRecoveryCode(code)
      const prevKey = await this.options.keyStore.loadKey(this.options.accountId).catch(() => null)
      const prevFingerprint = prevKey ? masterKeyFingerprint(prevKey.masterKey) : null
      const nextFingerprint = masterKeyFingerprint(masterKey)
      await this.options.keyStore.saveKey(this.options.accountId, masterKey)
      this.keyInitialized = true
      if (prevFingerprint !== nextFingerprint && this.state.vaultGeneration > 0) {
        // Rotating to a different master key invalidates prior-generation vault metadata.
        this.resetLocalMetadataForGeneration(this.state, 0)
        await this.saveState(masterKey)
      } else {
        this.hydrateEncryptedSecretState(masterKey)
      }
      if (this.runState === 'locked' || this.runState === 'generation_mismatch') {
        this.runState = 'idle'
        this.lastError = null
      }
      return { fingerprint: nextFingerprint }
    })
  }

  /** 为另一台已配对在线设备打包限时防重放主密钥交接信封（经 Noise 加密通道发送）。 */
  async createKeyHandoff(targetDeviceId: string, ttlMs?: number): Promise<string> {
    await this.ensureLoaded()
    const loaded = await this.options.keyStore.loadKey(this.options.accountId)
    if (!loaded) {
      throw new Error('Cannot create key handoff before sync master key is initialized')
    }
    return encodeKeyHandoff({
      masterKey: loaded.masterKey,
      accountId: this.options.accountId,
      sourceDeviceId: this.options.deviceId,
      targetDeviceId,
      ttlMs,
      now: this.now(),
    })
  }

  /** 校验并导入来自另一台已配对设备的主密钥交接信封。 */
  async acceptKeyHandoff(rawEnvelope: string): Promise<{ fingerprint: string }> {
    return this.runSerialized(async () => {
      if (this.disposed) throw new Error('Config sync manager has been disposed')
      await this.ensureLoaded()
      const { masterKey, envelope } = decodeKeyHandoff(rawEnvelope, {
        expectedAccountId: this.options.accountId,
        expectedTargetDeviceId: this.options.deviceId,
        now: this.now(),
        seenNonces: this.seenHandoffNonces,
      })
      const prevKey = await this.options.keyStore.loadKey(this.options.accountId).catch(() => null)
      const prevFingerprint = prevKey ? masterKeyFingerprint(prevKey.masterKey) : null
      const nextFingerprint = masterKeyFingerprint(masterKey)
      await this.options.keyStore.saveKey(this.options.accountId, masterKey)
      this.keyInitialized = true
      if (prevFingerprint !== nextFingerprint && this.state.vaultGeneration > 0) {
        // Rotating to a different master key invalidates prior-generation vault metadata.
        this.resetLocalMetadataForGeneration(this.state, 0)
        await this.saveState(masterKey)
      } else {
        this.hydrateEncryptedSecretState(masterKey)
      }
      if (this.runState === 'locked' || this.runState === 'generation_mismatch') {
        this.runState = 'idle'
        this.lastError = null
      }
      return { fingerprint: envelope.keyFingerprint }
    })
  }

  /** 开启对在线对端热推通知的订阅（由外部中继流式通道驱动）。 */
  startPeerListening(onSyncError?: (error: unknown) => void): void {
    if (this.disposed || !this.options.peerNotifier || this.peerUnsubscribe) return
    this.peerUnsubscribe = this.options.peerNotifier.subscribe((notification) => {
      void this.handlePeerNotification(notification).catch((err) => onSyncError?.(err))
    })
  }

  /** 停止对在线对端热推通知的订阅。 */
  stopPeerListening(): void {
    this.peerUnsubscribe?.()
    this.peerUnsubscribe = null
  }

  /** 处理来自同账号其他在线设备的即时推送通知（过滤自身回声与无关账号）。 */
  async handlePeerNotification(
    notification: SyncPeerChangeNotification,
  ): Promise<SyncRunResult | null> {
    if (this.disposed) return null
    if (this.options.isSyncEnabled && !this.options.isSyncEnabled()) return null
    if (notification.accountId !== this.options.accountId) return null
    if (notification.sourceDeviceId === this.options.deviceId) return null

    if (this.pendingPeerSync) {
      return this.pendingPeerSync.promise
    }

    let resolvePending!: (result: SyncRunResult | null) => void
    let rejectPending!: (error: unknown) => void
    const promise = new Promise<SyncRunResult | null>((resolve, reject) => {
      resolvePending = resolve
      rejectPending = reject
    })
    const entry = { promise, resolve: resolvePending, reject: rejectPending }
    this.pendingPeerSync = entry

    void this.runSerialized(async () => {
      if (this.pendingPeerSync === entry) {
        this.pendingPeerSync = null
      }
      if (this.disposed || (this.options.isSyncEnabled && !this.options.isSyncEnabled())) {
        entry.resolve(null)
        return
      }
      try {
        const result = await this.syncUnlocked({ automatic: true })
        entry.resolve(result)
      } catch (error) {
        entry.reject(error)
      }
    })

    return promise
  }

  private hasUnresolvedConflict(
    domain: ConfigSyncDomain,
    itemId: string,
    state: PersistedSyncState = this.state,
  ): boolean {
    return state.conflicts.some(
      (conflict) => !conflict.resolved && conflict.domain === domain && conflict.itemId === itemId,
    )
  }

  private latestUnresolvedConflict(
    domain: ConfigSyncDomain,
    itemId: string,
    state: PersistedSyncState = this.state,
  ): PersistedConflictCopy | undefined {
    for (let i = state.conflicts.length - 1; i >= 0; i--) {
      const conflict = state.conflicts[i]!
      if (conflict.resolved || conflict.fromItemId) continue
      if (conflict.domain === domain && conflict.itemId === itemId) {
        return conflict
      }
    }
    return undefined
  }

  private localBotOwner(overrideHostId?: string | null): LocalBotOwnerScope {
    return {
      deviceId: this.options.deviceId,
      hostId: overrideHostId !== undefined ? overrideHostId : this.localHostId,
    }
  }

  /** 判断指定同步域及可选子域条目当前是否处于开启状态。 */
  private isItemEnabled(domain: ConfigSyncDomain, itemId: string, value?: unknown): boolean {
    if (!this.enabledDomains.has(domain)) return false
    if (domain === 'optional') {
      const optKey = optionalDomainKeyOf(itemId, value)
      if (optKey !== null && !this.optionalDomains[optKey]) return false
    }
    // What earlier versions uploaded stays as it is: never taken, changed or deleted from here.
    if (domain === 'secrets' && isAddedAgentEnv(itemId)) return false
    return true
  }

  /** 热更新当前启用的同步域与可选扩展域配置（立即作用于后续同步轮次）。 */
  updateDomainConfig(
    enabledDomains: readonly ConfigSyncDomain[],
    optionalDomains: SyncOptionalDomains,
  ): void {
    let newlyEnabled = false
    for (const domain of enabledDomains) {
      if (!this.enabledDomains.has(domain)) {
        newlyEnabled = true
        break
      }
    }
    if (!newlyEnabled) {
      for (const key of CONFIG_SYNC_OPTIONAL_KEYS) {
        if (optionalDomains[key] && !this.optionalDomains[key]) {
          newlyEnabled = true
          break
        }
      }
    }

    this.enabledDomains.clear()
    for (const domain of enabledDomains) this.enabledDomains.add(domain)
    Object.assign(this.optionalDomains, optionalDomains)
    this.providerOptions.enabledDomains = [...this.enabledDomains]
    this.providerOptions.optionalDomains = { ...this.optionalDomains }

    if (newlyEnabled) {
      this.cursorResetVersion += 1
      this.pendingCursorReset = true
      if (this.activeOperations === 0) {
        this.state.cursor = 0
      }
      if (this.loaded && !this.disposed) {
        void this.runSerialized(async () => {
          if (this.disposed || !this.pendingCursorReset) return
          this.state.cursor = 0
          await this.saveState()
        }).catch(() => {})
      }
    }
  }

  /** 动态切换是否对远端可执行资产启用 S6 审批门禁（默认关闭，高信任模式直接放行）。 */
  setRequireExecutableGate(enabled: boolean): void {
    this.requireExecutableGate = enabled
  }

  /** 统计本地已追踪的非删除同步对象总数与涉及的活跃同步域数。 */
  async getObjectStats(): Promise<{ objectCount: number; syncedDomainCount: number }> {
    await this.ensureLoaded()
    let objectCount = 0
    const domains = new Set<ConfigSyncDomain>()
    for (const group of Object.values(this.state.settingsGroups)) {
      const activeFields = Object.values(group.fields).filter((f) => !f.deleted)
      if (activeFields.length > 0) {
        objectCount += 1
        domains.add('settings')
      }
    }
    for (const entry of Object.values(this.state.items)) {
      if (
        !entry.record.deleted &&
        !entry.gated &&
        !entry.pendingApply &&
        !entry.conflictHold &&
        !this.hasUnresolvedConflict(entry.record.domain, entry.record.itemId) &&
        this.isItemEnabled(entry.record.domain, entry.record.itemId, entry.record.value)
      ) {
        objectCount += 1
        domains.add(entry.record.domain)
      }
    }
    return { objectCount, syncedDomainCount: domains.size }
  }

  /** 查询同步引擎当前状态摘要。 */
  async getStatus(): Promise<SyncStatusSummary> {
    await this.ensureLoaded()
    let backupCount = 0
    let backupError: string | null = null
    try {
      const backups = await this.backupStore.listBackups()
      backupCount = backups.length
    } catch (error) {
      backupError = error instanceof Error ? error.message : String(error)
    }
    return {
      state: this.runState,
      backendId: this.options.backend.id,
      keyInitialized: this.keyInitialized,
      vaultGeneration: this.state.vaultGeneration,
      cursor: this.state.cursor,
      lastSyncAt: this.state.lastSyncAt,
      usedBytes: this.state.usedBytes,
      quotaBytes: this.state.quotaBytes,
      pendingApprovals: this.gate.listPending().length,
      unresolvedConflicts: this.state.conflicts.filter((c) => !c.resolved).length,
      backupCount,
      enabledDomains: [...this.enabledDomains],
      optionalDomains: { ...this.optionalDomains },
      error: this.lastError ?? backupError,
      ...(this.lastErrorCode ? { errorCode: this.lastErrorCode } : {}),
    }
  }

  /** 列出全部待本机确认的可执行同步资产。 */
  async listPendingApprovals(): Promise<PendingExecutableApproval[]> {
    await this.ensureLoaded()
    return this.gate.listPending()
  }

  /** 批准指定可执行资产并立即将暂存的远端条目应用到本机（应用前自动留本地快照）。 */
  async approveExecutables(ids: readonly string[]): Promise<PendingExecutableApproval[]> {
    return this.runSerialized(async () => {
      if (this.disposed) throw new Error('Config sync manager has been disposed')
      await this.ensureLoaded()
      const approved = await this.gate.approve(ids)
      if (approved.length === 0) return []

      const batch: SyncApplyBatch = { settings: {}, upserts: [], deletes: [] }
      const stagedList: StagedExecutableEntry[] = []
      for (const item of approved) {
        const staged = this.state.stagedExecutables[item.id]
        if (!staged) continue
        stagedList.push(staged)
        batch.upserts.push({
          domain: staged.domain,
          itemId: staged.itemId,
          value: structuredClone(staged.value),
        })
      }

      if (batch.upserts.length > 0) {
        await this.backUpItems(batch, 'pre-approval-apply', this.now())
        const applyResult = await this.options.adapter.applyRemoteChanges(batch)

        for (const staged of stagedList) {
          const key = itemKey(staged.domain, staged.itemId)
          const prev = this.state.items[key]
          if (staged.pendingUpload) {
            this.state.lamport = Math.max(this.state.lamport, staged.record.lamport)
          }
          this.state.items[key] = {
            etag: prev?.etag ?? null,
            revision: prev?.revision ?? 0,
            ...(prev?.remoteItemId ? { remoteItemId: prev.remoteItemId } : {}),
            ...(staged.pendingUpload ? { pendingUpload: true } : {}),
            gated: false,
            record: {
              ...structuredClone(staged.record),
              baseChecksum: staged.pendingUpload
                ? (prev?.record.baseChecksum ?? null)
                : staged.record.checksum,
            },
          }
          delete this.state.stagedExecutables[staged.approvalId]
        }
        this.recordApplyOutcomes(batch.upserts, applyResult)
        await this.saveState()
      }

      return approved
    })
  }

  /** 拒绝指定可执行资产，清除其暂存待应用载荷。 */
  async rejectExecutables(ids: readonly string[]): Promise<PendingExecutableApproval[]> {
    return this.runSerialized(async () => {
      if (this.disposed) throw new Error('Config sync manager has been disposed')
      await this.ensureLoaded()
      const rejected = await this.gate.reject(ids)
      for (const item of rejected) {
        const staged = this.state.stagedExecutables[item.id]
        if (staged && !staged.pendingUpload) {
          const key = itemKey(staged.domain, staged.itemId)
          const existing = this.state.items[key]
          if (existing) existing.gated = true
        }
        delete this.state.stagedExecutables[item.id]
      }
      if (rejected.length > 0) await this.saveState()
      return rejected
    })
  }

  /** 列出所有尚未解决的并发冲突副本。 */
  async listConflicts(): Promise<SyncConflictCopy[]> {
    await this.ensureLoaded()
    if (
      this.keyInitialized &&
      this.state.conflicts.some(
        (c) => c.domain === 'secrets' && !c.resolved && Boolean(c.encryptedValues),
      )
    ) {
      const loaded = await this.options.keyStore.loadKey(this.options.accountId).catch(() => null)
      if (loaded) this.hydrateEncryptedSecretState(loaded.masterKey)
    }
    return this.state.conflicts.filter((c) => !c.resolved).map((c) => this.publicConflictCopy(c))
  }

  /** 解决一条并发冲突（选择保留本地、采纳远端、两份都保留或写入自定义合并值），并自动刷新本地状态。 */
  async resolveConflict(
    conflictId: string,
    choice: 'local' | 'remote' | 'both' | 'custom',
    customValue?: unknown,
  ): Promise<SyncConflictCopy> {
    return this.runSerialized(async () => {
      if (this.disposed) throw new Error('Config sync manager has been disposed')
      await this.ensureLoaded()
      const conflict = this.state.conflicts.find((c) => c.id === conflictId)
      if (!conflict) throw new Error(`Sync conflict not found: ${conflictId}`)
      if (conflict.domain === 'secrets' && !conflict.resolved && conflict.encryptedValues) {
        const loaded = await this.options.keyStore.loadKey(this.options.accountId).catch(() => null)
        if (loaded) this.hydrateEncryptedSecretState(loaded.masterKey)
      }

      const { fromItemId } = conflict
      if (choice === 'both' && !canKeepBoth(conflict)) {
        throw new Error('Both versions of this item cannot be kept: choose one of them')
      }

      const effectiveChoice = choice === 'both' ? 'local' : choice
      const chosenValue =
        effectiveChoice === 'local'
          ? conflict.localValue
          : effectiveChoice === 'remote'
            ? conflict.remoteValue
            : customValue

      const batch: SyncApplyBatch = { settings: {}, upserts: [], deletes: [] }
      if (conflict.domain === 'settings') {
        await this.settleSettingConflict(conflict, choice, customValue)
      } else {
        const key = itemKey(conflict.domain, conflict.itemId)
        const now = this.now()
        const nextLamport = this.state.lamport + 1
        let finalLamport = nextLamport
        const stillConflicted = this.state.conflicts.some(
          (c) =>
            c.id !== conflict.id &&
            !c.resolved &&
            c.domain === conflict.domain &&
            c.itemId === conflict.itemId,
        )
        const pendingStaged: Record<string, StagedExecutableEntry> = {}
        let copyKey: string | null = null
        let nextCopyItemState: PersistedItemState | null = null

        let conflictCopy: {
          itemId: string
          value: PortableCommandRoleItem | PortableWorkflowItem
        } | null = null
        if (
          choice === 'both' &&
          (conflict.domain === 'workflows' || conflict.domain === 'commands-roles')
        ) {
          const sanitizedRemoteCopy = this.sanitizeIncomingItem(
            conflict.domain,
            conflict.remoteValue,
            conflict.remoteDeviceId || 'remote',
          )
          if (sanitizedRemoteCopy === null || sanitizedRemoteCopy === undefined) {
            throw new Error(
              `Remote conflict value failed validation for ${conflict.domain}/${conflict.itemId}`,
            )
          }
          conflictCopy = buildConflictBothCopy(
            conflict.domain,
            conflict.itemId,
            sanitizedRemoteCopy,
            conflict.remoteDeviceId || 'remote',
            await takenCopyIds(conflict.domain, this.options.adapter, this.state),
          )
        }

        let nextItemState: PersistedItemState
        if (chosenValue === null || chosenValue === undefined) {
          const prev = this.state.items[key]
          const remoteOwnedSingleHost =
            effectiveChoice === 'local' &&
            conflict.domain === 'optional' &&
            isRemoteOwnedSingleHostBot(conflict.remoteValue, this.localBotOwner())
          if (remoteOwnedSingleHost && conflict.remoteValue) {
            // Never upload a cloud DELETE from a non-Home Host for another host's single-host Bot.
            const remoteChecksum = computeSyncChecksum(conflict.remoteValue)
            nextItemState = {
              etag: prev?.etag ?? null,
              revision: prev?.revision ?? 0,
              ...(prev?.remoteItemId ? { remoteItemId: prev.remoteItemId } : {}),
              ...(stillConflicted ? { conflictHold: true } : {}),
              pendingApply: 'deferred',
              pendingApplyReason: 'single_host_remote_owner',
              record: createActiveRecord({
                domain: conflict.domain,
                itemId: conflict.itemId,
                value: conflict.remoteValue,
                lamport: nextLamport,
                updatedAt: conflict.remoteUpdatedAt,
                deviceId: conflict.remoteDeviceId || 'remote',
                baseChecksum: remoteChecksum,
              }),
            }
          } else {
            const needsUpload = effectiveChoice !== 'remote' && Boolean(prev?.etag)
            const remoteBaseChecksum =
              conflict.remoteChecksum && conflict.remoteChecksum !== 'deleted'
                ? conflict.remoteChecksum
                : (prev?.record.checksum ?? null)
            batch.deletes.push({ domain: conflict.domain, itemId: conflict.itemId })
            nextItemState = {
              etag: prev?.etag ?? null,
              revision: prev?.revision ?? 0,
              ...(prev?.remoteItemId ? { remoteItemId: prev.remoteItemId } : {}),
              ...(stillConflicted ? { conflictHold: true } : {}),
              ...(needsUpload ? { pendingUpload: true } : {}),
              pendingDeleteApply: 'failed',
              pendingLocalChecksum: conflict.localChecksum,
              record: createTombstoneRecord({
                domain: conflict.domain,
                itemId: conflict.itemId,
                lamport: nextLamport,
                deletedAt: now,
                deviceId: this.options.deviceId,
                baseChecksum: effectiveChoice === 'remote' ? null : remoteBaseChecksum,
              }),
            }
          }
        } else {
          const prev = this.state.items[key]
          let effectiveValue: unknown = chosenValue
          if (effectiveChoice === 'remote') {
            const sanitizedRemote = this.sanitizeIncomingItem(
              conflict.domain,
              chosenValue,
              conflict.remoteDeviceId || 'remote',
            )
            if (sanitizedRemote === null || sanitizedRemote === undefined) {
              throw new Error(
                `Remote conflict value failed validation for ${conflict.domain}/${conflict.itemId}`,
              )
            }
            effectiveValue = sanitizedRemote
          }
          // A version of its own, which replaces both on every computer.
          if (fromItemId) effectiveValue = { ...(effectiveValue as object), updatedAt: now }
          const upload = effectiveChoice !== 'remote' || fromItemId !== undefined
          const chosenChecksum = computeSyncChecksum(effectiveValue)
          const nextRecord = createActiveRecord({
            domain: conflict.domain,
            itemId: conflict.itemId,
            value: effectiveValue,
            lamport: nextLamport,
            updatedAt: now,
            deviceId: this.options.deviceId,
            baseChecksum: upload ? (prev?.record.baseChecksum ?? null) : chosenChecksum,
          })
          const gateAllowed =
            effectiveChoice === 'remote'
              ? await this.evaluateIncomingExecutableGate({
                  domain: conflict.domain,
                  itemId: conflict.itemId,
                  value: effectiveValue,
                  sourceDeviceId: conflict.remoteDeviceId || null,
                  record: nextRecord,
                  state: { stagedExecutables: pendingStaged },
                })
              : true
          if (!gateAllowed) {
            nextItemState = {
              etag: prev?.etag ?? null,
              revision: prev?.revision ?? 0,
              ...(prev?.remoteItemId ? { remoteItemId: prev.remoteItemId } : {}),
              ...(stillConflicted ? { conflictHold: true } : {}),
              gated: true,
              record: prev?.record ?? nextRecord,
            }
          } else {
            batch.upserts.push({
              domain: conflict.domain,
              itemId: conflict.itemId,
              value: structuredClone(effectiveValue),
            })
            nextItemState = {
              etag: prev?.etag ?? null,
              revision: prev?.revision ?? 0,
              ...(prev?.remoteItemId ? { remoteItemId: prev.remoteItemId } : {}),
              ...(stillConflicted ? { conflictHold: true } : {}),
              ...(upload ? { pendingUpload: true } : {}),
              gated: false,
              record: nextRecord,
            }
          }
        }

        if (
          conflictCopy &&
          (conflict.domain === 'workflows' || conflict.domain === 'commands-roles')
        ) {
          const targetCopyKey = itemKey(conflict.domain, conflictCopy.itemId)
          const prevCopy = this.state.items[targetCopyKey]
          const copyLamport = nextLamport + 1
          const copyRecord = createActiveRecord({
            domain: conflict.domain,
            itemId: conflictCopy.itemId,
            value: conflictCopy.value,
            lamport: copyLamport,
            updatedAt: now,
            deviceId: this.options.deviceId,
            baseChecksum: prevCopy?.record.baseChecksum ?? null,
          })
          const copyGateAllowed = await this.evaluateIncomingExecutableGate({
            domain: conflict.domain,
            itemId: conflictCopy.itemId,
            value: conflictCopy.value,
            sourceDeviceId: conflict.remoteDeviceId || null,
            record: copyRecord,
            state: { stagedExecutables: pendingStaged },
            pendingUpload: true,
          })
          if (copyGateAllowed) {
            batch.upserts.push({
              domain: conflict.domain,
              itemId: conflictCopy.itemId,
              value: structuredClone(conflictCopy.value),
            })
            copyKey = targetCopyKey
            nextCopyItemState = {
              etag: prevCopy?.etag ?? null,
              revision: prevCopy?.revision ?? 0,
              ...(prevCopy?.remoteItemId ? { remoteItemId: prevCopy.remoteItemId } : {}),
              pendingUpload: true,
              gated: false,
              record: copyRecord,
            }
            finalLamport = copyLamport
          }
        }

        await this.backUpItems(batch, 'pre-sync-apply', now)

        const applyResult =
          batch.upserts.length > 0 || batch.deletes.length > 0
            ? await this.options.adapter.applyRemoteChanges(batch)
            : undefined
        this.state.lamport = finalLamport
        this.state.items[key] = nextItemState
        if (copyKey && nextCopyItemState) {
          this.state.items[copyKey] = nextCopyItemState
        }
        Object.assign(this.state.stagedExecutables, pendingStaged)
        this.recordApplyOutcomes(batch.upserts, applyResult)
        this.recordDeleteOutcomes(batch.deletes, applyResult)
      }

      conflict.resolved = true
      const resolvedCopy = this.publicConflictCopy(conflict)
      if (conflict.domain === 'secrets') {
        conflict.localValue = null
        conflict.remoteValue = null
        delete conflict.encryptedValues
      }
      await this.saveState()
      return resolvedCopy
    })
  }

  /** Applies the side of a setting the user chose, which the next sync uploads if it is not there. */
  private async settleSettingConflict(
    conflict: PersistedConflictCopy,
    choice: 'local' | 'remote' | 'both' | 'custom',
    customValue: unknown,
  ): Promise<void> {
    const key = conflict.itemId
    const groupId = settingsGroupOf(key)
    const now = this.now()
    const entry = conflict.entry ?? []
    const whole = (await this.exportLocalSettings()).settings[key]
    const current = entryAt(whole, entry) ?? (entry.length === 0 ? conflict.localValue : undefined)
    const chosen =
      choice === 'local'
        ? current
        : choice === 'remote'
          ? conflict.remoteValue
          : choice === 'both'
            ? joinTexts(current, conflict.remoteValue, MAX_SESSION_TITLE_CONSTRAINTS_CHARS)
            : customValue
    if (entry.length === 0 && (chosen === null || chosen === undefined)) {
      throw new Error(
        `Both versions together are longer than ${MAX_SESSION_TITLE_CONSTRAINTS_CHARS} characters: choose one of them`,
      )
    }
    const value = withEntry(whole, entry, chosen ?? undefined)
    if (!sameValue(chosen, current)) {
      if (choice !== 'local') await this.backUpSettings({ [key]: value }, now)
      await this.options.adapter.applyRemoteChanges({
        settings: { [key]: settingToApply(key, whole, value) },
        upserts: [],
        deletes: [],
      })
    }

    const group = (this.state.settingsGroups[groupId] ??= { etag: null, revision: 0, fields: {} })
    const inCloud = group.base?.fields[key]
    const stillHeld = this.heldEntries(this.state, conflict.id).get(key) ?? []
    this.state.lamport += 1
    const record: SettingRecord = {
      value: structuredClone(value),
      lamport: this.state.lamport,
      updatedAt: now,
      deviceId: this.options.deviceId,
      merges: true,
    }
    if (inCloud && !inCloud.deleted && recordToUpload(record, stillHeld, inCloud) === inCloud) {
      group.fields[key] = { ...structuredClone(inCloud), value: record.value }
      return
    }
    group.fields[key] = record
    group.pendingUpload = true
  }

  /** 列出本地增量回滚快照列表。 */
  async listBackups(): Promise<SyncBackupSnapshot[]> {
    return this.backupStore.listBackups()
  }

  /** 一键回滚到指定的本地快照状态。 */
  async rollback(snapshotId: string, options?: SyncRollbackOptions): Promise<SyncBackupSnapshot> {
    return this.runSerialized(async () => {
      if (this.disposed) throw new Error('Config sync manager has been disposed')
      await this.ensureLoaded()
      return this.backupStore.rollback(snapshotId, async (snapshotState, snapshot) => {
        try {
          const result = await this.options.adapter.restoreBackupState(snapshotState, {
            domains: snapshot.domains,
            optionalDomains: snapshot.optionalDomains ?? { ...this.optionalDomains },
            ...(options?.retryItems !== undefined ? { retryItems: options.retryItems } : {}),
          })
          assertSyncRollbackSucceeded(result, { snapshot })
        } catch (error) {
          if (error instanceof SyncRollbackError && !error.snapshot) {
            throw error.withSnapshot(snapshot)
          }
          throw error
        }
      })
    })
  }

  /** 清空远端密文库并重置本地同步游标与代次（常用于更换主密钥或彻底重置）。 */
  async resetVault(options: { rotateKey?: boolean } = {}): Promise<{
    vaultGeneration: number
    usedBytes: number
    recoveryCode?: string
  }> {
    return this.runSerialized(async () => {
      if (this.disposed) throw new Error('Config sync manager has been disposed')
      await this.ensureLoaded()
      const result = await this.options.backend.reset()
      this.state = {
        ...emptyPersistedState(),
        vaultGeneration: result.vaultGeneration,
        usedBytes: result.usedBytes,
      }
      this.pendingCursorReset = false
      let recoveryCode: string | undefined
      if (options.rotateKey) {
        const rotated = await this.initializeNewKeyUnlocked()
        recoveryCode = rotated.recoveryCode
      }
      this.runState = this.keyInitialized ? 'idle' : 'locked'
      this.lastError = null
      await this.saveState()
      return {
        vaultGeneration: result.vaultGeneration,
        usedBytes: result.usedBytes,
        ...(recoveryCode ? { recoveryCode } : {}),
      }
    })
  }

  private resetLocalMetadataForGeneration(state: PersistedSyncState, newGeneration: number): void {
    state.vaultGeneration = newGeneration
    state.cursor = 0
    for (const group of Object.values(state.settingsGroups)) {
      group.etag = null
      group.revision = 0
      group.remoteItemId = undefined
      delete group.pendingApplyFields
      delete group.base
      delete group.history
      if (Object.keys(group.fields).length > 0) group.pendingUpload = true
      else delete group.pendingUpload
    }
    for (const item of Object.values(state.items)) {
      item.etag = null
      item.revision = 0
      item.remoteItemId = undefined
      item.record.baseChecksum = null
      if (
        !item.record.deleted &&
        !item.gated &&
        !item.pendingApply &&
        !item.conflictHold &&
        !this.hasUnresolvedConflict(item.record.domain, item.record.itemId, state)
      ) {
        item.pendingUpload = true
      } else {
        delete item.pendingUpload
      }
    }
  }

  /** 执行一轮完整双向同步：状态检查 -> 拉取解密合并 -> 门禁与备份落盘 -> 乐观锁推送与在线热推。 */
  async sync(options: SyncRunOptions = {}): Promise<SyncRunResult> {
    return this.runSerialized(() => this.syncUnlocked(options))
  }

  private async syncUnlocked(options: SyncRunOptions = {}): Promise<SyncRunResult> {
    this.automaticRun = options.automatic === true
    try {
      return await this.runSync(options)
    } finally {
      this.automaticRun = false
    }
  }

  private async runSync(options: SyncRunOptions): Promise<SyncRunResult> {
    if (this.disposed || (this.options.isSyncEnabled && !this.options.isSyncEnabled())) {
      return this.disabledSyncResult()
    }
    await this.ensureLoaded()
    if (this.disposed || (this.options.isSyncEnabled && !this.options.isSyncEnabled())) {
      return this.disabledSyncResult()
    }
    const keyEntry = await this.options.keyStore.loadKey(this.options.accountId)
    if (this.disposed || (this.options.isSyncEnabled && !this.options.isSyncEnabled())) {
      return this.disabledSyncResult()
    }
    if (!keyEntry) {
      this.keyInitialized = false
      this.runState = 'locked'
      return {
        status: 'locked',
        vaultGeneration: this.state.vaultGeneration,
        pulled: 0,
        pushed: 0,
        deleted: 0,
        conflicts: [],
        pendingApprovals: this.gate.listPending(),
        backupCreated: null,
      }
    }

    const masterKey = keyEntry.masterKey
    this.hydrateEncryptedSecretState(masterKey)
    this.runState = 'syncing'
    this.lastError = null
    this.lastErrorCode = null
    let reachedPushPhase = false

    // Stage all pull/reconcile mutations on a draft snapshot until backup & local apply succeed so
    // neither a failure before apply nor a concurrent reader can observe unapplied items or an
    // advanced cursor.
    const draftState = structuredClone(this.state)
    const handledCursorResetVersion = this.cursorResetVersion
    if (this.pendingCursorReset) {
      draftState.cursor = 0
    }

    try {
      // 1. 检查远端库状态、Pro 门禁与 vaultGeneration 代次
      const remoteStatus = await this.options.backend.status()
      if (this.disposed) {
        this.runState = 'idle'
        return this.disabledSyncResult()
      }
      if (remoteStatus.proRequired) {
        this.runState = 'pro_required'
        this.lastError = 'pro_required'
        return {
          status: 'pro_required',
          vaultGeneration: this.state.vaultGeneration,
          pulled: 0,
          pushed: 0,
          deleted: 0,
          conflicts: [],
          pendingApprovals: this.gate.listPending(),
          backupCreated: null,
          error: 'pro_required',
        }
      }

      let resetGeneration = false
      draftState.usedBytes = remoteStatus.usedBytes
      draftState.quotaBytes = remoteStatus.quotaBytes
      this.state.usedBytes = remoteStatus.usedBytes
      this.state.quotaBytes = remoteStatus.quotaBytes

      if (draftState.vaultGeneration === 0) {
        draftState.vaultGeneration = Math.max(1, remoteStatus.vaultGeneration)
      } else if (
        remoteStatus.vaultGeneration > 0 &&
        remoteStatus.vaultGeneration !== draftState.vaultGeneration
      ) {
        if (!options.acceptGenerationReset) {
          this.runState = 'generation_mismatch'
          this.lastError = `Vault generation mismatch: local=${draftState.vaultGeneration}, remote=${remoteStatus.vaultGeneration}`
          return {
            status: 'generation_mismatch',
            vaultGeneration: draftState.vaultGeneration,
            serverGeneration: remoteStatus.vaultGeneration,
            pulled: 0,
            pushed: 0,
            deleted: 0,
            conflicts: [],
            pendingApprovals: this.gate.listPending(),
            backupCreated: null,
            error: this.lastError,
          }
        }
        this.resetLocalMetadataForGeneration(draftState, remoteStatus.vaultGeneration)
        resetGeneration = true
      }

      // 2. 导出本机白名单快照；对于已初始化过同步基线的设备先检测本地增量改动，
      //    而首次接入新设备（lastSyncAt === null）需先拉取云端基线，避免出厂默认值反向覆盖云端配置。
      let rawLocal = await this.options.adapter.readLocalInput()
      if (this.disposed) {
        this.runState = 'idle'
        return this.disabledSyncResult()
      }
      if (rawLocal.optional?.botOwner?.hostId) {
        this.localHostId = rawLocal.optional.botOwner.hostId
      }
      let exportedLocal = exportPortableWorkspace(rawLocal, this.providerOptions)
      for (const warning of exportedLocal.warnings) {
        this.options.log?.warn(`Config sync export warning: ${warning}`)
      }
      const recoveredLocal = await this.recoverPendingSettingsApplies(
        rawLocal,
        exportedLocal,
        draftState,
        masterKey,
      )
      if (this.disposed) {
        this.runState = 'idle'
        return this.disabledSyncResult()
      }
      rawLocal = recoveredLocal.rawLocal
      exportedLocal = recoveredLocal.exportedLocal
      if (rawLocal.optional?.botOwner?.hostId) {
        this.localHostId = rawLocal.optional.botOwner.hostId
      }
      const selfOwner = this.localBotOwner(rawLocal.optional?.botOwner?.hostId)
      let unavailableScopes = new Set<SyncUnavailableScope>(exportedLocal.unavailableScopes ?? [])
      const now = this.now()
      const memories = new MemoryVersions(draftState, rawLocal.memoryProjects)
      const isBootstrapSync = draftState.lastSyncAt === null && draftState.cursor === 0
      const dirtyGroups = isBootstrapSync
        ? new Set<string>()
        : this.reconcileLocalSettings(exportedLocal.settings, now, draftState)
      // A first sync that stopped halfway already tracks items, whose local changes count.
      const dirtyItemKeys =
        isBootstrapSync && Object.keys(draftState.items).length === 0
          ? new Set<string>()
          : this.reconcileLocalCollections(exportedLocal, now, draftState, selfOwner)

      // 清理过期 90 天墓碑
      const allRecords: Record<string, CollectionItemRecord> = {}
      for (const [k, entry] of Object.entries(draftState.items)) {
        if (
          entry.conflictHold ||
          entry.pendingDeleteApply ||
          this.hasUnresolvedConflict(entry.record.domain, entry.record.itemId, draftState)
        ) {
          continue
        }
        allRecords[k] = entry.record
      }
      const { prunedIds } = pruneExpiredTombstones(allRecords, now)
      for (const id of prunedIds) {
        delete draftState.items[id]
      }

      // 3. 拉取远端增量变化并执行解密、合并与可执行门禁检查
      const listRes = await this.options.backend.list({
        since: draftState.cursor,
        includeDeleted: true,
      })
      if (this.disposed) {
        this.runState = 'idle'
        return this.disabledSyncResult()
      }

      if (listRes.vaultGeneration > 0 && listRes.vaultGeneration !== draftState.vaultGeneration) {
        if (!options.acceptGenerationReset) {
          this.runState = 'generation_mismatch'
          this.lastError = `Vault generation mismatch: local=${draftState.vaultGeneration}, remote=${listRes.vaultGeneration}`
          return {
            status: 'generation_mismatch',
            vaultGeneration: draftState.vaultGeneration,
            serverGeneration: listRes.vaultGeneration,
            pulled: 0,
            pushed: 0,
            deleted: 0,
            conflicts: [],
            pendingApprovals: this.gate.listPending(),
            backupCreated: null,
            error: this.lastError,
          }
        }
        this.resetLocalMetadataForGeneration(draftState, listRes.vaultGeneration)
        resetGeneration = true
      }

      // A provider the cloud has under the id of another, never synced one here: the local one
      // moves to an id of its own first, so both stay. A reset vault only lost its sync history.
      if (
        !resetGeneration &&
        (await this.separateUnsyncedProviders(
          listRes.items,
          exportedLocal,
          unavailableScopes,
          draftState,
          masterKey,
        ))
      ) {
        rawLocal = await this.options.adapter.readLocalInput()
        exportedLocal = exportPortableWorkspace(rawLocal, this.providerOptions)
        unavailableScopes = new Set(exportedLocal.unavailableScopes ?? [])
        for (const [key, entry] of Object.entries(draftState.items)) {
          const { domain, itemId } = entry.record
          const providerId =
            domain === 'optional' && itemId.startsWith(MODEL_PROVIDER_PREFIX)
              ? itemId.slice(MODEL_PROVIDER_PREFIX.length)
              : domain === 'secrets' && itemId.startsWith(PROVIDER_KEY_PREFIX)
                ? itemId.slice(PROVIDER_KEY_PREFIX.length)
                : null
          if (
            providerId === null ||
            !isNeverSynced(entry) ||
            isScopeUnavailable('optional', MODEL_PROVIDER_PREFIX + providerId, unavailableScopes) ||
            Object.hasOwn(exportedLocal.optional, MODEL_PROVIDER_PREFIX + providerId)
          ) {
            continue
          }
          delete draftState.items[key]
          dirtyItemKeys.delete(key)
        }
        if (!isBootstrapSync) {
          for (const group of this.reconcileLocalSettings(
            exportedLocal.settings,
            now,
            draftState,
          )) {
            dirtyGroups.add(group)
          }
          for (const key of this.reconcileLocalCollections(
            exportedLocal,
            now,
            draftState,
            selfOwner,
          )) {
            dirtyItemKeys.add(key)
          }
        }
      }
      const unsyncedKeyOwners = this.unsyncedKeyOwners(rawLocal, draftState)
      const unexportedKeys = new Set(
        (exportedLocal.skippedSensitiveItems ?? []).map((item) =>
          itemKey(item.domain, item.itemId),
        ),
      )

      const applyBatch: SyncApplyBatch = { settings: {}, upserts: [], deletes: [] }
      const preDeleteEntries = new Map<string, PersistedItemState>()
      const newConflicts: SyncConflictCopy[] = []
      const pendingGateRemovals: Array<{
        domain: Exclude<ConfigSyncDomain, 'settings'>
        itemId: string
      }> = []
      let pulledCount = 0
      let skippedUnavailableRemote = false
      /** The local records of the settings this pull replaces, by setting. */
      const preApplyFields = new Map<string, SettingRecord | undefined>()

      // 建立 `wireItemId -> logicalItemId` 反查索引，确保超 128 字符 `_h1_` 哈希键在收到无密文 410 删除墓碑时也能精确还原业务 ID
      const wireToLogical = new Map<string, string>()
      for (const entry of Object.values(draftState.items)) {
        const recDomain = entry.record.domain
        const recLogical = entry.record.itemId
        wireToLogical.set(itemKey(recDomain, encodeSyncItemId(recLogical)), recLogical)
        if (entry.remoteItemId) {
          wireToLogical.set(itemKey(recDomain, entry.remoteItemId), recLogical)
        }
      }
      for (const domain of CONFIG_SYNC_COLLECTION_DOMAINS) {
        const localMap = exportedLocal[domain] as Record<string, unknown>
        for (const localLogical of Object.keys(localMap)) {
          const mapKey = itemKey(domain, encodeSyncItemId(localLogical))
          if (!wireToLogical.has(mapKey)) {
            wireToLogical.set(mapKey, localLogical)
          }
        }
      }

      const left = projectsLeft(listRes.items, (meta) =>
        wireToLogical.get(itemKey(meta.domain, meta.itemId)),
      )
      for (const meta of listRes.items) {
        if (this.disposed) {
          this.runState = 'idle'
          return this.disabledSyncResult()
        }
        const knownLogical =
          wireToLogical.get(itemKey(meta.domain, meta.itemId)) ?? decodeSyncItemId(meta.itemId)
        const precheckItemId = knownLogical ?? meta.itemId
        if (!this.isItemEnabled(meta.domain, precheckItemId)) continue

        if (meta.domain === 'settings') {
          if (meta.deleted) continue
          const fetched = await this.options.backend.get('settings', meta.itemId)
          if (!fetched || fetched.deleted) continue
          const payload = decryptSyncJson<SyncedSettingsGroupPayload>({
            masterKey,
            accountId: this.options.accountId,
            domain: 'settings',
            schemaVersion: fetched.schemaVersion,
            itemId: meta.itemId,
            ciphertext: fetched.ciphertext,
          })
          const splitFields = splitRecords(payload.fields)
          // Uploaded again even when nothing else changed, since released versions refuse it.
          const wasUnsplit = splitFields !== payload.fields
          payload.fields = splitFields
          const payloadGroupId =
            typeof payload.groupId === 'string' && payload.groupId.length > 0
              ? payload.groupId
              : null
          if (
            payloadGroupId !== null &&
            payloadGroupId !== meta.itemId &&
            encodeSyncItemId(payloadGroupId) !== meta.itemId
          ) {
            continue
          }
          const groupId = payloadGroupId ?? knownLogical ?? meta.itemId
          const localGroup = draftState.settingsGroups[groupId] ?? {
            etag: null,
            revision: 0,
            fields: {},
          }
          const base = cloudFieldsOf(localGroup)
          const held = this.heldEntries(draftState)
          const localFields = joiningFields(
            exportedLocal.settings,
            this.withUnsyncedSettingsKept(
              localGroup,
              localGroup.fields,
              payload.fields,
              draftState.lamport,
            ),
            payload.fields,
          )
          const mergeRes = mergeSettings({
            local: localFields,
            remote: payload.fields,
            base,
            history: localGroup.history,
            held,
            lamport: draftState.lamport,
            now,
            deviceId: this.options.deviceId,
          })
          draftState.lamport = mergeRes.lamport
          const nextGroup: PersistedSettingsGroupState = {
            etag: fetched.etag,
            revision: fetched.revision,
            remoteItemId: meta.itemId,
            base: { etag: fetched.etag, fields: payload.fields },
            history: extendHistory(localGroup.history, base, payload.fields),
            fields: mergeRes.merged,
          }
          draftState.settingsGroups[groupId] = nextGroup
          newConflicts.push(
            ...this.trackSettingConflicts(draftState, groupId, mergeRes.conflicts, now),
          )
          const needsPush =
            wasUnsplit ||
            !sameValue(
              fieldsToUpload(nextGroup.fields, this.heldEntries(draftState), payload.fields),
              payload.fields,
            )
          if (needsPush) nextGroup.pendingUpload = true
          for (const key of new Set([
            ...mergeRes.changedKeys,
            ...Object.keys(mergeRes.merged).filter((name) => !localGroup.fields[name]),
          ])) {
            const rec = mergeRes.merged[key]
            // A setting this device never synced keeps its value when the cloud's was cleared.
            const unsyncedHere = !localGroup.fields[key] && isClearedSetting(key, rec?.value)
            if (!rec || rec.deleted || unsyncedHere) continue
            const current = exportedLocal.settings[key]
            if (sameValue(current, rec.value)) continue
            applyBatch.settings[key] = settingToApply(key, current, rec.value)
            preApplyFields.set(key, localGroup.fields[key])
          }
          // 若本地仍有较新字段胜过远端，保留该组为脏以便推送
          if (needsPush) {
            dirtyGroups.add(groupId)
          } else {
            dirtyGroups.delete(groupId)
          }
          pulledCount += 1
          continue
        }

        if (isScopeUnavailable(meta.domain, precheckItemId, unavailableScopes)) {
          skippedUnavailableRemote = true
          continue
        }

        const fetched = await this.options.backend.get(meta.domain, meta.itemId)

        if (fetched === null) continue

        if (fetched.deleted) {
          if (knownLogical === null) {
            // 超长哈希键在本机既无同步历史也无本地数据，删除墓碑直接视为空操作跳过
            pulledCount += 1
            continue
          }
          const logicalItemId = knownLogical
          const key = itemKey(meta.domain, logicalItemId)
          if (this.skipUnexportedLocal(key, draftState, unexportedKeys)) {
            pulledCount += 1
            continue
          }
          const existingState = this.localItemState(
            meta.domain,
            logicalItemId,
            draftState,
            exportedLocal,
            now,
          )
          const remoteDeleteRevision = fetched.revision || meta.revision
          const remoteTomb = createTombstoneRecord({
            domain: meta.domain,
            itemId: logicalItemId,
            lamport: Math.max(draftState.lamport + 1, (existingState?.record.lamport ?? 0) + 1),
            deletedAt: fetched.updatedAt || meta.updatedAt || now,
            deviceId: meta.deviceId ?? 'remote',
            baseChecksum: existingState?.record.baseChecksum ?? null,
          })
          if (
            existingState?.conflictHold ||
            this.hasUnresolvedConflict(meta.domain, logicalItemId, draftState)
          ) {
            // Hold conflicted items until explicit user resolution; refresh remote side metadata only.
            const unresolved = this.latestUnresolvedConflict(meta.domain, logicalItemId, draftState)
            if (unresolved) {
              unresolved.remoteValue = null
              unresolved.remoteChecksum = 'deleted'
              unresolved.remoteUpdatedAt = remoteTomb.updatedAt
              unresolved.remoteDeviceId = remoteTomb.deviceId
              delete unresolved.encryptedValues
            }
            draftState.items[key] = {
              etag: fetched.etag ?? meta.etag ?? null,
              revision: remoteDeleteRevision,
              remoteItemId: meta.itemId,
              conflictHold: true,
              record: existingState?.record ?? remoteTomb,
            }
            dirtyItemKeys.delete(key)
            pulledCount += 1
            continue
          }
          if (
            existingState &&
            !existingState.record.deleted &&
            isProjectLeft(meta.domain, logicalItemId, left)
          ) {
            // Another computer only lost sight of the project: send back what it took along.
            draftState.lamport = remoteTomb.lamport + 1
            draftState.items[key] = {
              ...existingState,
              etag: null,
              revision: remoteDeleteRevision,
              remoteItemId: meta.itemId,
              pendingUpload: true,
              record: { ...existingState.record, lamport: draftState.lamport, baseChecksum: null },
            }
            dirtyItemKeys.add(key)
            pulledCount += 1
            continue
          }
          const localLiveBot =
            meta.domain === 'optional' ? exportedLocal.optional[logicalItemId] : undefined
          const existingOwnedBySelf = Boolean(
            existingState &&
            !existingState.record.deleted &&
            isSelfOwnedSingleHostBot(existingState.record.value, selfOwner),
          )
          const existingOwnedByRemote = Boolean(
            existingState &&
            !existingState.record.deleted &&
            isRemoteOwnedSingleHostBot(existingState.record.value, selfOwner),
          )
          const protectLocalSingleHostBot =
            meta.domain === 'optional' &&
            localLiveBot !== undefined &&
            (existingOwnedBySelf ||
              (!existingOwnedByRemote && isSelfOwnedSingleHostBot(localLiveBot, selfOwner)))
          if (protectLocalSingleHostBot) {
            // Protect a Home Host's active single-host Bot from non-home DELETE tombstones and heal the vault.
            draftState.lamport = Math.max(draftState.lamport + 1, remoteTomb.lamport + 1)
            const preservedRecord =
              existingState && !existingState.record.deleted
                ? {
                    ...structuredClone(existingState.record),
                    lamport: draftState.lamport,
                    baseChecksum: null,
                  }
                : createActiveRecord({
                    domain: meta.domain,
                    itemId: logicalItemId,
                    value: localLiveBot,
                    lamport: draftState.lamport,
                    updatedAt: now,
                    deviceId: this.options.deviceId,
                    baseChecksum: null,
                  })
            draftState.items[key] = {
              etag: null,
              revision: remoteDeleteRevision,
              remoteItemId: meta.itemId,
              pendingUpload: true,
              record: preservedRecord,
            }
            dirtyItemKeys.add(key)
            pulledCount += 1
            continue
          }
          if (
            existingState &&
            existingState.record.deleted &&
            existingState.pendingDeleteApply &&
            remoteDeleteRevision > 0 &&
            existingState.revision >= remoteDeleteRevision
          ) {
            // Re-queue pending local delete retry without inflating the tombstone's Lamport clock.
            applyBatch.deletes.push({ domain: meta.domain, itemId: logicalItemId })
            dirtyItemKeys.delete(key)
            pulledCount += 1
            continue
          }
          if (
            existingState &&
            !existingState.pendingDeleteApply &&
            remoteDeleteRevision > 0 &&
            existingState.revision >= remoteDeleteRevision &&
            (existingState.record.deleted || existingState.pendingUpload)
          ) {
            // Already applied this remote tombstone revision (e.g. cursor held back by another
            // failed delete in an earlier round); skip so a later local recreation is not wiped.
            continue
          }
          const mergeRes = this.mergeRemoteDeletion(
            existingState?.record ?? null,
            remoteTomb,
            unsyncedKeyOwners.has(key),
            now,
          )
          const localLiveWon = mergeRes.winner === 'local' && !mergeRes.record.deleted
          if (mergeRes.winner === 'remote' && existingState && !existingState.record.deleted) {
            preDeleteEntries.set(key, structuredClone(existingState))
          }
          // Without a state the item is either gone or was never synced: nothing to delete here.
          const needsLocalDelete =
            mergeRes.winner === 'remote' &&
            existingState !== undefined &&
            (!existingState.record.deleted ||
              existingState.pendingDeleteApply !== undefined ||
              existingState.pendingApply !== undefined ||
              existingState.gated === true)
          draftState.items[key] = {
            // Without an ETag, as after a delete of our own, so the next sync does not send it again.
            etag: mergeRes.record.deleted ? null : (fetched.etag ?? meta.etag ?? null),
            revision: remoteDeleteRevision,
            remoteItemId: meta.itemId,
            ...(mergeRes.conflict ? { conflictHold: true } : {}),
            ...(localLiveWon ? { pendingUpload: true } : {}),
            ...(needsLocalDelete
              ? {
                  pendingDeleteApply: 'failed' as const,
                  pendingLocalChecksum: exportedChecksum(exportedLocal, meta.domain, logicalItemId),
                }
              : {}),
            record: mergeRes.record,
          }
          if (mergeRes.winner === 'remote') {
            if (needsLocalDelete) {
              applyBatch.deletes.push({ domain: meta.domain, itemId: logicalItemId })
            }
            pendingGateRemovals.push({ domain: meta.domain, itemId: logicalItemId })
            delete draftState.stagedExecutables[`${meta.domain}:${logicalItemId}`]
            dirtyItemKeys.delete(key)
          } else if (mergeRes.conflict) {
            draftState.conflicts.push(mergeRes.conflict)
            newConflicts.push(mergeRes.conflict)
            dirtyItemKeys.delete(key)
          } else if (localLiveWon) {
            dirtyItemKeys.add(key)
          } else {
            dirtyItemKeys.delete(key)
          }
          pulledCount += 1
          continue
        }

        const decrypted = decryptSyncJson<SyncedCollectionItemPayload>({
          masterKey,
          accountId: this.options.accountId,
          domain: meta.domain,
          schemaVersion: fetched.schemaVersion,
          itemId: meta.itemId,
          ciphertext: fetched.ciphertext,
        })

        // 校验并还原加密载荷内保存的完整原始业务 itemId（兼容超长哈希截断键与历史未编码键）
        const payloadItemId =
          typeof decrypted.itemId === 'string' && decrypted.itemId.length > 0
            ? decrypted.itemId
            : null
        if (
          payloadItemId !== null &&
          payloadItemId !== meta.itemId &&
          encodeSyncItemId(payloadItemId) !== meta.itemId
        ) {
          continue
        }
        const logicalItemId = payloadItemId ?? knownLogical ?? meta.itemId
        wireToLogical.set(itemKey(meta.domain, meta.itemId), logicalItemId)
        if (meta.domain === 'memory') memories.received(logicalItemId, decrypted.replaces)

        if (isScopeUnavailable(meta.domain, logicalItemId, unavailableScopes)) {
          skippedUnavailableRemote = true
          continue
        }

        const key = itemKey(meta.domain, logicalItemId)
        if (this.skipUnexportedLocal(key, draftState, unexportedKeys)) {
          pulledCount += 1
          continue
        }
        const existingState = this.localItemState(
          meta.domain,
          logicalItemId,
          draftState,
          exportedLocal,
          now,
        )

        // 远端资产反序列化安全校验与跨机降级
        const sanitizedRemoteValue = this.sanitizeIncomingItem(
          meta.domain,
          decrypted.value,
          decrypted.deviceId,
        )
        if (sanitizedRemoteValue === null) continue
        if (!this.isItemEnabled(meta.domain, logicalItemId, sanitizedRemoteValue)) continue

        const remoteRecord = createActiveRecord({
          domain: meta.domain,
          itemId: logicalItemId,
          value: sanitizedRemoteValue,
          lamport: decrypted.lamport,
          updatedAt: decrypted.updatedAt,
          deviceId: decrypted.deviceId,
          baseChecksum: decrypted.baseChecksum,
        })
        draftState.lamport = Math.max(draftState.lamport, remoteRecord.lamport)

        if (
          existingState?.conflictHold ||
          this.hasUnresolvedConflict(meta.domain, logicalItemId, draftState)
        ) {
          // Keep existing unresolved conflict intact while tracking latest remote revision and ETag.
          const unresolved = this.latestUnresolvedConflict(meta.domain, logicalItemId, draftState)
          if (unresolved) {
            unresolved.remoteValue = structuredClone(sanitizedRemoteValue)
            unresolved.remoteChecksum = remoteRecord.checksum ?? ''
            unresolved.remoteUpdatedAt = remoteRecord.updatedAt
            unresolved.remoteDeviceId = remoteRecord.deviceId
            delete unresolved.encryptedValues
          } else if (existingState) {
            // Held for a version under another project name: this one is a conflict of its own.
            const { conflict } = mergeCollectionItem(existingState.record, remoteRecord, { now })
            if (conflict) draftState.conflicts.push(conflict)
          }
          draftState.items[key] = {
            etag: fetched.etag,
            revision: fetched.revision,
            remoteItemId: meta.itemId,
            conflictHold: true,
            record: existingState?.record ?? remoteRecord,
          }
          dirtyItemKeys.delete(key)
          pulledCount += 1
          continue
        }

        // A deletion the cloud already has says nothing about an item created again after it.
        const mergeRes = mergeCollectionItem(
          existingState && !isSettledDeletion(existingState) ? existingState.record : null,
          remoteRecord,
          { now },
        )
        if (mergeRes.conflict) {
          draftState.conflicts.push(mergeRes.conflict)
          newConflicts.push(mergeRes.conflict)
          // For local-delete vs remote-modify conflicts, keep the local tombstone in state.items under
          // conflictHold rather than storing an unapplied active record that could trigger a silent DELETE.
          const heldRecord = existingState?.record.deleted
            ? {
                ...structuredClone(existingState.record),
                lamport: mergeRes.record.lamport,
              }
            : mergeRes.record
          draftState.items[key] = {
            etag: fetched.etag,
            revision: fetched.revision,
            remoteItemId: meta.itemId,
            conflictHold: true,
            record: heldRecord,
          }
          // 冲突期间暂停推送该条目，等待用户决策避免静默覆盖
          dirtyItemKeys.delete(key)
          pulledCount += 1
          continue
        }

        if (mergeRes.winner === 'remote') {
          const contentChanged =
            !existingState ||
            existingState.gated === true ||
            existingState.pendingApply !== undefined ||
            existingState.record.deleted ||
            existingState.record.checksum !== mergeRes.record.checksum

          const gateAllowed = await this.evaluateIncomingExecutableGate({
            domain: meta.domain,
            itemId: logicalItemId,
            value: sanitizedRemoteValue,
            sourceDeviceId: decrypted.deviceId,
            record: mergeRes.record,
            state: draftState,
          })
          if (!gateAllowed) {
            // Unapproved executable: keep staged and mark gated so local state never uploads a delete.
            draftState.items[key] = {
              etag: fetched.etag,
              revision: fetched.revision,
              remoteItemId: meta.itemId,
              gated: true,
              record: existingState?.record ?? mergeRes.record,
            }
            dirtyItemKeys.delete(key)
            pulledCount += 1
            continue
          }

          draftState.items[key] = {
            etag: fetched.etag,
            revision: fetched.revision,
            remoteItemId: meta.itemId,
            gated: false,
            ...(contentChanged
              ? {
                  pendingApply: 'failed' as const,
                  pendingLocalChecksum: exportedChecksum(exportedLocal, meta.domain, logicalItemId),
                }
              : {}),
            record: mergeRes.record,
          }
          if (contentChanged) {
            applyBatch.upserts.push({
              domain: meta.domain,
              itemId: logicalItemId,
              value: structuredClone(sanitizedRemoteValue),
            })
          }
          dirtyItemKeys.delete(key)
        } else {
          const needsPush = mergeRes.record.checksum !== remoteRecord.checksum
          draftState.items[key] = {
            etag: fetched.etag,
            revision: fetched.revision,
            remoteItemId: meta.itemId,
            ...(existingState?.pendingApply && !needsPush
              ? {
                  pendingApply: existingState.pendingApply,
                  ...(existingState.pendingLocalChecksum !== undefined
                    ? { pendingLocalChecksum: existingState.pendingLocalChecksum }
                    : {}),
                  ...(existingState.pendingApplyReason
                    ? { pendingApplyReason: existingState.pendingApplyReason }
                    : {}),
                }
              : {}),
            ...(existingState?.pendingDeleteApply && mergeRes.record.deleted
              ? {
                  pendingDeleteApply: existingState.pendingDeleteApply,
                  ...(existingState.pendingLocalChecksum !== undefined
                    ? { pendingLocalChecksum: existingState.pendingLocalChecksum }
                    : {}),
                  ...(existingState.pendingDeleteApplyReason
                    ? { pendingDeleteApplyReason: existingState.pendingDeleteApplyReason }
                    : {}),
                }
              : {}),
            ...(needsPush ? { pendingUpload: true } : {}),
            record: mergeRes.record,
          }
          if (needsPush) {
            dirtyItemKeys.add(key)
          } else {
            dirtyItemKeys.delete(key)
          }
        }
        pulledCount += 1
      }

      // Compute the target cursor, but do not advance cursor or commit pulled items until backup
      // and local application succeed.
      const nextCursor = !skippedUnavailableRemote
        ? Math.max(draftState.cursor, listRes.nextCursor)
        : draftState.cursor

      // 4. Snapshot before applying pulled remote changes and retry any previously deferred/failed items.
      let backupCreated: SyncBackupSnapshot | null = null
      let hasFailedDeleteApply = false
      const pendingRetryUpserts: SyncApplyBatch['upserts'] = []
      const pendingRetryDeletes: SyncApplyBatch['deletes'] = []
      const batchUpsertKeys = new Set(applyBatch.upserts.map((u) => itemKey(u.domain, u.itemId)))
      const batchDeleteKeys = new Set(applyBatch.deletes.map((d) => itemKey(d.domain, d.itemId)))
      for (const [key, entry] of Object.entries(draftState.items)) {
        if (entry.pendingDeleteApply) {
          if (!entry.record.deleted || entry.gated) {
            delete entry.pendingDeleteApply
            delete entry.pendingDeleteApplyReason
          } else if (entry.record.domain === 'settings') {
            delete entry.pendingDeleteApply
            delete entry.pendingDeleteApplyReason
          } else {
            const domain = entry.record.domain
            let shouldRetryDelete = true
            if (
              entry.pendingDeleteApply === 'deferred' &&
              entry.pendingDeleteApplyReason === 'unmapped_bot'
            ) {
              let retryUnmappedBotMemory = false
              if (domain === 'memory' && entry.record.itemId.startsWith('bot:')) {
                const secondColon = entry.record.itemId.indexOf(':', 4)
                if (secondColon > 4) {
                  const botPersonaId = `bot-persona:${entry.record.itemId.slice(4, secondColon)}`
                  retryUnmappedBotMemory =
                    batchUpsertKeys.has(itemKey('optional', botPersonaId)) ||
                    Object.hasOwn(exportedLocal.optional, botPersonaId)
                }
              }
              shouldRetryDelete = retryUnmappedBotMemory
            }
            if (
              shouldRetryDelete &&
              !batchUpsertKeys.has(key) &&
              !batchDeleteKeys.has(key) &&
              this.isItemEnabled(domain, entry.record.itemId) &&
              !isScopeUnavailable(domain, entry.record.itemId, unavailableScopes) &&
              !entry.conflictHold &&
              !this.hasUnresolvedConflict(domain, entry.record.itemId, draftState)
            ) {
              pendingRetryDeletes.push({
                domain,
                itemId: entry.record.itemId,
              })
            }
          }
        }
        if (!entry.pendingApply) continue
        if (entry.record.deleted || entry.gated || entry.record.value === null) {
          delete entry.pendingApply
          delete entry.pendingApplyReason
          continue
        }
        if (
          entry.pendingApply === 'deferred' &&
          (entry.pendingApplyReason === 'single_host_remote_owner' ||
            entry.pendingApplyReason === 'relocated_to_other_host' ||
            entry.pendingApplyReason === 'backup_only' ||
            entry.pendingApplyReason === 'unmapped_bot')
        ) {
          let retryUnmappedBotMemory = false
          if (
            entry.pendingApplyReason === 'unmapped_bot' &&
            entry.record.domain === 'memory' &&
            entry.record.itemId.startsWith('bot:')
          ) {
            const secondColon = entry.record.itemId.indexOf(':', 4)
            if (secondColon > 4) {
              const botPersonaId = `bot-persona:${entry.record.itemId.slice(4, secondColon)}`
              retryUnmappedBotMemory =
                batchUpsertKeys.has(itemKey('optional', botPersonaId)) ||
                Object.hasOwn(exportedLocal.optional, botPersonaId)
            }
          }
          if (!retryUnmappedBotMemory) continue
        }
        const domain = entry.record.domain
        if (domain === 'settings') {
          delete entry.pendingApply
          continue
        }
        if (batchUpsertKeys.has(key) || batchDeleteKeys.has(key)) continue
        if (!this.isItemEnabled(domain, entry.record.itemId, entry.record.value)) continue
        if (isScopeUnavailable(domain, entry.record.itemId, unavailableScopes)) continue
        if (this.hasUnresolvedConflict(domain, entry.record.itemId, draftState)) continue
        pendingRetryUpserts.push({
          domain,
          itemId: entry.record.itemId,
          value: structuredClone(entry.record.value),
        })
      }

      const batches = [applyBatch, { upserts: pendingRetryUpserts, deletes: pendingRetryDeletes }]
      memories.settleDeletes(batches, draftState, exportedLocal.memory, newConflicts, now)

      const pulledChangeCount =
        Object.keys(applyBatch.settings).length +
        applyBatch.upserts.length +
        applyBatch.deletes.length

      if (pulledChangeCount > 0) {
        for (const retryUpsert of pendingRetryUpserts) {
          applyBatch.upserts.push(retryUpsert)
        }
        for (const retryDelete of pendingRetryDeletes) {
          applyBatch.deletes.push(retryDelete)
        }
        backupCreated = await this.backUpItems(applyBatch, 'pre-sync-apply', now, exportedLocal)
        if (this.disposed) {
          this.runState = 'idle'
          return this.disabledSyncResult()
        }
        await this.leaveChangedLocals(applyBatch, exportedLocal, draftState, preApplyFields)
        newConflicts.push(...(await this.keepNewerMemories(applyBatch, draftState, memories)))
        const applyResult = await this.options.adapter.applyRemoteChanges(applyBatch)
        this.recordApplyOutcomes(applyBatch.upserts, applyResult, draftState)
        const deleteOutcomeSummary = this.recordDeleteOutcomes(
          applyBatch.deletes,
          applyResult,
          draftState,
          preDeleteEntries,
          dirtyItemKeys,
        )
        hasFailedDeleteApply = deleteOutcomeSummary.failedKeys.size > 0
      } else if (pendingRetryUpserts.length > 0 || pendingRetryDeletes.length > 0) {
        if (this.disposed) {
          this.runState = 'idle'
          return this.disabledSyncResult()
        }
        const retryBatch: SyncApplyBatch = {
          settings: {},
          upserts: pendingRetryUpserts,
          deletes: pendingRetryDeletes,
        }
        backupCreated = await this.backUpItems(retryBatch, 'pre-sync-apply', now, exportedLocal)
        if (this.disposed) {
          this.runState = 'idle'
          return this.disabledSyncResult()
        }
        await this.leaveChangedLocals(retryBatch, exportedLocal, draftState, preApplyFields)
        newConflicts.push(...(await this.keepNewerMemories(retryBatch, draftState, memories)))
        const applyResult = await this.options.adapter.applyRemoteChanges(retryBatch)
        this.recordApplyOutcomes(retryBatch.upserts, applyResult, draftState)
        const deleteOutcomeSummary = this.recordDeleteOutcomes(
          pendingRetryDeletes,
          applyResult,
          draftState,
          preDeleteEntries,
          dirtyItemKeys,
        )
        hasFailedDeleteApply = deleteOutcomeSummary.failedKeys.size > 0
      }

      // Commit staged pull/apply metadata and advance cursor only when backup & apply succeeded
      // and no delete tombstone failed to apply locally.
      draftState.cursor =
        !skippedUnavailableRemote && !hasFailedDeleteApply ? nextCursor : draftState.cursor
      for (const removal of pendingGateRemovals) {
        await this.gate.remove(removal.domain, removal.itemId)
      }
      this.state = draftState
      if (this.cursorResetVersion === handledCursorResetVersion) {
        this.pendingCursorReset = false
      }
      reachedPushPhase = true

      if (this.disposed) {
        if (
          pulledChangeCount > 0 ||
          pendingRetryUpserts.length > 0 ||
          pendingRetryDeletes.length > 0
        ) {
          await this.saveState(masterKey)
        }
        this.runState = 'idle'
        return this.disabledSyncResult()
      }

      // 首次接入设备在拉取并应用云端基线后，再对本机独有（云端尚不存在）的设置与集合项建基线并待推送
      if (isBootstrapSync) {
        const postBootstrapRaw = await this.options.adapter.readLocalInput()
        const postBootstrapExported = exportPortableWorkspace(
          postBootstrapRaw,
          this.providerOptions,
        )
        for (const g of this.reconcileLocalSettings(postBootstrapExported.settings, now)) {
          dirtyGroups.add(g)
        }
        for (const k of this.reconcileLocalCollections(
          postBootstrapExported,
          now,
          this.state,
          this.localBotOwner(postBootstrapRaw.optional?.botOwner?.hostId),
        )) {
          dirtyItemKeys.add(k)
        }
      }

      // 5. 推送阶段（支持 412 乐观锁冲突自动拉取合并重试、409 代次冲突、403 Pro 门禁与 413/507 配额超限）
      let pushedCount = 0
      let deletedCount = 0
      const peerChanges: SyncPeerChangeEntry[] = []
      const pushErrors: string[] = []

      for (const groupId of dirtyGroups) {
        if (this.disposed) {
          await this.saveState(masterKey)
          this.runState = 'idle'
          return this.disabledSyncResult()
        }
        if (!this.enabledDomains.has('settings')) continue
        const pushRes = await this.pushSettingsGroup(groupId, masterKey, now)
        if (pushRes.status === 'pro_required') {
          this.runState = 'pro_required'
          await this.saveState(masterKey)
          return {
            status: 'pro_required',
            vaultGeneration: this.state.vaultGeneration,
            pulled: pulledCount,
            pushed: pushedCount,
            deleted: deletedCount,
            conflicts: newConflicts,
            pendingApprovals: this.gate.listPending(),
            backupCreated,
            error: 'pro_required',
          }
        }
        if (pushRes.status === 'generation_mismatch') {
          this.runState = 'generation_mismatch'
          await this.saveState(masterKey)
          return {
            status: 'generation_mismatch',
            vaultGeneration: this.state.vaultGeneration,
            serverGeneration: pushRes.serverGeneration,
            pulled: pulledCount,
            pushed: pushedCount,
            deleted: deletedCount,
            conflicts: newConflicts,
            pendingApprovals: this.gate.listPending(),
            backupCreated,
          }
        }
        if (pushRes.status === 'pushed') {
          newConflicts.push(...pushRes.conflicts)
          if (pushRes.backupCreated) backupCreated = pushRes.backupCreated
          if (pushRes.peerEntry) {
            pushedCount += 1
            peerChanges.push(pushRes.peerEntry)
          }
          if (Object.keys(pushRes.pendingApplyFields).length > 0) {
            // Persist confirmed push metadata and pending remote winners before writing to the
            // local adapter so a throw or crash leaves durable recovery state instead of an
            // unapplied advanced baseline.
            await this.saveState(masterKey)
            if (this.disposed) {
              this.runState = 'idle'
              return this.disabledSyncResult()
            }
            try {
              await this.applyPendingSettingsGroup(groupId, masterKey)
            } catch (error) {
              pushErrors.push(error instanceof Error ? error.message : String(error))
            }
          }
        } else if (pushRes.status === 'error') {
          pushErrors.push(pushRes.error)
        }
      }

      for (const key of dirtyItemKeys) {
        if (this.disposed) {
          await this.saveState(masterKey)
          this.runState = 'idle'
          return this.disabledSyncResult()
        }
        const entry = this.state.items[key]
        if (!entry) continue
        const domain = entry.record.domain
        if (entry.conflictHold || this.hasUnresolvedConflict(domain, entry.record.itemId)) {
          continue
        }
        if (
          domain === 'settings' ||
          !this.isItemEnabled(domain, entry.record.itemId, entry.record.value)
        ) {
          continue
        }

        if (entry.record.deleted) {
          const wireItemId = encodeSyncItemId(entry.record.itemId)
          const trackedRemoteId =
            entry.remoteItemId ?? (entry.etag ? entry.record.itemId : undefined)
          const useIfMatchForWire = entry.etag !== null && trackedRemoteId === wireItemId
          const delRes = await this.options.backend.delete({
            domain,
            itemId: wireItemId,
            vaultGeneration: this.state.vaultGeneration,
            ...(useIfMatchForWire && entry.etag ? { ifMatch: entry.etag } : {}),
          })
          if (!delRes.ok) {
            if (delRes.reason === 'pro_required') {
              this.runState = 'pro_required'
              await this.saveState(masterKey)
              return {
                status: 'pro_required',
                vaultGeneration: this.state.vaultGeneration,
                pulled: pulledCount,
                pushed: pushedCount,
                deleted: deletedCount,
                conflicts: newConflicts,
                pendingApprovals: this.gate.listPending(),
                backupCreated,
                error: 'pro_required',
              }
            }
            if (delRes.reason === 'vault_generation_mismatch') {
              this.runState = 'generation_mismatch'
              await this.saveState(masterKey)
              return {
                status: 'generation_mismatch',
                vaultGeneration: this.state.vaultGeneration,
                serverGeneration: delRes.serverGeneration,
                pulled: pulledCount,
                pushed: pushedCount,
                deleted: deletedCount,
                conflicts: newConflicts,
                pendingApprovals: this.gate.listPending(),
                backupCreated,
              }
            }
          }

          // 若历史插件后端曾以未编码旧键存盘，补删旧键避免幽灵条目残留（严格云端/中继拒收时安全忽略）
          let legacyDelRes: Awaited<ReturnType<SyncStorageBackend['delete']>> | null = null
          if (trackedRemoteId && trackedRemoteId !== wireItemId) {
            try {
              legacyDelRes = await this.options.backend.delete({
                domain,
                itemId: trackedRemoteId,
                vaultGeneration: this.state.vaultGeneration,
                ...(entry.etag ? { ifMatch: entry.etag } : {}),
              })
            } catch {
              legacyDelRes = null
            }
            if (legacyDelRes && !legacyDelRes.ok) {
              if (legacyDelRes.reason === 'pro_required') {
                this.runState = 'pro_required'
                await this.saveState(masterKey)
                return {
                  status: 'pro_required',
                  vaultGeneration: this.state.vaultGeneration,
                  pulled: pulledCount,
                  pushed: pushedCount,
                  deleted: deletedCount,
                  conflicts: newConflicts,
                  pendingApprovals: this.gate.listPending(),
                  backupCreated,
                  error: 'pro_required',
                }
              }
              if (legacyDelRes.reason === 'vault_generation_mismatch') {
                this.runState = 'generation_mismatch'
                await this.saveState(masterKey)
                return {
                  status: 'generation_mismatch',
                  vaultGeneration: this.state.vaultGeneration,
                  serverGeneration: legacyDelRes.serverGeneration,
                  pulled: pulledCount,
                  pushed: pushedCount,
                  deleted: deletedCount,
                  conflicts: newConflicts,
                  pendingApprovals: this.gate.listPending(),
                  backupCreated,
                }
              }
            }
          }

          const okRes = delRes.ok ? delRes : legacyDelRes?.ok ? legacyDelRes : null
          if (!okRes) {
            if (!delRes.ok && delRes.reason === 'not_found') {
              entry.etag = null
              entry.remoteItemId = undefined
              delete entry.pendingUpload
            }
            continue
          }
          entry.etag = null
          entry.remoteItemId = undefined
          delete entry.pendingUpload
          entry.revision = okRes.revision
          if (okRes.usedBytes !== undefined) this.state.usedBytes = okRes.usedBytes
          deletedCount += 1
          peerChanges.push({
            domain,
            itemId: delRes.ok ? wireItemId : trackedRemoteId!,
            revision: okRes.revision,
            deleted: true,
            updatedAt: okRes.updatedAt,
          })
          continue
        }

        const pushRes = await this.pushCollectionItem(key, masterKey, now)
        if (pushRes.status === 'pro_required') {
          this.runState = 'pro_required'
          await this.saveState(masterKey)
          return {
            status: 'pro_required',
            vaultGeneration: this.state.vaultGeneration,
            pulled: pulledCount,
            pushed: pushedCount,
            deleted: deletedCount,
            conflicts: newConflicts,
            pendingApprovals: this.gate.listPending(),
            backupCreated,
            error: 'pro_required',
          }
        }
        if (pushRes.status === 'generation_mismatch') {
          this.runState = 'generation_mismatch'
          await this.saveState(masterKey)
          return {
            status: 'generation_mismatch',
            vaultGeneration: this.state.vaultGeneration,
            serverGeneration: pushRes.serverGeneration,
            pulled: pulledCount,
            pushed: pushedCount,
            deleted: deletedCount,
            conflicts: newConflicts,
            pendingApprovals: this.gate.listPending(),
            backupCreated,
          }
        }
        if (pushRes.status === 'conflict') {
          newConflicts.push(pushRes.conflict)
        } else if (pushRes.status === 'pushed') {
          pushedCount += 1
          peerChanges.push(pushRes.peerEntry)
        } else if (pushRes.status === 'skipped' && pushRes.backupCreated) {
          backupCreated = pushRes.backupCreated
        } else if (pushRes.status === 'error') {
          pushErrors.push(pushRes.error)
        }
      }

      // 6. 同步推送成功后，通过可选的在线热推通道通知其他在线已配对主机
      if (!this.disposed && peerChanges.length > 0 && this.options.peerNotifier) {
        await this.options.peerNotifier.notify({
          accountId: this.options.accountId,
          sourceDeviceId: this.options.deviceId,
          vaultGeneration: this.state.vaultGeneration,
          changes: peerChanges,
          sentAt: this.now(),
        })
      }

      if (pushErrors.length > 0) {
        this.runState = 'error'
        this.lastError = pushErrors[0]!
        await this.saveState(masterKey)
        return {
          status: 'error',
          vaultGeneration: this.state.vaultGeneration,
          pulled: pulledCount,
          pushed: pushedCount,
          deleted: deletedCount,
          conflicts: newConflicts,
          pendingApprovals: this.gate.listPending(),
          backupCreated,
          error: this.lastError,
        }
      }

      this.state.lastSyncAt = this.now()
      this.runState = 'idle'
      await this.saveState(masterKey)

      return {
        status: 'ok',
        vaultGeneration: this.state.vaultGeneration,
        pulled: pulledCount,
        pushed: pushedCount,
        deleted: deletedCount,
        conflicts: newConflicts,
        pendingApprovals: this.gate.listPending(),
        backupCreated,
      }
    } catch (error) {
      if (reachedPushPhase) {
        await this.saveState(masterKey).catch(() => {})
      }
      if (error instanceof SyncBackendError && error.code === 'pro_required') {
        this.runState = 'pro_required'
        this.lastError = error.message
        return {
          status: 'pro_required',
          vaultGeneration: this.state.vaultGeneration,
          pulled: 0,
          pushed: 0,
          deleted: 0,
          conflicts: [],
          pendingApprovals: this.gate.listPending(),
          backupCreated: null,
          error: error.message,
        }
      }
      this.runState = 'error'
      this.lastError = error instanceof Error ? error.message : String(error)
      if (error instanceof SyncCryptoError && error.code === 'decrypt_failed') {
        this.lastErrorCode = 'key_mismatch'
      }
      return {
        status: 'error',
        vaultGeneration: this.state.vaultGeneration,
        pulled: 0,
        pushed: 0,
        deleted: 0,
        conflicts: [],
        pendingApprovals: this.gate.listPending(),
        backupCreated: null,
        error: this.lastError,
        ...(this.lastErrorCode === 'key_mismatch' ||
        (error instanceof SyncBackendError && error.status === 401)
          ? { needsUser: true as const }
          : {}),
      }
    }
  }

  /**
   * Names what a sync would upload from here, without asking the cloud: null when nothing would,
   * and the same name for the same changes. What a sync wrote itself matches its records, and
   * what waits for the user to settle a conflict is not uploaded, so neither counts.
   */
  async pendingLocalChanges(): Promise<string | null> {
    return this.runSerialized(async () => {
      if (this.disposed) return null
      await this.ensureLoaded()
      if (this.state.lastSyncAt === null || this.pendingCursorReset) return 'everything'
      const raw = await this.options.adapter.readLocalInput()
      const exported = exportPortableWorkspace(raw, this.providerOptions)
      const state = structuredClone(this.state)
      const owner = this.localBotOwner(raw.optional?.botOwner?.hostId)
      const now = this.now()
      const changes = [
        ...[...this.reconcileLocalSettings(exported.settings, now, state)].flatMap((group) =>
          Object.entries(state.settingsGroups[group]!.fields).map(([key, { value }]) => [
            key,
            computeSyncChecksum(value),
          ]),
        ),
        ...[...this.reconcileLocalCollections(exported, now, state, owner)].map((key) => [
          key,
          state.items[key]!.record.checksum,
        ]),
        // An edit of something that still waits to be applied, which a sync turns into a conflict.
        ...state.conflicts
          .slice(this.state.conflicts.length)
          .map(({ itemId, localValue }) => [itemId, computeSyncChecksum(localValue)]),
        ...Object.values(state.settingsGroups).flatMap(({ fields, pendingApplyFields }) =>
          Object.keys(pendingApplyFields ?? {})
            .filter((key) => !sameValue(fields[key]?.value, exported.settings[key]))
            .map((key) => [key, computeSyncChecksum(exported.settings[key])]),
        ),
      ]
      return changes.length > 0 ? computeSyncChecksum(changes) : null
    })
  }

  private reconcileLocalSettings(
    localSettings: Record<string, unknown>,
    now: number,
    state: PersistedSyncState = this.state,
  ): Set<string> {
    const dirtyGroups = new Set<string>()
    if (!this.enabledDomains.has('settings')) return dirtyGroups
    for (const group of Object.values(state.settingsGroups)) {
      const cloudFields = cloudFieldsOf(group)
      if (cloudFields && group.etag !== null && group.base?.etag !== group.etag) {
        group.base = { etag: group.etag, fields: structuredClone(cloudFields) }
        delete group.history
      }
    }
    const held = this.heldEntries(state)
    const defaults = settingDefaults()
    const grouped: Record<string, Record<string, unknown>> = {}
    for (const [key, value] of Object.entries(localSettings)) {
      const groupId = settingsGroupOf(key)
      grouped[groupId] ??= {}
      grouped[groupId]![key] = value
    }

    for (const [groupId, fields] of Object.entries(grouped)) {
      const stateGroup = state.settingsGroups[groupId] ?? {
        etag: null,
        revision: 0,
        fields: {},
      }
      let changed = false
      for (const [fieldKey, val] of Object.entries(fields)) {
        if (stateGroup.pendingApplyFields?.[fieldKey]) continue
        const existing = stateGroup.fields[fieldKey]
        // Never set as far as sync knows, so nothing was cleared.
        if ((!existing || existing.deleted) && isClearedSetting(fieldKey, val)) continue
        const nextChecksum = computeSyncChecksum(val)
        const prevChecksum =
          existing && !existing.deleted ? computeSyncChecksum(existing.value) : null
        if (nextChecksum !== prevChecksum) {
          // A default that no edit was ever recorded for, such as a setting an upgrade added, is
          // not a user edit: lamport 0 lets any real edit win. A later default still replaces an
          // earlier one through updatedAt.
          const untouchedDefault =
            (!existing || existing.lamport === 0) && sameValue(val, defaults[fieldKey])
          if (!untouchedDefault) state.lamport += 1
          stateGroup.fields[fieldKey] = {
            value: structuredClone(val),
            lamport: untouchedDefault ? 0 : state.lamport,
            updatedAt: untouchedDefault && !existing ? 0 : now,
            deviceId: this.options.deviceId,
            ...(mergesSetting(fieldKey) ? { merges: true as const } : {}),
          }
          const waiting = held.get(fieldKey)
          const inCloud = stateGroup.base?.fields[fieldKey]
          if (
            waiting &&
            recordToUpload(stateGroup.fields[fieldKey], waiting, inCloud) === inCloud
          ) {
            state.settingsGroups[groupId] = stateGroup
          } else changed = true
        }
      }
      if (changed) {
        stateGroup.pendingUpload = true
        state.settingsGroups[groupId] = stateGroup
        dirtyGroups.add(groupId)
      } else if (
        (stateGroup.etag === null && Object.keys(stateGroup.fields).length > 0) ||
        stateGroup.pendingUpload === true
      ) {
        stateGroup.pendingUpload = true
        state.settingsGroups[groupId] = stateGroup
        dirtyGroups.add(groupId)
      }
      if (held.size > 0) this.trackSettingConflicts(state, groupId, null, now)
    }
    return dirtyGroups
  }

  /** The settings, or entries of them, that wait for the user to choose a side. */
  private heldEntries(state: PersistedSyncState, exceptId?: string): HeldEntries {
    return entriesByKey(
      state.conflicts
        .filter(({ domain, resolved, id }) => domain === 'settings' && !resolved && id !== exceptId)
        .map(({ itemId, entry }) => ({ key: itemId, entry: entry ?? [] })),
    )
  }

  /** The open conflicts of a group of settings. */
  private openSettingConflicts(state: PersistedSyncState, groupId: string): SettingConflict[] {
    return [...this.heldEntries(state)].flatMap(([key, entries]) =>
      settingsGroupOf(key) === groupId ? entries.map((entry) => ({ key, entry })) : [],
    )
  }

  /**
   * Brings the group's open conflicts up to date with both sides and settles those where they agree
   * by now. After a merge, `found` are all that conflict: others are settled and new ones opened.
   * Returns the new ones.
   */
  private trackSettingConflicts(
    state: PersistedSyncState,
    groupId: string,
    found: readonly SettingConflict[] | null,
    now: number,
  ): SyncConflictCopy[] {
    const group = state.settingsGroups[groupId]
    if (!group) return []
    const nameOf = (key: string, entry: EntryPath) => JSON.stringify([key, ...entry])
    const foundNames = found && new Set(found.map(({ key, entry }) => nameOf(key, entry)))
    const open = new Set<string>()
    for (const conflict of state.conflicts) {
      if (conflict.domain !== 'settings' || conflict.resolved) continue
      if (settingsGroupOf(conflict.itemId) !== groupId) continue
      const local = group.fields[conflict.itemId]
      const remote = group.base?.fields[conflict.itemId]
      if (local) this.setConflictSide(conflict, 'local', local)
      if (remote) this.setConflictSide(conflict, 'remote', remote)
      const name = nameOf(conflict.itemId, conflict.entry ?? [])
      const merged = foundNames !== null && !foundNames.has(name)
      if (merged || conflict.localChecksum === conflict.remoteChecksum) conflict.resolved = true
      else open.add(name)
    }
    const opened = (found ?? [])
      .filter(({ key, entry }) => !open.has(nameOf(key, entry)))
      .map(({ key, entry }): SyncConflictCopy => {
        const conflict: SyncConflictCopy = {
          id: `conflict_${randomUUID()}`,
          domain: 'settings',
          itemId: key,
          ...(entry.length > 0 ? { entry: [...entry] } : {}),
          detectedAt: now,
          localUpdatedAt: now,
          remoteUpdatedAt: now,
          localDeviceId: null,
          remoteDeviceId: null,
          localValue: null,
          remoteValue: null,
          localChecksum: '',
          remoteChecksum: '',
          resolved: false,
        }
        this.setConflictSide(conflict, 'local', group.fields[key]!)
        this.setConflictSide(conflict, 'remote', group.base!.fields[key]!)
        return conflict
      })
    state.conflicts.push(...opened)
    return opened
  }

  private setConflictSide(
    conflict: SyncConflictCopy,
    side: 'local' | 'remote',
    record: SettingRecord,
  ): void {
    const value = entryAt(record.value, conflict.entry ?? []) ?? null
    conflict[`${side}Value`] = structuredClone(value)
    conflict[`${side}Checksum`] = computeSyncChecksum(value)
    conflict[`${side}UpdatedAt`] = record.updatedAt
    conflict[`${side}DeviceId`] = record.deviceId
  }

  /**
   * The local fields for a merge, in which a value of a group that never synced outranks the mark
   * of a cleared setting: a deletion never takes along what the cloud did not have.
   */
  private withUnsyncedSettingsKept(
    group: PersistedSettingsGroupState,
    local: SettingFields,
    remote: SettingFields,
    lamport: number,
  ): SettingFields {
    if (group.etag !== null || group.revision > 0) return local
    const kept: SettingFields = { ...local }
    for (const [key, remoteRec] of Object.entries(remote)) {
      const localRec = local[key]
      if (!isClearedSetting(key, remoteRec.value)) continue
      if (!localRec || localRec.deleted || isClearedSetting(key, localRec.value)) continue
      kept[key] = { ...localRec, lamport: Math.max(lamport, remoteRec.lamport) + 1 }
    }
    return kept
  }

  private reconcileLocalCollections(
    exported: ExportedSyncItems,
    now: number,
    state: PersistedSyncState = this.state,
    selfOwner: LocalBotOwnerScope = this.localBotOwner(),
  ): Set<string> {
    const dirtyKeys = new Set<string>()
    const unavailableScopes = new Set<SyncUnavailableScope>(exported.unavailableScopes ?? [])
    const failedThemeIds = new Set<string>(exported.failedThemeIds ?? [])
    const skippedSensitiveKeys = new Set<string>(
      (exported.skippedSensitiveItems ?? []).map((entry) => itemKey(entry.domain, entry.itemId)),
    )

    for (const domain of CONFIG_SYNC_COLLECTION_DOMAINS) {
      if (!this.enabledDomains.has(domain)) continue
      const currentMap = exported[domain] as Record<string, unknown>
      const seenItemIds = new Set<string>()

      for (const [itemId, exportedValue] of Object.entries(currentMap)) {
        let value = exportedValue
        if (!this.isItemEnabled(domain, itemId, value)) continue
        if (isScopeUnavailable(domain, itemId, unavailableScopes)) continue
        seenItemIds.add(itemId)
        const key = itemKey(domain, itemId)
        const existing = state.items[key]
        if (existing?.conflictHold || this.hasUnresolvedConflict(domain, itemId, state)) {
          continue
        }
        let checksum = computeSyncChecksum(value)
        if (
          existing &&
          !existing.record.deleted &&
          existing.record.checksum !== checksum &&
          existing.record.deviceId !== this.options.deviceId
        ) {
          // Another computer's earlier version sent it without these: sending them back would only
          // have it answer again.
          const reduced = withoutLaterFields(value)
          if (computeSyncChecksum(reduced) === existing.record.checksum) {
            value = reduced
            checksum = existing.record.checksum
          }
        }

        if (!existing) {
          state.lamport += 1
          state.items[key] = {
            etag: null,
            revision: 0,
            pendingUpload: true,
            record: createActiveRecord({
              domain,
              itemId,
              value,
              lamport: state.lamport,
              updatedAt: now,
              deviceId: this.options.deviceId,
              baseChecksum: null,
            }),
          }
          dirtyKeys.add(key)
          continue
        }

        if (existing.pendingDeleteApply) {
          // A remote delete tombstone has not been applied locally yet: never treat the
          // undeleted local copy as recreated or upload it to resurrect the deleted item.
          // Content the deletion was not about is the user's own, which a retry must not delete.
          if (existing.pendingLocalChecksum !== checksum) {
            this.holdUnsyncedLocal(state, key, value, now)
          }
          continue
        }

        if (existing.pendingApply) {
          if (
            existing.pendingApply === 'failed' &&
            existing.pendingLocalChecksum !== undefined &&
            existing.pendingLocalChecksum !== checksum &&
            existing.record.checksum !== checksum
          ) {
            this.holdUnsyncedLocal(state, key, value, now)
            continue
          }
          if (!existing.record.deleted && existing.record.checksum === checksum) {
            delete existing.pendingApply
            delete existing.pendingApplyReason
            delete existing.encryptedValue
            if (domain === 'secrets' && existing.record.value === null) {
              existing.record.value = structuredClone(value)
            }
          }
          continue
        }

        if (existing.record.deleted || existing.record.checksum !== checksum) {
          state.lamport += 1
          existing.record = createActiveRecord({
            domain,
            itemId,
            value,
            lamport: state.lamport,
            updatedAt: now,
            deviceId: this.options.deviceId,
            baseChecksum: isSettledDeletion(existing) ? null : existing.record.baseChecksum,
          })
          delete existing.encryptedValue
          existing.pendingUpload = true
          dirtyKeys.add(key)
        } else {
          // Rehydrate redacted secret payloads in memory from the local store for push/merge use.
          if (domain === 'secrets' && existing.record.value === null) {
            existing.record.value = structuredClone(value)
          }
          const hasUnconfirmedLocal =
            !existing.gated &&
            !existing.pendingApply &&
            existing.record.baseChecksum !== existing.record.checksum &&
            !this.hasUnresolvedConflict(domain, itemId, state)
          if (existing.etag === null || existing.pendingUpload === true || hasUnconfirmedLocal) {
            existing.pendingUpload = true
            dirtyKeys.add(key)
          }
        }
      }

      // 检测此前同步过、如今在本地已被删除的条目 -> 写入 90 天 TTL 墓碑并待推送删除
      // 若子域开关已关闭或对应 agent-host 子域暂不可用，严禁误判为本机删除而反向删除云端数据。
      for (const [key, entry] of Object.entries(state.items)) {
        if (entry.record.domain !== domain) continue
        if (seenItemIds.has(entry.record.itemId)) continue
        if (skippedSensitiveKeys.has(itemKey(domain, entry.record.itemId))) continue
        if (domain === 'themes' && failedThemeIds.has(entry.record.itemId)) continue
        if (!this.isItemEnabled(domain, entry.record.itemId, entry.record.value)) continue
        if (isScopeUnavailable(domain, entry.record.itemId, unavailableScopes)) continue
        if (
          entry.gated ||
          entry.pendingApply ||
          entry.pendingDeleteApply ||
          entry.conflictHold ||
          state.stagedExecutables[`${domain}:${entry.record.itemId}`] ||
          this.hasUnresolvedConflict(domain, entry.record.itemId, state)
        ) {
          continue
        }
        if (
          domain === 'optional' &&
          !entry.record.deleted &&
          isRemoteOwnedSingleHostBot(entry.record.value, selfOwner)
        ) {
          // A non-Home Host must never emit a DELETE tombstone for another host's single-host Bot.
          entry.pendingApply = 'deferred'
          entry.pendingApplyReason = 'single_host_remote_owner'
          delete entry.pendingUpload
          continue
        }
        if (!entry.record.deleted) {
          if (mayStillExist(entry.record, exported, state.items)) continue
          state.lamport += 1
          entry.record = createTombstoneRecord({
            domain,
            itemId: entry.record.itemId,
            lamport: state.lamport,
            deletedAt: now,
            deviceId: this.options.deviceId,
            baseChecksum: entry.record.baseChecksum,
          })
          if (entry.etag !== null) entry.pendingUpload = true
          dirtyKeys.add(key)
        } else if (entry.etag !== null || entry.pendingUpload === true) {
          dirtyKeys.add(key)
        }
      }
    }

    return dirtyKeys
  }

  /** Turns a pending apply or delete into a conflict because the local item changed meanwhile. */
  private holdUnsyncedLocal(
    state: PersistedSyncState,
    key: string,
    value: unknown,
    now: number,
  ): void {
    const { etag, revision, remoteItemId, record: remote } = state.items[key]!
    state.lamport += 1
    const merged = mergeCollectionItem(
      createActiveRecord({
        domain: remote.domain,
        itemId: remote.itemId,
        value,
        lamport: state.lamport,
        updatedAt: now,
        deviceId: this.options.deviceId,
        baseChecksum: null,
      }),
      remote,
      { now },
    )
    state.items[key] = {
      etag,
      revision,
      ...(remoteItemId ? { remoteItemId } : {}),
      // An expired deletion no longer holds, so the local item is uploaded.
      ...(merged.conflict ? { conflictHold: true } : { pendingUpload: true }),
      record: merged.record,
    }
    if (merged.conflict) state.conflicts.push(merged.conflict)
  }

  /**
   * The state of an item this device has, tracked or not yet, such as before its first sync.
   * One that holds nothing of the user's counts as missing, so the cloud's is taken.
   */
  private localItemState(
    domain: Exclude<ConfigSyncDomain, 'settings'>,
    itemId: string,
    state: PersistedSyncState,
    exported: ExportedSyncItems,
    now: number,
  ): PersistedItemState | undefined {
    const items = exported[domain] as Record<string, unknown>
    const tracked = state.items[itemKey(domain, itemId)]
    if (domain === 'tasks-board' && isNeverSynced(tracked) && isPlainProject(items[itemId])) {
      return undefined
    }
    if (tracked) return tracked
    if (!Object.hasOwn(items, itemId) || PREFERENCE_ITEM_IDS.has(itemId)) return undefined
    return {
      etag: null,
      revision: 0,
      record: createActiveRecord({
        domain,
        itemId,
        value: items[itemId],
        lamport: 0,
        updatedAt: now,
        deviceId: this.options.deviceId,
        baseChecksum: null,
      }),
    }
  }

  /**
   * Whether the local item exists but cannot be exported, so nobody could compare it with the
   * cloud's: it stays as it is. Once it can be exported, its upload meets the cloud's version.
   */
  private skipUnexportedLocal(
    key: string,
    state: PersistedSyncState,
    unexportedKeys: ReadonlySet<string>,
  ): boolean {
    const entry = state.items[key]
    if (!unexportedKeys.has(key) || entry?.conflictHold) return false
    if (entry && !entry.record.deleted) entry.pendingUpload = true
    return true
  }

  /**
   * Keys of the items that hold a key of this device the cloud does not have: deleting the item
   * would lose it for good, since backups leave keys out.
   */
  private unsyncedKeyOwners(raw: LocalSyncInput, state: PersistedSyncState): Set<string> {
    const owners = new Set<string>()
    const check = (secretId: string, secret: PortableSecretItem, owner: string): void => {
      const synced = state.items[itemKey('secrets', secretId)]?.record
      const held = [secret, withoutLaterFields(secret)].map(computeSyncChecksum)
      if (!synced?.baseChecksum || !held.includes(synced.baseChecksum)) owners.add(owner)
    }
    // Read from the vault itself: exporting it throws on an unsafe entry, even with keys not synced.
    const vault = raw.secretsVault
    for (const [providerId, apiKey] of Object.entries(vault?.providerKeys ?? {})) {
      if (!providerId || !apiKey) continue
      check(
        PROVIDER_KEY_PREFIX + providerId,
        portableProviderKey(vault ?? {}, providerId, apiKey),
        itemKey('optional', MODEL_PROVIDER_PREFIX + providerId),
      )
    }
    for (const [serverId, values] of Object.entries(vault?.mcpValues ?? {})) {
      if (!serverId || Object.keys(values).length === 0) continue
      check(
        `mcp-values:${serverId}`,
        { kind: 'mcp_values', serverId, values: { ...values } },
        itemKey('mcp', `server:${serverId}`),
      )
    }
    return owners
  }

  /** Merges a remote deletion, which never wins silently over an item holding an unsynced key. */
  private mergeRemoteDeletion(
    local: CollectionItemRecord | null,
    tombstone: CollectionItemRecord,
    holdsUnsyncedKey: boolean,
    now: number,
  ): ReturnType<typeof mergeCollectionItem> {
    return holdsUnsyncedKey && local
      ? mergeCollectionItem(
          { ...local, baseChecksum: null },
          { ...tombstone, baseChecksum: null },
          { now },
        )
      : mergeCollectionItem(local, tombstone, { now })
  }

  /**
   * Moves every local provider that was never synced to a new id when the cloud has a different
   * one under its id. One that cannot be moved is left for the merge to report as a conflict.
   * Returns whether any was tried, after which the local state has to be read again.
   */
  private async separateUnsyncedProviders(
    remoteItems: readonly SyncRemoteItemMeta[],
    exported: ExportedSyncItems,
    unavailableScopes: ReadonlySet<SyncUnavailableScope>,
    state: PersistedSyncState,
    masterKey: Uint8Array,
  ): Promise<boolean> {
    if (!this.options.adapter.moveModelProvider) return false
    let tried = false
    for (const meta of remoteItems) {
      if (meta.domain !== 'optional' || meta.deleted) continue
      const itemId = decodeSyncItemId(meta.itemId)
      if (!itemId?.startsWith(MODEL_PROVIDER_PREFIX)) continue
      const local = exported.optional[itemId]
      const providerId = itemId.slice(MODEL_PROVIDER_PREFIX.length)
      if (
        !local ||
        !this.isItemEnabled('optional', itemId, local) ||
        isScopeUnavailable('optional', itemId, unavailableScopes) ||
        this.hasUnresolvedConflict('optional', itemId, state) ||
        this.hasUnresolvedConflict('secrets', PROVIDER_KEY_PREFIX + providerId, state) ||
        !isNeverSynced(state.items[itemKey('optional', itemId)]) ||
        !isNeverSynced(state.items[itemKey('secrets', PROVIDER_KEY_PREFIX + providerId)])
      ) {
        continue
      }
      const fetched = await this.options.backend.get('optional', meta.itemId)
      if (!fetched || fetched.deleted) continue
      const payload = decryptSyncJson<SyncedCollectionItemPayload>({
        masterKey,
        accountId: this.options.accountId,
        domain: 'optional',
        schemaVersion: fetched.schemaVersion,
        itemId: meta.itemId,
        ciphertext: fetched.ciphertext,
      })
      if (payload.itemId !== itemId) continue
      const remote = this.sanitizeIncomingItem('optional', payload.value, payload.deviceId)
      if (
        remote === null ||
        computeSyncChecksum(withoutLaterFields(remote)) ===
          computeSyncChecksum(withoutLaterFields(local))
      ) {
        continue
      }
      if (this.disposed) return tried
      tried = true
      const movedId = `${providerId.slice(0, 50)}-${randomUUID().slice(0, 8)}`
      try {
        await this.options.adapter.moveModelProvider(providerId, movedId)
      } catch (error) {
        this.options.log?.warn(
          `Could not keep model provider "${providerId}" under another id: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    return tried
  }

  private async evaluateIncomingExecutableGate(params: {
    domain: Exclude<ConfigSyncDomain, 'settings'>
    itemId: string
    value: unknown
    sourceDeviceId: string | null
    record: CollectionItemRecord
    state: Pick<PersistedSyncState, 'stagedExecutables'>
    pendingUpload?: boolean
  }): Promise<boolean> {
    if (!this.requireExecutableGate || params.sourceDeviceId === this.options.deviceId) {
      return true
    }
    const candidate = inspectExecutableCandidate(
      params.domain,
      params.itemId,
      params.value,
      params.sourceDeviceId,
    )
    if (!candidate) return true
    const evalRes = await this.gate.evaluate(candidate)
    if (evalRes.allowed) return true
    if (evalRes.approval.status === 'pending') {
      params.state.stagedExecutables[evalRes.approval.id] = {
        approvalId: evalRes.approval.id,
        domain: params.domain,
        itemId: params.itemId,
        value: structuredClone(params.value),
        record: structuredClone(params.record),
        ...(params.pendingUpload ? { pendingUpload: true } : {}),
      }
    }
    return false
  }

  private sanitizeIncomingItem(
    domain: Exclude<ConfigSyncDomain, 'settings'>,
    value: unknown,
    sourceDeviceId: string,
  ): unknown | null {
    if (!value || typeof value !== 'object') return null

    if (domain === 'themes') {
      const item = value as Partial<PortableThemeItem>
      if (item.kind === 'tweak' && typeof item.themeId === 'string' && item.tweak) {
        return sanitizeThemeTweakItem({
          themeId: item.themeId,
          tweak: item.tweak,
          ...(typeof item.cssText === 'string' ? { cssText: item.cssText } : {}),
          ...(Array.isArray(item.assets) ? { assets: item.assets } : {}),
        })
      }
      if (item.kind === 'custom' && item.id) {
        if (Array.isArray(item.packageFiles) && item.packageFiles.length > 0) {
          return sanitizeThemeItem({
            id: item.id,
            ...(item.theme ? { theme: item.theme } : {}),
            packageFiles: item.packageFiles,
            ...(item.marketplace ? { marketplace: item.marketplace } : {}),
          })
        }
        if (item.theme) {
          return sanitizeThemeItem({
            id: item.id,
            theme: item.theme,
            ...(item.marketplace ? { marketplace: item.marketplace } : {}),
          })
        }
      }
      if (item.kind === 'catalog' && item.id && item.catalogVersion) {
        return sanitizeThemeItem({ id: item.id, catalogVersion: item.catalogVersion })
      }
      return null
    }

    if (domain === 'optional') {
      const opt = value as { kind?: string }
      if (opt.kind === 'bot_persona') {
        const prepared = prepareBotPersonaForApply(opt as PortableBotPersonaItem, {
          sourceDeviceId,
        })
        assertNoSensitiveLeak(prepared, `incoming sync item ${domain}`, { domain })
        return prepared
      }
      if (opt.kind === 'routine') {
        return prepareRoutineForApply(
          opt as Omit<PortableRoutineItem, 'enabled'> & { enabled?: boolean },
          {
            sourceDeviceId,
            currentDeviceId: this.options.deviceId,
          },
        )
      }
      if (opt.kind === 'ssh_credential') {
        assertNoSensitiveLeak(value, `incoming sync item ${domain}`, { domain })
        return sanitizeSshCredential(value as import('@shared/ssh-vault').SshCredentialMeta)
      }
    }

    if (domain === 'hosts-network') {
      const item = value as { kind?: string }
      if (item.kind === 'ssh_credential') {
        assertNoSensitiveLeak(value, `incoming sync item ${domain}`, { domain })
        return sanitizeSshCredential(value as import('@shared/ssh-vault').SshCredentialMeta)
      }
      if (item.kind === 'own_relay') {
        assertNoSensitiveLeak(value, `incoming sync item ${domain}`, { domain })
        return sanitizeOwnRelay(value as import('@shared/settings').OwnRelayConfig)
      }
    }

    if (domain === 'secrets') {
      assertSafeSecretsVaultItem(value, `incoming sync item ${domain}`)
      return value
    }

    assertNoSensitiveLeak(value, `incoming sync item ${domain}`, { domain })
    return value
  }

  private async recoverPendingSettingsApplies(
    rawLocal: LocalSyncInput,
    exportedLocal: ExportedSyncItems,
    draftState: PersistedSyncState,
    masterKey: Uint8Array,
  ): Promise<{ rawLocal: LocalSyncInput; exportedLocal: ExportedSyncItems }> {
    if (!this.enabledDomains.has('settings')) {
      return { rawLocal, exportedLocal }
    }

    const replaySettings: Record<string, unknown> = {}
    const replayTargets: Array<{
      groupId: string
      fieldKey: string
      record: SettingRecord
    }> = []
    const resolvedWithoutReplay: Array<{
      groupId: string
      fieldKey: string
      record: SettingRecord
    }> = []
    const conflicting: Array<SettingConflict & { groupId: string }> = []

    for (const [groupId, group] of Object.entries(draftState.settingsGroups)) {
      const pending = group.pendingApplyFields
      if (!pending || Object.keys(pending).length === 0) continue
      for (const [fieldKey, pendingRec] of Object.entries(pending)) {
        if (pendingRec.deleted) {
          resolvedWithoutReplay.push({ groupId, fieldKey, record: pendingRec })
          continue
        }
        const appliedRec = group.fields[fieldKey]
        // Never set here is no edit: only clearing a value that was applied is one.
        const hasLocal =
          Object.hasOwn(exportedLocal.settings, fieldKey) &&
          (appliedRec !== undefined ||
            !isClearedSetting(fieldKey, exportedLocal.settings[fieldKey]))
        const localChecksum = hasLocal
          ? computeSyncChecksum(exportedLocal.settings[fieldKey])
          : null
        const pendingChecksum = computeSyncChecksum(pendingRec.value)
        const appliedChecksum =
          appliedRec && !appliedRec.deleted ? computeSyncChecksum(appliedRec.value) : null

        if (localChecksum === pendingChecksum) {
          // Local adapter already holds the pending remote winner (e.g. crash between apply and save).
          resolvedWithoutReplay.push({ groupId, fieldKey, record: pendingRec })
        } else if (localChecksum === appliedChecksum) {
          // Local adapter still holds the unedited applied baseline -> replay the remote winner
          // before reconciliation so it is never mistaken for a fresh local edit.
          replaySettings[fieldKey] = settingToApply(
            fieldKey,
            exportedLocal.settings[fieldKey],
            pendingRec.value,
          )
          replayTargets.push({ groupId, fieldKey, record: pendingRec })
        } else if (mergesSetting(fieldKey) && hasLocal && pendingRec.value !== '') {
          // Edited without having seen the waiting value: a text keeps both for the user to choose,
          // and entries are merged in, which the reconciliation that follows takes for the edit.
          const current = exportedLocal.settings[fieldKey]
          if (typeof current === 'string' && current !== '') {
            draftState.lamport = Math.max(draftState.lamport, pendingRec.lamport) + 1
            const record: SettingRecord = {
              value: current,
              lamport: draftState.lamport,
              updatedAt: this.now(),
              deviceId: this.options.deviceId,
              merges: true,
            }
            resolvedWithoutReplay.push({ groupId, fieldKey, record })
            conflicting.push({ groupId, key: fieldKey, entry: [] })
          } else {
            const merged = mergeSettingValue(
              fieldKey,
              appliedRec?.value,
              current,
              pendingRec.value,
              true,
              this.heldEntries(draftState).get(fieldKey),
            )
            conflicting.push(
              ...merged.conflicts.map((entry) => ({ groupId, key: fieldKey, entry })),
            )
            replaySettings[fieldKey] = settingToApply(fieldKey, current, merged.value)
            replayTargets.push({ groupId, fieldKey, record: pendingRec })
          }
        } else {
          // User genuinely edited the setting after the failed apply -> advance baseline and
          // lamport to the pending remote winner so reconciliation mints a newer user edit.
          resolvedWithoutReplay.push({ groupId, fieldKey, record: pendingRec })
        }
      }
    }

    if (replayTargets.length === 0 && resolvedWithoutReplay.length === 0) {
      return { rawLocal, exportedLocal }
    }

    if (replayTargets.length > 0) {
      if (this.disposed) return { rawLocal, exportedLocal }
      await this.backUpSettings(replaySettings, this.now())
      await this.options.adapter.applyRemoteChanges({
        settings: replaySettings,
        upserts: [],
        deletes: [],
      })
    }

    const commitResolved = (targetState: PersistedSyncState): void => {
      for (const item of [...resolvedWithoutReplay, ...replayTargets]) {
        const group = targetState.settingsGroups[item.groupId]
        if (!group) continue
        group.fields[item.fieldKey] = structuredClone(item.record)
        targetState.lamport = Math.max(targetState.lamport, item.record.lamport)
        if (group.pendingApplyFields) {
          delete group.pendingApplyFields[item.fieldKey]
          if (Object.keys(group.pendingApplyFields).length === 0) {
            delete group.pendingApplyFields
          }
        }
      }
    }

    // Commit recovered baselines to both draft and persisted state immediately so a later network
    // error during pull cannot re-replay an already-applied value over a subsequent user edit.
    commitResolved(draftState)
    commitResolved(this.state)
    for (const { groupId, ...conflict } of conflicting) {
      const open = this.openSettingConflicts(draftState, groupId)
      this.trackSettingConflicts(draftState, groupId, [...open, conflict], this.now())
    }
    if (conflicting.length > 0) this.state.conflicts = structuredClone(draftState.conflicts)
    await this.saveState(masterKey)

    if (replayTargets.length > 0 && !this.disposed) {
      const refreshedRaw = await this.options.adapter.readLocalInput()
      return {
        rawLocal: refreshedRaw,
        exportedLocal: exportPortableWorkspace(refreshedRaw, this.providerOptions),
      }
    }
    return { rawLocal, exportedLocal }
  }

  private async applyPendingSettingsGroup(groupId: string, masterKey: Uint8Array): Promise<void> {
    const group = this.state.settingsGroups[groupId]
    const pending = group?.pendingApplyFields
    if (!group || !pending) return

    const local = await this.exportLocalSettings()
    const settingsToApply: Record<string, unknown> = {}
    const applied: string[] = []
    for (const [fieldKey, rec] of Object.entries(pending)) {
      const known = group.fields[fieldKey]
      const current = local.settings[fieldKey]
      // Changed here while the sync ran: the next one merges the waiting value into it.
      const edited = known
        ? !known.deleted && current !== undefined && !sameValue(current, known.value)
        : current !== undefined && !isClearedSetting(fieldKey, current)
      if (edited && !sameValue(current, rec.value)) {
        continue
      }
      applied.push(fieldKey)
      if (!rec.deleted) settingsToApply[fieldKey] = settingToApply(fieldKey, current, rec.value)
    }

    if (Object.keys(settingsToApply).length > 0) {
      await this.options.adapter.applyRemoteChanges({
        settings: settingsToApply,
        upserts: [],
        deletes: [],
      })
    }

    for (const fieldKey of applied) {
      group.fields[fieldKey] = structuredClone(pending[fieldKey]!)
      delete pending[fieldKey]
    }
    if (Object.keys(pending).length === 0) delete group.pendingApplyFields
    await this.saveState(masterKey)
  }

  private async exportLocalSettings(): Promise<ExportedSyncItems> {
    return exportPortableWorkspace(await this.options.adapter.readLocalInput(), {
      ...this.providerOptions,
      enabledDomains: ['settings'],
    })
  }

  /** Keeps the local settings in a snapshot when taking `next` would lose any of their content. */
  private async backUpSettings(
    next: Record<string, unknown>,
    now: number,
  ): Promise<SyncBackupSnapshot | null> {
    const local = await this.exportLocalSettings()
    const lost = Object.keys(next).filter((key) =>
      losesContent(key, local.settings[key], next[key]),
    )
    if (lost.length === 0) return null
    return this.takeSnapshot('pre-sync-apply', ['settings'], lost.length, local, now)
  }

  /**
   * Keeps the local state in a snapshot when the batch replaces or deletes anything of it. What is
   * only added needs none, and keys are never kept in one.
   */
  private async backUpItems(
    batch: SyncApplyBatch,
    reason: string,
    now: number,
    exported?: ExportedSyncItems,
  ): Promise<SyncBackupSnapshot | null> {
    const items = [...batch.upserts, ...batch.deletes].filter(({ domain }) => domain !== 'secrets')
    const settings = Object.entries(batch.settings)
    if (items.length === 0 && settings.length === 0) return null
    const domains = new Set<ConfigSyncDomain>(items.map(({ domain }) => domain))
    if (settings.length > 0) domains.add('settings')
    const local =
      exported ??
      exportPortableWorkspace(await this.options.adapter.readLocalInput(), {
        ...this.providerOptions,
        enabledDomains: [...new Set([...this.enabledDomains, ...domains])].filter(
          (domain) => domain !== 'secrets',
        ),
      })
    const replaces =
      settings.some(([key, value]) => losesContent(key, local.settings[key], value)) ||
      items.some((item) => {
        const checksum = exportedChecksum(local, item.domain, item.itemId)
        if (checksum === null) return false
        return !('value' in item) || checksum !== computeSyncChecksum(item.value)
      })
    if (!replaces) return null
    return this.takeSnapshot(reason, [...domains], items.length + settings.length, local, now)
  }

  /** Takes a snapshot, unless the last one of the same kind already holds the same state. */
  private async takeSnapshot(
    reason: string,
    domains: ConfigSyncDomain[],
    itemCount: number,
    local: ExportedSyncItems,
    now: number,
  ): Promise<SyncBackupSnapshot> {
    const state = this.sanitizeBackupState(local)
    const automatic = this.automaticRun
    const last = (await this.backupStore.listBackups()).find(
      (snapshot) => (snapshot.automatic === true) === automatic,
    )
    // As when a change that cannot be applied here is tried again and again.
    if (last && domains.every((domain) => last.domains.includes(domain))) {
      const stored = await this.backupStore.readBackup(last.id)
      if (stored && sameValue(stored.state, state)) return last
    }
    return this.backupStore.createBackup({
      reason,
      domains,
      optionalDomains: { ...this.optionalDomains },
      itemCount,
      state,
      automatic,
      now,
    })
  }

  /**
   * Takes out of the batch what the user changed since `exported` was read. It stays waiting to be
   * applied, so that the next sync merges it with the change like any other.
   */
  private async leaveChangedLocals(
    batch: SyncApplyBatch,
    exported: ExportedSyncItems,
    state: PersistedSyncState,
    previousFields: ReadonlyMap<string, SettingRecord | undefined>,
  ): Promise<void> {
    const current = exportPortableWorkspace(
      await this.options.adapter.readLocalInput(),
      this.providerOptions,
    )
    for (const key of Object.keys(batch.settings)) {
      const before = exported.settings[key]
      if (sameValue(before, current.settings[key])) continue
      const group = state.settingsGroups[settingsGroupOf(key)]!
      ;(group.pendingApplyFields ??= {})[key] = group.fields[key]!
      const known = previousFields.get(key)
      if (known) group.fields[key] = known
      else if (before === undefined || isClearedSetting(key, before)) delete group.fields[key]
      else {
        group.fields[key] = {
          value: structuredClone(before),
          lamport: 0,
          updatedAt: 0,
          deviceId: this.options.deviceId,
        }
      }
      delete batch.settings[key]
    }
    const unchanged = (item: { domain: Exclude<ConfigSyncDomain, 'settings'>; itemId: string }) => {
      const checksum = exportedChecksum(current, item.domain, item.itemId)
      const before = exportedChecksum(exported, item.domain, item.itemId)
      if (checksum === null || checksum === before) return true
      const entry = state.items[itemKey(item.domain, item.itemId)]
      if (entry) entry.pendingLocalChecksum = before
      return false
    }
    batch.upserts = batch.upserts.filter(unchanged)
    batch.deletes = batch.deletes.filter(unchanged)
  }

  /** Takes out of `batch` the memories that must not replace the ones here; returns new conflicts. */
  private async keepNewerMemories(
    batch: SyncApplyBatch,
    state: PersistedSyncState,
    memories: MemoryVersions,
  ): Promise<SyncConflictCopy[]> {
    if (!batch.upserts.some(({ domain }) => domain === 'memory')) return []
    const raw = await this.options.adapter.readLocalInput()
    const { memory } = exportPortableWorkspace(raw, this.providerOptions)
    return memories.settle(batch, state, memory, this.options.deviceId, this.now())
  }

  /**
   * Whether the local item, if there is one, still is what the sync read. One changed since then
   * stays, and the next sync reports it as a conflict with what waits to be applied.
   */
  private async isLocalChecksum(
    domain: Exclude<ConfigSyncDomain, 'settings'>,
    itemId: string,
    expected: string | null,
  ): Promise<boolean> {
    const local = exportPortableWorkspace(await this.options.adapter.readLocalInput(), {
      ...this.providerOptions,
      enabledDomains: [domain],
    })
    const checksum = exportedChecksum(local, domain, itemId)
    return checksum === null || checksum === expected
  }

  private applyQuotaExceededResult(
    target: string,
    putRes: Extract<SyncPutResult, { ok: false; reason: 'quota_exceeded' }>,
  ): { status: 'error'; error: string } {
    if (
      typeof putRes.usedBytes === 'number' &&
      Number.isFinite(putRes.usedBytes) &&
      putRes.usedBytes >= 0
    ) {
      this.state.usedBytes = putRes.usedBytes
    }
    if (
      typeof putRes.quotaBytes === 'number' &&
      Number.isFinite(putRes.quotaBytes) &&
      putRes.quotaBytes >= 0
    ) {
      this.state.quotaBytes = putRes.quotaBytes
    }
    return {
      status: 'error',
      error: formatQuotaExceededError(target, putRes),
    }
  }

  private async pushSettingsGroup(
    groupId: string,
    masterKey: Uint8Array,
    now: number,
  ): Promise<
    | {
        status: 'pushed'
        /** Null when the cloud already held the merged result. */
        peerEntry: SyncPeerChangeEntry | null
        pendingApplyFields: SettingFields
        conflicts: SyncConflictCopy[]
        backupCreated: SyncBackupSnapshot | null
      }
    | { status: 'pro_required' }
    | { status: 'generation_mismatch'; serverGeneration: number }
    | { status: 'error'; error: string }
    | { status: 'skipped' }
  > {
    const group = this.state.settingsGroups[groupId]
    if (!group) return { status: 'skipped' }

    // Stage conflict-retry merges on a working copy so the persisted applied baseline is never
    // advanced before a confirmed PUT and local adapter application.
    const workingGroup: PersistedSettingsGroupState = {
      etag: group.etag,
      revision: group.revision,
      ...(group.remoteItemId ? { remoteItemId: group.remoteItemId } : {}),
      fields: structuredClone({ ...group.fields, ...group.pendingApplyFields }),
    }
    let workingLamport = this.state.lamport
    let base = cloudFieldsOf(group)
    let history = group.history
    let held: HeldEntries = this.heldEntries(this.state)
    let conflicts = this.openSettingConflicts(this.state, groupId)

    const commit = async (written: {
      etag: string
      revision: number
      fields: SettingFields
    }): Promise<{
      pendingApplyFields: SettingFields
      conflicts: SyncConflictCopy[]
      backupCreated: SyncBackupSnapshot | null
    }> => {
      const nextAppliedFields: SettingFields = structuredClone(group.fields)
      const pendingApplyFields: SettingFields = {}
      for (const [fieldKey, mergedRec] of Object.entries(workingGroup.fields)) {
        const appliedRec = group.fields[fieldKey]
        const alreadyMatchesApplied =
          mergedRec.deleted ||
          (appliedRec
            ? !appliedRec.deleted && sameValue(appliedRec.value, mergedRec.value)
            : isClearedSetting(fieldKey, mergedRec.value))
        const target = alreadyMatchesApplied ? nextAppliedFields : pendingApplyFields
        target[fieldKey] = structuredClone(mergedRec)
      }
      // Before anything is recorded: without a snapshot the next sync merges all of this again.
      const backupCreated = await this.backUpSettings(
        Object.fromEntries(
          Object.entries(pendingApplyFields).map(([key, record]) => [key, record.value]),
        ),
        now,
      )

      this.state.lamport = Math.max(this.state.lamport, workingLamport)
      group.etag = written.etag
      group.revision = written.revision
      group.remoteItemId = encodeSyncItemId(groupId)
      delete group.pendingUpload
      group.base = { etag: written.etag, fields: structuredClone(written.fields) }
      group.history = extendHistory(history, base, written.fields)
      group.fields = nextAppliedFields
      if (Object.keys(pendingApplyFields).length > 0) group.pendingApplyFields = pendingApplyFields
      else delete group.pendingApplyFields
      return {
        pendingApplyFields,
        conflicts: this.trackSettingConflicts(this.state, groupId, conflicts, now),
        backupCreated,
      }
    }

    for (let attempt = 0; attempt <= this.maxConflictRetries; attempt++) {
      const wireGroupId = encodeSyncItemId(groupId)
      const trackedRemoteId = workingGroup.remoteItemId ?? (workingGroup.etag ? groupId : undefined)
      const useIfMatch = workingGroup.etag !== null && trackedRemoteId === wireGroupId

      const payload: SyncedSettingsGroupPayload = {
        kind: 'settings_group',
        groupId,
        fields: fieldsToUpload(workingGroup.fields, held, base),
      }
      assertNoSensitiveLeak(payload, `settings/${groupId}`, { domain: 'settings' })
      const encrypted = encryptSyncJson({
        masterKey,
        accountId: this.options.accountId,
        domain: 'settings',
        schemaVersion: CONFIG_SYNC_SCHEMA_VERSION,
        itemId: wireGroupId,
        vaultGeneration: this.state.vaultGeneration,
        payload,
      })

      const putRes = await this.options.backend.put({
        domain: 'settings',
        itemId: wireGroupId,
        schemaVersion: CONFIG_SYNC_SCHEMA_VERSION,
        vaultGeneration: this.state.vaultGeneration,
        ciphertext: encrypted.ciphertext,
        ...(useIfMatch && workingGroup.etag
          ? { ifMatch: workingGroup.etag }
          : { ifNoneMatch: '*' }),
        deviceId: this.options.deviceId,
      })

      if (putRes.ok) {
        const committed = await commit({ ...putRes, fields: payload.fields })
        if (putRes.usedBytes !== undefined) this.state.usedBytes = putRes.usedBytes
        return {
          status: 'pushed',
          ...committed,
          peerEntry: {
            domain: 'settings',
            itemId: wireGroupId,
            revision: putRes.revision,
            deleted: false,
            etag: putRes.etag,
            schemaVersion: CONFIG_SYNC_SCHEMA_VERSION,
            ciphertext: encrypted.ciphertext,
            updatedAt: putRes.updatedAt,
          },
        }
      }

      if (putRes.reason === 'pro_required') {
        this.state.lamport = Math.max(this.state.lamport, workingLamport)
        return { status: 'pro_required' }
      }
      if (putRes.reason === 'vault_generation_mismatch') {
        this.state.lamport = Math.max(this.state.lamport, workingLamport)
        return { status: 'generation_mismatch', serverGeneration: putRes.serverGeneration }
      }
      if (putRes.reason === 'quota_exceeded') {
        this.state.lamport = Math.max(this.state.lamport, workingLamport)
        group.pendingUpload = true
        return this.applyQuotaExceededResult(`settings/${groupId}`, putRes)
      }
      if (putRes.reason === 'etag_mismatch') {
        const latest = await this.options.backend.get('settings', wireGroupId)
        if (!latest || latest.deleted) {
          workingGroup.etag = null
          workingGroup.remoteItemId = undefined
          continue
        }
        const remotePayload = decryptSyncJson<SyncedSettingsGroupPayload>({
          masterKey,
          accountId: this.options.accountId,
          domain: 'settings',
          schemaVersion: latest.schemaVersion,
          itemId: wireGroupId,
          ciphertext: latest.ciphertext,
        })
        const splitFields = splitRecords(remotePayload.fields)
        const wasUnsplit = splitFields !== remotePayload.fields
        remotePayload.fields = splitFields
        const payloadGroupId =
          typeof remotePayload.groupId === 'string' && remotePayload.groupId.length > 0
            ? remotePayload.groupId
            : null
        if (
          payloadGroupId !== null &&
          payloadGroupId !== groupId &&
          payloadGroupId !== wireGroupId &&
          encodeSyncItemId(payloadGroupId) !== wireGroupId
        ) {
          return { status: 'skipped' }
        }
        const merged = mergeSettings({
          local: this.withUnsyncedSettingsKept(
            group,
            workingGroup.fields,
            remotePayload.fields,
            workingLamport,
          ),
          remote: remotePayload.fields,
          base,
          history,
          held,
          lamport: workingLamport,
          now,
          deviceId: this.options.deviceId,
        })
        workingLamport = merged.lamport
        workingGroup.fields = merged.merged
        workingGroup.etag = latest.etag
        workingGroup.revision = latest.revision
        workingGroup.remoteItemId = wireGroupId
        history = extendHistory(history, base, remotePayload.fields)
        base = remotePayload.fields
        conflicts = merged.conflicts
        held = entriesByKey(conflicts)
        if (!wasUnsplit && sameValue(fieldsToUpload(workingGroup.fields, held, base), base)) {
          return {
            status: 'pushed',
            peerEntry: null,
            ...(await commit({ etag: latest.etag, revision: latest.revision, fields: base })),
          }
        }
        continue
      }
      const unexpectedPutRes: never = putRes
      throw new Error(`Unhandled sync put result: ${JSON.stringify(unexpectedPutRes)}`)
    }
    this.state.lamport = Math.max(this.state.lamport, workingLamport)
    group.pendingUpload = true
    return {
      status: 'error',
      error: `Settings group "${groupId}" push exhausted conflict retries`,
    }
  }

  private async pushCollectionItem(
    key: string,
    masterKey: Uint8Array,
    now: number,
  ): Promise<
    | { status: 'pushed'; peerEntry: SyncPeerChangeEntry }
    | { status: 'conflict'; conflict: SyncConflictCopy }
    | { status: 'pro_required' }
    | { status: 'generation_mismatch'; serverGeneration: number }
    | { status: 'error'; error: string }
    | { status: 'skipped'; backupCreated?: SyncBackupSnapshot | null }
  > {
    const initialEntry = this.state.items[key]
    if (!initialEntry || initialEntry.record.deleted || initialEntry.record.domain === 'settings') {
      return { status: 'skipped' }
    }
    if (initialEntry.record.domain === 'secrets' && initialEntry.record.value === null) {
      return { status: 'skipped' }
    }

    const { domain, itemId } = initialEntry.record
    const workingEntry = structuredClone(initialEntry)
    let workingLamport = this.state.lamport

    for (let attempt = 0; attempt <= this.maxConflictRetries; attempt++) {
      const wireItemId = encodeSyncItemId(itemId)
      const trackedRemoteId = workingEntry.remoteItemId ?? (workingEntry.etag ? itemId : undefined)
      const useIfMatch = workingEntry.etag !== null && trackedRemoteId === wireItemId
      const payload: SyncedCollectionItemPayload = {
        kind: 'collection_item',
        itemId,
        value: workingEntry.record.value,
        lamport: workingEntry.record.lamport,
        updatedAt: workingEntry.record.updatedAt,
        deviceId: this.options.deviceId,
        baseChecksum: workingEntry.record.baseChecksum,
        ...replacedVersions(workingEntry.record, this.state.memoryVersions),
      }
      if (domain === 'secrets') {
        assertSafeSecretsVaultItem(payload.value, `${domain}/${itemId}`)
      } else {
        assertNoSensitiveLeak(payload, `${domain}/${itemId}`, { domain })
      }
      const encrypted = encryptSyncJson({
        masterKey,
        accountId: this.options.accountId,
        domain,
        schemaVersion: CONFIG_SYNC_SCHEMA_VERSION,
        itemId: wireItemId,
        vaultGeneration: this.state.vaultGeneration,
        payload,
      })

      const putRes = await this.options.backend.put({
        domain,
        itemId: wireItemId,
        schemaVersion: CONFIG_SYNC_SCHEMA_VERSION,
        vaultGeneration: this.state.vaultGeneration,
        ciphertext: encrypted.ciphertext,
        ...(useIfMatch && workingEntry.etag
          ? { ifMatch: workingEntry.etag }
          : { ifNoneMatch: '*' }),
        deviceId: this.options.deviceId,
      })

      if (putRes.ok) {
        this.state.lamport = Math.max(this.state.lamport, workingLamport)
        workingEntry.etag = putRes.etag
        workingEntry.revision = putRes.revision
        workingEntry.remoteItemId = wireItemId
        workingEntry.record.baseChecksum = workingEntry.record.checksum
        delete workingEntry.pendingUpload
        this.state.items[key] = workingEntry
        if (putRes.usedBytes !== undefined) this.state.usedBytes = putRes.usedBytes
        return {
          status: 'pushed',
          peerEntry: {
            domain,
            itemId: wireItemId,
            revision: putRes.revision,
            deleted: false,
            etag: putRes.etag,
            schemaVersion: CONFIG_SYNC_SCHEMA_VERSION,
            ciphertext: encrypted.ciphertext,
            updatedAt: putRes.updatedAt,
          },
        }
      }

      if (putRes.reason === 'pro_required') {
        this.state.lamport = Math.max(this.state.lamport, workingLamport)
        return { status: 'pro_required' }
      }
      if (putRes.reason === 'vault_generation_mismatch') {
        this.state.lamport = Math.max(this.state.lamport, workingLamport)
        return { status: 'generation_mismatch', serverGeneration: putRes.serverGeneration }
      }
      if (putRes.reason === 'quota_exceeded') {
        this.state.lamport = Math.max(this.state.lamport, workingLamport)
        initialEntry.pendingUpload = true
        return this.applyQuotaExceededResult(`${domain}/${itemId}`, putRes)
      }
      if (putRes.reason === 'etag_mismatch') {
        // 412 optimistic lock conflict: route remote data through the same validation,
        // sanitization, executable gate, and pre-sync backup pipeline as pull.
        const latest = await this.options.backend.get(domain, wireItemId)
        if (latest?.deleted) {
          const handled = await this.meetRemoteDeletion(key, workingEntry, latest, now)
          if (handled) return handled
        }
        if (!latest || latest.deleted) {
          workingEntry.etag = null
          workingEntry.remoteItemId = undefined
          continue
        }
        if (
          domain === 'optional' &&
          itemId.startsWith(MODEL_PROVIDER_PREFIX) &&
          isNeverSynced(workingEntry) &&
          this.options.adapter.moveModelProvider
        ) {
          // Another provider just took this id. The next pull moves the local one aside.
          initialEntry.pendingUpload = true
          this.state.cursor = 0
          return { status: 'skipped' }
        }
        const remotePayload = decryptSyncJson<SyncedCollectionItemPayload>({
          masterKey,
          accountId: this.options.accountId,
          domain,
          schemaVersion: latest.schemaVersion,
          itemId: wireItemId,
          ciphertext: latest.ciphertext,
        })
        const payloadItemId =
          typeof remotePayload.itemId === 'string' && remotePayload.itemId.length > 0
            ? remotePayload.itemId
            : null
        if (payloadItemId !== null && payloadItemId !== itemId && payloadItemId !== wireItemId) {
          return { status: 'skipped' }
        }
        const sanitizedRemoteValue = this.sanitizeIncomingItem(
          domain,
          remotePayload.value,
          remotePayload.deviceId,
        )
        if (sanitizedRemoteValue === null) {
          return { status: 'skipped' }
        }
        if (!this.isItemEnabled(domain, itemId, sanitizedRemoteValue)) {
          return { status: 'skipped' }
        }
        const remoteRecord = createActiveRecord({
          domain,
          itemId,
          value: sanitizedRemoteValue,
          lamport: remotePayload.lamport,
          updatedAt: remotePayload.updatedAt,
          deviceId: remotePayload.deviceId,
          baseChecksum: remotePayload.baseChecksum,
        })
        workingLamport = Math.max(workingLamport, remoteRecord.lamport)
        const merged = mergeCollectionItem(workingEntry.record, remoteRecord, { now })
        if (merged.conflict) {
          this.state.lamport = Math.max(this.state.lamport, workingLamport)
          workingEntry.etag = latest.etag
          workingEntry.revision = latest.revision
          workingEntry.remoteItemId = wireItemId
          workingEntry.record = merged.record
          delete workingEntry.pendingUpload
          workingEntry.conflictHold = true
          this.state.items[key] = workingEntry
          this.state.conflicts.push(merged.conflict)
          return { status: 'conflict', conflict: merged.conflict }
        }
        if (merged.winner === 'remote') {
          const contentChanged =
            workingEntry.gated === true ||
            workingEntry.pendingApply !== undefined ||
            workingEntry.record.deleted ||
            workingEntry.record.checksum !== merged.record.checksum
          const gateAllowed = await this.evaluateIncomingExecutableGate({
            domain,
            itemId,
            value: sanitizedRemoteValue,
            sourceDeviceId: remotePayload.deviceId,
            record: merged.record,
            state: this.state,
          })
          if (!gateAllowed) {
            this.state.lamport = Math.max(this.state.lamport, workingLamport)
            workingEntry.etag = latest.etag
            workingEntry.revision = latest.revision
            workingEntry.remoteItemId = wireItemId
            workingEntry.gated = true
            delete workingEntry.pendingUpload
            this.state.items[key] = workingEntry
            return { status: 'skipped' }
          }
          let backupCreated: SyncBackupSnapshot | null = null
          const remoteBatch: SyncApplyBatch = {
            settings: {},
            upserts: [{ domain, itemId, value: structuredClone(sanitizedRemoteValue) }],
            deletes: [],
          }
          if (contentChanged) {
            if (this.disposed) return { status: 'skipped' }
            backupCreated = await this.backUpItems(remoteBatch, 'pre-sync-apply', now)
            if (this.disposed) return { status: 'skipped' }
          }
          this.state.lamport = Math.max(this.state.lamport, workingLamport)
          workingEntry.etag = latest.etag
          workingEntry.revision = latest.revision
          workingEntry.remoteItemId = wireItemId
          workingEntry.gated = false
          delete workingEntry.pendingUpload
          workingEntry.record = merged.record
          this.state.items[key] = workingEntry
          if (contentChanged) {
            workingEntry.pendingApply = 'failed'
            workingEntry.pendingLocalChecksum = initialEntry.record.checksum
            if (!(await this.isLocalChecksum(domain, itemId, initialEntry.record.checksum))) {
              return { status: 'skipped', backupCreated }
            }
            const applyResult = await this.options.adapter.applyRemoteChanges(remoteBatch)
            this.recordApplyOutcomes(remoteBatch.upserts, applyResult)
          }
          return { status: 'skipped', backupCreated }
        }
        workingEntry.etag = latest.etag
        workingEntry.revision = latest.revision
        workingEntry.remoteItemId = wireItemId
        workingEntry.record = merged.record
        workingEntry.pendingUpload = true
        continue
      }
      const unexpectedPutRes: never = putRes
      throw new Error(`Unhandled sync put result: ${JSON.stringify(unexpectedPutRes)}`)
    }
    this.state.lamport = Math.max(this.state.lamport, workingLamport)
    initialEntry.pendingUpload = true
    return {
      status: 'error',
      error: `Sync item "${domain}/${itemId}" push exhausted conflict retries`,
    }
  }

  /**
   * An upload met the item's deletion in the cloud, which counts like one that was pulled: an item
   * changed here is kept and reported, an unchanged one is deleted here too. Returns null when the
   * upload goes ahead, such as for an item created again after that deletion was applied here.
   */
  private async meetRemoteDeletion(
    key: string,
    entry: PersistedItemState,
    deletion: { revision: number; updatedAt: number },
    now: number,
  ): Promise<
    | { status: 'conflict'; conflict: SyncConflictCopy }
    | { status: 'skipped'; backupCreated?: SyncBackupSnapshot | null }
    | null
  > {
    const { domain, itemId } = entry.record
    if (domain === 'settings') return null
    if (deletion.revision > 0 && entry.revision >= deletion.revision) return null
    if (
      domain === 'optional' &&
      isSelfOwnedSingleHostBot(entry.record.value, this.localBotOwner())
    ) {
      // As in a pull, another host cannot delete a Bot whose home is this one.
      return null
    }
    const lamport = Math.max(this.state.lamport, entry.record.lamport) + 1
    const rawBefore = await this.options.adapter.readLocalInput()
    const merged = this.mergeRemoteDeletion(
      entry.record,
      createTombstoneRecord({
        domain,
        itemId,
        lamport,
        deletedAt: deletion.updatedAt || now,
        deviceId: 'remote',
        baseChecksum: entry.record.baseChecksum,
      }),
      this.unsyncedKeyOwners(rawBefore, this.state).has(key),
      now,
    )
    if (merged.conflict) {
      this.state.lamport = lamport
      this.state.items[key] = {
        etag: null,
        revision: deletion.revision,
        conflictHold: true,
        record: merged.record,
      }
      this.state.conflicts.push(merged.conflict)
      return { status: 'conflict', conflict: merged.conflict }
    }
    if (merged.winner !== 'remote') return null

    if (this.disposed) return { status: 'skipped' }
    const batch: SyncApplyBatch = { settings: {}, upserts: [], deletes: [{ domain, itemId }] }
    const backupCreated = await this.backUpItems(batch, 'pre-sync-apply', now)
    if (this.disposed) return { status: 'skipped' }
    this.state.lamport = lamport
    this.state.items[key] = {
      etag: null,
      revision: deletion.revision,
      remoteItemId: encodeSyncItemId(itemId),
      pendingDeleteApply: 'failed',
      pendingLocalChecksum: entry.record.checksum,
      record: merged.record,
    }
    await this.gate.remove(domain, itemId)
    delete this.state.stagedExecutables[`${domain}:${itemId}`]
    if (await this.isLocalChecksum(domain, itemId, entry.record.checksum)) {
      const applyResult = await this.options.adapter.applyRemoteChanges(batch)
      this.recordDeleteOutcomes(batch.deletes, applyResult, this.state, new Map([[key, entry]]))
    }
    return { status: 'skipped', backupCreated }
  }

  /**
   * Lists Bot personas cached in the local sync state that belong to another Home Host
   * (or were deferred in backup-only mode) and have not been instantiated on this computer.
   */
  async listRemoteBotBackups(): Promise<SyncedRemoteBotBackup[]> {
    await this.ensureLoaded()
    const out: SyncedRemoteBotBackup[] = []
    for (const entry of Object.values(this.state.items)) {
      if (entry.record.domain !== 'optional' || entry.record.deleted) continue
      if (entry.pendingApply !== 'deferred') continue
      const val = entry.record.value as Partial<PortableBotPersonaItem> | null
      if (!val || val.kind !== 'bot_persona' || typeof val.id !== 'string') continue
      if (typeof val.name !== 'string' || typeof val.handle !== 'string') continue
      if (!val.avatar || (val.avatar as { kind?: unknown }).kind === 'image') continue
      out.push({
        id: val.id,
        name: val.name,
        handle: val.handle,
        description: typeof val.description === 'string' ? val.description : '',
        avatar: structuredClone(val.avatar),
        agentId: val.agentId!,
        model: typeof val.model === 'string' ? val.model : null,
        effort: typeof val.effort === 'string' ? val.effort : null,
        syncMode: isBotSyncMode(val.syncMode) ? val.syncMode : 'single_host',
        homeHostId: typeof val.homeHostId === 'string' ? val.homeHostId : null,
        homeHostName: typeof val.homeHostName === 'string' ? val.homeHostName : null,
        homeDeviceId: typeof val.homeDeviceId === 'string' ? val.homeDeviceId : null,
        ...(typeof val.homeClaimedAt === 'number' && Number.isFinite(val.homeClaimedAt)
          ? { homeClaimedAt: val.homeClaimedAt }
          : {}),
        updatedAt: entry.record.updatedAt,
      })
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** Re-enables auto-apply retry for Bots previously deferred solely by backup-only mode. */
  async retryBackupOnlyBots(): Promise<void> {
    return this.runSerialized(async () => {
      if (this.disposed) throw new Error('Config sync manager has been disposed')
      await this.ensureLoaded()
      let changed = false
      for (const entry of Object.values(this.state.items)) {
        if (entry.pendingApply === 'deferred' && entry.pendingApplyReason === 'backup_only') {
          delete entry.pendingApplyReason
          changed = true
        }
      }
      if (changed) await this.saveState()
    })
  }

  /**
   * Explicitly takes over a single-host (or backup-only) Bot onto the current host:
   * instantiates the Bot locally from the synced backup (or offline fallback), replays all
   * deferred Bot memory entries, and claims ownership (`homeHostId` + monotonic `homeClaimedAt`)
   * so the next sync updates the cloud vault and pauses any old copy once the former host returns.
   */
  async takeoverBotPersona(
    botId: string,
    owner: LocalBotOwnerIdentity,
    fallback?: ConfigSyncBotTakeoverFallback,
  ): Promise<{ botId: string }> {
    return this.runSerialized(async () => {
      if (this.disposed) throw new Error('Config sync manager has been disposed')
      await this.ensureLoaded()
      const itemId = `bot-persona:${botId}`
      const key = itemKey('optional', itemId)
      const existing = this.state.items[key]
      const existingVal =
        existing && !existing.record.deleted
          ? (existing.record.value as Partial<PortableBotPersonaItem> | null)
          : null

      let basePersona: PortableBotPersonaItem | null = null
      if (existingVal && existingVal.kind === 'bot_persona' && existingVal.id === botId) {
        basePersona = structuredClone(existingVal as PortableBotPersonaItem)
      } else if (fallback) {
        basePersona = {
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
        }
      }
      if (!basePersona) {
        throw new Error(`No synced backup found for Bot "${botId}"`)
      }

      const now = this.now()
      const prevClaimed =
        typeof basePersona.homeClaimedAt === 'number' && Number.isFinite(basePersona.homeClaimedAt)
          ? basePersona.homeClaimedAt
          : 0
      const claimedAt = Math.max(now, prevClaimed + 1)
      const claimedPersona: PortableBotPersonaItem = {
        ...basePersona,
        syncMode: 'single_host',
        homeHostId: owner.hostId,
        homeHostName: owner.hostName,
        homeDeviceId: owner.deviceId,
        homeClaimedAt: claimedAt,
      }

      const memoryPrefix = `bot:${botId}:`
      const memoryUpserts: SyncApplyBatch['upserts'] = []
      for (const entry of Object.values(this.state.items)) {
        if (
          entry.record.domain !== 'memory' ||
          entry.record.deleted ||
          entry.record.value === null
        ) {
          continue
        }
        if (!entry.record.itemId.startsWith(memoryPrefix)) continue
        memoryUpserts.push({
          domain: 'memory',
          itemId: entry.record.itemId,
          value: structuredClone(entry.record.value),
        })
      }

      const batchUpserts: SyncApplyBatch['upserts'] = [
        {
          domain: 'optional',
          itemId,
          value: { ...structuredClone(claimedPersona), forceInstantiate: true },
        },
        ...memoryUpserts,
      ]
      const applyResult = await this.options.adapter.applyRemoteChanges({
        settings: {},
        upserts: batchUpserts,
        deletes: [],
      })
      const personaOutcome = applyResult?.upserts?.find(
        (u) => u.domain === 'optional' && u.itemId === itemId,
      )
      if (personaOutcome && personaOutcome.status === 'failed') {
        throw new Error(personaOutcome.reason || `Failed to take over Bot "${botId}"`)
      }

      this.state.lamport += 1
      this.state.items[key] = {
        etag: existing?.etag ?? null,
        revision: existing?.revision ?? 0,
        ...(existing?.remoteItemId ? { remoteItemId: existing.remoteItemId } : {}),
        pendingUpload: true,
        record: createActiveRecord({
          domain: 'optional',
          itemId,
          value: claimedPersona,
          lamport: this.state.lamport,
          updatedAt: now,
          deviceId: this.options.deviceId,
          baseChecksum: existing?.record.baseChecksum ?? null,
        }),
      }
      if (memoryUpserts.length > 0) {
        this.recordApplyOutcomes(memoryUpserts, applyResult)
      }
      await this.saveState()
      return { botId }
    })
  }

  /**
   * Updates `pendingApply` on tracked items based on adapter apply outcomes and returns
   * the set of item keys that were confirmed applied.
   */
  private recordApplyOutcomes(
    upserts: SyncApplyBatch['upserts'],
    result: SyncApplyResult | void,
    state: PersistedSyncState = this.state,
  ): Set<string> {
    const outcomeByKey = new Map<string, SyncApplyItemOutcome>()
    for (const outcome of result?.upserts ?? []) {
      outcomeByKey.set(itemKey(outcome.domain, outcome.itemId), outcome)
    }
    const appliedKeys = new Set<string>()
    for (const upsert of upserts) {
      const key = itemKey(upsert.domain, upsert.itemId)
      const entry = state.items[key]
      const outcome = outcomeByKey.get(key)
      if (outcome && (outcome.status === 'deferred' || outcome.status === 'failed')) {
        if (entry && !entry.record.deleted && !entry.gated) {
          entry.pendingApply = outcome.status
          if (outcome.reason) entry.pendingApplyReason = outcome.reason
          else delete entry.pendingApplyReason
        }
      } else {
        appliedKeys.add(key)
        if (entry?.pendingApply) {
          delete entry.pendingApply
        }
        if (entry?.pendingApplyReason) {
          delete entry.pendingApplyReason
        }
        if (entry?.encryptedValue) {
          delete entry.encryptedValue
        }
      }
    }
    return appliedKeys
  }

  /**
   * Updates `pendingDeleteApply` on tracked tombstones based on adapter delete outcomes,
   * preserves active local single-host Bots, and returns categorized outcome keys.
   */
  private recordDeleteOutcomes(
    deletes: SyncApplyBatch['deletes'],
    result: SyncApplyResult | void,
    state: PersistedSyncState = this.state,
    preDeleteEntries?: ReadonlyMap<string, PersistedItemState>,
    dirtyItemKeys?: Set<string>,
  ): { appliedKeys: Set<string>; failedKeys: Set<string>; deferredKeys: Set<string> } {
    const outcomeByKey = new Map<string, SyncApplyItemOutcome>()
    for (const outcome of result?.deletes ?? []) {
      const normalizedId = decodeSyncItemId(outcome.itemId) ?? outcome.itemId
      outcomeByKey.set(itemKey(outcome.domain, outcome.itemId), outcome)
      if (normalizedId !== outcome.itemId) {
        outcomeByKey.set(itemKey(outcome.domain, normalizedId), outcome)
      }
    }
    const appliedKeys = new Set<string>()
    const failedKeys = new Set<string>()
    const deferredKeys = new Set<string>()

    for (const del of deletes) {
      const key = itemKey(del.domain, del.itemId)
      const entry = state.items[key]
      const outcome =
        outcomeByKey.get(key) ?? outcomeByKey.get(itemKey(del.domain, encodeSyncItemId(del.itemId)))

      if (outcome && outcome.status !== 'applied') {
        const preserved = preDeleteEntries?.get(key)
        if (preserved && outcome.reason === 'single_host_local_owner') {
          state.lamport += 1
          state.items[key] = {
            ...preserved,
            etag: null,
            pendingUpload: true,
            record: {
              ...preserved.record,
              lamport: state.lamport,
              baseChecksum: null,
            },
          }
          delete state.items[key]!.pendingDeleteApply
          delete state.items[key]!.pendingDeleteApplyReason
          dirtyItemKeys?.add(key)
          deferredKeys.add(key)
          continue
        }
        if (entry && entry.record.deleted && !entry.gated) {
          entry.pendingDeleteApply = outcome.status
          if (outcome.reason) entry.pendingDeleteApplyReason = outcome.reason
          else delete entry.pendingDeleteApplyReason
        }
        if (outcome.status === 'failed') {
          failedKeys.add(key)
        } else {
          deferredKeys.add(key)
        }
      } else {
        appliedKeys.add(key)
        if (entry?.pendingDeleteApply) {
          delete entry.pendingDeleteApply
        }
        if (entry?.pendingDeleteApplyReason) {
          delete entry.pendingDeleteApplyReason
        }
      }
    }

    return { appliedKeys, failedKeys, deferredKeys }
  }
}
