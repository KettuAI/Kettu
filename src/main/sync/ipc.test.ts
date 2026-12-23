// 配置 E2EE 云同步主进程编排服务（ConfigSyncService）与 IPC 安全校验（registerConfigSyncIpc）集成单测，
// 覆盖：全新开启与恢复码导出/恢复、Noise 6 位 SAS 密钥转交、S6 门禁审批、并发冲突三策略、
// 本地快照回滚、重置加密库、Free/SignedOut 降级、非法 IPC 参数拦截与远程主机只读安全边界。

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AccountStatus } from '@shared/account'
import {
  isValidSyncItemId,
  resolveSyncHandoffDialogView,
  resolveSyncPageMode,
  type ConfigSyncDomain,
  type ConfigSyncState,
  type SyncDeleteResult,
  type SyncPutResult,
  type SyncRemoteGetResult,
  type SyncRemoteItemMeta,
  type SyncRemoteStatus,
  type SyncStorageBackend,
} from '@shared/config-sync'
import type { MarketServer } from '@shared/marketplace'
import { isPortError } from '@shared/port-rpc'
import { readOnlyHostKeys } from '@shared/remote/host-admin'
import { generateKeyPair } from '@shared/remote/noise'
import { ActivityLog } from '../../remote-host/activity'
import { HostClient } from '../../remote-host/client'
import { DataLaneRouter } from '../../remote-host/data-lane'
import { DeviceStore } from '../../remote-host/devices'
import { HostStore } from '../../remote-host/hosts'
import { PairingCodes } from '../../remote-host/pairing'
import { RemoteServer } from '../../remote-host/server'
import { SyncRelayService } from '../../remote-host/sync-relay'
import { memoryPorts, memoryTransports } from '../../remote-host/testing/memory'
import { SyncBackendError } from './cloud-backend'
import { encodeKeyHandoff, InMemorySyncKeyStore, masterKeyFingerprint } from './crypto'
import { registerConfigSyncIpc, type SafeConfigSyncHandle } from './ipc'
import { ConfigSyncManager, type LocalSyncAdapter, type SyncApplyBatch } from './manager'
import {
  applyPortableSettings,
  type ExportedSyncItems,
  type LocalCommandRoleInput,
  type LocalSyncInput,
  type LocalWorkflowInput,
} from './provider'
import { OwnRelayCapabilities } from '../webhook-route'
import {
  ConfigSyncService,
  ConfigSyncServiceError,
  resolveConfigSyncPlan,
  resolveOwnRelaySyncConfig,
} from './service'

/** 内存版零知识密文库后端，完整模拟 ETag 乐观锁、代次隔离与重置操作。 */
class FakeCloudVaultBackend implements SyncStorageBackend {
  readonly id = 'kettu-cloud'
  vaultGeneration = 1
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

  private key(domain: ConfigSyncDomain, itemId: string): string {
    return `${domain}\0${itemId}`
  }

  private assertValidItemId(itemId: string): void {
    if (!isValidSyncItemId(itemId)) {
      throw new SyncBackendError('http_error', 'Invalid sync itemId.', { status: 400 })
    }
  }

  private usedBytes(): number {
    let total = 0
    for (const entry of this.store.values()) {
      if (!entry.deleted && entry.ciphertext) total += entry.ciphertext.byteLength
    }
    return total
  }

  async status(): Promise<SyncRemoteStatus> {
    return {
      enabled: true,
      vaultGeneration: this.vaultGeneration,
      cursor: this.revision,
      usedBytes: this.usedBytes(),
      quotaBytes: 20 * 1024 * 1024 * 1024,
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
    const entry = this.store.get(this.key(domain, itemId))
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
    if (params.vaultGeneration !== this.vaultGeneration) {
      return {
        ok: false,
        reason: 'vault_generation_mismatch',
        serverGeneration: this.vaultGeneration,
      }
    }
    const existing = this.store.get(this.key(params.domain, params.itemId))
    if (params.ifNoneMatch === '*' && existing && !existing.deleted) {
      return { ok: false, reason: 'etag_mismatch', currentEtag: existing.etag }
    }
    if (params.ifMatch && existing && !existing.deleted && existing.etag !== params.ifMatch) {
      return { ok: false, reason: 'etag_mismatch', currentEtag: existing.etag }
    }
    this.revision += 1
    const etag = `"${createHash('sha256').update(params.ciphertext).digest('hex').slice(0, 16)}-${this.revision}"`
    const updatedAt = Date.now()
    this.store.set(this.key(params.domain, params.itemId), {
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
    if (params.vaultGeneration !== this.vaultGeneration) {
      return {
        ok: false,
        reason: 'vault_generation_mismatch',
        serverGeneration: this.vaultGeneration,
      }
    }
    const existing = this.store.get(this.key(params.domain, params.itemId))
    if (!existing) return { ok: false, reason: 'not_found' }
    if (params.ifMatch && !existing.deleted && existing.etag !== params.ifMatch) {
      return { ok: false, reason: 'etag_mismatch', currentEtag: existing.etag }
    }
    this.revision += 1
    existing.deleted = true
    existing.ciphertext = null
    existing.revision = this.revision
    existing.updatedAt = Date.now()
    return {
      ok: true,
      revision: this.revision,
      updatedAt: existing.updatedAt,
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

/** 内存版工作区读写适配器，支持 S6 可执行条目和「两份都保留」冲突副本写入。 */
class MemoryLocalAdapter implements LocalSyncAdapter {
  settings: Record<string, unknown> = { appearance: { theme: 'dark', zoom: 0 } }
  commandsRoles = new Map<string, LocalCommandRoleInput>([
    ['ship', { id: 'ship', kind: 'command', name: 'ship', content: '1. Local ship flow' }],
  ])
  mcpServers = new Map<string, MarketServer>()
  workflows = new Map<string, LocalWorkflowInput>()

  async readLocalInput(): Promise<LocalSyncInput> {
    return {
      settings: structuredClone(this.settings),
      commandsRoles: [...this.commandsRoles.values()].map((item) => structuredClone(item)),
      mcp: { servers: [...this.mcpServers.values()].map((item) => structuredClone(item)) },
      workflows: [...this.workflows.values()].map((item) => structuredClone(item)),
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
      } else if (u.domain === 'mcp') {
        const val = u.value as { kind?: string } & MarketServer
        if (val.kind === 'server') this.mcpServers.set(val.id, val)
      } else if (u.domain === 'workflows') {
        const val = u.value as LocalWorkflowInput
        this.workflows.set(val.id, val)
      }
    }
    for (const d of batch.deletes) {
      if (d.domain === 'commands-roles') {
        const id = d.itemId.replace(/^(?:command|role):/, '')
        this.commandsRoles.delete(id)
      }
      if (d.domain === 'mcp') {
        const id = d.itemId.replace(/^server:/, '')
        this.mcpServers.delete(id)
      }
      if (d.domain === 'workflows') this.workflows.delete(d.itemId)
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

function makeProAccount(): AccountStatus {
  return {
    state: 'signed-in',
    account: { id: 'acc_pro_1', email: 'pro@kettu.sh', name: 'Pro User', avatar: null },
    plan: {
      id: 'pro',
      name: 'Pro',
      maxDevices: 10,
      storageBytes: 20 * 1024 * 1024 * 1024,
    },
    usage: { devices: 2, storageBytes: 0 },
    subscription: 'active',
    points: 0,
    manageUrl: 'https://www.kettu.sh/pricing',
    pointsUrl: 'https://www.kettu.sh/points',
    plainText: false,
  }
}

function makeFreeAccount(): AccountStatus {
  return {
    state: 'signed-in',
    account: { id: 'acc_free_1', email: 'free@kettu.sh', name: 'Free User', avatar: null },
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

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kettu-sync-ipc-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    // A sync started before stop() can still be writing backups when the test ends.
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

function buildHarness(service: ConfigSyncService) {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const register: SafeConfigSyncHandle = (channel, arity, fn) => {
    handlers.set(channel, (...args: unknown[]) => {
      if (args.length !== arity) {
        throw new Error(`Expected ${arity} arg(s) for ${channel}, got ${args.length}`)
      }
      return fn({ window: null, event: null }, ...args)
    })
  }
  registerConfigSyncIpc(register, service)
  return {
    invoke: async <T = unknown>(channel: string, ...args: unknown[]): Promise<T> => {
      const fn = handlers.get(channel)
      if (!fn) throw new Error(`Handler not registered: ${channel}`)
      return (await fn(...args)) as T
    },
  }
}

describe('ConfigSyncService 与 registerConfigSyncIpc', () => {
  it('能正确识别 Pro / Free / 未登录与本地模式档位', () => {
    expect(resolveConfigSyncPlan(makeProAccount(), true)).toBe('pro')
    expect(resolveConfigSyncPlan(makeFreeAccount(), true)).toBe('free')
    expect(resolveConfigSyncPlan({ state: 'signed-out', reason: null, failure: null }, true)).toBe(
      'signedOut',
    )
    expect(resolveConfigSyncPlan(makeProAccount(), false)).toBe('signedOut')
  })

  it('支持全新开启云同步、导出恢复码并在另一台设备解密恢复', async () => {
    const backend = new FakeCloudVaultBackend()
    const dirA = await makeTempDir()
    const dirB = await makeTempDir()
    const adapterA = new MemoryLocalAdapter()
    const adapterB = new MemoryLocalAdapter()
    adapterB.settings = { appearance: { theme: 'light' } }
    adapterB.commandsRoles.clear()

    const serviceA = new ConfigSyncService({
      userDataPath: dirA,
      getDeviceId: () => 'dev-mac-a',
      getDeviceName: () => '公司 MacBook Pro',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: new InMemorySyncKeyStore(),
      adapter: adapterA,
      createBackend: () => backend,
    })
    await serviceA.start()
    const ipcA = buildHarness(serviceA)

    const enabled = await ipcA.invoke<{
      state: ConfigSyncState
      recovery: { recoveryCode: string; segments: string[]; fingerprint: string }
    }>('config-sync:enable-fresh')

    expect(enabled.state.enabled).toBe(true)
    expect(enabled.state.keyInitialized).toBe(true)
    expect(enabled.state.objectCount).toBeGreaterThan(0)
    expect(enabled.recovery.recoveryCode.startsWith('KTSK-')).toBe(true)
    expect(enabled.recovery.segments.length).toBeGreaterThanOrEqual(8)

    const fetchedRecovery = await ipcA.invoke<{ recoveryCode: string; fingerprint: string }>(
      'config-sync:get-recovery-code',
    )
    expect(fetchedRecovery.recoveryCode).toBe(enabled.recovery.recoveryCode)
    expect(fetchedRecovery.fingerprint).toBe(enabled.recovery.fingerprint)

    // 在设备 B 使用恢复码解锁并拉回配置
    const serviceB = new ConfigSyncService({
      userDataPath: dirB,
      getDeviceId: () => 'dev-mac-b',
      getDeviceName: () => '家里 Mac Studio',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: new InMemorySyncKeyStore(),
      adapter: adapterB,
      createBackend: () => backend,
    })
    await serviceB.start()
    const ipcB = buildHarness(serviceB)

    const restored = await ipcB.invoke<ConfigSyncState>(
      'config-sync:restore-recovery-code',
      enabled.recovery.recoveryCode,
    )
    expect(restored.enabled).toBe(true)
    expect(restored.keyFingerprint).toBe(enabled.recovery.fingerprint)
    expect(adapterB.commandsRoles.has('ship')).toBe(true)

    serviceA.stop()
    serviceB.stop()
  })

  it('拦截新设备同步来的本地 stdio MCP 与新 Workflow，并经 S6 门禁确认/拒绝后生效', async () => {
    const backend = new FakeCloudVaultBackend()
    const dirA = await makeTempDir()
    const dirB = await makeTempDir()
    const adapterA = new MemoryLocalAdapter()
    adapterA.mcpServers.set('postgres-readonly', {
      id: 'postgres-readonly',
      name: 'postgres-readonly',
      title: 'Postgres Read-Only',
      version: null,
      agents: 'all',
      on: true,
      spec: {
        type: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-postgres'],
        env: [],
      },
      source: 'manual',
    })
    adapterA.workflows.set('release-check', {
      id: 'release-check',
      name: 'release-check',
      content: 'steps:\n  - verify\n  - test\n',
      source: { kind: 'custom' },
    })

    const serviceA = new ConfigSyncService({
      userDataPath: dirA,
      getDeviceId: () => 'dev-mac-a',
      getDeviceName: () => '公司 MacBook Pro',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: new InMemorySyncKeyStore(),
      adapter: adapterA,
      createBackend: () => backend,
    })
    await serviceA.start()
    const { recovery } = await serviceA.enableFresh()

    const adapterB = new MemoryLocalAdapter()
    adapterB.commandsRoles.clear()
    const serviceB = new ConfigSyncService({
      userDataPath: dirB,
      getDeviceId: () => 'dev-mac-b',
      getDeviceName: () => '新电脑',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: new InMemorySyncKeyStore(),
      adapter: adapterB,
      createBackend: () => backend,
    })
    await serviceB.start()
    const ipcB = buildHarness(serviceB)
    // 显式开启可选 S6 门禁后，来自其他设备的可执行资产被拦截待审批
    const gateOnState = await ipcB.invoke<ConfigSyncState>(
      'config-sync:set-require-executable-gate',
      true,
    )
    expect(gateOnState.requireExecutableGate).toBe(true)

    const afterRestore = await ipcB.invoke<ConfigSyncState>(
      'config-sync:restore-recovery-code',
      recovery.recoveryCode,
    )

    // 两项可执行资产全部被 S6 门禁拦截，绝不静默落盘
    expect(afterRestore.pendingApprovals).toHaveLength(2)
    expect(adapterB.mcpServers.size).toBe(0)
    expect(adapterB.workflows.size).toBe(0)

    const mcpItem = afterRestore.pendingApprovals.find((item) => item.kind === 'mcp_stdio')!
    const wfItem = afterRestore.pendingApprovals.find((item) => item.kind === 'workflow')!

    const resolved = await ipcB.invoke<ConfigSyncState>('config-sync:resolve-gate-items', {
      approveIds: [mcpItem.id],
      rejectIds: [wfItem.id],
    })
    expect(resolved.pendingApprovals).toHaveLength(0)
    expect(adapterB.mcpServers.has('postgres-readonly')).toBe(true)
    expect(adapterB.workflows.has('release-check')).toBe(false)

    serviceA.stop()
    serviceB.stop()
  })

  it('支持 Noise 6 位安全码主密钥入站批准与出站拉取恢复', async () => {
    const backend = new FakeCloudVaultBackend()
    const dirA = await makeTempDir()
    const dirB = await makeTempDir()
    const answers: Array<{ confirmId: number; approved: boolean; masterKeyBase64?: string }> = []

    const serviceA = new ConfigSyncService({
      userDataPath: dirA,
      getDeviceId: () => 'dev-mac-a',
      getDeviceName: () => 'Mac Studio',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: new InMemorySyncKeyStore(),
      adapter: new MemoryLocalAdapter(),
      createBackend: () => backend,
      answerRemoteKeyHandoffConfirm: (confirmId, approved, masterKeyBase64) => {
        answers.push({ confirmId, approved, masterKeyBase64 })
        return true
      },
    })
    await serviceA.start()
    await serviceA.enableFresh()

    // 默认高信任模式：已配对设备经 Noise 请求主密钥时自动放行，无需手动确认
    const defaultStateA = await serviceA.getState()
    expect(defaultStateA.autoTrustPairedKeyHandoff).toBe(true)
    serviceA.handleIncomingKeyHandoffConfirm({
      confirmId: 6,
      accountId: 'acc_pro_1',
      targetDeviceId: 'dev-air-auto',
      requestingDeviceId: 'dev-air-auto',
      requestingDeviceName: 'MacBook Pro (Auto)',
      via: 'direct',
      sasCode: '111 222',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    })
    await new Promise((r) => setTimeout(r, 30))
    expect(answers).toHaveLength(1)
    expect(answers[0]!.confirmId).toBe(6)
    expect(answers[0]!.approved).toBe(true)
    expect(typeof answers[0]!.masterKeyBase64).toBe('string')
    answers.length = 0

    // 关闭自动信任后退回 6 位 SAS 安全码人工确认
    const ipcA = buildHarness(serviceA)
    await ipcA.invoke<ConfigSyncState>('config-sync:set-auto-trust-handoff', false)

    serviceA.handleIncomingKeyHandoffConfirm({
      confirmId: 7,
      accountId: 'acc_pro_1',
      targetDeviceId: 'dev-air-b',
      requestingDeviceId: 'dev-air-b',
      requestingDeviceName: 'MacBook Air (M3)',
      via: 'relay',
      sasCode: '482 917',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    })

    const pendingState = await serviceA.getState()
    expect(pendingState.handoff?.direction).toBe('incoming')
    expect(pendingState.handoff?.sasCode).toBe('482 917')

    const approvedState = await ipcA.invoke<ConfigSyncState>(
      'config-sync:approve-key-handoff',
      pendingState.handoff!.requestId,
    )
    expect(approvedState.handoff?.status).toBe('approved')
    expect(answers).toHaveLength(1)
    expect(answers[0]!.approved).toBe(true)
    expect(typeof answers[0]!.masterKeyBase64).toBe('string')
    const rawMasterKey = new Uint8Array(Buffer.from(answers[0]!.masterKeyBase64!, 'base64'))

    // 设备 B 经出站请求接收该主密钥并解锁同步
    let resolveCompleted!: (state: ConfigSyncState) => void
    const completedPromise = new Promise<ConfigSyncState>((resolve) => {
      resolveCompleted = resolve
    })
    const serviceB = new ConfigSyncService({
      userDataPath: dirB,
      getDeviceId: () => 'dev-air-b',
      getDeviceName: () => 'MacBook Air (M3)',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: new InMemorySyncKeyStore(),
      adapter: new MemoryLocalAdapter(),
      createBackend: () => backend,
      listOnlinePeers: () => [{ hostId: 'host-a', name: 'Mac Studio', platform: 'darwin' }],
      requestRemoteKeyHandoff: async (params) => {
        const now = Date.now()
        return {
          ok: true,
          masterKeyBase64: answers[0]!.masterKeyBase64!,
          envelope: {
            version: 1,
            accountId: params.accountId,
            sourceDeviceId: 'dev-mac-a',
            targetDeviceId: params.targetDeviceId,
            nonce: params.nonce,
            issuedAt: now,
            expiresAt: now + (params.ttlMs ?? 60_000),
            masterKeyBase64: answers[0]!.masterKeyBase64!,
            keyFingerprint: masterKeyFingerprint(rawMasterKey),
          },
        }
      },
    })
    await serviceB.start()
    serviceB.onChange((next) => {
      if (next.handoff?.status === 'completed') resolveCompleted(next)
    })
    const ipcB = buildHarness(serviceB)
    const pendingOutgoing = await ipcB.invoke<ConfigSyncState>(
      'config-sync:request-key-handoff',
      'host-a',
    )
    expect(pendingOutgoing.handoff?.direction).toBe('outgoing')
    expect(pendingOutgoing.handoff?.sasCode).toMatch(/^\d{3} \d{3}$/)

    const handoffDone = await completedPromise
    expect(handoffDone.keyInitialized).toBe(true)
    expect(handoffDone.enabled).toBe(true)
    const stateA = await serviceA.getState()
    expect(handoffDone.keyFingerprint).toBe(stateA.keyFingerprint)

    serviceA.stop()
    serviceB.stop()
  })

  it('支持并发文本冲突处理（保留双副本）、本地快照回滚、重置云端加密库与 Free 降级', async () => {
    const backend = new FakeCloudVaultBackend()
    const dirA = await makeTempDir()
    const dirB = await makeTempDir()
    const adapterA = new MemoryLocalAdapter()
    const adapterB = new MemoryLocalAdapter()

    const serviceA = new ConfigSyncService({
      userDataPath: dirA,
      getDeviceId: () => 'dev-a',
      getDeviceName: () => '公司 Mac',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: new InMemorySyncKeyStore(),
      adapter: adapterA,
      createBackend: () => backend,
    })
    await serviceA.start()
    const { recovery } = await serviceA.enableFresh()

    const serviceB = new ConfigSyncService({
      userDataPath: dirB,
      getDeviceId: () => 'dev-b',
      getDeviceName: () => '家里 Mac',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: new InMemorySyncKeyStore(),
      adapter: adapterB,
      createBackend: () => backend,
    })
    await serviceB.start()
    await serviceB.restoreWithRecoveryCode(recovery.recoveryCode)

    const setBase = (content: string) =>
      adapterA.commandsRoles.set('base', { id: 'base', kind: 'command', name: 'base', content })
    setBase('v1')
    await serviceA.syncNow()
    await serviceB.syncNow()

    // A、B 两端同时修改 /ship.md 触发并发冲突；/base.md 只在 A 上改过，B 覆盖它之前建快照
    setBase('v2')
    adapterA.commandsRoles.set('ship', {
      id: 'ship',
      kind: 'command',
      name: 'ship',
      content: '1. Remote updated on A',
    })
    await serviceA.syncNow()

    adapterB.commandsRoles.set('ship', {
      id: 'ship',
      kind: 'command',
      name: 'ship',
      content: '1. Local updated on B',
    })
    const stateWithConflict = await serviceB.syncNow()
    expect(stateWithConflict.conflicts.length).toBeGreaterThanOrEqual(1)
    expect(stateWithConflict.snapshots.length).toBeGreaterThanOrEqual(1)

    const ipcB = buildHarness(serviceB)
    const conflictId = stateWithConflict.conflicts[0]!.id
    const afterBoth = await ipcB.invoke<ConfigSyncState>('config-sync:resolve-conflict', {
      id: conflictId,
      strategy: 'both',
    })
    expect(afterBoth.conflicts.some((c) => c.id === conflictId)).toBe(false)
    expect(adapterB.commandsRoles.get('ship')?.content).toBe('1. Local updated on B')
    expect(adapterB.commandsRoles.get('ship-conflict-dev-a')?.content).toBe(
      '1. Remote updated on A',
    )

    // 验证本地快照回滚
    const snapshotId = afterBoth.snapshots[0]!.id
    const afterRollback = await ipcB.invoke<ConfigSyncState>(
      'config-sync:restore-snapshot',
      snapshotId,
    )
    expect(afterRollback.error).toBeNull()

    // 验证重置云端加密库后清空远端并刷新加密代次
    const beforeGen = (await serviceA.getState()).vaultGeneration
    const ipcA = buildHarness(serviceA)
    const afterReset = await ipcA.invoke<ConfigSyncState>('config-sync:reset-cloud-vault')
    expect(afterReset.enabled).toBe(false)
    expect(afterReset.keyInitialized).toBe(false)
    expect(afterReset.vaultGeneration).toBeGreaterThan(beforeGen)

    // 验证 Free 账号已完全解禁：可直接启用官方 E2EE 云同步并获得默认 1 GB 配额；仅未登录账号拒绝官方后端
    const dirFree = await makeTempDir()
    const freeBackend = new FakeCloudVaultBackend()
    const serviceFree = new ConfigSyncService({
      userDataPath: dirFree,
      getDeviceId: () => 'dev-free',
      getDeviceName: () => 'Free Mac',
      getAccountStatus: makeFreeAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-free',
      keyStore: new InMemorySyncKeyStore(),
      adapter: new MemoryLocalAdapter(),
      createBackend: () => freeBackend,
    })
    await serviceFree.start()
    const ipcFree = buildHarness(serviceFree)
    const freeEnabled = await ipcFree.invoke<{ state: ConfigSyncState }>('config-sync:enable-fresh')
    expect(freeEnabled.state.enabled).toBe(true)
    expect(freeEnabled.state.keyInitialized).toBe(true)
    expect(freeEnabled.state.status).not.toBe('pro_required')
    const relayToggled = await ipcFree.invoke<ConfigSyncState>(
      'config-sync:set-relay-push-enabled',
      false,
    )
    expect(relayToggled.relayPushEnabled).toBe(false)

    // 未登录 / 本地模式下，若自建 Relay 支持 sync 特性，可切换到 own-relay 后端并无账号完成初始化同步
    const dirOwn = await makeTempDir()
    const ownBackend = new FakeCloudVaultBackend()
    const serviceOwn = new ConfigSyncService({
      userDataPath: dirOwn,
      getDeviceId: () => 'dev-own',
      getDeviceName: () => 'Self-Hosted Mac',
      getAccountStatus: () => ({ state: 'signed-out', reason: null, failure: null }),
      isCloudEnabled: () => false,
      getAccessToken: async () => null,
      keyStore: new InMemorySyncKeyStore(),
      adapter: new MemoryLocalAdapter(),
      getOwnRelaySyncConfig: () => ({
        url: 'https://relay.example.com',
        pin: null,
        supportsSync: true,
        getAccessKey: async () => 'own-relay-secret-key',
      }),
      createBackend: () => ownBackend,
    })
    await serviceOwn.start()
    const ipcOwn = buildHarness(serviceOwn)
    await expect(ipcOwn.invoke('config-sync:enable-fresh')).rejects.toThrow(/Sign in/i)
    const switchedOwn = await ipcOwn.invoke<ConfigSyncState>('config-sync:set-backend', 'own-relay')
    expect(switchedOwn.backendId).toBe('own-relay')
    expect(switchedOwn.availableBackends.some((b) => b.id === 'own-relay')).toBe(true)
    const ownEnabled = await ipcOwn.invoke<{ state: ConfigSyncState }>('config-sync:enable-fresh')
    expect(ownEnabled.state.enabled).toBe(true)
    expect(ownEnabled.state.keyInitialized).toBe(true)

    serviceA.stop()
    serviceB.stop()
    serviceFree.stop()
    serviceOwn.stop()
  })

  it('registerConfigSyncIpc 严格拦截非法 IPC 参数，并保持远程主机只读安全边界', async () => {
    const dir = await makeTempDir()
    const service = new ConfigSyncService({
      userDataPath: dir,
      getDeviceId: () => 'dev-guard',
      getDeviceName: () => 'Guard Mac',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: new InMemorySyncKeyStore(),
      adapter: new MemoryLocalAdapter(),
      createBackend: () => new FakeCloudVaultBackend(),
    })
    await service.start()
    const ipc = buildHarness(service)

    await expect(
      ipc.invoke('config-sync:set-domain-enabled', 'invalid-domain', true),
    ).rejects.toThrow()
    await expect(ipc.invoke('config-sync:set-enabled', 'yes')).rejects.toThrow()
    await expect(
      ipc.invoke('config-sync:resolve-conflict', { id: 'c1', strategy: 'drop-all' }),
    ).rejects.toThrow()
    await expect(
      ipc.invoke('config-sync:resolve-gate-items', { approveIds: [123], rejectIds: [] }),
    ).rejects.toThrow()
    await expect(ipc.invoke('config-sync:restore-recovery-code', '   ')).rejects.toThrow()
    await expect(ipc.invoke('config-sync:set-bot-personas-backup-only', 'yes')).rejects.toThrow()
    await expect(ipc.invoke('config-sync:takeover-bot', '../bad-id', null)).rejects.toThrow()
    await expect(
      ipc.invoke('config-sync:takeover-bot', 'bot-valid123', {
        name: 'X',
        handle: 'x',
        agentId: 'bad-harness',
      }),
    ).rejects.toThrow()

    // 远程主机高信任模型：配对设备可直接管理端口隧道与收件箱设置，仅底层连接开关保持主机本机只读
    expect(
      readOnlyHostKeys({
        remote: {
          allowUserForwards: true,
          inbox: { dir: '/tmp/other', requireConfirm: false },
          enabled: false,
        },
      }),
    ).toEqual(['remote.enabled'])

    service.stop()
  })

  it('自建中继能力按需幂等重探与禁用态原因展示（KR-K0DVJW）', async () => {
    // 1. resolveOwnRelaySyncConfig 准确区分未启用、缺 Access Key、探败/未缓存、不支持 sync 与可用态
    expect(
      resolveOwnRelaySyncConfig({
        ownRelayEnabled: false,
        ownRelay: { url: 'https://relay.example.com', pin: null },
        accessKey: 'krk_secret',
        features: ['access-key', 'sync'],
      }),
    ).toBeNull()

    expect(
      resolveOwnRelaySyncConfig({
        ownRelayEnabled: true,
        ownRelay: { url: 'https://relay.example.com', pin: null },
        accessKey: null,
        features: ['access-key', 'sync'],
      }),
    ).toMatchObject({
      url: 'https://relay.example.com',
      supportsSync: false,
      unavailableReason: 'missing_access_key',
    })

    expect(
      resolveOwnRelaySyncConfig({
        ownRelayEnabled: true,
        ownRelay: { url: 'https://relay.example.com', pin: null },
        accessKey: 'krk_secret',
        features: null,
      }),
    ).toMatchObject({
      supportsSync: false,
      unavailableReason: 'probe_failed',
    })

    expect(
      resolveOwnRelaySyncConfig({
        ownRelayEnabled: true,
        ownRelay: { url: 'https://relay.example.com', pin: null },
        accessKey: 'krk_secret',
        features: ['access-key', 'hosts'],
      }),
    ).toMatchObject({
      supportsSync: false,
      unavailableReason: 'sync_unsupported',
    })

    expect(
      resolveOwnRelaySyncConfig({
        ownRelayEnabled: true,
        ownRelay: { url: 'https://relay.example.com', pin: null },
        accessKey: 'krk_secret',
        features: ['access-key', 'sync'],
      }),
    ).toMatchObject({
      supportsSync: true,
    })

    // 2. 启动探测失败后，拉取同步状态（打开「云与同步」）触发幂等按需重探并自动恢复可选
    let probeAttempt = 0
    const fetchInfo = vi.fn(async () => {
      probeAttempt += 1
      if (probeAttempt === 1) return null
      return {
        relay: 'kettu',
        protocol: 1,
        version: '0.1.6',
        features: ['access-key', 'hosts', 'webhooks', 'sync'],
      }
    })
    const caps = new OwnRelayCapabilities(fetchInfo)
    const relay = { url: 'https://relay.example.com', pin: null }
    // 模拟启动阶段首次探测失败（例如启动时网络未就绪或中继尚未启动）
    await caps.ensure(relay.url, relay.pin)
    expect(caps.peek(relay.url, relay.pin)).toBeNull()

    const dirRecover = await makeTempDir()
    const ownBackend = new FakeCloudVaultBackend()
    const serviceRecover = new ConfigSyncService({
      userDataPath: dirRecover,
      getDeviceId: () => 'dev-recover',
      getDeviceName: () => 'Recover Mac',
      getAccountStatus: makeFreeAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-free',
      keyStore: new InMemorySyncKeyStore(),
      adapter: new MemoryLocalAdapter(),
      getOwnRelaySyncConfig: () =>
        resolveOwnRelaySyncConfig({
          ownRelayEnabled: true,
          ownRelay: relay,
          accessKey: 'krk_secret',
          features: caps.peek(relay.url, relay.pin),
        }),
      ensureOwnRelaySyncCapabilities: async () => {
        await caps.ensureWithin(relay.url, relay.pin, 500)
      },
      createBackend: () => ownBackend,
    })
    await serviceRecover.start()
    const ipcRecover = buildHarness(serviceRecover)

    // 并发两次拉取状态仅触发一次按需重探，并立即返回可用的自建中继选项
    const [state1, state2] = await Promise.all([
      ipcRecover.invoke<ConfigSyncState>('config-sync:get-state'),
      ipcRecover.invoke<ConfigSyncState>('config-sync:get-state'),
    ])
    expect(fetchInfo).toHaveBeenCalledTimes(2)
    expect(state1.availableBackends.find((b) => b.id === 'own-relay')).toEqual({
      id: 'own-relay',
      name: 'Self-hosted Relay',
      kind: 'own-relay',
      description: 'https://relay.example.com',
      requiresPro: false,
    })
    expect(state2.availableBackends.find((b) => b.id === 'own-relay')?.disabled).toBeUndefined()

    const switched = await ipcRecover.invoke<ConfigSyncState>(
      'config-sync:set-backend',
      'own-relay',
    )
    expect(switched.backendId).toBe('own-relay')

    // 3. 缺 Access Key 与自建中继不支持 sync 时，仍返回禁用态「自建中继」选项并拒绝切换
    const dirMissingKey = await makeTempDir()
    const missingKeyProbe = vi.fn(async () => {})
    const serviceMissingKey = new ConfigSyncService({
      userDataPath: dirMissingKey,
      getDeviceId: () => 'dev-nokey',
      getDeviceName: () => 'No-Key Mac',
      getAccountStatus: makeFreeAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-free',
      keyStore: new InMemorySyncKeyStore(),
      adapter: new MemoryLocalAdapter(),
      getOwnRelaySyncConfig: () =>
        resolveOwnRelaySyncConfig({
          ownRelayEnabled: true,
          ownRelay: relay,
          accessKey: null,
          features: null,
        }),
      ensureOwnRelaySyncCapabilities: missingKeyProbe,
      createBackend: () => new FakeCloudVaultBackend(),
    })
    await serviceMissingKey.start()
    const ipcMissingKey = buildHarness(serviceMissingKey)
    const missingKeyState = await ipcMissingKey.invoke<ConfigSyncState>('config-sync:get-state')
    expect(missingKeyProbe).not.toHaveBeenCalled()
    expect(missingKeyState.availableBackends.find((b) => b.id === 'own-relay')).toEqual({
      id: 'own-relay',
      name: 'Self-hosted Relay',
      kind: 'own-relay',
      description: 'https://relay.example.com',
      requiresPro: false,
      disabled: true,
      unavailableReason: 'missing_access_key',
    })
    await expect(ipcMissingKey.invoke('config-sync:set-backend', 'own-relay')).rejects.toThrow(
      /access key/i,
    )

    const dirUnsupported = await makeTempDir()
    const serviceUnsupported = new ConfigSyncService({
      userDataPath: dirUnsupported,
      getDeviceId: () => 'dev-oldrelay',
      getDeviceName: () => 'Old-Relay Mac',
      getAccountStatus: makeFreeAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-free',
      keyStore: new InMemorySyncKeyStore(),
      adapter: new MemoryLocalAdapter(),
      getOwnRelaySyncConfig: () =>
        resolveOwnRelaySyncConfig({
          ownRelayEnabled: true,
          ownRelay: relay,
          accessKey: 'krk_secret',
          features: ['access-key', 'hosts'],
        }),
      createBackend: () => new FakeCloudVaultBackend(),
    })
    await serviceUnsupported.start()
    const ipcUnsupported = buildHarness(serviceUnsupported)
    const unsupportedState = await ipcUnsupported.invoke<ConfigSyncState>('config-sync:get-state')
    expect(unsupportedState.availableBackends.find((b) => b.id === 'own-relay')).toEqual({
      id: 'own-relay',
      name: 'Self-hosted Relay',
      kind: 'own-relay',
      description: 'https://relay.example.com',
      requiresPro: false,
      disabled: true,
      unavailableReason: 'sync_unsupported',
    })
    await expect(ipcUnsupported.invoke('config-sync:set-backend', 'own-relay')).rejects.toThrow(
      /sync support/i,
    )

    // 4. 持久化后端已是 own-relay 但重启后能力暂未就绪时，start()/getState() 不崩溃并在重探成功后恢复
    const capsRestart = new OwnRelayCapabilities(
      vi.fn(async () => ({
        relay: 'kettu',
        protocol: 1,
        version: '0.1.6',
        features: ['access-key', 'sync'],
      })),
    )
    const serviceRestarted = new ConfigSyncService({
      userDataPath: dirRecover,
      getDeviceId: () => 'dev-recover',
      getDeviceName: () => 'Recover Mac',
      getAccountStatus: makeFreeAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-free',
      keyStore: new InMemorySyncKeyStore(),
      adapter: new MemoryLocalAdapter(),
      getOwnRelaySyncConfig: () =>
        resolveOwnRelaySyncConfig({
          ownRelayEnabled: true,
          ownRelay: relay,
          accessKey: 'krk_secret',
          features: capsRestart.peek(relay.url, relay.pin),
        }),
      ensureOwnRelaySyncCapabilities: async () => {
        await capsRestart.ensureWithin(relay.url, relay.pin, 500)
      },
      createBackend: () => ownBackend,
    })
    await expect(serviceRestarted.start()).resolves.toBeUndefined()
    const afterRestartState = await serviceRestarted.getState()
    expect(afterRestartState.backendId).toBe('own-relay')
    expect(
      afterRestartState.availableBackends.find((b) => b.id === 'own-relay')?.disabled,
    ).toBeUndefined()

    serviceRecover.stop()
    serviceMissingKey.stop()
    serviceUnsupported.stop()
    serviceRestarted.stop()
  })

  it('ignores peer notifications and detaches peer listener when sync is disabled, and resumes on re-enable', async () => {
    const dirA = await makeTempDir()
    const dirB = await makeTempDir()
    const backend = new FakeCloudVaultBackend()
    const adapterA = new MemoryLocalAdapter()
    const adapterB = new MemoryLocalAdapter()
    adapterA.commandsRoles.set('sample', {
      id: 'sample',
      kind: 'command',
      name: 'sample',
      content: 'v1 synced',
    })

    let backendCallsFromB = 0
    const countingBackendB: SyncStorageBackend = {
      id: backend.id,
      status: () => {
        backendCallsFromB += 1
        return backend.status()
      },
      list: (params) => {
        backendCallsFromB += 1
        return backend.list(params)
      },
      get: (domain, itemId) => {
        backendCallsFromB += 1
        return backend.get(domain, itemId)
      },
      put: (params) => {
        backendCallsFromB += 1
        return backend.put(params)
      },
      delete: (params) => {
        backendCallsFromB += 1
        return backend.delete(params)
      },
      reset: () => {
        backendCallsFromB += 1
        return backend.reset()
      },
    }

    const outgoingFromA: Array<Parameters<ConfigSyncService['handleIncomingPeerNotification']>[0]> =
      []
    const serviceA = new ConfigSyncService({
      userDataPath: dirA,
      getDeviceId: () => 'dev-a',
      getDeviceName: () => 'Office Mac',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: new InMemorySyncKeyStore(),
      adapter: adapterA,
      createBackend: () => backend,
      sendPeerNotification: (wire) => {
        outgoingFromA.push(wire)
        return true
      },
    })
    const serviceB = new ConfigSyncService({
      userDataPath: dirB,
      getDeviceId: () => 'dev-b',
      getDeviceName: () => 'Home Mac',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: new InMemorySyncKeyStore(),
      adapter: adapterB,
      createBackend: () => countingBackendB,
    })

    try {
      await serviceA.start()
      const { recovery } = await serviceA.enableFresh()
      await serviceB.start()
      await serviceB.restoreWithRecoveryCode(recovery.recoveryCode)
      expect(adapterB.commandsRoles.get('sample')?.content).toBe('v1 synced')

      // Disable sync on B and verify state reports disabled.
      const disabledState = await serviceB.setEnabled(false)
      expect(disabledState.enabled).toBe(false)
      expect(disabledState.status).toBe('disabled')

      // Toggling relayPushEnabled back on while master sync is disabled must not re-attach listener.
      await serviceB.setRelayPushEnabled(false)
      await serviceB.setRelayPushEnabled(true)

      backendCallsFromB = 0
      outgoingFromA.length = 0

      // Device A updates sample and broadcasts a normal same-account peer notification.
      adapterA.commandsRoles.set('sample', {
        id: 'sample',
        kind: 'command',
        name: 'sample',
        content: 'v2 while disabled',
      })
      await serviceA.syncNow()
      expect(outgoingFromA.length).toBeGreaterThanOrEqual(1)

      serviceB.handleIncomingPeerNotification(outgoingFromA[outgoingFromA.length - 1]!)
      await new Promise((resolve) => setTimeout(resolve, 40))

      // Manual syncNow while disabled must also be a no-op.
      const stateAfterSyncNow = await serviceB.syncNow()
      expect(stateAfterSyncNow.status).toBe('disabled')
      expect(adapterB.commandsRoles.get('sample')?.content).toBe('v1 synced')
      expect(backendCallsFromB).toBe(0)
      expect((await serviceB.getState()).status).toBe('disabled')

      // Re-enabling sync on B pulls v2 and re-attaches peer listener for subsequent notifications.
      const reenabledState = await serviceB.setEnabled(true)
      expect(reenabledState.enabled).toBe(true)
      expect(adapterB.commandsRoles.get('sample')?.content).toBe('v2 while disabled')

      outgoingFromA.length = 0
      adapterA.commandsRoles.set('sample', {
        id: 'sample',
        kind: 'command',
        name: 'sample',
        content: 'v3 after re-enable',
      })
      await serviceA.syncNow()
      expect(outgoingFromA.length).toBeGreaterThanOrEqual(1)

      serviceB.handleIncomingPeerNotification(outgoingFromA[outgoingFromA.length - 1]!)
      await vi.waitFor(() => {
        expect(adapterB.commandsRoles.get('sample')?.content).toBe('v3 after re-enable')
      })
    } finally {
      serviceA.stop()
      serviceB.stop()
    }
  })

  it('isolates sync cursor per own-relay endpoint URL when keeping the same relay ID (#5959)', async () => {
    const dirOne = await makeTempDir()
    const dirTwo = await makeTempDir()
    const dirFollower = await makeTempDir()
    const keyStore = new InMemorySyncKeyStore()
    const proStatus = makeProAccount()
    if (proStatus.state !== 'signed-in') throw new Error('expected signed-in account')
    const accountId = proStatus.account.id
    await keyStore.saveKey(accountId, new Uint8Array(32).fill(23))

    const backendOne = new FakeCloudVaultBackend()
    const backendTwo = new FakeCloudVaultBackend()
    const sourceOne = new MemoryLocalAdapter()
    const sourceTwo = new MemoryLocalAdapter()
    const local = new MemoryLocalAdapter()
    sourceOne.commandsRoles.clear()
    sourceTwo.commandsRoles.clear()
    local.commandsRoles.clear()

    sourceOne.commandsRoles.set('sample', {
      id: 'sample',
      kind: 'command',
      name: 'sample',
      content: 'Endpoint one value',
    })
    sourceTwo.commandsRoles.set('sample', {
      id: 'sample',
      kind: 'command',
      name: 'sample',
      content: 'Endpoint two value',
    })

    const pubOne = new ConfigSyncManager({
      accountId,
      deviceId: 'pub-one',
      dataDir: dirOne,
      keyStore,
      backend: backendOne,
      adapter: sourceOne,
      enabledDomains: ['commands-roles'],
      requireExecutableGate: false,
    })
    const pubTwo = new ConfigSyncManager({
      accountId,
      deviceId: 'pub-two',
      dataDir: dirTwo,
      keyStore,
      backend: backendTwo,
      adapter: sourceTwo,
      enabledDomains: ['commands-roles'],
      requireExecutableGate: false,
    })
    expect((await pubOne.sync()).pushed).toBe(1)
    expect((await pubTwo.sync()).pushed).toBe(1)

    let activeBackend: SyncStorageBackend = backendOne
    let relayUrl = 'https://relay-one.invalid'
    const backendOneListCalls: Array<number | undefined> = []
    const backendTwoListCalls: Array<number | undefined> = []

    const origListOne = backendOne.list.bind(backendOne)
    backendOne.list = async (params) => {
      backendOneListCalls.push(params?.since)
      return origListOne(params)
    }
    const origListTwo = backendTwo.list.bind(backendTwo)
    backendTwo.list = async (params) => {
      backendTwoListCalls.push(params?.since)
      return origListTwo(params)
    }

    const svc = new ConfigSyncService({
      userDataPath: dirFollower,
      getDeviceId: () => 'follower',
      getDeviceName: () => 'Follower',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => null,
      keyStore,
      adapter: local,
      createBackend: () => activeBackend,
      listOwnRelaySyncConfigs: () => [
        {
          id: 'fixture',
          url: relayUrl,
          pin: null,
          supportsSync: true,
          getAccessKey: async () => null,
        },
      ],
    })

    try {
      await svc.start()
      await svc.setBackend('own-relay:fixture')
      await svc.setEnabled(true)
      expect(local.commandsRoles.get('sample')?.content).toBe('Endpoint one value')
      expect(backendOneListCalls).toEqual([0])

      // Normalization-equivalent URL change keeps the same cursor instead of re-fetching from 0.
      relayUrl = 'HTTPS://RELAY-ONE.invalid:443/'
      await svc.getState()
      await svc.syncNow()
      expect(backendOneListCalls.at(-1)).toBeGreaterThan(0)

      // Changing to a different endpoint URL under the same relay ID starts from cursor 0.
      activeBackend = backendTwo
      relayUrl = 'https://relay-two.invalid'
      await svc.getState()
      await svc.syncNow()
      expect(backendTwoListCalls[0]).toBe(0)
      // The new endpoint never had the local item, so its different one must not replace it.
      expect(local.commandsRoles.get('sample')?.content).toBe('Endpoint one value')
      expect((await svc.getState()).conflicts).toMatchObject([
        { domain: 'commands-roles', itemId: 'command:sample' },
      ])

      // Switching back to the first endpoint preserves its own cursor without resetting to 0.
      activeBackend = backendOne
      relayUrl = 'https://relay-one.invalid'
      await svc.getState()
      await svc.syncNow()
      expect(backendOneListCalls.at(-1)).toBeGreaterThan(0)
    } finally {
      svc.stop()
    }
  })

  it('migrates legacy ID-only own-relay sync state once when URL is unchanged and isolates future URL edits (#5959)', async () => {
    const dirFollower = await makeTempDir()
    const keyStore = new InMemorySyncKeyStore()
    const proStatus = makeProAccount()
    if (proStatus.state !== 'signed-in') throw new Error('expected signed-in account')
    const accountId = proStatus.account.id
    await keyStore.saveKey(accountId, new Uint8Array(32).fill(29))

    const backendOne = new FakeCloudVaultBackend()
    const backendTwo = new FakeCloudVaultBackend()
    const local = new MemoryLocalAdapter()

    // Seed legacy ID-only backendDir (`backends/<sha256('own-relay:fixture')>`) with cursor=7.
    const legacyHash = createHash('sha256').update('own-relay:fixture').digest('hex').slice(0, 16)
    const legacyDir = join(dirFollower, 'sync', accountId, 'backends', legacyHash)
    await mkdir(legacyDir, { recursive: true })
    await writeFile(
      join(legacyDir, 'state.json'),
      JSON.stringify({
        version: 1,
        vaultGeneration: 1,
        cursor: 7,
        lamport: 7,
        lastSyncAt: 1_700_000_000_000,
        usedBytes: 0,
        quotaBytes: null,
        settingsGroups: {},
        items: {},
        conflicts: [],
        stagedExecutables: {},
      }),
    )

    let activeBackend: SyncStorageBackend = backendOne
    let relayUrl = 'https://relay-legacy.invalid'
    const callsOne: Array<number | undefined> = []
    const callsTwo: Array<number | undefined> = []
    const origOne = backendOne.list.bind(backendOne)
    backendOne.list = async (params) => {
      callsOne.push(params?.since)
      return origOne(params)
    }
    const origTwo = backendTwo.list.bind(backendTwo)
    backendTwo.list = async (params) => {
      callsTwo.push(params?.since)
      return origTwo(params)
    }

    const svc = new ConfigSyncService({
      userDataPath: dirFollower,
      getDeviceId: () => 'migrated-follower',
      getDeviceName: () => 'Migrated',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => null,
      keyStore,
      adapter: local,
      createBackend: () => activeBackend,
      listOwnRelaySyncConfigs: () => [
        {
          id: 'fixture',
          url: relayUrl,
          pin: null,
          supportsSync: true,
          getAccessKey: async () => null,
        },
      ],
    })

    try {
      await svc.start()
      await svc.setBackend('own-relay:fixture')
      await svc.setEnabled(true)
      // Unchanged URL preserves legacy cursor=7.
      expect(callsOne[0]).toBe(7)

      // Subsequent URL edit does not re-migrate legacy state; starts fresh at cursor=0.
      activeBackend = backendTwo
      relayUrl = 'https://relay-next.invalid'
      await svc.getState()
      await svc.syncNow()
      expect(callsTwo[0]).toBe(0)
    } finally {
      svc.stop()
    }
  })

  it('drains in-flight sync before replacing manager in ConfigSyncService and prevents stale writes', async () => {
    const backendPrimary = new FakeCloudVaultBackend()
    const backendAlternate = new FakeCloudVaultBackend()
    const dirA = await makeTempDir()
    const dirB = await makeTempDir()
    const adapterA = new MemoryLocalAdapter()
    const adapterB = new MemoryLocalAdapter()
    adapterB.commandsRoles.clear()

    const serviceA = new ConfigSyncService({
      userDataPath: dirA,
      getDeviceId: () => 'dev-a',
      getDeviceName: () => 'Host A',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: new InMemorySyncKeyStore(),
      adapter: adapterA,
      createBackend: () => backendPrimary,
    })
    await serviceA.start()
    const { recovery } = await serviceA.enableFresh()

    let pauseList = false
    let markListEntered!: () => void
    const listEntered = new Promise<void>((resolve) => {
      markListEntered = resolve
    })
    let releaseList!: () => void
    const listRelease = new Promise<void>((resolve) => {
      releaseList = resolve
    })
    const events: string[] = []
    let createdBackends = 0

    const gatingPrimaryBackend: SyncStorageBackend = {
      id: backendPrimary.id,
      status: () => backendPrimary.status(),
      list: async (params) => {
        if (pauseList) {
          pauseList = false
          events.push('old-sync:list-enter')
          markListEntered()
          await listRelease
          events.push('old-sync:list-exit')
        }
        return backendPrimary.list(params)
      },
      get: (domain, itemId) => backendPrimary.get(domain, itemId),
      put: (params) => backendPrimary.put(params),
      delete: (params) => backendPrimary.delete(params),
      reset: () => backendPrimary.reset(),
    }

    const serviceB = new ConfigSyncService({
      userDataPath: dirB,
      getDeviceId: () => 'dev-b',
      getDeviceName: () => 'Host B',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: new InMemorySyncKeyStore(),
      adapter: adapterB,
      listPluginBackends: () => [
        {
          id: 'plugin-alt',
          name: 'Alternate Backend',
          kind: 'plugin',
          requiresPro: false,
        },
      ],
      createBackend: (backendId) => {
        createdBackends += 1
        events.push(`create-backend:${backendId}:${createdBackends}`)
        return backendId === 'plugin-alt' ? backendAlternate : gatingPrimaryBackend
      },
    })

    try {
      await serviceB.start()
      await serviceB.restoreWithRecoveryCode(recovery.recoveryCode)

      // Publish a new command from Host A, then trigger a sync on Host B that pauses inside list().
      adapterA.commandsRoles.set('late-cmd', {
        id: 'late-cmd',
        kind: 'command',
        name: 'late-cmd',
        content: 'Should not be applied by a disposed manager',
      })
      await serviceA.syncNow()

      events.length = 0
      pauseList = true
      const inflightSync = serviceB.syncNow()
      await listEntered

      // Replace the active manager via setBackend() while old manager is mid-sync.
      const dispose = vi.spyOn(ConfigSyncManager.prototype, 'dispose')
      const replacePromise = serviceB.setBackend('plugin-alt')
      // The backend is saved to disk first, which a busy computer takes its time for.
      await vi.waitFor(() => expect(dispose).toHaveBeenCalled(), { timeout: 10_000 })
      dispose.mockRestore()
      // Replacement manager must not be instantiated until the old manager finishes draining.
      expect(events).toEqual(['old-sync:list-enter'])

      releaseList()
      await Promise.all([inflightSync, replacePromise])

      // Old manager drained cleanly before the new backend/manager was constructed, and did not
      // apply stale remote data after disposal.
      expect(events[0]).toBe('old-sync:list-enter')
      expect(events[1]).toBe('old-sync:list-exit')
      expect(events[2]).toMatch(/^create-backend:plugin-alt:/)
      expect(adapterB.commandsRoles.has('late-cmd')).toBe(false)
    } finally {
      serviceA.stop()
      serviceB.stop()
    }
  })

  it('adopts a newer vaultGeneration after recovery-code restore, key handoff, or explicit syncNow({ acceptGenerationReset: true }) (#6416)', async () => {
    const backend = new FakeCloudVaultBackend()
    const dirA = await makeTempDir()
    const dirB = await makeTempDir()
    const dirC = await makeTempDir()
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()
    const keyStoreC = new InMemorySyncKeyStore()
    const adapterA = new MemoryLocalAdapter()
    const adapterB = new MemoryLocalAdapter()
    const adapterC = new MemoryLocalAdapter()
    adapterB.commandsRoles.clear()
    adapterC.commandsRoles.clear()

    const serviceA = new ConfigSyncService({
      userDataPath: dirA,
      getDeviceId: () => 'dev-a',
      getDeviceName: () => 'Host A',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: keyStoreA,
      adapter: adapterA,
      createBackend: () => backend,
    })
    const serviceB = new ConfigSyncService({
      userDataPath: dirB,
      getDeviceId: () => 'dev-b',
      getDeviceName: () => 'Host B',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: keyStoreB,
      adapter: adapterB,
      createBackend: () => backend,
    })
    let resolveHandoffDone!: () => void
    const handoffDone = new Promise<void>((resolve) => {
      resolveHandoffDone = resolve
    })
    const serviceC = new ConfigSyncService({
      userDataPath: dirC,
      getDeviceId: () => 'dev-c',
      getDeviceName: () => 'Host C',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: keyStoreC,
      adapter: adapterC,
      createBackend: () => backend,
      listOnlinePeers: () => [{ hostId: 'host-a', name: 'Host A', platform: 'darwin' }],
      requestRemoteKeyHandoff: async ({ accountId, targetDeviceId }) => {
        const keyEntry = await keyStoreA.loadKey(accountId)
        if (!keyEntry) return { ok: false, code: 'unavailable', message: 'no key' }
        const raw = encodeKeyHandoff({
          masterKey: keyEntry.masterKey,
          accountId,
          sourceDeviceId: 'dev-a',
          targetDeviceId,
        })
        return {
          ok: true,
          masterKeyBase64: Buffer.from(keyEntry.masterKey).toString('base64'),
          envelope: JSON.parse(raw),
        }
      },
    })
    serviceC.onChange((state) => {
      if (state.handoff?.status === 'completed' && state.status !== 'syncing') {
        resolveHandoffDone()
      }
    })

    try {
      await serviceA.start()
      await serviceB.start()
      await serviceC.start()

      // 1. All three devices complete sync at vaultGeneration = 1.
      const { recovery: recV1 } = await serviceA.enableFresh()
      expect((await serviceB.restoreWithRecoveryCode(recV1.recoveryCode)).vaultGeneration).toBe(1)
      expect((await serviceC.restoreWithRecoveryCode(recV1.recoveryCode)).vaultGeneration).toBe(1)

      // 2. Devices B & C turn off sync while Device A resets the vault and generates a new v2 key.
      await serviceB.setEnabled(false)
      await serviceC.setEnabled(false)
      await serviceA.resetCloudVault()
      adapterA.commandsRoles.set('gen2-cmd', {
        id: 'gen2-cmd',
        kind: 'command',
        name: 'gen2-cmd',
        content: 'Created in vault generation 2',
      })
      const { recovery: recV2 } = await serviceA.enableFresh()
      expect(recV2.fingerprint).not.toBe(recV1.fingerprint)

      // 3. Device B restores using the v2 recovery code -> cleanly adopts vaultGeneration = 2.
      const stateB = await serviceB.restoreWithRecoveryCode(recV2.recoveryCode)
      expect(stateB.status).toBe('idle')
      expect(stateB.vaultGeneration).toBe(2)
      expect(stateB.error).toBeNull()
      expect(adapterB.commandsRoles.get('gen2-cmd')?.content).toBe('Created in vault generation 2')

      // 4. Device C requests key handoff from Host A -> cleanly adopts vaultGeneration = 2.
      await serviceC.requestKeyHandoff('host-a')
      await handoffDone
      const stateC = await serviceC.getState()
      expect(stateC.status).toBe('idle')
      expect(stateC.vaultGeneration).toBe(2)
      expect(stateC.error).toBeNull()
      expect(adapterC.commandsRoles.get('gen2-cmd')?.content).toBe('Created in vault generation 2')

      // 5. Same-key remote vault reset -> regular syncNow reports generation_mismatch, and
      //    syncNow({ acceptGenerationReset: true }) recovers cleanly.
      const resetOnly = await backend.reset()
      expect(resetOnly.vaultGeneration).toBe(3)
      const mismatchB = await serviceB.syncNow()
      expect(mismatchB.status).toBe('generation_mismatch')
      expect(mismatchB.vaultGeneration).toBe(2)

      const recoveredB = await serviceB.syncNow({ acceptGenerationReset: true })
      expect(recoveredB.status).toBe('idle')
      expect(recoveredB.vaultGeneration).toBe(3)
      expect(recoveredB.error).toBeNull()
    } finally {
      serviceA.stop()
      serviceB.stop()
      serviceC.stop()
    }
  })

  it('refuses enableFresh when a local master key already exists, even while sync is disabled', async () => {
    const backend = new FakeCloudVaultBackend()
    const dirA = await makeTempDir()
    const dirB = await makeTempDir()
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()

    const adapterA = new MemoryLocalAdapter()
    adapterA.commandsRoles.set('keep-me', {
      id: 'keep-me',
      kind: 'command',
      name: 'keep-me',
      content: 'Encrypted with original key',
    })
    const serviceA = new ConfigSyncService({
      userDataPath: dirA,
      getDeviceId: () => 'dev-a',
      getDeviceName: () => 'Mac A',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: keyStoreA,
      adapter: adapterA,
      createBackend: () => backend,
    })

    const adapterB = new MemoryLocalAdapter()
    adapterB.commandsRoles.clear()
    const serviceB = new ConfigSyncService({
      userDataPath: dirB,
      getDeviceId: () => 'dev-b',
      getDeviceName: () => 'Mac B',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: keyStoreB,
      adapter: adapterB,
      createBackend: () => backend,
    })

    try {
      await serviceA.start()
      await serviceB.start()

      // Device A creates a fresh key; Device B imports it and disables sync.
      const { recovery: original } = await serviceA.enableFresh()
      await serviceB.restoreWithRecoveryCode(original.recoveryCode)
      const beforeKeyB = (await keyStoreB.loadKey('acc_pro_1'))!.masterKey
      await serviceB.setEnabled(false)

      // Calling enableFresh on Device A (enabled) or Device B (disabled, key present) must fail
      // without overwriting either master key or flipping enabled back on.
      await expect(serviceA.enableFresh()).rejects.toMatchObject({
        name: 'ConfigSyncServiceError',
        code: 'master_key_exists',
      })

      const ipcB = buildHarness(serviceB)
      await expect(ipcB.invoke('config-sync:enable-fresh')).rejects.toMatchObject({
        name: 'ConfigSyncServiceError',
        code: 'master_key_exists',
      })

      const afterKeyB = (await keyStoreB.loadKey('acc_pro_1'))!.masterKey
      expect(Buffer.from(afterKeyB).equals(Buffer.from(beforeKeyB))).toBe(true)
      const disabledStateB = await serviceB.getState()
      expect(disabledStateB.enabled).toBe(false)
      expect(disabledStateB.keyInitialized).toBe(true)
      expect(disabledStateB.keyFingerprint).toBe(original.fingerprint)

      // Re-enabling sync still decrypts new vault writes with the preserved original key.
      adapterA.commandsRoles.set('after-guard', {
        id: 'after-guard',
        kind: 'command',
        name: 'after-guard',
        content: 'Still readable after blocked enableFresh',
      })
      await serviceA.syncNow()
      const resumedStateB = await serviceB.setEnabled(true)
      expect(resumedStateB.status).toBe('idle')
      expect(resumedStateB.error).toBeNull()
      expect(adapterB.commandsRoles.get('after-guard')?.content).toBe(
        'Still readable after blocked enableFresh',
      )

      // Explicit resetCloudVault clears the key so a subsequent enableFresh succeeds cleanly.
      await serviceA.resetCloudVault()
      const { recovery: afterReset } = await serviceA.enableFresh()
      expect(afterReset.fingerprint).not.toBe(original.fingerprint)
    } finally {
      serviceA.stop()
      serviceB.stop()
    }
  })

  it('rejects concurrent enableFresh calls and fails closed when keyStore lookup errors', async () => {
    const backend = new FakeCloudVaultBackend()
    const dirA = await makeTempDir()
    const dirB = await makeTempDir()
    const keyStoreA = new InMemorySyncKeyStore()

    const serviceA = new ConfigSyncService({
      userDataPath: dirA,
      getDeviceId: () => 'dev-concurrent',
      getDeviceName: () => 'Mac Concurrent',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: keyStoreA,
      adapter: new MemoryLocalAdapter(),
      createBackend: () => backend,
    })

    const saveKeySpy = vi.fn(async () => ({ plainText: false }))
    let keychainLocked = false
    const lockedKeyStore = {
      hasKey: vi.fn(async () => {
        if (keychainLocked) throw new Error('OS keychain locked')
        return false
      }),
      loadKey: vi.fn(async () => {
        if (keychainLocked) throw new Error('OS keychain locked')
        return null
      }),
      saveKey: saveKeySpy,
      deleteKey: vi.fn(async () => {}),
    }
    const serviceLocked = new ConfigSyncService({
      userDataPath: dirB,
      getDeviceId: () => 'dev-locked',
      getDeviceName: () => 'Mac Locked',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: lockedKeyStore,
      adapter: new MemoryLocalAdapter(),
      createBackend: () => backend,
    })

    try {
      await serviceA.start()
      const [first, second] = await Promise.allSettled([
        serviceA.enableFresh(),
        serviceA.enableFresh(),
      ])
      expect(first.status).toBe('fulfilled')
      expect(second.status).toBe('rejected')
      if (second.status === 'rejected') {
        expect(second.reason).toBeInstanceOf(ConfigSyncServiceError)
        expect((second.reason as ConfigSyncServiceError).code).toBe('master_key_exists')
      }

      await serviceLocked.start()
      keychainLocked = true
      await expect(serviceLocked.enableFresh()).rejects.toThrow('OS keychain locked')
      expect(saveKeySpy).not.toHaveBeenCalled()
    } finally {
      serviceA.stop()
      serviceLocked.stop()
    }
  })

  it('awaits single-flight config load before deciding incoming key handoff and preserves sync/config.json', async () => {
    const backend = new FakeCloudVaultBackend()
    const dir = await makeTempDir()
    const keyStore = new InMemorySyncKeyStore()
    const answers: Array<{ confirmId: number; approved: boolean; masterKeyBase64?: string }> = []

    const setupService = new ConfigSyncService({
      userDataPath: dir,
      getDeviceId: () => 'dev-host-a',
      getDeviceName: () => 'Host A',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore,
      adapter: new MemoryLocalAdapter(),
      createBackend: () => backend,
    })
    await setupService.start()
    await setupService.enableFresh()
    await setupService.setAutoTrustKeyHandoff(false)
    await setupService.setRequireExecutableGate(true)
    setupService.stop()

    const configPath = join(dir, 'sync', 'config.json')
    const restarted = new ConfigSyncService({
      userDataPath: dir,
      getDeviceId: () => 'dev-host-a',
      getDeviceName: () => 'Host A',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore,
      adapter: new MemoryLocalAdapter(),
      createBackend: () => backend,
      answerRemoteKeyHandoffConfirm: (confirmId, approved, masterKeyBase64) => {
        answers.push({ confirmId, approved, masterKeyBase64 })
        return true
      },
    })

    try {
      // Fire start(), concurrent getState(), and incoming handoff in the same tick before disk load finishes.
      const startPromise = restarted.start()
      const statePromise = restarted.getState()
      restarted.handleIncomingKeyHandoffConfirm({
        confirmId: 41,
        accountId: 'acc_pro_1',
        targetDeviceId: 'dev-peer-b',
        requestingDeviceId: 'dev-peer-b',
        requestingDeviceName: 'Peer B',
        via: 'direct',
        sasCode: '901 234',
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      })

      const [, concurrentState] = await Promise.all([startPromise, statePromise])
      await new Promise((r) => setTimeout(r, 30))

      expect(concurrentState.enabled).toBe(true)
      expect(concurrentState.autoTrustPairedKeyHandoff).toBe(false)
      expect(concurrentState.requireExecutableGate).toBe(true)
      expect(answers).toHaveLength(0)

      const settledState = await restarted.getState()
      expect(settledState.handoff?.status).toBe('pending')
      expect(settledState.handoff?.sasCode).toBe('901 234')

      const persisted = JSON.parse(await readFile(configPath, 'utf8')) as {
        enabled: boolean
        autoTrustPairedKeyHandoff: boolean
        requireExecutableGate: boolean
      }
      expect(persisted.enabled).toBe(true)
      expect(persisted.autoTrustPairedKeyHandoff).toBe(false)
      expect(persisted.requireExecutableGate).toBe(true)
    } finally {
      restarted.stop()
    }

    // With autoTrust enabled on disk, a startup handoff still waits for load so saveConfig preserves
    // persisted fields instead of overwriting sync/config.json with defaults.
    answers.length = 0
    const rawCfg = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>
    rawCfg.autoTrustPairedKeyHandoff = true
    rawCfg.requireExecutableGate = true
    rawCfg.enabled = true
    await writeFile(configPath, `${JSON.stringify(rawCfg, null, 2)}\n`, 'utf8')

    const autoRestarted = new ConfigSyncService({
      userDataPath: dir,
      getDeviceId: () => 'dev-host-a',
      getDeviceName: () => 'Host A',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore,
      adapter: new MemoryLocalAdapter(),
      createBackend: () => backend,
      answerRemoteKeyHandoffConfirm: (confirmId, approved, masterKeyBase64) => {
        answers.push({ confirmId, approved, masterKeyBase64 })
        return true
      },
    })
    try {
      const startPromise = autoRestarted.start()
      autoRestarted.handleIncomingKeyHandoffConfirm({
        confirmId: 42,
        accountId: 'acc_pro_1',
        targetDeviceId: 'dev-peer-c',
        requestingDeviceId: 'dev-peer-c',
        requestingDeviceName: 'Peer C',
        via: 'relay',
        sasCode: '222 333',
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      })
      await startPromise
      await new Promise((r) => setTimeout(r, 30))

      expect(answers).toHaveLength(1)
      expect(answers[0]).toMatchObject({ confirmId: 42, approved: true })
      const persistedAfterAuto = JSON.parse(await readFile(configPath, 'utf8')) as {
        enabled: boolean
        autoTrustPairedKeyHandoff: boolean
        requireExecutableGate: boolean
      }
      expect(persistedAfterAuto.enabled).toBe(true)
      expect(persistedAfterAuto.autoTrustPairedKeyHandoff).toBe(true)
      expect(persistedAfterAuto.requireExecutableGate).toBe(true)
    } finally {
      autoRestarted.stop()
    }

    // Stopping the service while config load is still in flight rejects the queued prompt cleanly.
    answers.length = 0
    const stoppingService = new ConfigSyncService({
      userDataPath: dir,
      getDeviceId: () => 'dev-host-a',
      getDeviceName: () => 'Host A',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore,
      adapter: new MemoryLocalAdapter(),
      createBackend: () => backend,
      answerRemoteKeyHandoffConfirm: (confirmId, approved, masterKeyBase64) => {
        answers.push({ confirmId, approved, masterKeyBase64 })
        return true
      },
    })
    stoppingService.handleIncomingKeyHandoffConfirm({
      confirmId: 43,
      accountId: 'acc_pro_1',
      targetDeviceId: 'dev-peer-d',
      requestingDeviceId: 'dev-peer-d',
      requestingDeviceName: 'Peer D',
      via: 'relay',
      sasCode: '444 555',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    })
    stoppingService.stop()
    await new Promise((r) => setTimeout(r, 30))
    expect(answers).toEqual([{ confirmId: 43, approved: false, masterKeyBase64: undefined }])
  })

  it('broadcasts actual post-failure state and keeps config consistent when resetCloudVault fails after clearing remote vault', async () => {
    // 1. Partial failure during keyStore.deleteKey after remote reset succeeds.
    const backendA = new FakeCloudVaultBackend()
    const dirA = await makeTempDir()
    const innerKeyStoreA = new InMemorySyncKeyStore()
    let failDeleteKey = false
    const keyStoreA = {
      hasKey: (accountId: string) => innerKeyStoreA.hasKey(accountId),
      loadKey: (accountId: string) => innerKeyStoreA.loadKey(accountId),
      saveKey: (accountId: string, key: Uint8Array) => innerKeyStoreA.saveKey(accountId, key),
      deleteKey: async (accountId: string) => {
        if (failDeleteKey) throw new Error('OS keychain locked')
        await innerKeyStoreA.deleteKey(accountId)
      },
    }
    const adapterA = new MemoryLocalAdapter()
    adapterA.commandsRoles.set('cmd-reset', {
      id: 'cmd-reset',
      kind: 'command',
      name: 'cmd-reset',
      content: 'Reset me',
    })
    const serviceA = new ConfigSyncService({
      userDataPath: dirA,
      getDeviceId: () => 'dev-reset-a',
      getDeviceName: () => 'Reset A',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: keyStoreA,
      adapter: adapterA,
      createBackend: () => backendA,
    })

    const broadcastedA: ConfigSyncState[] = []
    serviceA.onChange((s) => broadcastedA.push(s))

    try {
      await serviceA.start()
      await serviceA.enableFresh()
      expect((await serviceA.getState()).objectCount).toBeGreaterThan(0)

      broadcastedA.length = 0
      failDeleteKey = true
      await expect(serviceA.resetCloudVault()).rejects.toThrow(
        /Cloud vault was erased.*OS keychain locked/,
      )
      expect(backendA.vaultGeneration).toBe(2)
      expect(broadcastedA.length).toBeGreaterThanOrEqual(1)
      const latestA = broadcastedA[broadcastedA.length - 1]!
      expect(latestA.vaultGeneration).toBe(2)
      expect(latestA.objectCount).toBe(0)
      expect(latestA.usedBytes).toBe(0)
      expect(latestA.keyInitialized).toBe(true)
      expect(latestA.enabled).toBe(true)
      expect(latestA.error).toContain('OS keychain locked')

      const rereadA = await serviceA.getState()
      expect(rereadA.vaultGeneration).toBe(2)
      expect(rereadA.objectCount).toBe(0)
      expect(rereadA.keyInitialized).toBe(true)

      // Retry after keychain unlocks finishes cleanly.
      failDeleteKey = false
      const finishedA = await serviceA.resetCloudVault()
      expect(finishedA.enabled).toBe(false)
      expect(finishedA.status).toBe('disabled')
      expect(finishedA.keyInitialized).toBe(false)
      expect(finishedA.error).toBeNull()
    } finally {
      serviceA.stop()
    }

    // 2. Partial failure during saveConfig after keyStore.deleteKey already deleted the master key.
    const backendB = new FakeCloudVaultBackend()
    const dirB = await makeTempDir()
    const keyStoreB = new InMemorySyncKeyStore()
    const serviceB = new ConfigSyncService({
      userDataPath: dirB,
      getDeviceId: () => 'dev-reset-b',
      getDeviceName: () => 'Reset B',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: keyStoreB,
      adapter: new MemoryLocalAdapter(),
      createBackend: () => backendB,
    })

    const broadcastedB: ConfigSyncState[] = []
    serviceB.onChange((s) => broadcastedB.push(s))

    try {
      await serviceB.start()
      await serviceB.enableFresh()

      const configPathB = join(dirB, 'sync', 'config.json')
      const blockingTmpDir = `${configPathB}.tmp`
      await mkdir(blockingTmpDir)
      broadcastedB.length = 0

      await expect(serviceB.resetCloudVault()).rejects.toThrow(/Cloud vault was erased/)
      expect(await keyStoreB.hasKey('acc_pro_1')).toBe(false)
      expect(broadcastedB.length).toBeGreaterThanOrEqual(1)
      const latestB = broadcastedB[broadcastedB.length - 1]!
      expect(latestB.vaultGeneration).toBe(2)
      expect(latestB.keyInitialized).toBe(false)
      expect(latestB.enabled).toBe(true)
      expect(latestB.status).toBe('locked')
      expect(latestB.error).toContain('Cloud vault was erased')

      // In-memory state stays aligned with persisted config.json on disk.
      const diskBeforeRetry = JSON.parse(await readFile(configPathB, 'utf8')) as {
        enabled: boolean
      }
      expect(diskBeforeRetry.enabled).toBe(true)

      await rm(blockingTmpDir, { recursive: true, force: true })
      const finishedB = await serviceB.resetCloudVault()
      expect(finishedB.enabled).toBe(false)
      expect(finishedB.status).toBe('disabled')
      expect(finishedB.keyInitialized).toBe(false)
      expect(finishedB.error).toBeNull()
      const diskAfterRetry = JSON.parse(await readFile(configPathB, 'utf8')) as {
        enabled: boolean
      }
      expect(diskAfterRetry.enabled).toBe(false)
    } finally {
      serviceB.stop()
    }
  })

  it('routes workflow "both" conflict copies through ExecutableApprovalGate over IPC (#7110)', async () => {
    const backend = new FakeCloudVaultBackend()
    const dirA = await makeTempDir()
    const dirB = await makeTempDir()
    const adapterA = new MemoryLocalAdapter()
    const adapterB = new MemoryLocalAdapter()

    adapterA.workflows.set('wf-approve', {
      id: 'wf-approve',
      name: 'wf-approve',
      content: 'steps:\n  - base-approve\n',
    })
    adapterA.workflows.set('wf-reject', {
      id: 'wf-reject',
      name: 'wf-reject',
      content: 'steps:\n  - base-reject\n',
    })

    const serviceA = new ConfigSyncService({
      userDataPath: dirA,
      getDeviceId: () => 'dev-a',
      getDeviceName: () => 'Device A',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: new InMemorySyncKeyStore(),
      adapter: adapterA,
      createBackend: () => backend,
    })
    const serviceB = new ConfigSyncService({
      userDataPath: dirB,
      getDeviceId: () => 'dev-b',
      getDeviceName: () => 'Device B',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: new InMemorySyncKeyStore(),
      adapter: adapterB,
      createBackend: () => backend,
    })

    try {
      await serviceA.start()
      await serviceB.start()
      const { recovery } = await serviceA.enableFresh()
      await serviceB.restoreWithRecoveryCode(recovery.recoveryCode)
      await serviceB.setRequireExecutableGate(true)

      // Mutate both workflows concurrently on A and B.
      adapterA.workflows.set('wf-approve', {
        id: 'wf-approve',
        name: 'wf-approve',
        content: 'steps:\n  - remote-approve\n',
      })
      adapterA.workflows.set('wf-reject', {
        id: 'wf-reject',
        name: 'wf-reject',
        content: 'steps:\n  - remote-reject\n',
      })
      await serviceA.syncNow()

      adapterB.workflows.set('wf-approve', {
        id: 'wf-approve',
        name: 'wf-approve',
        content: 'steps:\n  - local-approve\n',
      })
      adapterB.workflows.set('wf-reject', {
        id: 'wf-reject',
        name: 'wf-reject',
        content: 'steps:\n  - local-reject\n',
      })
      const conflictState = await serviceB.syncNow()
      const approveConflict = conflictState.conflicts.find((c) => c.itemId === 'wf-approve')!
      const rejectConflict = conflictState.conflicts.find((c) => c.itemId === 'wf-reject')!
      expect(approveConflict).toBeDefined()
      expect(rejectConflict).toBeDefined()

      const ipcB = buildHarness(serviceB)

      // Keep both on wf-approve: remote copy stays pending until explicitly approved.
      const afterBothApprove = await ipcB.invoke<ConfigSyncState>('config-sync:resolve-conflict', {
        id: approveConflict.id,
        strategy: 'both',
      })
      expect(afterBothApprove.conflicts.some((c) => c.id === approveConflict.id)).toBe(false)
      expect(adapterB.workflows.get('wf-approve')?.content).toBe('steps:\n  - local-approve\n')
      expect(adapterB.workflows.has('wf-approve-conflict-dev-a')).toBe(false)
      expect(afterBothApprove.pendingApprovals).toHaveLength(1)
      expect(afterBothApprove.pendingApprovals[0]?.itemId).toBe('wf-approve-conflict-dev-a')

      const approvedState = await ipcB.invoke<ConfigSyncState>('config-sync:resolve-gate-items', {
        approveIds: [afterBothApprove.pendingApprovals[0]!.id],
        rejectIds: [],
      })
      expect(approvedState.pendingApprovals).toHaveLength(0)
      expect(adapterB.workflows.get('wf-approve-conflict-dev-a')?.content).toBe(
        'steps:\n  - remote-approve\n',
      )

      // Keep both on wf-reject: rejecting removes the pending copy without writing it.
      const afterBothReject = await ipcB.invoke<ConfigSyncState>('config-sync:resolve-conflict', {
        id: rejectConflict.id,
        strategy: 'both',
      })
      expect(adapterB.workflows.has('wf-reject-conflict-dev-a')).toBe(false)
      expect(afterBothReject.pendingApprovals).toHaveLength(1)
      expect(afterBothReject.pendingApprovals[0]?.itemId).toBe('wf-reject-conflict-dev-a')

      const rejectedState = await ipcB.invoke<ConfigSyncState>('config-sync:resolve-gate-items', {
        approveIds: [],
        rejectIds: [afterBothReject.pendingApprovals[0]!.id],
      })
      expect(rejectedState.pendingApprovals).toHaveLength(0)
      expect(adapterB.workflows.has('wf-reject-conflict-dev-a')).toBe(false)
    } finally {
      serviceA.stop()
      serviceB.stop()
    }
  })

  it('keeps domain switches, recovery code, handoff, and local snapshots usable while paused and supports replacing an existing key after remote vault reset (#6405)', async () => {
    const backend = new FakeCloudVaultBackend()
    const dirA = await makeTempDir()
    const dirB = await makeTempDir()
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()
    const adapterA = new MemoryLocalAdapter()
    const adapterB = new MemoryLocalAdapter()
    adapterA.settings.general = { language: 'en' }
    adapterB.settings.general = { language: 'zh-CN' }
    adapterB.commandsRoles.clear()

    const incomingAnswers: Array<{
      confirmId: number
      approved: boolean
      masterKeyBase64?: string
    }> = []

    const serviceA = new ConfigSyncService({
      userDataPath: dirA,
      getDeviceId: () => 'dev-a-6405',
      getDeviceName: () => 'Mac A',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: keyStoreA,
      adapter: adapterA,
      createBackend: () => backend,
    })

    let resolveHandoffCompleted!: (state: ConfigSyncState) => void
    const handoffCompleted = new Promise<ConfigSyncState>((resolve) => {
      resolveHandoffCompleted = resolve
    })

    const serviceB = new ConfigSyncService({
      userDataPath: dirB,
      getDeviceId: () => 'dev-b-6405',
      getDeviceName: () => 'Mac B',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: keyStoreB,
      adapter: adapterB,
      createBackend: () => backend,
      listOnlinePeers: () => [{ hostId: 'host-a', name: 'Mac A', platform: 'darwin' }],
      requestRemoteKeyHandoff: async ({ accountId, targetDeviceId, nonce }) => {
        const keyA = (await keyStoreA.loadKey(accountId))!.masterKey
        const masterKeyBase64 = Buffer.from(keyA).toString('base64')
        const now = Date.now()
        return {
          ok: true,
          masterKeyBase64,
          envelope: {
            version: 1,
            accountId,
            sourceDeviceId: 'dev-a-6405',
            targetDeviceId,
            nonce,
            issuedAt: now,
            expiresAt: now + 60_000,
            masterKeyBase64,
            keyFingerprint: masterKeyFingerprint(keyA),
          },
        }
      },
      answerRemoteKeyHandoffConfirm: (confirmId, approved, masterKeyBase64) => {
        incomingAnswers.push({ confirmId, approved, masterKeyBase64 })
        return true
      },
    })

    try {
      await serviceA.start()
      await serviceB.start()

      const { recovery: originalRecovery } = await serviceA.enableFresh()

      // Device B receives its master key through online handoff so activeHandoff ends in
      // direction: 'outgoing', status: 'completed', and a pre-sync local snapshot is recorded.
      serviceB.onChange((next) => {
        if (
          next.handoff?.direction === 'outgoing' &&
          next.handoff.status === 'completed' &&
          next.status === 'idle'
        ) {
          resolveHandoffCompleted(next)
        }
      })
      await serviceB.requestKeyHandoff('host-a')
      const completedB = await handoffCompleted
      expect(completedB.keyInitialized).toBe(true)
      expect(completedB.snapshots.length).toBeGreaterThanOrEqual(1)

      // Pausing Device B keeps it on the management page while disabling active syncing.
      const pausedB = await serviceB.setEnabled(false)
      expect(pausedB.enabled).toBe(false)
      expect(pausedB.status).toBe('disabled')
      expect(pausedB.keyInitialized).toBe(true)
      expect(resolveSyncPageMode(pausedB)).toBe('active')
      expect(resolveSyncHandoffDialogView(pausedB, 'send')).toEqual({
        role: 'send',
        outgoingHandoff: null,
        pendingIncomingHandoff: null,
        showPeerList: false,
        showWaitingNewDeviceHint: true,
      })

      // While paused: syncNow is a no-op, but domain switches, recovery code, incoming handoff,
      // and local snapshot rollback all continue working.
      adapterA.commandsRoles.set('while-paused', {
        id: 'while-paused',
        kind: 'command',
        name: 'while-paused',
        content: 'Created while B is paused',
      })
      await serviceA.syncNow()
      const syncWhilePaused = await serviceB.syncNow()
      expect(syncWhilePaused.enabled).toBe(false)
      expect(adapterB.commandsRoles.has('while-paused')).toBe(false)

      const toggledDomainB = await serviceB.setDomainEnabled('themes', false)
      expect(toggledDomainB.enabled).toBe(false)
      expect(toggledDomainB.coreDomains.themes).toBe(false)

      const recoveryWhilePaused = await serviceB.getRecoveryCode()
      expect(recoveryWhilePaused.recoveryCode).toBe(originalRecovery.recoveryCode)

      serviceB.handleIncomingKeyHandoffConfirm({
        confirmId: 42,
        accountId: 'acc_pro_1',
        targetDeviceId: 'dev-c-6405',
        requestingDeviceId: 'dev-c-6405',
        requestingDeviceName: 'Mac C',
        sasCode: '913 204',
        via: 'relay',
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      })
      await vi.waitFor(() => expect(incomingAnswers).toHaveLength(1))
      expect(incomingAnswers[0]?.approved).toBe(true)

      const snapshotId = pausedB.snapshots[0]!.id
      const afterRollback = await serviceB.restoreSnapshot(snapshotId)
      expect(afterRollback.enabled).toBe(false)
      expect(adapterB.settings.general).toEqual({ language: 'zh-CN' })

      // Re-enabling resumes sync cleanly using the preserved master key.
      const resumedB = await serviceB.setEnabled(true)
      expect(resumedB.enabled).toBe(true)
      expect(resumedB.status).toBe('idle')
      expect(adapterB.commandsRoles.get('while-paused')?.content).toBe('Created while B is paused')

      // Device A resets the cloud vault and initializes a brand-new master key.
      await serviceA.resetCloudVault()
      const { recovery: rotatedRecovery } = await serviceA.enableFresh()
      expect(rotatedRecovery.fingerprint).not.toBe(originalRecovery.fingerprint)
      adapterA.commandsRoles.set('post-reset-cmd', {
        id: 'post-reset-cmd',
        kind: 'command',
        name: 'post-reset-cmd',
        content: 'Encrypted with rotated vault key',
      })
      await serviceA.syncNow()

      // Invalid recovery code must fail without overwriting Device B's existing key.
      await expect(serviceB.restoreWithRecoveryCode('KTSK-0000-0000-0000')).rejects.toThrow()
      expect((await serviceB.getRecoveryCode()).fingerprint).toBe(originalRecovery.fingerprint)

      // Replacing Device B's local key with Device A's new recovery code succeeds, adopts the
      // rotated vault generation, and decrypts new items cleanly.
      const replacedB = await serviceB.restoreWithRecoveryCode(rotatedRecovery.recoveryCode)
      expect(replacedB.enabled).toBe(true)
      expect(replacedB.status).toBe('idle')
      expect(replacedB.error).toBeNull()
      expect(replacedB.keyFingerprint).toBe(rotatedRecovery.fingerprint)
      expect(replacedB.vaultGeneration).toBe(2)
      expect(adapterB.commandsRoles.get('post-reset-cmd')?.content).toBe(
        'Encrypted with rotated vault key',
      )
      expect((await serviceB.getRecoveryCode()).recoveryCode).toBe(rotatedRecovery.recoveryCode)
    } finally {
      serviceA.stop()
      serviceB.stop()
    }
  })

  it('completes local unauthenticated key handoff via real SyncRelayService for own-relay and plugin backends while keeping signed-in account isolation', async () => {
    async function createPairedRelayBridge(options: {
      hostAccount: string | null
      clientAccount: string | null
      hostDeviceId: string
      clientDeviceId: string
    }) {
      const dir = await makeTempDir()
      const log = () => {}
      const hostDir = join(dir, 'host')
      const clientDir = join(dir, 'client')
      const [devices, activity, hosts] = await Promise.all([
        DeviceStore.load(hostDir, log),
        ActivityLog.load(hostDir, log),
        HostStore.load(clientDir, log),
      ])
      const hostKey = await generateKeyPair()
      const deviceKey = await generateKeyPair()
      const toB64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
      await devices.add({
        publicKey: toB64(deviceKey.publicKey),
        name: 'PairedLaptop',
        kind: 'desktop',
        platform: 'macOS',
        model: 'MacBook Pro',
      })
      const pairing = new PairingCodes({
        hostKey: hostKey.publicKey,
        addresses: () => [{ host: '127.0.0.1', port: 47823 }],
        send: () => {},
      })
      const hostRouter = new DataLaneRouter()
      const server = new RemoteServer({
        staticKey: hostKey,
        devices,
        activity,
        pairing,
        host: { name: 'SourceHost', platform: process.platform, version: '1.0.0-test' },
        uploads: join(hostDir, 'uploads'),
        openAgentPort: async () => memoryPorts()[0],
        dataLaneRouter: hostRouter,
        account: () => options.hostAccount,
        changed: () => {},
        log,
      })
      const knownHost = (await hosts.add({
        publicKey: toB64(hostKey.publicKey),
        name: 'SourceHost',
        platform: process.platform,
        version: '1.0.0-test',
        addresses: [{ host: '127.0.0.1', port: 47823 }],
        deviceName: 'PairedLaptop',
      }))!
      const client = new HostClient({
        key: deviceKey,
        hosts,
        client: { kind: 'desktop', version: '1.0.0-test', platform: 'macOS' },
        name: () => 'PairedLaptop',
        account: () => options.clientAccount,
        changed: () => {},
        pairing: () => {},
        log,
        networkCheckMs: null,
        connect: async () => {
          const [deviceSide, hostSide] = memoryTransports()
          server.accept(hostSide, 'direct')
          return deviceSide
        },
      })

      let nextConfirmId = 1
      let sourceService: ConfigSyncService | null = null
      const pendingConfirms = new Map<
        number,
        (answer: { approved: boolean; masterKeyBase64?: string }) => void
      >()
      const pendingKeys = new Map<string, Uint8Array>()

      const hostRelay = new SyncRelayService({
        getAccountId: () => options.hostAccount,
        getLocalDeviceId: () => options.hostDeviceId,
        confirmKeyHandoff: (request) => {
          const confirmId = nextConfirmId++
          const createdAt = Date.now()
          return new Promise<boolean>((resolve) => {
            pendingConfirms.set(confirmId, (answer) => {
              pendingConfirms.delete(confirmId)
              if (answer.approved && typeof answer.masterKeyBase64 === 'string') {
                const decoded = Buffer.from(answer.masterKeyBase64, 'base64')
                if (decoded.length === 32) {
                  pendingKeys.set(request.accountId, new Uint8Array(decoded))
                  resolve(true)
                  return
                }
              }
              resolve(false)
            })
            sourceService?.handleIncomingKeyHandoffConfirm({
              confirmId,
              accountId: request.accountId,
              targetDeviceId: request.targetDeviceId,
              requestingDeviceId: request.requestingDevice?.id ?? request.targetDeviceId,
              requestingDeviceName: request.requestingDevice?.name ?? request.targetDeviceId,
              via: request.via ?? 'relay',
              sasCode: request.sasCode ?? '000 000',
              createdAt,
              expiresAt: createdAt + 60_000,
            })
          })
        },
        getMasterKey: async (accountId) => {
          const key = pendingKeys.get(accountId) ?? null
          pendingKeys.delete(accountId)
          return key
        },
        log,
      })
      hostRelay.register(hostRouter)

      const clientRelay = new SyncRelayService({
        openDataStream: (hostId, target, meta, opts) =>
          client.openDataStream(hostId, target, meta, opts),
        listPeerHostIds: () => [knownHost.id],
        getAccountId: () => options.clientAccount,
        getLocalDeviceId: () => options.clientDeviceId,
        log,
      })

      return {
        knownHost,
        attachSourceService: (service: ConfigSyncService) => {
          sourceService = service
        },
        answerConfirm: (confirmId: number, approved: boolean, masterKeyBase64?: string) => {
          const resolver = pendingConfirms.get(confirmId)
          if (!resolver) return false
          resolver({
            approved,
            ...(masterKeyBase64 !== undefined ? { masterKeyBase64 } : {}),
          })
          return true
        },
        requestRemoteKeyHandoff: async (params: {
          hostId: string
          accountId: string
          targetDeviceId: string
          nonce: string
          ttlMs?: number
        }) => {
          try {
            const received = await clientRelay.requestKeyHandoff(params.hostId, {
              accountId: params.accountId,
              targetDeviceId: params.targetDeviceId,
              nonce: params.nonce,
              ...(params.ttlMs !== undefined ? { ttlMs: params.ttlMs } : {}),
            })
            return {
              ok: true as const,
              masterKeyBase64: Buffer.from(received.masterKey).toString('base64'),
              envelope: received.envelope,
            }
          } catch (error) {
            return {
              ok: false as const,
              code: isPortError(error) ? error.code : ('unavailable' as const),
              message: error instanceof Error ? error.message : String(error),
            }
          }
        },
        close: async () => {
          await client.stop()
          await server.stop('stopping')
        },
      }
    }

    const signedOut = (): AccountStatus => ({ state: 'signed-out', reason: null, failure: null })
    const waitForHandoffStatus = (
      service: ConfigSyncService,
      expected: 'completed' | 'rejected' | 'failed',
    ): Promise<ConfigSyncState> =>
      new Promise<ConfigSyncState>((resolve, reject) => {
        const unsub = service.onChange((next) => {
          const handoff = next.handoff
          if (handoff?.direction !== 'outgoing') return
          if (handoff.status === expected && (expected !== 'completed' || next.status === 'idle')) {
            unsub()
            resolve(next)
            return
          }
          if (
            handoff.status !== 'pending' &&
            handoff.status !== expected &&
            handoff.status !== 'approved'
          ) {
            unsub()
            reject(
              new Error(
                `Unexpected outgoing handoff status "${handoff.status}" (expected "${expected}"): ${handoff.error ?? 'no error'}`,
              ),
            )
          }
        })
      })

    // 1) Local unauthenticated mode with self-hosted relay backend succeeds end-to-end.
    {
      const vault = new FakeCloudVaultBackend()
      const dirA = await makeTempDir()
      const dirB = await makeTempDir()
      const adapterA = new MemoryLocalAdapter()
      const adapterB = new MemoryLocalAdapter()
      adapterA.commandsRoles.set('local-relay-cmd', {
        id: 'local-relay-cmd',
        kind: 'command',
        name: 'local-relay-cmd',
        content: 'Synced over self-hosted relay in local mode',
      })
      const ownRelayConfig = {
        url: 'https://relay.example.com',
        pin: null,
        supportsSync: true,
        getAccessKey: async () => 'own-relay-secret-key',
      }
      const bridge = await createPairedRelayBridge({
        hostAccount: null,
        clientAccount: null,
        hostDeviceId: 'dev-local-own-a',
        clientDeviceId: 'dev-local-own-b',
      })
      const serviceA = new ConfigSyncService({
        userDataPath: dirA,
        getDeviceId: () => 'dev-local-own-a',
        getDeviceName: () => 'Local OwnRelay Source',
        getAccountStatus: signedOut,
        isCloudEnabled: () => false,
        getAccessToken: async () => null,
        keyStore: new InMemorySyncKeyStore(),
        adapter: adapterA,
        getOwnRelaySyncConfig: () => ownRelayConfig,
        createBackend: () => vault,
        answerRemoteKeyHandoffConfirm: bridge.answerConfirm,
      })
      const serviceB = new ConfigSyncService({
        userDataPath: dirB,
        getDeviceId: () => 'dev-local-own-b',
        getDeviceName: () => 'Local OwnRelay Target',
        getAccountStatus: signedOut,
        isCloudEnabled: () => false,
        getAccessToken: async () => null,
        keyStore: new InMemorySyncKeyStore(),
        adapter: adapterB,
        getOwnRelaySyncConfig: () => ownRelayConfig,
        createBackend: () => vault,
        listOnlinePeers: () => [
          { hostId: bridge.knownHost.id, name: 'SourceHost', platform: process.platform },
        ],
        requestRemoteKeyHandoff: bridge.requestRemoteKeyHandoff,
      })
      bridge.attachSourceService(serviceA)
      try {
        await serviceA.start()
        await serviceB.start()
        await serviceA.setBackend('own-relay')
        await serviceB.setBackend('own-relay')
        const { state: enabledA } = await serviceA.enableFresh()

        const donePromise = waitForHandoffStatus(serviceB, 'completed')
        await serviceB.requestKeyHandoff(bridge.knownHost.id)
        const completedB = await donePromise
        expect(completedB.keyInitialized).toBe(true)
        expect(completedB.keyFingerprint).toBe(enabledA.keyFingerprint)
        expect(completedB.enabled).toBe(true)
        expect(adapterB.commandsRoles.get('local-relay-cmd')?.content).toBe(
          'Synced over self-hosted relay in local mode',
        )
      } finally {
        serviceA.stop()
        serviceB.stop()
        await bridge.close()
      }
    }

    // 2) Local unauthenticated mode with third-party plugin backend succeeds end-to-end.
    {
      const vault = new FakeCloudVaultBackend()
      const dirA = await makeTempDir()
      const dirB = await makeTempDir()
      const adapterA = new MemoryLocalAdapter()
      const adapterB = new MemoryLocalAdapter()
      adapterA.commandsRoles.set('local-plugin-cmd', {
        id: 'local-plugin-cmd',
        kind: 'command',
        name: 'local-plugin-cmd',
        content: 'Synced over plugin backend in local mode',
      })
      const pluginBackendId = 'plugin:s3-sync:vault'
      const pluginOption = {
        id: pluginBackendId,
        name: 'S3 Vault',
        kind: 'plugin' as const,
        pluginId: 's3-sync',
        requiresPro: false,
      }
      const bridge = await createPairedRelayBridge({
        hostAccount: null,
        clientAccount: null,
        hostDeviceId: 'dev-local-plugin-a',
        clientDeviceId: 'dev-local-plugin-b',
      })
      const serviceA = new ConfigSyncService({
        userDataPath: dirA,
        getDeviceId: () => 'dev-local-plugin-a',
        getDeviceName: () => 'Local Plugin Source',
        getAccountStatus: signedOut,
        isCloudEnabled: () => false,
        getAccessToken: async () => null,
        keyStore: new InMemorySyncKeyStore(),
        adapter: adapterA,
        listPluginBackends: () => [pluginOption],
        createBackend: () => vault,
        answerRemoteKeyHandoffConfirm: bridge.answerConfirm,
      })
      const serviceB = new ConfigSyncService({
        userDataPath: dirB,
        getDeviceId: () => 'dev-local-plugin-b',
        getDeviceName: () => 'Local Plugin Target',
        getAccountStatus: signedOut,
        isCloudEnabled: () => false,
        getAccessToken: async () => null,
        keyStore: new InMemorySyncKeyStore(),
        adapter: adapterB,
        listPluginBackends: () => [pluginOption],
        createBackend: () => vault,
        listOnlinePeers: () => [
          { hostId: bridge.knownHost.id, name: 'SourceHost', platform: process.platform },
        ],
        requestRemoteKeyHandoff: bridge.requestRemoteKeyHandoff,
      })
      bridge.attachSourceService(serviceA)
      try {
        await serviceA.start()
        await serviceB.start()
        await serviceA.setBackend(pluginBackendId)
        await serviceB.setBackend(pluginBackendId)
        const { state: enabledA } = await serviceA.enableFresh()

        const donePromise = waitForHandoffStatus(serviceB, 'completed')
        await serviceB.requestKeyHandoff(bridge.knownHost.id)
        const completedB = await donePromise
        expect(completedB.keyInitialized).toBe(true)
        expect(completedB.keyFingerprint).toBe(enabledA.keyFingerprint)
        expect(completedB.enabled).toBe(true)
        expect(adapterB.commandsRoles.get('local-plugin-cmd')?.content).toBe(
          'Synced over plugin backend in local mode',
        )
      } finally {
        serviceA.stop()
        serviceB.stop()
        await bridge.close()
      }
    }

    // 3) Signed-in source host must reject an unauthenticated local device's handoff request.
    {
      const vault = new FakeCloudVaultBackend()
      const dirA = await makeTempDir()
      const dirB = await makeTempDir()
      const ownRelayConfig = {
        url: 'https://relay.example.com',
        pin: null,
        supportsSync: true,
        getAccessKey: async () => 'own-relay-secret-key',
      }
      const bridge = await createPairedRelayBridge({
        hostAccount: 'acc_pro_1',
        clientAccount: null,
        hostDeviceId: 'dev-signed-source',
        clientDeviceId: 'dev-unsigned-target',
      })
      const serviceA = new ConfigSyncService({
        userDataPath: dirA,
        getDeviceId: () => 'dev-signed-source',
        getDeviceName: () => 'Signed Source',
        getAccountStatus: makeProAccount,
        isCloudEnabled: () => true,
        getAccessToken: async () => 'tok-pro',
        keyStore: new InMemorySyncKeyStore(),
        adapter: new MemoryLocalAdapter(),
        getOwnRelaySyncConfig: () => ownRelayConfig,
        createBackend: () => vault,
        answerRemoteKeyHandoffConfirm: bridge.answerConfirm,
      })
      const serviceB = new ConfigSyncService({
        userDataPath: dirB,
        getDeviceId: () => 'dev-unsigned-target',
        getDeviceName: () => 'Unsigned Target',
        getAccountStatus: signedOut,
        isCloudEnabled: () => false,
        getAccessToken: async () => null,
        keyStore: new InMemorySyncKeyStore(),
        adapter: new MemoryLocalAdapter(),
        getOwnRelaySyncConfig: () => ownRelayConfig,
        createBackend: () => vault,
        listOnlinePeers: () => [
          { hostId: bridge.knownHost.id, name: 'SourceHost', platform: process.platform },
        ],
        requestRemoteKeyHandoff: bridge.requestRemoteKeyHandoff,
      })
      bridge.attachSourceService(serviceA)
      try {
        await serviceA.start()
        await serviceB.start()
        await serviceA.setBackend('own-relay')
        await serviceB.setBackend('own-relay')
        await serviceA.enableFresh()

        const rejectedPromise = waitForHandoffStatus(serviceB, 'rejected')
        await serviceB.requestKeyHandoff(bridge.knownHost.id)
        const rejectedB = await rejectedPromise
        expect(rejectedB.keyInitialized).toBe(false)
        expect(rejectedB.handoff?.status).toBe('rejected')
      } finally {
        serviceA.stop()
        serviceB.stop()
        await bridge.close()
      }
    }

    // 4) Unauthenticated local source host must reject a signed-in device's handoff request.
    {
      const vault = new FakeCloudVaultBackend()
      const dirA = await makeTempDir()
      const dirB = await makeTempDir()
      const ownRelayConfig = {
        url: 'https://relay.example.com',
        pin: null,
        supportsSync: true,
        getAccessKey: async () => 'own-relay-secret-key',
      }
      const bridge = await createPairedRelayBridge({
        hostAccount: null,
        clientAccount: 'acc_pro_1',
        hostDeviceId: 'dev-unsigned-source',
        clientDeviceId: 'dev-signed-target',
      })
      const serviceA = new ConfigSyncService({
        userDataPath: dirA,
        getDeviceId: () => 'dev-unsigned-source',
        getDeviceName: () => 'Unsigned Source',
        getAccountStatus: signedOut,
        isCloudEnabled: () => false,
        getAccessToken: async () => null,
        keyStore: new InMemorySyncKeyStore(),
        adapter: new MemoryLocalAdapter(),
        getOwnRelaySyncConfig: () => ownRelayConfig,
        createBackend: () => vault,
        answerRemoteKeyHandoffConfirm: bridge.answerConfirm,
      })
      const serviceB = new ConfigSyncService({
        userDataPath: dirB,
        getDeviceId: () => 'dev-signed-target',
        getDeviceName: () => 'Signed Target',
        getAccountStatus: makeProAccount,
        isCloudEnabled: () => true,
        getAccessToken: async () => 'tok-pro',
        keyStore: new InMemorySyncKeyStore(),
        adapter: new MemoryLocalAdapter(),
        getOwnRelaySyncConfig: () => ownRelayConfig,
        createBackend: () => vault,
        listOnlinePeers: () => [
          { hostId: bridge.knownHost.id, name: 'SourceHost', platform: process.platform },
        ],
        requestRemoteKeyHandoff: bridge.requestRemoteKeyHandoff,
      })
      bridge.attachSourceService(serviceA)
      try {
        await serviceA.start()
        await serviceB.start()
        await serviceA.setBackend('own-relay')
        await serviceB.setBackend('own-relay')
        await serviceA.enableFresh()

        const rejectedPromise = waitForHandoffStatus(serviceB, 'rejected')
        await serviceB.requestKeyHandoff(bridge.knownHost.id)
        const rejectedB = await rejectedPromise
        expect(rejectedB.keyInitialized).toBe(false)
        expect(rejectedB.handoff?.status).toBe('rejected')
      } finally {
        serviceA.stop()
        serviceB.stop()
        await bridge.close()
      }
    }
  })

  it('surfaces cloud HTTP 507 quota_exceeded through ConfigSyncService without refreshing lastSyncAt (#7673)', async () => {
    const dir = await makeTempDir()
    const keyStore = new InMemorySyncKeyStore()
    const adapter = new MemoryLocalAdapter()
    const vault = new FakeCloudVaultBackend()
    let clock = 1_706_500_000_000
    let rejectWithQuota507 = false

    const backend: SyncStorageBackend = {
      id: vault.id,
      status: () => vault.status(),
      list: (params) => vault.list(params),
      get: (domain, itemId) => vault.get(domain, itemId),
      put: async (params) => {
        if (rejectWithQuota507) {
          return {
            ok: false,
            reason: 'quota_exceeded',
            usedBytes: 20 * 1024 * 1024,
            quotaBytes: 20 * 1024 * 1024,
            message: 'Cloud vault quota exceeded',
          }
        }
        return vault.put(params)
      },
      delete: (params) => vault.delete(params),
      reset: () => vault.reset(),
    }

    const service = new ConfigSyncService({
      userDataPath: dir,
      getDeviceId: () => 'dev-quota-svc',
      getDeviceName: () => 'Quota Service Host',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore,
      adapter,
      now: () => (clock += 100),
      createBackend: () => backend,
    })

    try {
      await service.start()
      const { state: enabled } = await service.enableFresh()
      expect(enabled.status).toBe('idle')
      expect(enabled.error).toBeNull()
      expect(enabled.lastSyncAt).not.toBeNull()
      const baselineLastSyncAt = enabled.lastSyncAt!

      adapter.settings = { appearance: { theme: 'ocean', zoom: 1.1 } }
      rejectWithQuota507 = true
      const failed = await service.syncNow()
      expect(failed.status).toBe('error')
      expect(failed.error).toContain('quota exceeded')
      expect(failed.error).toContain('Cloud vault quota exceeded')
      expect(failed.usedBytes).toBe(20 * 1024 * 1024)
      expect(failed.quotaBytes).toBe(20 * 1024 * 1024)
      expect(failed.lastSyncAt).toBe(baselineLastSyncAt)

      rejectWithQuota507 = false
      const recovered = await service.syncNow()
      expect(recovered.status).toBe('idle')
      expect(recovered.error).toBeNull()
      expect(recovered.lastSyncAt).toBeGreaterThan(baselineLastSyncAt)
    } finally {
      service.stop()
    }
  })
})
