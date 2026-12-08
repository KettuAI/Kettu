import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  ConfigSyncDomain,
  SyncDeleteResult,
  SyncPeerChangeNotification,
  SyncPeerNotifier,
  SyncPutResult,
  SyncRemoteGetResult,
  SyncRemoteItemMeta,
  SyncRemoteStatus,
  SyncStorageBackend,
} from '@shared/config-sync'
import type { MarketServer } from '@shared/marketplace'
import type { Routine } from '@shared/routines'
import { KettuCloudSyncBackend } from './cloud-backend'
import { InMemorySyncKeyStore } from './crypto'
import { ConfigSyncManager, type LocalSyncAdapter, type SyncApplyBatch } from './manager'
import { applyPortableSettings, type ExportedSyncItems, type LocalSyncInput } from './provider'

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
  private revision = 0
  private readonly store = new Map<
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

  constructor(id = 'fake-cloud') {
    this.id = id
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
  commandsRoles = new Map<
    string,
    { id: string; kind: 'command' | 'role'; name: string; content: string }
  >()
  mcpServers = new Map<string, MarketServer>()
  routines = new Map<string, Routine>()
  appliedBatches: SyncApplyBatch[] = []

  async readLocalInput(): Promise<LocalSyncInput> {
    return {
      settings: structuredClone(this.settings),
      commandsRoles: [...this.commandsRoles.values()].map((c) => structuredClone(c)),
      mcp: { servers: [...this.mcpServers.values()].map((s) => structuredClone(s)) },
      optional: {
        routines: [...this.routines.values()].map((r) => structuredClone(r)),
      },
    }
  }

  async applyRemoteChanges(batch: SyncApplyBatch): Promise<void> {
    this.appliedBatches.push(structuredClone(batch))
    if (Object.keys(batch.settings).length > 0) {
      this.settings = applyPortableSettings(this.settings, batch.settings)
    }
    for (const u of batch.upserts) {
      if (u.domain === 'commands-roles') {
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
      } else if (u.domain === 'optional') {
        const val = u.value as { kind: string } & Routine
        if (val.kind === 'routine') {
          this.routines.set(u.itemId, val)
        }
      }
    }
    for (const d of batch.deletes) {
      if (d.domain === 'commands-roles') this.commandsRoles.delete(d.itemId)
      if (d.domain === 'mcp') this.mcpServers.delete(d.itemId)
      if (d.domain === 'optional') this.routines.delete(d.itemId)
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
  it('speaks the /api/v1/sync REST endpoints and handles 403, 412, 409, and 410 cleanly', async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = []
    let mode: 'ok' | 'pro' | 'etag' | 'gen' | 'tombstone' = 'ok'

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

    mode = 'ok'
    expect(await backend.reset()).toEqual({ vaultGeneration: 4, usedBytes: 0 })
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
})
