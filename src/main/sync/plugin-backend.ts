// 主进程可插拔第三方同步后端插件适配器：
// 实现 `SyncStorageBackend` 契约，经 `agent-host` 桥接调用 QuickJS 同步后端插件的 6 个零知识 `sync.*` 事件。
// 仅向插件传递密文 Base64 与元数据，绝不传递明文配置或主密钥。

import type {
  ConfigSyncDomain,
  SyncDeleteResult,
  SyncPutResult,
  SyncRemoteGetResult,
  SyncRemoteItemMeta,
  SyncRemoteStatus,
  SyncStorageBackend,
} from '@shared/config-sync'
import {
  isValidSyncCiphertextBase64,
  parsePluginSyncBackendId,
  parsePluginSyncDeleteItem,
  parsePluginSyncGetItem,
  parsePluginSyncListItems,
  parsePluginSyncPutItem,
  parsePluginSyncResetVault,
  parsePluginSyncStatus,
  PLUGIN_SYNC_LIMITS,
  type PluginSyncBackendAnswer,
  type PluginSyncBackendCall,
  type PluginSyncBackendInfo,
  type PluginSyncListItem,
} from '@shared/plugin-sync'
import { SyncBackendError } from './cloud-backend'

/** `listItems` 分页拉取的默认每页条数与最大页数护栏（防恶意插件返回无限 `hasMore: true`）。 */
const LIST_PAGE_LIMIT = 200
const MAX_LIST_PAGES = 200

export interface PluginSyncStorageBackendOptions {
  /** 规范化后端 ID：`plugin:<pluginId>:<backendId>`。 */
  backendId: string
  /** 当前设备稳定标识，透传给插件用于审计与冲突展示。 */
  deviceId?: string
  /** 通过 `agent-host` 调度插件同步事件的调用桥。 */
  invoke: (call: PluginSyncBackendCall) => Promise<PluginSyncBackendAnswer>
}

export interface InstalledPluginSyncBackendOptions extends PluginSyncStorageBackendOptions {
  availableBackends: readonly Pick<PluginSyncBackendInfo, 'id'>[]
}

/** Validates that a plugin sync backend is currently installed and enabled before constructing it. */
export function createInstalledPluginSyncBackend(
  options: InstalledPluginSyncBackendOptions,
): PluginSyncStorageBackend {
  if (!parsePluginSyncBackendId(options.backendId)) {
    throw new Error(`Unsupported sync storage backend: ${options.backendId}`)
  }
  if (!options.availableBackends.some((item) => item.id === options.backendId)) {
    throw new Error(`Sync backend plugin "${options.backendId}" is not installed or enabled`)
  }
  return new PluginSyncStorageBackend({
    backendId: options.backendId,
    ...(options.deviceId !== undefined ? { deviceId: options.deviceId } : {}),
    invoke: options.invoke,
  })
}

export class PluginSyncStorageBackend implements SyncStorageBackend {
  readonly id: string
  private lastKnownGeneration = 1

  constructor(private readonly options: PluginSyncStorageBackendOptions) {
    this.id = options.backendId
  }

  private async callPlugin(call: PluginSyncBackendCall): Promise<unknown> {
    const answer = await this.options.invoke(call)
    if (!answer.ok) {
      const { status } = answer
      throw new SyncBackendError(
        status === 401 ? 'unauthorized' : 'http_error',
        answer.message || `Plugin sync backend error (${answer.code})`,
        status === undefined ? {} : { status },
      )
    }
    return answer.result
  }

  async status(): Promise<SyncRemoteStatus> {
    const raw = await this.callPlugin({
      backendId: this.id,
      action: 'getStatus',
      payload: {},
    })
    const parsed = parsePluginSyncStatus(raw)
    if (parsed.generation > 0) this.lastKnownGeneration = parsed.generation
    return {
      enabled: true,
      vaultGeneration: parsed.generation,
      cursor: Math.max(0, parsed.nextRevision - 1),
      usedBytes: parsed.usedBytes,
      quotaBytes: parsed.quotaBytes,
      itemCount: parsed.itemCount,
    }
  }

  async list(
    params: { domain?: ConfigSyncDomain; since?: number; includeDeleted?: boolean } = {},
  ): Promise<{ vaultGeneration: number; nextCursor: number; items: SyncRemoteItemMeta[] }> {
    let sinceRevision = Math.max(0, params.since ?? 0)
    let vaultGeneration = this.lastKnownGeneration
    let latestCursor = sinceRevision
    const dedup = new Map<string, PluginSyncListItem>()

    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const raw = await this.callPlugin({
        backendId: this.id,
        action: 'listItems',
        payload: { sinceRevision, limit: LIST_PAGE_LIMIT },
      })
      const parsed = parsePluginSyncListItems(raw)
      vaultGeneration = parsed.generation
      if (vaultGeneration > 0) this.lastKnownGeneration = vaultGeneration
      latestCursor = Math.max(latestCursor, parsed.latestRevision)

      let pageMaxRevision = sinceRevision
      for (const item of parsed.items) {
        if (item.revision > pageMaxRevision) pageMaxRevision = item.revision
        if (item.revision > latestCursor) latestCursor = item.revision
        const key = `${item.domain}\0${item.itemId}`
        const existing = dedup.get(key)
        if (!existing || item.revision >= existing.revision) {
          dedup.set(key, item)
        }
      }

      if (!parsed.hasMore) break
      // 若游标未严格推进，立即终止分页防止恶意或缺陷插件触发死循环。
      if (pageMaxRevision <= sinceRevision) break
      sinceRevision = pageMaxRevision
    }

    const items: SyncRemoteItemMeta[] = []
    for (const entry of dedup.values()) {
      if (params.domain && entry.domain !== params.domain) continue
      if (entry.deleted && !params.includeDeleted) continue
      items.push({
        domain: entry.domain,
        itemId: entry.itemId,
        schemaVersion: entry.schemaVersion,
        etag: entry.etag,
        revision: entry.revision,
        updatedAt: entry.updatedAt,
        deleted: entry.deleted,
        sizeBytes: entry.sizeBytes,
        deviceId: entry.deviceId,
      })
    }
    items.sort((a, b) => a.revision - b.revision)

    return {
      vaultGeneration,
      nextCursor: latestCursor,
      items,
    }
  }

  async get(domain: ConfigSyncDomain, itemId: string): Promise<SyncRemoteGetResult> {
    const raw = await this.callPlugin({
      backendId: this.id,
      action: 'getItem',
      payload: { domain, itemId },
    })
    const parsed = parsePluginSyncGetItem(raw, { domain, itemId })
    if (parsed === null) return null
    if (parsed.deleted) {
      return {
        deleted: true,
        revision: parsed.revision,
        updatedAt: parsed.updatedAt,
        etag: parsed.etag || null,
      }
    }
    return {
      deleted: false,
      domain: parsed.domain,
      itemId: parsed.itemId,
      schemaVersion: parsed.schemaVersion,
      vaultGeneration: this.lastKnownGeneration,
      etag: parsed.etag,
      revision: parsed.revision,
      updatedAt: parsed.updatedAt,
      ciphertext: new Uint8Array(Buffer.from(parsed.ciphertextBase64, 'base64')),
      deviceId: parsed.deviceId,
    }
  }

  async put(params: {
    domain: ConfigSyncDomain
    itemId: string
    schemaVersion: number
    vaultGeneration: number
    ciphertext: Uint8Array
    ifMatch?: string
    ifNoneMatch?: '*'
    deviceId?: string
  }): Promise<SyncPutResult> {
    const ciphertextBase64 = Buffer.from(params.ciphertext).toString('base64')
    if (!isValidSyncCiphertextBase64(ciphertextBase64, false)) {
      return {
        ok: false,
        reason: 'quota_exceeded',
        quotaBytes: PLUGIN_SYNC_LIMITS.maxCiphertextBase64Bytes,
        message: 'Encrypted item exceeds plugin sync backend size limit',
      }
    }
    const deviceId = params.deviceId ?? this.options.deviceId
    const raw = await this.callPlugin({
      backendId: this.id,
      action: 'putItem',
      payload: {
        domain: params.domain,
        itemId: params.itemId,
        generation: params.vaultGeneration,
        expectedEtag: params.ifMatch ?? null,
        schemaVersion: params.schemaVersion,
        ciphertextBase64,
        ...(deviceId ? { deviceId } : {}),
      },
    })
    const parsed = parsePluginSyncPutItem(raw)
    if (!parsed.ok) {
      return {
        ok: false,
        reason: 'etag_mismatch',
        currentEtag: parsed.currentEtag || null,
      }
    }
    if (params.vaultGeneration > 0) this.lastKnownGeneration = params.vaultGeneration
    return {
      ok: true,
      etag: parsed.etag,
      revision: parsed.revision,
      updatedAt: parsed.updatedAt,
      vaultGeneration: params.vaultGeneration,
    }
  }

  async delete(params: {
    domain: ConfigSyncDomain
    itemId: string
    vaultGeneration: number
    ifMatch?: string
  }): Promise<SyncDeleteResult> {
    const raw = await this.callPlugin({
      backendId: this.id,
      action: 'deleteItem',
      payload: {
        domain: params.domain,
        itemId: params.itemId,
        generation: params.vaultGeneration,
        expectedEtag: params.ifMatch ?? null,
        ...(this.options.deviceId ? { deviceId: this.options.deviceId } : {}),
      },
    })
    const parsed = parsePluginSyncDeleteItem(raw)
    if (!parsed.ok) {
      return {
        ok: false,
        reason: 'etag_mismatch',
        currentEtag: parsed.currentEtag || null,
      }
    }
    return {
      ok: true,
      revision: parsed.revision,
      updatedAt: Date.now(),
      vaultGeneration: params.vaultGeneration,
    }
  }

  async reset(): Promise<{ vaultGeneration: number; usedBytes: number }> {
    const raw = await this.callPlugin({
      backendId: this.id,
      action: 'resetVault',
      payload: {},
    })
    const parsed = parsePluginSyncResetVault(raw)
    this.lastKnownGeneration = parsed.generation
    return {
      vaultGeneration: parsed.generation,
      usedBytes: 0,
    }
  }
}
