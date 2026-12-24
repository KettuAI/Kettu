// A vault and a workspace in memory for the sync tests.

import type {
  SyncPutResult,
  SyncRemoteGetResult,
  SyncRemoteItemMeta,
  SyncStorageBackend,
} from '@shared/config-sync'
import type { LocalSyncAdapter, SyncApplyBatch, SyncApplyResult } from '../manager'
import { applyPortableSettings, type ExportedSyncItems } from '../provider'

export type Stored = Omit<Extract<SyncRemoteGetResult, { deleted: false }>, 'deleted'> & {
  deleted: boolean
}

/** A vault that lets a test act just before an upload arrives or an item is read. */
export class FakeVault implements SyncStorageBackend {
  readonly id = 'fake'
  readonly store = new Map<string, Stored>()
  generation = 1
  revision = 0
  puts = 0
  beforePut: (() => Promise<void>) | null = null
  beforeGet: (() => void) | null = null

  async status() {
    return {
      enabled: true,
      vaultGeneration: this.generation,
      cursor: this.revision,
      usedBytes: 0,
      quotaBytes: null,
    }
  }

  async list(params?: { since?: number }) {
    const items: SyncRemoteItemMeta[] = [...this.store.values()]
      .filter((entry) => entry.revision > (params?.since ?? 0))
      .map((entry) => ({ ...entry, sizeBytes: entry.ciphertext.byteLength }))
    return { vaultGeneration: this.generation, nextCursor: this.revision, items }
  }

  async get(_: string, itemId: string): Promise<SyncRemoteGetResult> {
    const act = this.beforeGet
    this.beforeGet = null
    act?.()
    return (this.store.get(itemId) as SyncRemoteGetResult | undefined) ?? null
  }

  async put(params: Parameters<SyncStorageBackend['put']>[0]): Promise<SyncPutResult> {
    const race = this.beforePut
    this.beforePut = null
    await race?.()
    const existing = this.store.get(params.itemId)
    // As in the cloud, an item can be created again after its deletion.
    const created = existing?.deleted === true && params.ifNoneMatch === '*'
    if (existing && !created && existing.etag !== params.ifMatch) {
      return { ok: false, reason: 'etag_mismatch', currentEtag: existing.etag }
    }
    this.puts += 1
    this.revision += 1
    const stored: Stored = {
      deleted: false,
      domain: params.domain,
      itemId: params.itemId,
      schemaVersion: params.schemaVersion,
      vaultGeneration: this.generation,
      etag: `"${this.revision}"`,
      revision: this.revision,
      updatedAt: this.revision,
      ciphertext: new Uint8Array(params.ciphertext),
    }
    this.store.set(params.itemId, stored)
    return { ...stored, ok: true }
  }

  async delete(
    params: Parameters<SyncStorageBackend['delete']>[0],
  ): ReturnType<SyncStorageBackend['delete']> {
    const existing = this.store.get(params.itemId)
    if (!existing) return { ok: false, reason: 'not_found' }
    if (params.ifMatch && existing.etag !== params.ifMatch) {
      return { ok: false, reason: 'etag_mismatch', currentEtag: existing.etag }
    }
    this.revision += 1
    const { domain, itemId } = params
    const updatedAt = 1_720_000_000_000 + this.revision
    const gone = { etag: `"${this.revision}"`, revision: this.revision, updatedAt }
    this.store.set(itemId, { ...existing, ...gone, domain, itemId, deleted: true })
    return { ok: true, ...gone, vaultGeneration: this.generation }
  }

  async reset() {
    this.store.clear()
    this.revision = 0
    this.generation += 1
    return { vaultGeneration: this.generation, usedBytes: 0 }
  }
}

export class SettingsAdapter implements LocalSyncAdapter {
  failApplies = 0
  readonly commands = new Map<string, string>()

  constructor(public settings: Record<string, unknown>) {}

  async readLocalInput() {
    return {
      settings: structuredClone(this.settings),
      commandsRoles: [...this.commands].map(([id, content]) => ({
        id,
        kind: 'command' as const,
        name: id,
        content,
      })),
    }
  }

  async applyRemoteChanges(batch: SyncApplyBatch): Promise<SyncApplyResult | void> {
    if (this.failApplies > 0) {
      this.failApplies -= 1
      throw new Error('disk full')
    }
    this.settings = applyPortableSettings(this.settings, batch.settings)
    for (const { value } of batch.upserts) {
      const { id, content } = value as { id: string; content: string }
      this.commands.set(id, content)
    }
    for (const { itemId } of batch.deletes) this.commands.delete(itemId.replace('command:', ''))
  }

  async restoreBackupState(state: ExportedSyncItems) {
    this.settings = applyPortableSettings(this.settings, state.settings)
    for (const { id, content } of Object.values(state['commands-roles'])) {
      this.commands.set(id, content)
    }
  }
}
