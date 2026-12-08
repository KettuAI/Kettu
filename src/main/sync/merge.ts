// 细粒度合并引擎与本地增量快照回滚：
// - 标量偏好字段按 Lamport 逻辑时钟 + 更新时间戳 + 设备 ID 确定性 LWW 合并；
// - 集合条目按稳定 itemId 合并，支持 90 天 TTL 删除墓碑防复活与并发编辑双副本保留；
// - 应用远端变更前自动原子落盘最近 N 份本地增量快照，支持一键回滚还原。

import { createHash, randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  SYNC_MAX_BACKUPS,
  SYNC_TOMBSTONE_TTL_MS,
  type ConfigSyncDomain,
  type SyncBackupSnapshot,
  type SyncConflictCopy,
  type SyncOptionalDomains,
} from '@shared/config-sync'
import { readJsonFile, writeFileAtomic } from '../json-file'

const BACKUP_FILE_MODE = 0o600
const BACKUP_INDEX_VERSION = 1

/** 对任意 JSON 可序列化值生成确定性的规范化字符串（键按字典序稳定排序），用于校验和比对。 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
}

/** 计算任意同步条目载荷的 SHA-256 十六进制内容校验和。 */
export function computeSyncChecksum(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

/** 单个标量偏好字段的 LWW 版本记录。 */
export interface ScalarFieldRecord {
  value: unknown
  lamport: number
  updatedAt: number
  deviceId: string
  deleted?: boolean
}

export type ScalarFieldMap = Record<string, ScalarFieldRecord>

/**
 * 比较两个 LWW 版本时钟，返回正数表示 a 更新、负数表示 b 更新、0 表示完全一致。
 * 优先级：Lamport 逻辑时钟 > 更新时间戳 > 设备 ID 字典序（保证全端收敛确定性）。
 */
export function compareLwwClock(
  a: Pick<ScalarFieldRecord, 'lamport' | 'updatedAt' | 'deviceId'>,
  b: Pick<ScalarFieldRecord, 'lamport' | 'updatedAt' | 'deviceId'>,
): number {
  if (a.lamport !== b.lamport) return a.lamport - b.lamport
  if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt
  return a.deviceId.localeCompare(b.deviceId)
}

export interface MergeScalarFieldsResult {
  merged: ScalarFieldMap
  changedKeys: string[]
  nextLamport: number
}

/** 对标量设置字段映射执行逐字段确定性 LWW 合并。 */
export function mergeScalarFields(
  local: ScalarFieldMap,
  remote: ScalarFieldMap,
  currentLamport = 0,
): MergeScalarFieldsResult {
  const merged: ScalarFieldMap = {}
  const changedKeys: string[] = []
  let maxLamport = currentLamport

  const allKeys = new Set([...Object.keys(local), ...Object.keys(remote)])
  for (const key of allKeys) {
    const l = local[key]
    const r = remote[key]
    if (l) maxLamport = Math.max(maxLamport, l.lamport)
    if (r) maxLamport = Math.max(maxLamport, r.lamport)

    if (l && !r) {
      merged[key] = structuredClone(l)
      continue
    }
    if (!l && r) {
      merged[key] = structuredClone(r)
      changedKeys.push(key)
      continue
    }
    if (l && r) {
      const cmp = compareLwwClock(r, l)
      if (cmp > 0) {
        merged[key] = structuredClone(r)
        if (
          computeSyncChecksum(l.value) !== computeSyncChecksum(r.value) ||
          l.deleted !== r.deleted
        ) {
          changedKeys.push(key)
        }
      } else {
        merged[key] = structuredClone(l)
      }
    }
  }

  return {
    merged,
    changedKeys,
    nextLamport: maxLamport,
  }
}

/** 单个集合条目的本地/远端同步状态记录（含公共祖先基线与 90 天删除墓碑）。 */
export interface CollectionItemRecord<T = unknown> {
  domain: ConfigSyncDomain
  itemId: string
  value: T | null
  checksum: string | null
  /** 上次成功对齐的公共祖先校验和，用于精确识别三方并发编辑冲突。 */
  baseChecksum: string | null
  lamport: number
  updatedAt: number
  deviceId: string
  deleted: boolean
  deletedAt: number | null
  tombstoneExpiresAt: number | null
}

/** 构造处于活跃状态的集合条目记录。 */
export function createActiveRecord<T>(params: {
  domain: ConfigSyncDomain
  itemId: string
  value: T
  lamport: number
  updatedAt: number
  deviceId: string
  baseChecksum?: string | null
}): CollectionItemRecord<T> {
  const checksum = computeSyncChecksum(params.value)
  return {
    domain: params.domain,
    itemId: params.itemId,
    value: structuredClone(params.value),
    checksum,
    baseChecksum: params.baseChecksum !== undefined ? params.baseChecksum : checksum,
    lamport: params.lamport,
    updatedAt: params.updatedAt,
    deviceId: params.deviceId,
    deleted: false,
    deletedAt: null,
    tombstoneExpiresAt: null,
  }
}

/** 构造带 90 天 TTL 的删除墓碑记录，阻止长期离线设备上线后复活已删除条目。 */
export function createTombstoneRecord<T = unknown>(params: {
  domain: ConfigSyncDomain
  itemId: string
  lamport: number
  deletedAt: number
  deviceId: string
  baseChecksum?: string | null
  ttlMs?: number
}): CollectionItemRecord<T> {
  const ttlMs = params.ttlMs ?? SYNC_TOMBSTONE_TTL_MS
  return {
    domain: params.domain,
    itemId: params.itemId,
    value: null,
    checksum: null,
    baseChecksum: params.baseChecksum ?? null,
    lamport: params.lamport,
    updatedAt: params.deletedAt,
    deviceId: params.deviceId,
    deleted: true,
    deletedAt: params.deletedAt,
    tombstoneExpiresAt: params.deletedAt + ttlMs,
  }
}

/** 判断墓碑在 `now` 时刻是否仍处于有效期内。 */
export function isActiveTombstone(record: CollectionItemRecord, now: number): boolean {
  if (!record.deleted) return false
  if (record.tombstoneExpiresAt === null) return true
  return now <= record.tombstoneExpiresAt
}

export interface MergeCollectionItemResult<T = unknown> {
  winner: 'local' | 'remote' | 'conflict'
  record: CollectionItemRecord<T>
  conflict: SyncConflictCopy | null
  /** 若产生冲突，可按需保留一条可读的远端冲突副本供用户并排查看。 */
  conflictCopyItemId?: string
}

/**
 * 合并单条集合资产：
 * 1. 内容一致时无冲突合并；
 * 2. 任一端未相对公共祖先修改时直接快进；
 * 3. 删除墓碑在 90 天有效期内压制未修改旧副本，绝不复活已删项；
 * 4. 双端并发修改（或并发修改与删除）时保留本机值并生成完整 `SyncConflictCopy` 供用户抉择。
 */
export function mergeCollectionItem<T = unknown>(
  local: CollectionItemRecord<T> | null,
  remote: CollectionItemRecord<T> | null,
  options: { now?: number; tombstoneTtlMs?: number } = {},
): MergeCollectionItemResult<T> {
  const now = options.now ?? Date.now()
  const ttlMs = options.tombstoneTtlMs ?? SYNC_TOMBSTONE_TTL_MS

  if (!local && !remote) {
    throw new Error('Cannot merge when both local and remote records are null')
  }
  if (!local && remote) {
    return {
      winner: 'remote',
      record: {
        ...structuredClone(remote),
        baseChecksum: remote.checksum,
        tombstoneExpiresAt: remote.deleted
          ? (remote.tombstoneExpiresAt ?? (remote.deletedAt ?? remote.updatedAt) + ttlMs)
          : null,
      },
      conflict: null,
    }
  }
  if (local && !remote) {
    return {
      winner: 'local',
      record: structuredClone(local),
      conflict: null,
    }
  }

  const l = local!
  const r = remote!

  // 双方均已删除：保留较新的墓碑
  if (l.deleted && r.deleted) {
    const newer = compareLwwClock(r, l) > 0 ? r : l
    return {
      winner: newer === r ? 'remote' : 'local',
      record: {
        ...structuredClone(newer),
        baseChecksum: null,
        tombstoneExpiresAt:
          newer.tombstoneExpiresAt ?? (newer.deletedAt ?? newer.updatedAt) + ttlMs,
      },
      conflict: null,
    }
  }

  // 一端为删除墓碑、另一端为存活记录
  if (l.deleted !== r.deleted) {
    const tomb = l.deleted ? l : r
    const live = l.deleted ? r : l
    const tombActive = isActiveTombstone(tomb, now)

    if (tombActive) {
      // 若存活侧相对公共祖先并未修改，或墓碑时钟更新且存活侧不是明确的新建/并发改动，则墓碑胜出防止复活
      const liveUnchangedSinceBase =
        live.checksum !== null &&
        (live.checksum === tomb.baseChecksum || live.checksum === live.baseChecksum)
      const tombIsNewer = compareLwwClock(tomb, live) > 0

      if (liveUnchangedSinceBase || (tombIsNewer && live.baseChecksum === null)) {
        return {
          winner: tomb === r ? 'remote' : 'local',
          record: {
            ...structuredClone(tomb),
            baseChecksum: null,
            tombstoneExpiresAt:
              tomb.tombstoneExpiresAt ?? (tomb.deletedAt ?? tomb.updatedAt) + ttlMs,
          },
          conflict: null,
        }
      }

      // 存活侧存在明确并发编辑，而另一端删除 -> 保留存活内容不静默丢数据，同时记录冲突副本
      const conflict: SyncConflictCopy = {
        id: `conflict_${randomUUID()}`,
        domain: l.domain,
        itemId: l.itemId,
        detectedAt: now,
        localUpdatedAt: l.updatedAt,
        remoteUpdatedAt: r.updatedAt,
        localDeviceId: l.deviceId,
        remoteDeviceId: r.deviceId,
        localValue: structuredClone(l.value),
        remoteValue: structuredClone(r.value),
        localChecksum: l.checksum ?? 'deleted',
        remoteChecksum: r.checksum ?? 'deleted',
        resolved: false,
      }
      return {
        winner: 'conflict',
        record: {
          ...structuredClone(live),
          lamport: Math.max(l.lamport, r.lamport) + 1,
        },
        conflict,
      }
    }

    // 墓碑已过期：允许存活记录生效
    return {
      winner: live === r ? 'remote' : 'local',
      record: {
        ...structuredClone(live),
        baseChecksum: live.checksum,
      },
      conflict: null,
    }
  }

  // 双方均存活且内容哈希完全一致 -> 无冲突收敛
  if (l.checksum !== null && l.checksum === r.checksum) {
    const newer = compareLwwClock(r, l) > 0 ? r : l
    return {
      winner: newer === r ? 'remote' : 'local',
      record: {
        ...structuredClone(newer),
        baseChecksum: l.checksum,
      },
      conflict: null,
    }
  }

  // 三方基线快进：本地未修改，远端已修改 -> 采纳远端
  const localModified = l.baseChecksum !== null ? l.checksum !== l.baseChecksum : true
  const remoteModified = l.baseChecksum !== null ? r.checksum !== l.baseChecksum : true

  if (!localModified && remoteModified) {
    return {
      winner: 'remote',
      record: {
        ...structuredClone(r),
        baseChecksum: r.checksum,
      },
      conflict: null,
    }
  }

  // 远端未相对本地基线修改，本地已修改 -> 保留本地
  if (localModified && !remoteModified) {
    return {
      winner: 'local',
      record: structuredClone(l),
      conflict: null,
    }
  }

  // 双方均并发修改且内容不同：保留本地现状，同时完整产出冲突记录（双副本不丢数据）
  const conflict: SyncConflictCopy = {
    id: `conflict_${randomUUID()}`,
    domain: l.domain,
    itemId: l.itemId,
    detectedAt: now,
    localUpdatedAt: l.updatedAt,
    remoteUpdatedAt: r.updatedAt,
    localDeviceId: l.deviceId,
    remoteDeviceId: r.deviceId,
    localValue: structuredClone(l.value),
    remoteValue: structuredClone(r.value),
    localChecksum: l.checksum ?? '',
    remoteChecksum: r.checksum ?? '',
    resolved: false,
  }
  return {
    winner: 'conflict',
    record: {
      ...structuredClone(l),
      lamport: Math.max(l.lamport, r.lamport) + 1,
    },
    conflict,
    conflictCopyItemId: `${l.itemId}.conflict-${r.deviceId.slice(0, 8)}-${r.updatedAt}`,
  }
}

/** 清理超过 90 天 TTL 的过期墓碑记录，避免元数据无限膨胀。 */
export function pruneExpiredTombstones<T>(
  records: Record<string, CollectionItemRecord<T>>,
  now = Date.now(),
): { kept: Record<string, CollectionItemRecord<T>>; prunedIds: string[] } {
  const kept: Record<string, CollectionItemRecord<T>> = {}
  const prunedIds: string[] = []
  for (const [id, record] of Object.entries(records)) {
    if (record.deleted && !isActiveTombstone(record, now)) {
      prunedIds.push(id)
      continue
    }
    kept[id] = record
  }
  return { kept, prunedIds }
}

interface BackupIndexFile {
  version: 1
  snapshots: SyncBackupSnapshot[]
}

export interface StoredBackupPayload<TState = unknown> {
  snapshot: SyncBackupSnapshot
  state: TState
}

/**
 * 本地落盘前增量快照与一键回滚存储：
 * 每次把远端同步变更写入本机前先原子保存一份快照，按时间保留最近 `maxBackups` 份（默认 10 份）。
 */
export class SyncBackupStore<TState = Record<string, unknown>> {
  private readonly indexPath: string

  constructor(
    private readonly backupDir: string,
    private readonly maxBackups = SYNC_MAX_BACKUPS,
  ) {
    this.indexPath = join(backupDir, 'index.json')
  }

  private snapshotPath(snapshotId: string): string {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(snapshotId)) {
      throw new Error(`Invalid backup snapshot id: ${snapshotId}`)
    }
    return join(this.backupDir, `${snapshotId}.json`)
  }

  private async readIndex(): Promise<SyncBackupSnapshot[]> {
    const read = await readJsonFile(this.indexPath)
    if (read.kind !== 'ok') return []
    const raw = read.value as Partial<BackupIndexFile> | null
    if (!raw || raw.version !== BACKUP_INDEX_VERSION || !Array.isArray(raw.snapshots)) {
      return []
    }
    return raw.snapshots
  }

  private async writeIndex(snapshots: SyncBackupSnapshot[]): Promise<void> {
    const data: BackupIndexFile = { version: BACKUP_INDEX_VERSION, snapshots }
    await writeFileAtomic(this.indexPath, `${JSON.stringify(data, null, 2)}\n`, BACKUP_FILE_MODE)
  }

  /** 创建一份新的本地增量快照，超出保留上限时自动清理最旧快照文件。 */
  async createBackup(params: {
    reason: string
    domains: ConfigSyncDomain[]
    optionalDomains?: SyncOptionalDomains
    itemCount: number
    state: TState
    now?: number
  }): Promise<SyncBackupSnapshot> {
    const createdAt = params.now ?? Date.now()
    const id = `snap_${createdAt}_${randomUUID().slice(0, 8)}`
    const bodyWithoutSize: StoredBackupPayload<TState> = {
      snapshot: {
        id,
        createdAt,
        reason: params.reason,
        domains: [...new Set(params.domains)],
        ...(params.optionalDomains ? { optionalDomains: { ...params.optionalDomains } } : {}),
        itemCount: params.itemCount,
        sizeBytes: 0,
      },
      state: structuredClone(params.state),
    }
    const serialized = `${JSON.stringify(bodyWithoutSize, null, 2)}\n`
    const sizeBytes = Buffer.byteLength(serialized, 'utf8')
    const snapshot: SyncBackupSnapshot = { ...bodyWithoutSize.snapshot, sizeBytes }
    const finalPayload: StoredBackupPayload<TState> = { snapshot, state: bodyWithoutSize.state }

    await writeFileAtomic(
      this.snapshotPath(id),
      `${JSON.stringify(finalPayload, null, 2)}\n`,
      BACKUP_FILE_MODE,
    )

    const existing = await this.readIndex()
    const updated = [snapshot, ...existing.filter((item) => item.id !== id)]
    const kept = updated.slice(0, Math.max(1, this.maxBackups))
    const evicted = updated.slice(kept.length)

    await this.writeIndex(kept)
    for (const old of evicted) {
      await rm(this.snapshotPath(old.id), { force: true }).catch(() => undefined)
    }
    return snapshot
  }

  /** 按时间倒序列出所有可用的本地回滚快照。 */
  async listBackups(): Promise<SyncBackupSnapshot[]> {
    return this.readIndex()
  }

  /** 读取指定快照中保存的完整本地状态。 */
  async readBackup(snapshotId: string): Promise<StoredBackupPayload<TState> | null> {
    const read = await readJsonFile(this.snapshotPath(snapshotId))
    if (read.kind !== 'ok') return null
    const parsed = read.value as StoredBackupPayload<TState> | null
    if (!parsed || !parsed.snapshot || parsed.snapshot.id !== snapshotId) return null
    return parsed
  }

  /**
   * 一键回滚到指定快照：读取快照状态并交由回调写回本机存储。
   */
  async rollback(
    snapshotId: string,
    restore: (state: TState, snapshot: SyncBackupSnapshot) => Promise<void> | void,
  ): Promise<SyncBackupSnapshot> {
    const stored = await this.readBackup(snapshotId)
    if (!stored) {
      throw new Error(`Sync backup snapshot not found: ${snapshotId}`)
    }
    await restore(structuredClone(stored.state), stored.snapshot)
    return stored.snapshot
  }
}
