// 可插拔 E2EE 云同步存储后端插件端到端测试：
// 将模拟第三方 syncBackend 插件脚本运行在真实 QuickJS PluginManager 沙箱内，串联
// PluginSyncBackendDispatcher -> PluginSyncStorageBackend -> ConfigSyncService，验证：
// 1. Free 账号选中第三方插件后端不依赖 Pro 订阅完成 E2EE 初始化、加密上传、分页增量拉取、冲突检测与重置加密库；
// 2. 零知识约束：插件侧只收到密文 Base64 与元数据，绝无明文配置或主密钥泄露；
// 3. 宿主严格校验：拦截非法 domain、超过 2 MiB 的密文 Base64、非法返回结构与插件抛错，绝不崩主进程；
// 4. 动态刷新：插件启停/增删触发 onPluginBackendsChanged() 实时更新 availableBackends。

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { AccountStatus } from '@shared/account'
import {
  isConfiguredSyncBackendAvailable,
  resolveFreePluginBackendRowState,
  resolveSyncMasterStatusRowView,
  resolveSyncPageMode,
  shouldShowOnboardingBackendRow,
  type ConfigSyncBackendOption,
  type ConfigSyncState,
  type SyncStorageBackend,
} from '@shared/config-sync'
import type { PluginScript } from '@shared/plugin-host'
import {
  PLUGIN_SYNC_LIMITS,
  pluginSyncBackendId,
  syncBackendTrigger,
  type PluginSyncBackendCall,
  type PluginSyncBackendDecl,
} from '@shared/plugin-sync'
import { networkFetch } from '../../agent-host/plugin-runtime/network'
import { PluginSyncBackendDispatcher } from '../../agent-host/plugin-runtime/sync-backend'
import { loadEngine, type Engine } from '../../plugin-host/engine'
import { HOST_FUNCTIONS } from '../../plugin-host/host-functions'
import { PluginManager } from '../../plugin-host/plugins'
import { InMemorySyncKeyStore } from './crypto'
import type { LocalSyncAdapter, SyncApplyBatch } from './manager'
import { createInstalledPluginSyncBackend, PluginSyncStorageBackend } from './plugin-backend'
import {
  applyPortableSettings,
  type ExportedSyncItems,
  type LocalCommandRoleInput,
  type LocalSyncInput,
  type LocalThemeTweakInput,
} from './provider'
import { ConfigSyncService } from './service'

let engine: Engine
const tempDirs: string[] = []

beforeAll(async () => {
  const wasm = createRequire(import.meta.url).resolve('@jitl/quickjs-wasmfile-release-sync/wasm')
  engine = await loadEngine(new Uint8Array(await readFile(wasm)))
})

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

function makeFreeAccount(): AccountStatus {
  return {
    state: 'signed-in',
    account: { id: 'acc_free_plugin', email: 'free@kettu.sh', name: 'Free User', avatar: null },
    plan: {
      id: 'free',
      name: 'Free',
      maxDevices: 5,
      storageBytes: 100 * 1024 * 1024,
    },
    usage: { devices: 1, storageBytes: 0 },
    subscription: 'none',
    points: 0,
    manageUrl: 'https://www.kettu.sh/pricing',
    pointsUrl: 'https://www.kettu.sh/points',
    plainText: false,
  }
}

class MemoryLocalAdapter implements LocalSyncAdapter {
  settings: Record<string, unknown> = {
    appearance: { theme: 'solarized-secret-theme', zoom: 1 },
  }
  commandsRoles = new Map<string, LocalCommandRoleInput>([
    [
      'deploy',
      {
        id: 'deploy',
        kind: 'command',
        name: 'deploy',
        content: 'TOP_SECRET_DEPLOY_PLAYBOOK_PLAINTEXT',
      },
    ],
  ])
  themeTweaks: LocalThemeTweakInput[] = []

  async readLocalInput(): Promise<LocalSyncInput> {
    return {
      settings: structuredClone(this.settings),
      commandsRoles: [...this.commandsRoles.values()].map((item) => structuredClone(item)),
      themeTweaks: structuredClone(this.themeTweaks),
      mcp: { servers: [] },
      workflows: [],
    }
  }

  async applyRemoteChanges(batch: SyncApplyBatch): Promise<void> {
    if (Object.keys(batch.settings).length > 0) {
      this.settings = applyPortableSettings(this.settings, batch.settings)
    }
    for (const u of batch.upserts) {
      if (u.domain === 'commands-roles') {
        const val = u.value as LocalCommandRoleInput
        this.commandsRoles.set(val.id, val)
      }
    }
    for (const d of batch.deletes) {
      if (d.domain === 'commands-roles') {
        this.commandsRoles.delete(d.itemId.replace(/^(?:command|role):/, ''))
      }
    }
  }

  async restoreBackupState(snapshot: ExportedSyncItems): Promise<void> {
    this.settings = applyPortableSettings(this.settings, snapshot.settings)
    this.commandsRoles.clear()
    for (const item of Object.values(snapshot['commands-roles'])) {
      this.commandsRoles.set(item.id, {
        id: item.id,
        kind: item.kind,
        name: item.name,
        content: item.content,
      })
    }
  }
}

/**
 * 运行在 QuickJS 沙箱内的零知识内存存储后端插件脚本：
 * - 实现全部 6 个 `sync.*` 事件；
 * - 刻意每次 `sync.listItems` 最多返回 1 条并设置 `hasMore: true`，顺带测试宿主自动分页；
 * - 通过 `exports.dumpObserved()` 暴露插件实际见到的全部入参用于零知识断言。
 */
const MOCK_WEBDAV_PLUGIN_SCRIPT = `
  let generation = 1
  let nextRevision = 1
  const items = new Map()
  const observedPuts = []

  const keyOf = (domain, itemId) => domain + '\\0' + itemId
  const calcUsedBytes = () => {
    let sum = 0
    for (const entry of items.values()) {
      if (!entry.deleted) sum += entry.sizeBytes
    }
    return sum
  }
  const approxDecodedBytes = (b64) => {
    const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0
    return Math.max(0, Math.floor((b64.length * 3) / 4) - padding)
  }

  kettu.on('sync.getStatus', () => ({
    generation,
    nextRevision,
    itemCount: [...items.values()].filter((it) => !it.deleted).length,
    usedBytes: calcUsedBytes(),
    quotaBytes: null,
  }))

  kettu.on('sync.listItems', (req) => {
    const since = req.sinceRevision || 0
    const all = [...items.values()]
      .filter((it) => it.revision > since)
      .sort((a, b) => a.revision - b.revision)
    // 故意按每页 1 条分页，验证 PluginSyncStorageBackend 的 hasMore 自动续拉
    const pageSize = Math.min(req.limit || 1, 1)
    const slice = all.slice(0, pageSize)
    const latestRevision = slice.length > 0 ? slice[slice.length - 1].revision : Math.max(since, nextRevision - 1)
    return {
      generation,
      latestRevision,
      hasMore: all.length > slice.length,
      items: slice.map(({ ciphertextBase64, ...meta }) => meta),
    }
  })

  kettu.on('sync.getItem', (req) => {
    const entry = items.get(keyOf(req.domain, req.itemId))
    if (!entry) return null
    return { ...entry }
  })

  kettu.on('sync.putItem', (req) => {
    observedPuts.push({ ...req })
    const key = keyOf(req.domain, req.itemId)
    const existing = items.get(key)
    if (req.expectedEtag === null && existing && !existing.deleted) {
      return {
        ok: false,
        conflict: true,
        currentEtag: existing.etag,
        currentRevision: existing.revision,
      }
    }
    if (typeof req.expectedEtag === 'string' && existing && !existing.deleted && existing.etag !== req.expectedEtag) {
      return {
        ok: false,
        conflict: true,
        currentEtag: existing.etag,
        currentRevision: existing.revision,
      }
    }
    const revision = nextRevision++
    const etag = '"rev-' + revision + '-' + req.itemId + '"'
    const sizeBytes = approxDecodedBytes(req.ciphertextBase64)
    const updatedAt = Date.now()
    items.set(key, {
      domain: req.domain,
      itemId: req.itemId,
      revision,
      etag,
      schemaVersion: req.schemaVersion,
      sizeBytes,
      deleted: false,
      tombstoneExpiresAt: null,
      deviceId: req.deviceId || null,
      updatedAt,
      ciphertextBase64: req.ciphertextBase64,
    })
    return { ok: true, revision, etag, sizeBytes, updatedAt }
  })

  kettu.on('sync.deleteItem', (req) => {
    const key = keyOf(req.domain, req.itemId)
    const existing = items.get(key)
    if (typeof req.expectedEtag === 'string' && existing && !existing.deleted && existing.etag !== req.expectedEtag) {
      return {
        ok: false,
        conflict: true,
        currentEtag: existing.etag,
        currentRevision: existing.revision,
      }
    }
    const revision = nextRevision++
    const etag = '"del-' + revision + '"'
    const tombstoneExpiresAt = Date.now() + 86400000
    items.set(key, {
      domain: req.domain,
      itemId: req.itemId,
      revision,
      etag,
      schemaVersion: existing ? existing.schemaVersion : 1,
      sizeBytes: 0,
      deleted: true,
      tombstoneExpiresAt,
      deviceId: req.deviceId || null,
      updatedAt: Date.now(),
      ciphertextBase64: '',
    })
    return { ok: true, revision, etag, tombstoneExpiresAt }
  })

  kettu.on('sync.resetVault', () => {
    items.clear()
    generation += 1
    nextRevision = 1
    return { generation, nextRevision, updatedAt: Date.now() }
  })

  exports.dumpObserved = () => observedPuts
`

function createSandboxDispatcher(
  plugins: Record<string, { decl: PluginSyncBackendDecl; source: string }>,
  forward: (pluginId: string, name: string, args: unknown[]) => Promise<unknown> = async () => null,
) {
  const scripts = new Map<string, string>()
  const decls = new Map<string, PluginSyncBackendDecl>()
  const manager = new PluginManager({
    engine,
    functions: HOST_FUNCTIONS,
    forward,
    readScript: async (file) => scripts.get(file)!,
    log: () => {},
    onStatus: () => {},
    limits: { callMs: 2_000, answerMs: 5_000, memoryBytes: 32 * 1024 * 1024 },
  })
  const specs = new Map<string, PluginScript>()
  for (const [pluginId, cfg] of Object.entries(plugins)) {
    const scriptPath = `/${pluginId}.js`
    scripts.set(scriptPath, cfg.source)
    decls.set(pluginId, cfg.decl)
    specs.set(pluginId, {
      id: pluginId,
      scriptPath,
      activation: [syncBackendTrigger(cfg.decl.id)],
    })
  }
  const dispatcher = new PluginSyncBackendDispatcher({
    client: {
      activate: (pluginId, trigger) => manager.activate(specs.get(pluginId)!, trigger),
      hookReply: (pluginId, name, payload, deadline) =>
        manager.hook(pluginId, name, payload, deadline),
    },
    syncBackendOf: (pluginId) => decls.get(pluginId) ?? null,
    log: () => {},
  })
  return { manager, dispatcher, decls }
}

describe('第三方 syncBackend 插件端到端闭环（Free 账号免 Pro + 零知识 + 严格校验）', () => {
  it('Free 账号选中第三方插件后端完成初始化、加密上传、分页增量拉取、冲突检测、重置加密库与动态刷新', async () => {
    const pluginId = 'p112233445566'
    const backendId = pluginSyncBackendId(pluginId, 'webdav')
    const { manager, dispatcher } = createSandboxDispatcher({
      [pluginId]: {
        decl: { id: 'webdav', title: { en: 'WebDAV Vault' } },
        source: MOCK_WEBDAV_PLUGIN_SCRIPT,
      },
    })

    let pluginEnabled = true
    const listPluginBackends = (): ConfigSyncBackendOption[] =>
      pluginEnabled
        ? [
            {
              id: backendId,
              name: 'WebDAV Vault',
              kind: 'plugin',
              pluginId,
              description: 'Zero-knowledge WebDAV backend',
              requiresPro: false,
            },
          ]
        : []

    const unusedOfficialBackend: SyncStorageBackend = {
      id: 'kettu-cloud',
      status: async () => ({
        enabled: false,
        vaultGeneration: 1,
        cursor: 0,
        usedBytes: 0,
        quotaBytes: 0,
      }),
      list: async () => ({ vaultGeneration: 1, nextCursor: 0, items: [] }),
      get: async () => null,
      put: async () => ({ ok: false, reason: 'vault_generation_mismatch', serverGeneration: 1 }),
      delete: async () => ({ ok: false, reason: 'vault_generation_mismatch', serverGeneration: 1 }),
      reset: async () => ({ vaultGeneration: 1, usedBytes: 0 }),
    }
    const createBackend = (id: string) => {
      if (id === 'kettu-cloud') return unusedOfficialBackend
      if (id !== backendId) throw new Error(`Unexpected backend ${id}`)
      return new PluginSyncStorageBackend({
        backendId: id,
        invoke: (call) => dispatcher.invoke(call),
      })
    }

    const dirA = await mkdtemp(join(tmpdir(), 'kettu-sync-plugin-a-'))
    const dirB = await mkdtemp(join(tmpdir(), 'kettu-sync-plugin-b-'))
    tempDirs.push(dirA, dirB)

    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()
    const adapterA = new MemoryLocalAdapter()
    const adapterB = new MemoryLocalAdapter()
    adapterB.settings = { appearance: { theme: 'default-light', zoom: 0 } }
    adapterB.commandsRoles.clear()

    const serviceA = new ConfigSyncService({
      userDataPath: dirA,
      getDeviceId: () => 'dev-free-a',
      getDeviceName: () => 'MacBook A',
      getAccountStatus: () => makeFreeAccount(),
      isCloudEnabled: () => true,
      getAccessToken: async () => 'free-token',
      keyStore: keyStoreA,
      adapter: adapterA,
      listPluginBackends,
      createBackend,
    })
    await serviceA.start()

    // 1. Free 账号已解除 Pro 限制，初始处于 onboarding 态且可直接切换至第三方插件后端
    const initialState = await serviceA.getState()
    expect(initialState.plan).toBe('free')
    expect(resolveSyncPageMode(initialState)).toBe('onboarding')
    expect(resolveFreePluginBackendRowState(initialState)).toMatchObject({
      hasInstalledPlugins: true,
      selectedBackendId: '',
    })
    expect(initialState.availableBackends).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: backendId,
          kind: 'plugin',
          pluginId,
          requiresPro: false,
        }),
      ]),
    )

    // 2. 选中第三方插件后端后保持 onboarding 态，随后完成零知识加密上传进入 active 态
    const selectedState = await serviceA.setBackend(backendId)
    expect(resolveSyncPageMode(selectedState)).toBe('onboarding')
    expect(shouldShowOnboardingBackendRow(selectedState)).toBe(true)

    const { state: enabledState, recovery } = await serviceA.enableFresh()
    const recoveryCode = recovery.recoveryCode
    expect(enabledState.enabled).toBe(true)
    expect(enabledState.backendId).toBe(backendId)
    expect(enabledState.status).toBe('idle')
    expect(enabledState.lastSyncAt).not.toBeNull()
    expect(resolveSyncPageMode(enabledState)).toBe('active')
    expect(recoveryCode.length).toBeGreaterThan(20)

    // 3. 零知识核查：插件侧仅收到合法 Base64 密文，绝不含明文配置或主密钥
    const loadedKeyA = await keyStoreA.loadKey('acc_free_plugin')
    expect(loadedKeyA).not.toBeNull()
    const masterKeyHex = Buffer.from(loadedKeyA!.masterKey).toString('hex')
    const masterKeyB64 = Buffer.from(loadedKeyA!.masterKey).toString('base64')
    const observedPuts = (await manager.call(pluginId, 'dumpObserved', [], 'call')) as Array<{
      domain: string
      itemId: string
      ciphertextBase64: string
    }>
    expect(observedPuts.length).toBeGreaterThanOrEqual(2)
    for (const put of observedPuts) {
      const serialized = JSON.stringify(put)
      expect(serialized).not.toContain('solarized-secret-theme')
      expect(serialized).not.toContain('TOP_SECRET_DEPLOY_PLAYBOOK_PLAINTEXT')
      expect(serialized).not.toContain(masterKeyHex)
      expect(serialized).not.toContain(masterKeyB64)
      const rawBytes = Buffer.from(put.ciphertextBase64, 'base64')
      expect(rawBytes.toString('utf8')).not.toContain('solarized-secret-theme')
      expect(rawBytes.toString('utf8')).not.toContain('TOP_SECRET_DEPLOY_PLAYBOOK_PLAINTEXT')
    }

    // 4. 第二台 Free 账号设备选中同一插件后端并用恢复码恢复 + 自动分页增量拉取（hasMore 分页）
    const serviceB = new ConfigSyncService({
      userDataPath: dirB,
      getDeviceId: () => 'dev-free-b',
      getDeviceName: () => 'MacBook B',
      getAccountStatus: () => makeFreeAccount(),
      isCloudEnabled: () => true,
      getAccessToken: async () => 'free-token',
      keyStore: keyStoreB,
      adapter: adapterB,
      listPluginBackends,
      createBackend,
    })
    await serviceB.start()
    const selectedB = await serviceB.setBackend(backendId)
    expect(resolveSyncPageMode(selectedB)).toBe('onboarding')
    const restoredState = await serviceB.restoreWithRecoveryCode(recoveryCode)
    expect(restoredState.enabled).toBe(true)
    expect(restoredState.status).toBe('idle')
    expect(restoredState.lastSyncAt).not.toBeNull()
    expect(resolveSyncPageMode(restoredState)).toBe('active')
    expect(adapterB.settings).toMatchObject({
      appearance: { theme: 'solarized-secret-theme', zoom: 1 },
    })
    expect(adapterB.commandsRoles.get('deploy')?.content).toBe(
      'TOP_SECRET_DEPLOY_PLAYBOOK_PLAINTEXT',
    )

    // 5. 并发冲突检测：设备 A 与设备 B 分别修改同一命令内容，A 先推送后 B 同步触发冲突（etag_mismatch）
    adapterA.commandsRoles.set('deploy', {
      id: 'deploy',
      kind: 'command',
      name: 'deploy',
      content: 'Edit from device A',
    })
    await serviceA.syncNow()

    adapterB.commandsRoles.set('deploy', {
      id: 'deploy',
      kind: 'command',
      name: 'deploy',
      content: 'Concurrent edit from device B',
    })
    const afterConflictB = await serviceB.syncNow()
    expect(afterConflictB.conflicts.length).toBeGreaterThanOrEqual(1)
    expect(afterConflictB.conflicts[0]).toMatchObject({
      domain: 'commands-roles',
    })

    // 6. 重置加密库：触发 sync.resetVault 递增代次清空远端，且页面回退到 onboarding 态等待重新初始化
    const afterReset = await serviceA.resetCloudVault()
    expect(afterReset.vaultGeneration).toBe(2)
    expect(resolveSyncPageMode(afterReset)).toBe('onboarding')

    // 7. 插件禁用后调用 onPluginBackendsChanged()，availableBackends 实时移除该插件后端；切回官方后端后 Free 账号仍可直接进入 onboarding 态
    const observedStates: ConfigSyncState[] = []
    serviceA.onChange((s) => observedStates.push(s))
    pluginEnabled = false
    await serviceA.onPluginBackendsChanged()
    const afterDisable = observedStates.at(-1)!
    expect(afterDisable.availableBackends.some((b) => b.id === backendId)).toBe(false)
    expect(resolveSyncPageMode(afterDisable)).toBe('onboarding')
    expect(resolveFreePluginBackendRowState(afterDisable).hasInstalledPlugins).toBe(false)

    const backToOfficial = await serviceA.setBackend('kettu-cloud')
    expect(backToOfficial.backendId).toBe('kettu-cloud')
    expect(backToOfficial.status).not.toBe('pro_required')
    expect(resolveSyncPageMode(backToOfficial)).toBe('onboarding')

    serviceA.stop()
    serviceB.stop()
    manager.clear()
  })

  it('严格校验拦截非法 domain、超过 2 MiB 密文、非法返回结构与插件抛错而不崩主进程', async () => {
    const pluginId = 'paabbccddeeff'
    const backendId = pluginSyncBackendId(pluginId, 'faulty')
    const { manager, dispatcher } = createSandboxDispatcher({
      [pluginId]: {
        decl: { id: 'faulty', title: { en: 'Faulty Backend' } },
        source: `
          kettu.on('sync.getStatus', () => ({
            generation: -5,
            nextRevision: 'bad',
            itemCount: 0,
            usedBytes: 0,
            quotaBytes: null,
          }))
          kettu.on('sync.listItems', () => ({
            generation: 1,
            latestRevision: 1,
            hasMore: false,
            items: [{
              domain: 'hacked_unknown_domain',
              itemId: 'x',
              revision: 1,
              etag: '"1"',
              schemaVersion: 1,
              sizeBytes: 4,
              deleted: false,
              tombstoneExpiresAt: null,
              deviceId: null,
              updatedAt: 1,
            }],
          }))
          kettu.on('sync.getItem', (req) => {
            if (req.itemId === 'huge') {
              return {
                domain: 'settings',
                itemId: 'huge',
                revision: 1,
                etag: '"huge"',
                schemaVersion: 1,
                sizeBytes: 10,
                deleted: false,
                tombstoneExpiresAt: null,
                deviceId: null,
                updatedAt: 1,
                ciphertextBase64: 'A'.repeat(${PLUGIN_SYNC_LIMITS.maxCiphertextBase64Bytes + 4}),
              }
            }
            if (req.itemId === 'boom') {
              throw new Error('Upstream WebDAV 503')
            }
            return null
          })
        `,
      },
    })

    // 1. 非法 status 返回结构 -> invalid_response
    const badStatus = await dispatcher.invoke({
      backendId,
      action: 'getStatus',
      payload: {},
    })
    expect(badStatus).toMatchObject({ ok: false, code: 'invalid_response' })

    // 2. listItems 返回非白名单 domain -> invalid_response
    const badDomainResp = await dispatcher.invoke({
      backendId,
      action: 'listItems',
      payload: { sinceRevision: 0 },
    })
    expect(badDomainResp).toMatchObject({ ok: false, code: 'invalid_response' })

    // 3. 入参携带非法 domain -> 直接在预检阶段拦截 invalid_params
    const badDomainReq = await dispatcher.invoke({
      backendId,
      action: 'getItem',
      payload: { domain: 'not-a-domain' as unknown as 'settings', itemId: 'k' },
    })
    expect(badDomainReq).toMatchObject({ ok: false, code: 'invalid_params' })

    // 4. 入参密文 Base64 超过 2 MiB -> 预检拦截 invalid_params
    const hugePutReq = await dispatcher.invoke({
      backendId,
      action: 'putItem',
      payload: {
        domain: 'settings',
        itemId: 'big',
        generation: 1,
        expectedEtag: null,
        schemaVersion: 1,
        ciphertextBase64: 'A'.repeat(PLUGIN_SYNC_LIMITS.maxCiphertextBase64Bytes + 4),
      },
    } as PluginSyncBackendCall)
    expect(hugePutReq).toMatchObject({ ok: false, code: 'invalid_params' })

    // 5. 插件返回超过 2 MiB 的密文 Base64 -> invalid_response（且沙箱进程不崩）
    const hugeGetResp = await dispatcher.invoke({
      backendId,
      action: 'getItem',
      payload: { domain: 'settings', itemId: 'huge' },
    })
    expect(hugeGetResp.ok).toBe(false)

    // 6. 插件抛错 -> 安全收敛为清晰错误消息
    const boomResp = await dispatcher.invoke({
      backendId,
      action: 'getItem',
      payload: { domain: 'settings', itemId: 'boom' },
    })
    expect(boomResp).toMatchObject({ ok: false })
    expect((boomResp as { ok: false; message: string }).message).toContain('Upstream WebDAV 503')

    // 7. getItem 返回 null（合法表示不存在）-> ok: true, result: null
    const missingResp = await dispatcher.invoke({
      backendId,
      action: 'getItem',
      payload: { domain: 'settings', itemId: 'nonexistent' },
    })
    expect(missingResp).toEqual({ ok: true, result: null })

    // 8. 未注册处理器的事件（resetVault）-> 清晰错误而不崩
    const unhandledResp = await dispatcher.invoke({
      backendId,
      action: 'resetVault',
      payload: {},
    })
    expect(unhandledResp).toMatchObject({ ok: false })

    manager.clear()
  })

  it('passes on that the server refused the sign-in, which the plugin only tells in words (#9724)', async () => {
    const pluginId = 'p112233445566'
    const statuses: number[] = []
    const fetchCall = networkFetch(
      async () => ({ status: statuses.shift()!, headers: {}, body: '' }),
      { answered: (id, status) => dispatcher.noteAnswer(id, status) },
    )
    const { dispatcher } = createSandboxDispatcher(
      {
        [pluginId]: {
          decl: { id: 'webdav', title: { en: 'WebDAV Vault' } },
          source: `
            kettu.on('sync.getStatus', async () => {
              let res = await kettu.call('network.fetch', 'https://dav.example.com/manifest')
              if (res.status === 409) res = await kettu.call('network.fetch', 'https://dav.example.com/again')
              if (res.status !== 200) throw new Error('WebDAV failed')
              return { generation: 1, nextRevision: 1, itemCount: 0, usedBytes: 0, quotaBytes: null }
            })
            kettu.on('sync.resetVault', () => { throw new Error('No network was asked') })
          `,
        },
      },
      async (id, _, args) =>
        fetchCall.run({ pluginId: id, permissions: ['network:*.example.com'] }, args),
    )
    const backend = new PluginSyncStorageBackend({
      backendId: pluginSyncBackendId(pluginId, 'webdav'),
      invoke: (call) => dispatcher.invoke(call),
    })
    statuses.push(401)
    await expect(backend.status()).rejects.toMatchObject({
      code: 'unauthorized',
      status: 401,
      message: 'WebDAV failed',
    })
    // Another call's answer says nothing about this one.
    const reset = await backend.reset().catch((error: unknown) => error)
    expect(reset).toMatchObject({ code: 'http_error', status: undefined })
    statuses.push(409, 401)
    await expect(backend.status()).rejects.toMatchObject({ status: 401 })
    statuses.push(503)
    await expect(backend.status()).rejects.toMatchObject({ code: 'http_error', status: 503 })
    statuses.push(200)
    expect(await backend.status()).toMatchObject({ vaultGeneration: 1 })
  })

  it('disposes active manager, stops peer sync, and blocks startup construction when selected plugin backend is disabled or removed (#7296)', async () => {
    const pluginId = 'p112233445577'
    const backendId = pluginSyncBackendId(pluginId, 'webdav')
    const { manager, dispatcher, decls } = createSandboxDispatcher({
      [pluginId]: {
        decl: { id: 'webdav', title: { en: 'WebDAV Vault' } },
        source: MOCK_WEBDAV_PLUGIN_SCRIPT,
      },
    })
    const originalDecl = decls.get(pluginId)!

    let pluginEnabled = true
    let invokeCount = 0
    const createdBackendIds: string[] = []

    const listPluginBackends = (): ConfigSyncBackendOption[] =>
      pluginEnabled
        ? [
            {
              id: backendId,
              name: 'WebDAV Vault',
              kind: 'plugin',
              pluginId,
              description: 'Zero-knowledge WebDAV backend',
              requiresPro: false,
            },
          ]
        : []

    const officialBackend: SyncStorageBackend = {
      id: 'kettu-cloud',
      status: async () => ({
        enabled: true,
        vaultGeneration: 1,
        cursor: 0,
        usedBytes: 0,
        quotaBytes: 1024 * 1024,
      }),
      list: async () => ({ vaultGeneration: 1, nextCursor: 0, items: [] }),
      get: async () => null,
      put: async () => ({
        ok: true,
        etag: '"off-1"',
        revision: 1,
        updatedAt: Date.now(),
        vaultGeneration: 1,
        usedBytes: 0,
      }),
      delete: async () => ({
        ok: true,
        revision: 1,
        updatedAt: Date.now(),
        vaultGeneration: 1,
        usedBytes: 0,
      }),
      reset: async () => ({ vaultGeneration: 2, usedBytes: 0 }),
    }

    const createBackend = (id: string): SyncStorageBackend => {
      createdBackendIds.push(id)
      if (id === 'kettu-cloud') return officialBackend
      return createInstalledPluginSyncBackend({
        backendId: id,
        availableBackends: listPluginBackends().map((item) => ({ id: item.id })),
        invoke: (call) => {
          invokeCount += 1
          return dispatcher.invoke(call)
        },
      })
    }

    // Direct factory guard rejects missing or malformed plugin backend IDs.
    expect(() =>
      createInstalledPluginSyncBackend({
        backendId,
        availableBackends: [],
        invoke: (call) => dispatcher.invoke(call),
      }),
    ).toThrow(/not installed or enabled/)
    expect(() =>
      createInstalledPluginSyncBackend({
        backendId: 'plugin:invalid',
        availableBackends: [{ id: 'plugin:invalid' }],
        invoke: (call) => dispatcher.invoke(call),
      }),
    ).toThrow(/Unsupported sync storage backend/)

    const dir = await mkdtemp(join(tmpdir(), 'kettu-sync-plugin-removed-'))
    tempDirs.push(dir)
    const keyStore = new InMemorySyncKeyStore()
    const adapter = new MemoryLocalAdapter()

    const service = new ConfigSyncService({
      userDataPath: dir,
      getDeviceId: () => 'dev-a',
      getDeviceName: () => 'MacBook A',
      getAccountStatus: () => makeFreeAccount(),
      isCloudEnabled: () => true,
      getAccessToken: async () => 'free-token',
      keyStore,
      adapter,
      listPluginBackends,
      createBackend,
    })

    try {
      await service.start()
      await service.setBackend(backendId)
      const { state: activeState } = await service.enableFresh()
      expect(activeState.enabled).toBe(true)
      expect(activeState.status).toBe('idle')
      expect(activeState.backendId).toBe(backendId)
      expect(activeState.lastSyncAt).not.toBeNull()
      expect(isConfiguredSyncBackendAvailable(activeState)).toBe(true)

      const observed: ConfigSyncState[] = []
      service.onChange((s) => observed.push(s))

      // Disable the active plugin backend and notify the sync service.
      pluginEnabled = false
      decls.delete(pluginId)
      invokeCount = 0
      await service.onPluginBackendsChanged()

      const afterDisable = observed.at(-1)!
      expect(afterDisable.backendId).toBe(backendId)
      expect(afterDisable.availableBackends.some((b) => b.id === backendId)).toBe(false)
      expect(afterDisable.enabled).toBe(false)
      expect(afterDisable.status).toBe('error')
      expect(afterDisable.error).toContain(
        `Sync backend plugin "${backendId}" is not installed or enabled`,
      )
      expect(afterDisable.lastSyncAt).toBeNull()
      expect(isConfiguredSyncBackendAvailable(afterDisable)).toBe(false)
      expect(resolveSyncPageMode(afterDisable)).toBe('active')
      expect(shouldShowOnboardingBackendRow(afterDisable)).toBe(true)

      // Incoming peer notifications must not invoke the removed backend.
      service.handleIncomingPeerNotification({
        accountId: 'acc_free_plugin',
        sourceDeviceId: 'dev-peer',
        vaultGeneration: 1,
        sentAt: Date.now(),
        changes: [
          {
            domain: 'settings',
            itemId: 'appearance',
            revision: 99,
            deleted: false,
            updatedAt: Date.now(),
          },
        ],
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(invokeCount).toBe(0)

      // Explicit sync actions must fail fast without calling the removed plugin backend.
      await expect(service.syncNow()).rejects.toThrow(/not installed or enabled/)
      await expect(service.setEnabled(true)).rejects.toThrow(/not installed or enabled/)
      await expect(service.resetCloudVault()).rejects.toThrow(/not installed or enabled/)
      expect(invokeCount).toBe(0)

      // Restarting while the plugin is still absent must not construct a backend for it and must
      // report the same unavailable state.
      service.stop()
      createdBackendIds.length = 0

      const restarted = new ConfigSyncService({
        userDataPath: dir,
        getDeviceId: () => 'dev-a',
        getDeviceName: () => 'MacBook A',
        getAccountStatus: () => makeFreeAccount(),
        isCloudEnabled: () => true,
        getAccessToken: async () => 'free-token',
        keyStore,
        adapter,
        listPluginBackends,
        createBackend,
      })

      try {
        await restarted.start()
        expect(createdBackendIds).toEqual([])

        const restartedState = await restarted.getState()
        expect(restartedState.backendId).toBe(backendId)
        expect(restartedState.enabled).toBe(false)
        expect(restartedState.status).toBe('error')
        expect(restartedState.error).toContain(
          `Sync backend plugin "${backendId}" is not installed or enabled`,
        )
        expect(createdBackendIds).toEqual([])
        await expect(restarted.syncNow()).rejects.toThrow(/not installed or enabled/)
        expect(invokeCount).toBe(0)

        // When the plugin finishes loading later or is re-enabled, sync recovers without losing
        // persisted config.
        pluginEnabled = true
        decls.set(pluginId, originalDecl)
        await restarted.onPluginBackendsChanged()
        const recovered = await restarted.getState()
        expect(recovered.enabled).toBe(true)
        expect(recovered.status).toBe('idle')
        expect(recovered.error).toBeNull()
        expect(createdBackendIds).toEqual([backendId])

        const syncedAfterRecovery = await restarted.syncNow()
        expect(syncedAfterRecovery.status).toBe('idle')
        expect(invokeCount).toBeGreaterThan(0)

        // Disabling again and switching to a replacement backend clears the unavailable error.
        pluginEnabled = false
        decls.delete(pluginId)
        invokeCount = 0
        await restarted.onPluginBackendsChanged()
        const unavailableAgain = await restarted.getState()
        expect(unavailableAgain.enabled).toBe(false)
        expect(unavailableAgain.status).toBe('error')

        const switched = await restarted.setBackend('kettu-cloud')
        expect(switched.backendId).toBe('kettu-cloud')
        expect(switched.enabled).toBe(true)
        expect(switched.status).toBe('idle')
        expect(switched.error).toBeNull()
        expect(invokeCount).toBe(0)
      } finally {
        restarted.stop()
      }
    } finally {
      service.stop()
      manager.clear()
    }
  })

  it('surfaces quota_exceeded through ConfigSyncService when an item exceeds the plugin backend ciphertext limit (#7673)', async () => {
    const pluginId = 'p5566778899aa'
    const backendId = pluginSyncBackendId(pluginId, 'webdav')
    const { manager, dispatcher } = createSandboxDispatcher({
      [pluginId]: {
        decl: { id: 'webdav', title: { en: 'WebDAV Vault' } },
        source: MOCK_WEBDAV_PLUGIN_SCRIPT,
      },
    })

    const putActions: PluginSyncBackendCall[] = []
    const dir = await mkdtemp(join(tmpdir(), 'kettu-sync-plugin-quota-'))
    tempDirs.push(dir)
    const keyStore = new InMemorySyncKeyStore()
    const adapter = new MemoryLocalAdapter()
    let clock = 1_706_400_000_000

    const service = new ConfigSyncService({
      userDataPath: dir,
      getDeviceId: () => 'dev-plugin-quota',
      getDeviceName: () => 'MacBook Quota',
      getAccountStatus: () => makeFreeAccount(),
      isCloudEnabled: () => true,
      getAccessToken: async () => 'free-token',
      keyStore,
      adapter,
      now: () => (clock += 100),
      listPluginBackends: () => [
        {
          id: backendId,
          name: 'WebDAV Vault',
          kind: 'plugin',
          pluginId,
          description: 'Zero-knowledge WebDAV backend',
          requiresPro: false,
        },
      ],
      createBackend: (id) => {
        if (id === 'kettu-cloud') {
          return {
            id: 'kettu-cloud',
            status: async () => ({
              enabled: false,
              vaultGeneration: 1,
              cursor: 0,
              usedBytes: 0,
              quotaBytes: 0,
            }),
            list: async () => ({ vaultGeneration: 1, nextCursor: 0, items: [] }),
            get: async () => null,
            put: async () => ({
              ok: false,
              reason: 'vault_generation_mismatch',
              serverGeneration: 1,
            }),
            delete: async () => ({
              ok: false,
              reason: 'vault_generation_mismatch',
              serverGeneration: 1,
            }),
            reset: async () => ({ vaultGeneration: 1, usedBytes: 0 }),
          }
        }
        if (id !== backendId) throw new Error(`Unexpected backend ${id}`)
        return new PluginSyncStorageBackend({
          backendId: id,
          invoke: (call) => {
            if (call.action === 'putItem') putActions.push(call)
            return dispatcher.invoke(call)
          },
        })
      },
    })

    try {
      await service.start()
      await service.setBackend(backendId)
      const { state: initial } = await service.enableFresh()
      expect(initial.status).toBe('idle')
      expect(initial.error).toBeNull()
      expect(initial.lastSyncAt).not.toBeNull()
      const baselineLastSyncAt = initial.lastSyncAt!

      // Add a theme tweak with a 1.3 MB PNG asset whose encrypted Base64 payload exceeds
      // PLUGIN_SYNC_LIMITS.maxCiphertextBase64Bytes (2 MiB).
      const oversizedPng = Buffer.alloc(1_300_000)
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(oversizedPng, 0)
      adapter.themeTweaks = [
        {
          themeId: 'kettu',
          tweak: { version: 1 },
          cssText: 'body { background-image: url("assets/tweaks/bg.png"); }',
          assets: [{ path: 'assets/tweaks/bg.png', dataBase64: oversizedPng.toString('base64') }],
        },
      ]
      putActions.length = 0

      const failedState = await service.syncNow()
      expect(putActions).toHaveLength(0)
      expect(failedState.status).toBe('error')
      expect(failedState.error).toContain('quota exceeded')
      expect(failedState.error).toContain('themes/tweak:kettu')
      expect(failedState.error).toContain('2.0 MB')
      expect(failedState.error).toContain('plugin sync backend size limit')
      expect(failedState.lastSyncAt).toBe(baselineLastSyncAt)
      expect(failedState.quotaBytes).toBe(PLUGIN_SYNC_LIMITS.maxCiphertextBase64Bytes)
      expect(resolveSyncMasterStatusRowView(failedState)).toMatchObject({
        dotTone: 'danger',
        headline: 'error',
      })

      // Shrinking the item below the limit allows the pending upload to succeed cleanly.
      adapter.themeTweaks = [
        {
          themeId: 'kettu',
          tweak: { version: 1 },
          cssText: '/* trimmed tweak */',
        },
      ]
      const recoveredState = await service.syncNow()
      expect(putActions).toHaveLength(1)
      expect(recoveredState.status).toBe('idle')
      expect(recoveredState.error).toBeNull()
      expect(recoveredState.lastSyncAt).toBeGreaterThan(baselineLastSyncAt)
      expect(resolveSyncMasterStatusRowView(recoveredState)).toMatchObject({
        dotTone: 'ok',
      })
    } finally {
      service.stop()
      manager.clear()
    }
  })
})
