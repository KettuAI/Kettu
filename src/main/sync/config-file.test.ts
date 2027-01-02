// Verifies corrupt or incompatible `sync/config.json` handling: warning log, `.corrupt-*`
// quarantine backup, fail-closed security policy posture, and non-overwrite behavior (#12854).

import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AccountStatus } from '@shared/account'
import {
  CONFIG_SYNC_CORE_DOMAINS,
  CONFIG_SYNC_OPTIONAL_KEYS,
  type SyncDeleteResult,
  type SyncPutResult,
  type SyncRemoteGetResult,
  type SyncRemoteItemMeta,
  type SyncRemoteStatus,
  type SyncStorageBackend,
} from '@shared/config-sync'
import {
  failSafePersistedConfig,
  loadSyncConfigFile,
  parsePersistedSyncConfig,
} from './config-file'
import { InMemorySyncKeyStore } from './crypto'
import type { LocalSyncAdapter } from './manager'
import { ConfigSyncService } from './service'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kettu-sync-config-'))
  tempDirs.push(dir)
  return dir
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

function makeProAccount(): AccountStatus {
  return {
    state: 'signed-in',
    account: { id: 'acc_pro_1', email: 'pro@example.com', name: 'Pro User', avatar: null },
    plan: {
      id: 'pro',
      name: 'Pro',
      maxDevices: 10,
      storageBytes: 20 * 1024 * 1024 * 1024,
    },
    usage: { devices: 1, storageBytes: 0 },
    subscription: 'active',
    points: 0,
    manageUrl: 'https://www.kettu.sh/account/',
    pointsUrl: 'https://www.kettu.sh/points',
    plainText: false,
  }
}

function makeStubAdapter(): LocalSyncAdapter {
  return {
    readLocalInput: async () => ({
      settings: {},
    }),
    applyRemoteChanges: async () => undefined,
    restoreBackupState: async () => undefined,
  }
}

function makeStubBackend(): SyncStorageBackend {
  return {
    id: 'kettu-cloud',
    status: async (): Promise<SyncRemoteStatus> => ({
      enabled: true,
      vaultGeneration: 1,
      cursor: 0,
      usedBytes: 0,
      quotaBytes: 20 * 1024 * 1024 * 1024,
    }),
    list: async (): Promise<{
      vaultGeneration: number
      nextCursor: number
      items: SyncRemoteItemMeta[]
    }> => ({ vaultGeneration: 1, nextCursor: 0, items: [] }),
    get: async (): Promise<SyncRemoteGetResult> => null,
    put: async (): Promise<SyncPutResult> => ({
      ok: true,
      etag: 'e1',
      revision: 1,
      vaultGeneration: 1,
      updatedAt: Date.now(),
    }),
    delete: async (): Promise<SyncDeleteResult> => ({
      ok: true,
      revision: 2,
      vaultGeneration: 1,
      updatedAt: Date.now(),
    }),
    reset: async () => ({ vaultGeneration: 2, usedBytes: 0 }),
  }
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map(async (dir) => {
      await chmod(join(dir, 'sync'), 0o700).catch(() => undefined)
      await rm(dir, { recursive: true, force: true })
    }),
  )
})

describe('sync/config.json corrupt and incompatible version handling (#12854)', () => {
  it('quarantines invalid JSON, warns, enforces fail-safe security policies, and avoids overwriting on reads/restarts', async () => {
    const dir = await makeTempDir()
    const syncDir = join(dir, 'sync')
    const configPath = join(syncDir, 'config.json')
    const keyStore = new InMemorySyncKeyStore()
    const backend = makeStubBackend()
    let clock = 1_735_300_000_000

    // 1. Configure hardened policies normally first, then corrupt sync/config.json on disk.
    const setup = new ConfigSyncService({
      userDataPath: dir,
      getDeviceId: () => 'dev-1',
      getDeviceName: () => 'Host 1',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore,
      adapter: makeStubAdapter(),
      createBackend: () => backend,
      now: () => (clock += 100),
    })
    await setup.start()
    await setup.enableFresh()
    await setup.setAutoTrustKeyHandoff(false)
    await setup.setRequireExecutableGate(true)
    await setup.setDomainEnabled('secrets', false)
    await setup.stop()

    const corruptPayload = '{"version": 1, "enabled": true, BROKEN_JSON'
    await writeFile(configPath, corruptPayload, { mode: 0o600 })

    // 2. Restart with invalid JSON: must warn, quarantine, fail closed, and not rewrite config.json.
    const warnings: string[] = []
    const errors: string[] = []
    const answers: Array<{ confirmId: number; approved: boolean }> = []
    const restarted = new ConfigSyncService({
      userDataPath: dir,
      getDeviceId: () => 'dev-1',
      getDeviceName: () => 'Host 1',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore,
      adapter: makeStubAdapter(),
      createBackend: () => backend,
      now: () => (clock += 100),
      answerRemoteKeyHandoffConfirm: (confirmId, approved) => {
        answers.push({ confirmId, approved })
        return true
      },
      log: {
        info: () => {},
        warn: (msg) => warnings.push(msg),
        error: (msg) => errors.push(msg),
      },
    })

    try {
      await restarted.start()
      const state = await restarted.getState()

      expect(errors).toEqual([])
      expect(warnings.some((w) => w.includes('sync/config.json') && /invalid/i.test(w))).toBe(true)
      expect(warnings.some((w) => w.includes('config.corrupt-'))).toBe(true)

      // Quarantine backup exists with exact original bytes; config.json was NOT recreated.
      expect(await exists(configPath)).toBe(false)
      const syncFiles = await readdir(syncDir)
      const backups = syncFiles.filter(
        (name) => name.startsWith('config.corrupt-') && name.endsWith('.json'),
      )
      expect(backups).toHaveLength(1)
      expect(await readFile(join(syncDir, backups[0]!), 'utf8')).toBe(corruptPayload)

      // Fail-safe security posture: never relaxed to permissive defaults.
      expect(state.enabled).toBe(false)
      expect(state.status).toBe('disabled')
      expect(state.autoTrustPairedKeyHandoff).toBe(false)
      expect(state.requireExecutableGate).toBe(true)
      expect(state.relayPushEnabled).toBe(false)
      expect(state.botPersonasBackupOnly).toBe(true)
      for (const domain of CONFIG_SYNC_CORE_DOMAINS) {
        expect(state.coreDomains[domain], `core domain ${domain}`).toBe(false)
      }
      for (const key of CONFIG_SYNC_OPTIONAL_KEYS) {
        expect(state.optionalDomains[key], `optional domain ${key}`).toBe(false)
      }
      expect(state.error).toContain(backups[0]!)

      // Unrelated reads/status/recovery calls must NOT recreate or overwrite sync/config.json.
      await restarted.getState()
      await restarted.syncNow()
      await restarted.onAccountChanged()
      await restarted.onPluginBackendsChanged()
      await restarted.getRecoveryCode()
      expect(await exists(configPath)).toBe(false)

      // Incoming key handoff must NOT auto-approve under fail-safe posture.
      restarted.handleIncomingKeyHandoffConfirm({
        confirmId: 77,
        accountId: 'acc_pro_1',
        targetDeviceId: 'dev-peer',
        requestingDeviceId: 'dev-peer',
        requestingDeviceName: 'Peer',
        via: 'direct',
        sasCode: '123 456',
        createdAt: clock,
        expiresAt: clock + 60_000,
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(answers).toEqual([])
      expect((await restarted.getState()).handoff?.status).toBe('pending')
      expect(await exists(configPath)).toBe(false)
    } finally {
      await restarted.stop()
    }

    // 3. A second restart before reconfiguration must STILL remain fail-closed (not fresh defaults).
    const secondWarnings: string[] = []
    const secondRestart = new ConfigSyncService({
      userDataPath: dir,
      getDeviceId: () => 'dev-1',
      getDeviceName: () => 'Host 1',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore,
      adapter: makeStubAdapter(),
      createBackend: () => backend,
      now: () => (clock += 100),
      log: {
        info: () => {},
        warn: (msg) => secondWarnings.push(msg),
        error: () => {},
      },
    })
    try {
      await secondRestart.start()
      const state2 = await secondRestart.getState()
      expect(secondWarnings.some((w) => w.includes('config.corrupt-'))).toBe(true)
      expect(state2.enabled).toBe(false)
      expect(state2.autoTrustPairedKeyHandoff).toBe(false)
      expect(state2.requireExecutableGate).toBe(true)
      expect(state2.coreDomains.secrets).toBe(false)
      expect(await exists(configPath)).toBe(false)

      // Explicit reconfiguration writes a valid config starting from fail-safe posture and keeps backup intact.
      const updated = await secondRestart.setDomainEnabled('settings', true)
      expect(updated.coreDomains.settings).toBe(true)
      expect(updated.coreDomains.secrets).toBe(false)
      expect(updated.autoTrustPairedKeyHandoff).toBe(false)
      expect(updated.requireExecutableGate).toBe(true)
      expect(updated.error).toBeNull()
      expect(await exists(configPath)).toBe(true)
      const syncFilesAfter = await readdir(syncDir)
      const backupsAfter = syncFilesAfter.filter(
        (name) => name.startsWith('config.corrupt-') && name.endsWith('.json'),
      )
      expect(backupsAfter).toHaveLength(1)
      expect(await readFile(join(syncDir, backupsAfter[0]!), 'utf8')).toBe(corruptPayload)
    } finally {
      await secondRestart.stop()
    }
  })

  it('quarantines incompatible schema version: 999 with warning and fail-safe policies without overwriting', async () => {
    const dir = await makeTempDir()
    const syncDir = join(dir, 'sync')
    const configPath = join(syncDir, 'config.json')
    await mkdir(syncDir, { recursive: true, mode: 0o700 })

    const futurePayload = `${JSON.stringify(
      {
        version: 999,
        enabled: true,
        autoTrustPairedKeyHandoff: false,
        requireExecutableGate: true,
        coreDomains: { secrets: false },
      },
      null,
      2,
    )}\n`
    await writeFile(configPath, futurePayload, { mode: 0o600 })

    const warnings: string[] = []
    const service = new ConfigSyncService({
      userDataPath: dir,
      getDeviceId: () => 'dev-future',
      getDeviceName: () => 'Future Host',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore: new InMemorySyncKeyStore(),
      adapter: makeStubAdapter(),
      createBackend: makeStubBackend,
      now: () => 1_735_400_000_000,
      log: {
        info: () => {},
        warn: (msg) => warnings.push(msg),
        error: () => {},
      },
    })

    try {
      await service.start()
      const state = await service.getState()

      expect(warnings.some((w) => w.includes('999'))).toBe(true)
      expect(warnings.some((w) => w.includes('config.corrupt-1735400000000.json'))).toBe(true)
      expect(await exists(configPath)).toBe(false)

      const backupPath = join(syncDir, 'config.corrupt-1735400000000.json')
      expect(await readFile(backupPath, 'utf8')).toBe(futurePayload)

      expect(state.enabled).toBe(false)
      expect(state.autoTrustPairedKeyHandoff).toBe(false)
      expect(state.requireExecutableGate).toBe(true)
      expect(state.relayPushEnabled).toBe(false)
      expect(state.botPersonasBackupOnly).toBe(true)
      expect(state.coreDomains.secrets).toBe(false)
      expect(state.error).toContain('999')
      expect(state.error).toContain('config.corrupt-1735400000000.json')

      // Status / syncNow must not recreate sync/config.json.
      await service.syncNow()
      expect(await exists(configPath)).toBe(false)
    } finally {
      await service.stop()
    }
  })

  it('rejects non-object/missing-version configs and blocks writes when quarantine backup fails', async () => {
    expect(parsePersistedSyncConfig(null)).toMatchObject({ ok: false })
    expect(parsePersistedSyncConfig([])).toMatchObject({ ok: false })
    expect(parsePersistedSyncConfig({})).toMatchObject({ ok: false })
    expect(parsePersistedSyncConfig({ version: '1' })).toMatchObject({ ok: false })
    expect(parsePersistedSyncConfig({ version: 999 })).toMatchObject({ ok: false })

    // Unit test quarantine failure directly (cross-platform, works even as root).
    const dir = await makeTempDir()
    const syncDir = join(dir, 'sync')
    const configPath = join(syncDir, 'config.json')
    await mkdir(syncDir, { recursive: true, mode: 0o700 })
    await writeFile(configPath, '{broken', { mode: 0o600 })

    const warnings: string[] = []
    const errors: string[] = []
    const result = await loadSyncConfigFile(configPath, {
      now: () => 1_735_500_000_000,
      log: {
        warn: (msg) => warnings.push(msg),
        error: (msg) => errors.push(msg),
      },
      quarantine: async () => {
        throw new Error('EACCES: read-only directory')
      },
    })
    expect(result.kind).toBe('corrupt-unquarantined')
    expect(result.kind === 'corrupt-unquarantined' && result.config).toEqual(
      failSafePersistedConfig(),
    )
    expect(warnings).toHaveLength(1)
    expect(errors).toHaveLength(1)
    expect(await readFile(configPath, 'utf8')).toBe('{broken')

    // End-to-end non-overwrite check when quarantine fails on POSIX non-root.
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const roDir = await makeTempDir()
      const roSyncDir = join(roDir, 'sync')
      const roConfigPath = join(roSyncDir, 'config.json')
      await mkdir(roSyncDir, { recursive: true, mode: 0o700 })
      await writeFile(roConfigPath, '{broken-ro', { mode: 0o600 })
      await chmod(roSyncDir, 0o500)

      const roService = new ConfigSyncService({
        userDataPath: roDir,
        getDeviceId: () => 'dev-ro',
        getDeviceName: () => 'RO Host',
        getAccountStatus: makeProAccount,
        isCloudEnabled: () => true,
        getAccessToken: async () => 'tok-pro',
        keyStore: new InMemorySyncKeyStore(),
        adapter: makeStubAdapter(),
        createBackend: makeStubBackend,
        log: { info: () => {}, warn: () => {}, error: () => {} },
      })
      try {
        await roService.start()
        const state = await roService.getState()
        expect(state.enabled).toBe(false)
        expect(state.autoTrustPairedKeyHandoff).toBe(false)
        expect(state.requireExecutableGate).toBe(true)
        expect(state.coreDomains.secrets).toBe(false)
        expect(state.error).toContain('could not be backed up')

        await expect(roService.setAutoTrustKeyHandoff(true)).rejects.toThrow(
          /could not be backed up/i,
        )
        expect(await readFile(roConfigPath, 'utf8')).toBe('{broken-ro')
      } finally {
        await roService.stop()
        await chmod(roSyncDir, 0o700)
      }
    }
  })

  it('waits for in-flight manager writes to settle in stop() before removing the folder', async () => {
    const dir = await makeTempDir()
    const keyStore = new InMemorySyncKeyStore()
    let releaseList!: () => void
    let listStarted!: () => void
    const listStartedPromise = new Promise<void>((resolve) => {
      listStarted = resolve
    })
    const listGate = new Promise<void>((resolve) => {
      releaseList = resolve
    })
    let blockList = false
    const baseBackend = makeStubBackend()
    const backend: SyncStorageBackend = {
      ...baseBackend,
      list: async (params) => {
        if (blockList) {
          blockList = false
          listStarted()
          await listGate
        }
        return baseBackend.list(params)
      },
    }

    const service = new ConfigSyncService({
      userDataPath: dir,
      getDeviceId: () => 'dev-stop-drain',
      getDeviceName: () => 'Stop Drain Host',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore,
      adapter: makeStubAdapter(),
      createBackend: () => backend,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    })

    await service.start()
    await service.enableFresh()

    blockList = true
    const syncing = service.syncNow()
    await listStartedPromise

    let stoppedSettled = false
    const stopping = service.stop().then(() => {
      stoppedSettled = true
    })
    let secondStopSettled = false
    const secondStopping = service.stop().then(() => {
      secondStopSettled = true
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(stoppedSettled).toBe(false)
    expect(secondStopSettled).toBe(false)

    releaseList()
    await Promise.all([stopping, secondStopping])
    expect(stoppedSettled).toBe(true)
    expect(secondStopSettled).toBe(true)

    // Removing the sync folder immediately after stop() must not race with an in-flight write.
    await rm(dir, { recursive: true, force: true })
    await syncing
  })

  it('waits for an in-flight manager lazy load in stop() before removing the folder', async () => {
    const dir = await makeTempDir()
    const baseKeyStore = new InMemorySyncKeyStore()
    let releaseHasKey!: () => void
    let hasKeyStarted!: () => void
    const hasKeyStartedPromise = new Promise<void>((resolve) => {
      hasKeyStarted = resolve
    })
    const hasKeyGate = new Promise<void>((resolve) => {
      releaseHasKey = resolve
    })
    let blockHasKey = false
    const keyStore: InMemorySyncKeyStore = Object.assign(Object.create(baseKeyStore), {
      hasKey: async (accountId: string) => {
        if (blockHasKey) {
          blockHasKey = false
          hasKeyStarted()
          await hasKeyGate
        }
        return baseKeyStore.hasKey(accountId)
      },
    })

    const service = new ConfigSyncService({
      userDataPath: dir,
      getDeviceId: () => 'dev-lazy-load',
      getDeviceName: () => 'Lazy Load Host',
      getAccountStatus: makeProAccount,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'tok-pro',
      keyStore,
      adapter: makeStubAdapter(),
      createBackend: makeStubBackend,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    })

    blockHasKey = true
    const starting = service.start()
    await hasKeyStartedPromise

    let stoppedSettled = false
    const stopping = service.stop().then(() => {
      stoppedSettled = true
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(stoppedSettled).toBe(false)

    releaseHasKey()
    await stopping
    expect(stoppedSettled).toBe(true)

    await rm(dir, { recursive: true, force: true })
    await starting
  })
})
