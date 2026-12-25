// Tests for multi-relay E2EE Config Sync: per-ID `'own-relay:<id>'` backend listing & binding,
// legacy `'own-relay'` resolution, `hosts-network` multi-relay prefs, and `secrets` per-ID
// `service:own-relay-key:<id>` sync & deletion across machines (#5930).

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  encodeSyncItemId,
  isOwnRelaySyncBackendId,
  OWN_RELAY_SYNC_BACKEND_ID,
  ownRelaySyncBackendId,
  parseOwnRelaySyncBackendId,
  type ConfigSyncDomain,
  type SyncRemoteGetResult,
  type SyncRemoteItemMeta,
  type SyncStorageBackend,
} from '@shared/config-sync'
import { NO_SYSTEM_ENCRYPTION } from '../../daemon/key'
import {
  deleteAccessKeyFor,
  loadAccessKeys,
  OwnRelayAccessKeysStore,
  setAccessKeyFor,
  type IdentityCipher,
} from '../remote-identity'
import { SettingsStore } from '../settings'
import { InMemorySyncKeyStore } from './crypto'
import { DesktopLocalSyncAdapter } from './local-adapter'
import { ConfigSyncManager } from './manager'
import { ConfigSyncService, resolveOwnRelaySyncConfigs } from './service'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** Loads a SettingsStore and flushes its debounced JsonFileWriter before temp dirs are removed. */
async function loadSettings(dir: string): Promise<SettingsStore> {
  const store = await SettingsStore.load(dir)
  cleanups.push(() => store.flush())
  return store
}

function trackManager(manager: ConfigSyncManager): ConfigSyncManager {
  cleanups.push(() => manager.dispose())
  return manager
}

function trackService(service: ConfigSyncService): ConfigSyncService {
  cleanups.push(async () => {
    service.stop()
  })
  return service
}

describe('multi-relay config sync backend IDs and per-ID sync adapter (#5930)', () => {
  it('encodes, parses, and validates own-relay:<id> backend identifiers', () => {
    expect(ownRelaySyncBackendId('home')).toBe('own-relay:home')
    expect(isOwnRelaySyncBackendId('own-relay')).toBe(true)
    expect(isOwnRelaySyncBackendId('own-relay:home')).toBe(true)
    expect(isOwnRelaySyncBackendId('kettu-cloud')).toBe(false)
    expect(parseOwnRelaySyncBackendId('own-relay:home')).toBe('home')
    expect(parseOwnRelaySyncBackendId('own-relay')).toBe('default')
    expect(parseOwnRelaySyncBackendId('kettu-cloud')).toBeNull()
  })

  it('lists each enabled own relay with sync support as own-relay:<id> and binds per-ID keys strictly', async () => {
    const dir = await makeTempDir('kettu-sync-multi-backend-')
    const settings = await loadSettings(dir)
    const home = settings.addOwnRelay({
      id: 'home',
      name: 'Home Relay',
      url: 'https://home.example.com',
      pin: null,
      enabled: true,
    })
    const office = settings.addOwnRelay({
      id: 'office',
      name: 'Office Relay',
      url: 'https://office.example.com',
      pin: null,
      enabled: true,
    })
    const keys: Record<string, string> = {
      [home.id]: 'krk_home_sync_secret_0123456789abcd',
      [office.id]: 'krk_office_sync_secret_fedcba987654',
    }
    const featuresMap: Record<string, string[]> = {
      'https://home.example.com': ['access-key', 'sync'],
      'https://office.example.com': ['access-key', 'sync', 'webhooks'],
    }
    const listOwnRelaySyncConfigs = () =>
      resolveOwnRelaySyncConfigs({
        ownRelays: settings.get().remote.ownRelays,
        accessKeys: keys,
        featuresFor: (relay) => featuresMap[relay.url] ?? null,
      })

    const createdFor: string[] = []
    const service = trackService(
      new ConfigSyncService({
        userDataPath: dir,
        getDeviceId: () => 'dev-1',
        getDeviceName: () => 'Mac',
        getAccountStatus: () => ({ state: 'signed-out', reason: null, failure: null }),
        isCloudEnabled: () => false,
        getAccessToken: async () => null,
        identityCipher: NO_SYSTEM_ENCRYPTION,
        adapter: new DesktopLocalSyncAdapter({ userDataPath: dir, settings }),
        listOwnRelaySyncConfigs,
        createBackend: (backendId) => {
          createdFor.push(backendId)
          return {
            id: backendId,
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
              ok: true as const,
              etag: 'e1',
              revision: 1,
              updatedAt: Date.now(),
              vaultGeneration: 1,
              usedBytes: 0,
            }),
            delete: async () => ({
              ok: true as const,
              revision: 1,
              updatedAt: Date.now(),
              vaultGeneration: 1,
            }),
            reset: async () => ({ vaultGeneration: 2, usedBytes: 0 }),
          }
        },
      }),
    )

    const state = await service.getState()
    const ownOptions = state.availableBackends.filter((b) => b.kind === 'own-relay')
    expect(ownOptions.map((b) => b.id)).toEqual(['own-relay:home', 'own-relay:office'])
    expect(ownOptions.map((b) => b.name)).toEqual(['Home Relay', 'Office Relay'])

    // Verify each resolved config exposes ONLY its own key.
    const configs = listOwnRelaySyncConfigs()
    expect(await configs[0]!.getAccessKey()).toBe(keys[home.id])
    expect(await configs[1]!.getAccessKey()).toBe(keys[office.id])

    // Selecting explicit own-relay:office persists that backend ID.
    const next = await service.setBackend('own-relay:office')
    expect(next.backendId).toBe('own-relay:office')

    // Selecting legacy 'own-relay' resolves cleanly to the first sync-capable own relay.
    const legacy = await service.setBackend(OWN_RELAY_SYNC_BACKEND_ID)
    expect(legacy.backendId).toBe('own-relay:home')
    service.stop()
  })

  it('syncs multi-relay hosts-network prefs and per-ID service:own-relay-key:<id> secrets across machines', async () => {
    const dirA = await makeTempDir('kettu-sync-machine-a-')
    const dirB = await makeTempDir('kettu-sync-machine-b-')
    const settingsA = await loadSettings(dirA)
    const settingsB = await loadSettings(dirB)

    const a1 = settingsA.addOwnRelay({
      id: 'home',
      name: 'Home',
      url: 'https://home.example.com',
      pin: null,
      enabled: true,
    })
    const a2 = settingsA.addOwnRelay({
      id: 'lab',
      name: 'Lab',
      url: 'https://lab.example.com',
      pin: null,
      enabled: true,
    })
    settingsA.update({
      remote: {
        officialRelay: true,
        communityRelay: false,
        webhookRelayId: a2.id,
      },
    })
    settingsA.setRelayMode('priority')
    settingsA.reorderRelays([`own:${a2.id}`, 'official', `own:${a1.id}`, 'community'])

    let keysA: Record<string, string> = {}
    keysA = await setAccessKeyFor(
      dirA,
      NO_SYSTEM_ENCRYPTION,
      a1.id,
      'krk_home_key_1111111111111111',
    )
    keysA = await setAccessKeyFor(
      dirA,
      NO_SYSTEM_ENCRYPTION,
      a2.id,
      'krk_lab_key_22222222222222222',
    )

    let keysB: Record<string, string> = {}

    const adapterA = new DesktopLocalSyncAdapter({
      userDataPath: dirA,
      settings: settingsA,
      ownRelayKeys: {
        read: async () => ({ ...keysA }),
        set: async (id, key) => {
          keysA = await setAccessKeyFor(dirA, NO_SYSTEM_ENCRYPTION, id, key)
        },
        delete: async (id) => {
          keysA = await deleteAccessKeyFor(dirA, NO_SYSTEM_ENCRYPTION, id)
        },
      },
    })
    const adapterB = new DesktopLocalSyncAdapter({
      userDataPath: dirB,
      settings: settingsB,
      ownRelayKeys: {
        read: async () => ({ ...keysB }),
        set: async (id, key) => {
          keysB = await setAccessKeyFor(dirB, NO_SYSTEM_ENCRYPTION, id, key)
        },
        delete: async (id) => {
          keysB = await deleteAccessKeyFor(dirB, NO_SYSTEM_ENCRYPTION, id)
        },
      },
    })

    // Read local state on machine A: ownRelays are exported separately from relay-prefs:default.
    const inputA = await adapterA.readLocalInput()
    expect(inputA.hostsNetwork?.relayPrefs).toMatchObject({
      relayMode: 'priority',
      officialRelay: true,
      communityRelay: false,
      webhookRelayId: 'lab',
      relayOrder: ['own:lab', 'official', 'own:home', 'community'],
    })
    expect(inputA.hostsNetwork?.relayPrefs?.ownRelays).toBeUndefined()
    expect(inputA.hostsNetwork?.ownRelays).toEqual([
      { id: 'home', name: 'Home', url: 'https://home.example.com', pin: null, enabled: true },
      { id: 'lab', name: 'Lab', url: 'https://lab.example.com', pin: null, enabled: true },
    ])
    expect(inputA.secretsVault?.ownRelayKeys).toEqual({
      home: 'krk_home_key_1111111111111111',
      lab: 'krk_lab_key_22222222222222222',
    })

    // Apply machine A's per-ID own-relay records, relay prefs, and secrets onto machine B.
    await adapterB.applyRemoteChanges({
      settings: {},
      upserts: [
        {
          domain: 'hosts-network',
          itemId: 'own-relay:home',
          value: { kind: 'own_relay', ...inputA.hostsNetwork!.ownRelays![0]! },
        },
        {
          domain: 'hosts-network',
          itemId: 'own-relay:lab',
          value: { kind: 'own_relay', ...inputA.hostsNetwork!.ownRelays![1]! },
        },
        {
          domain: 'hosts-network',
          itemId: 'relay-prefs:default',
          value: {
            kind: 'relay_prefs',
            ...inputA.hostsNetwork!.relayPrefs,
          },
        },
        {
          domain: 'secrets',
          itemId: 'service:own-relay-key:home',
          value: {
            kind: 'own_relay_key',
            relayId: 'home',
            accessKey: 'krk_home_key_1111111111111111',
          },
        },
        {
          domain: 'secrets',
          itemId: 'service:own-relay-key:lab',
          value: {
            kind: 'own_relay_key',
            relayId: 'lab',
            accessKey: 'krk_lab_key_22222222222222222',
          },
        },
      ],
      deletes: [],
    })

    const remoteB = settingsB.get().remote
    expect(remoteB.relayMode).toBe('priority')
    expect(remoteB.officialRelay).toBe(true)
    expect(remoteB.communityRelay).toBe(false)
    expect(remoteB.webhookRelayId).toBe('lab')
    expect(remoteB.relayOrder).toEqual(['own:lab', 'official', 'own:home', 'community'])
    expect(remoteB.ownRelays).toEqual(settingsA.get().remote.ownRelays)
    expect(await loadAccessKeys(dirB, NO_SYSTEM_ENCRYPTION)).toEqual({
      home: 'krk_home_key_1111111111111111',
      lab: 'krk_lab_key_22222222222222222',
    })

    // A legacy relay_prefs payload with ownRelays: [] / ownRelayEnabled: false must NEVER wipe or
    // disable existing ownRelays on machine B.
    await adapterB.applyRemoteChanges({
      settings: {},
      upserts: [
        {
          domain: 'hosts-network',
          itemId: 'relay-prefs:default',
          value: {
            kind: 'relay_prefs',
            ownRelays: [],
            ownRelayEnabled: false,
            ownRelayUrl: null,
            allowUserForwards: false,
          },
        },
      ],
      deletes: [],
    })
    expect(settingsB.get().remote.allowUserForwards).toBe(false)
    expect(settingsB.get().remote.ownRelays).toEqual(settingsA.get().remote.ownRelays)

    // Syncing deletion of `own-relay:home` and `service:own-relay-key:home` removes ONLY home.
    await adapterB.applyRemoteChanges({
      settings: {},
      upserts: [],
      deletes: [
        { domain: 'hosts-network', itemId: 'own-relay:home' },
        { domain: 'secrets', itemId: 'service:own-relay-key:home' },
      ],
    })
    expect(settingsB.get().remote.ownRelays.map((entry) => entry.id)).toEqual(['lab'])
    expect(await loadAccessKeys(dirB, NO_SYSTEM_ENCRYPTION)).toEqual({
      lab: 'krk_lab_key_22222222222222222',
    })
  })

  it('syncs concurrent ownRelays and unrelated relay-prefs edits across two devices without LWW loss', async () => {
    const dirA = await makeTempDir('kettu-sync-own-lww-a-')
    const dirB = await makeTempDir('kettu-sync-own-lww-b-')
    const settingsA = await loadSettings(dirA)
    const settingsB = await loadSettings(dirB)

    let keysA: Record<string, string> = {}
    let keysB: Record<string, string> = {}

    const adapterA = new DesktopLocalSyncAdapter({
      userDataPath: dirA,
      settings: settingsA,
      ownRelayKeys: {
        read: async () => ({ ...keysA }),
        set: async (id, key) => {
          keysA = await setAccessKeyFor(dirA, NO_SYSTEM_ENCRYPTION, id, key)
        },
        delete: async (id) => {
          keysA = await deleteAccessKeyFor(dirA, NO_SYSTEM_ENCRYPTION, id)
        },
      },
    })
    const adapterB = new DesktopLocalSyncAdapter({
      userDataPath: dirB,
      settings: settingsB,
      ownRelayKeys: {
        read: async () => ({ ...keysB }),
        set: async (id, key) => {
          keysB = await setAccessKeyFor(dirB, NO_SYSTEM_ENCRYPTION, id, key)
        },
        delete: async (id) => {
          keysB = await deleteAccessKeyFor(dirB, NO_SYSTEM_ENCRYPTION, id)
        },
      },
    })

    // In-memory mock backend shared by Device A and Device B.
    let revision = 0
    const store = new Map<
      string,
      {
        domain: ConfigSyncDomain
        itemId: string
        schemaVersion: number
        vaultGeneration: number
        etag: string
        revision: number
        updatedAt: number
        deleted: boolean
        ciphertext: Uint8Array
        deviceId: string | null
      }
    >()
    const backend: SyncStorageBackend = {
      id: 'kettu-cloud',
      status: async () => ({
        enabled: true,
        vaultGeneration: 1,
        cursor: revision,
        usedBytes: 0,
        quotaBytes: 1024 * 1024,
      }),
      list: async (params) => {
        const since = params?.since ?? 0
        const items: SyncRemoteItemMeta[] = []
        for (const item of store.values()) {
          if (item.revision <= since) continue
          if (params?.domain && item.domain !== params.domain) continue
          if (!params?.includeDeleted && item.deleted) continue
          items.push({
            domain: item.domain,
            itemId: item.itemId,
            schemaVersion: item.schemaVersion,
            etag: item.etag,
            revision: item.revision,
            updatedAt: item.updatedAt,
            deleted: item.deleted,
            sizeBytes: item.ciphertext.byteLength,
            deviceId: item.deviceId,
          })
        }
        items.sort((a, b) => a.revision - b.revision)
        return { vaultGeneration: 1, nextCursor: revision, items }
      },
      get: async (domain, itemId): Promise<SyncRemoteGetResult> => {
        const found = store.get(`${domain}\0${itemId}`)
        if (!found) return null
        if (found.deleted) {
          return {
            deleted: true,
            revision: found.revision,
            updatedAt: found.updatedAt,
            etag: found.etag,
          }
        }
        return {
          deleted: false,
          domain: found.domain,
          itemId: found.itemId,
          schemaVersion: found.schemaVersion,
          vaultGeneration: found.vaultGeneration,
          etag: found.etag,
          revision: found.revision,
          updatedAt: found.updatedAt,
          ciphertext: new Uint8Array(found.ciphertext),
          deviceId: found.deviceId,
        }
      },
      put: async (params) => {
        const key = `${params.domain}\0${params.itemId}`
        const cur = store.get(key)
        if (params.ifNoneMatch === '*' && cur && !cur.deleted) {
          return { ok: false as const, reason: 'etag_mismatch' as const, currentEtag: cur.etag }
        }
        if (params.ifMatch && (!cur || cur.etag !== params.ifMatch)) {
          return {
            ok: false as const,
            reason: 'etag_mismatch' as const,
            currentEtag: cur?.etag ?? null,
          }
        }
        revision += 1
        const etag = `e-${revision}`
        const updatedAt = Date.now()
        store.set(key, {
          domain: params.domain,
          itemId: params.itemId,
          schemaVersion: params.schemaVersion,
          vaultGeneration: 1,
          etag,
          revision,
          updatedAt,
          deleted: false,
          ciphertext: new Uint8Array(params.ciphertext),
          deviceId: params.deviceId ?? null,
        })
        return { ok: true as const, etag, revision, updatedAt, vaultGeneration: 1, usedBytes: 0 }
      },
      delete: async (params) => {
        const key = `${params.domain}\0${params.itemId}`
        const cur = store.get(key)
        if (!cur || cur.deleted) return { ok: false as const, reason: 'not_found' as const }
        revision += 1
        const updatedAt = Date.now()
        store.set(key, { ...cur, deleted: true, revision, updatedAt, etag: `del-${revision}` })
        return { ok: true as const, revision, updatedAt, vaultGeneration: 1, usedBytes: 0 }
      },
      reset: async () => {
        store.clear()
        revision = 0
        return { vaultGeneration: 2, usedBytes: 0 }
      },
    }

    const enabledDomains: ConfigSyncDomain[] = ['hosts-network', 'secrets']
    const managerA = trackManager(
      new ConfigSyncManager({
        accountId: 'acc-own-lww',
        deviceId: 'dev-a',
        dataDir: path.join(dirA, 'sync'),
        keyStore: new InMemorySyncKeyStore(),
        backend,
        adapter: adapterA,
        enabledDomains,
        requireExecutableGate: false,
      }),
    )
    const managerB = trackManager(
      new ConfigSyncManager({
        accountId: 'acc-own-lww',
        deviceId: 'dev-b',
        dataDir: path.join(dirB, 'sync'),
        keyStore: new InMemorySyncKeyStore(),
        backend,
        adapter: adapterB,
        enabledDomains,
        requireExecutableGate: false,
      }),
    )

    const { recoveryCode } = await managerA.initializeNewKey()
    await managerB.importRecoveryCode(recoveryCode)

    // Initial baseline sync on both devices (no own relays yet).
    expect((await managerA.sync()).status).toBe('ok')
    expect((await managerB.sync()).status).toBe('ok')

    // Concurrent edits before syncing:
    // - Device A adds self-hosted relay "home" + key
    // - Device B toggles unrelated relay-prefs (`allowUserForwards: false`, `relayRegions: ['sg']`)
    //   AND adds a different self-hosted relay "office" + key
    settingsA.addOwnRelay({
      id: 'home',
      name: 'Home Relay',
      url: 'https://home.example.com',
      pin: null,
      enabled: true,
    })
    keysA = await setAccessKeyFor(
      dirA,
      NO_SYSTEM_ENCRYPTION,
      'home',
      'krk_home_concurrent_111111111111',
    )

    settingsB.update({
      remote: {
        allowUserForwards: false,
        relayRegions: ['sg'],
      },
    })
    settingsB.addOwnRelay({
      id: 'office',
      name: 'Office Relay',
      url: 'https://office.example.com',
      pin: null,
      enabled: true,
    })
    keysB = await setAccessKeyFor(
      dirB,
      NO_SYSTEM_ENCRYPTION,
      'office',
      'krk_office_concurrent_2222222222',
    )

    // Device A pushes, Device B syncs, Device A syncs again -> full convergence with ZERO conflicts.
    const syncA1 = await managerA.sync()
    expect(syncA1.status).toBe('ok')
    expect(syncA1.conflicts).toEqual([])

    const syncB1 = await managerB.sync()
    expect(syncB1.status).toBe('ok')
    expect(syncB1.conflicts).toEqual([])

    const syncA2 = await managerA.sync()
    expect(syncA2.status).toBe('ok')
    expect(syncA2.conflicts).toEqual([])

    // Both machines retain BOTH self-hosted relays, BOTH keys, AND Device B's relay-prefs edit.
    expect(
      settingsA
        .get()
        .remote.ownRelays.map((r) => r.id)
        .sort(),
    ).toEqual(['home', 'office'])
    expect(
      settingsB
        .get()
        .remote.ownRelays.map((r) => r.id)
        .sort(),
    ).toEqual(['home', 'office'])
    expect(settingsA.get().remote.allowUserForwards).toBe(false)
    expect(settingsB.get().remote.allowUserForwards).toBe(false)
    expect(settingsA.get().remote.relayRegions).toEqual(['sg'])
    expect(settingsB.get().remote.relayRegions).toEqual(['sg'])
    expect(await loadAccessKeys(dirA, NO_SYSTEM_ENCRYPTION)).toEqual({
      home: 'krk_home_concurrent_111111111111',
      office: 'krk_office_concurrent_2222222222',
    })
    expect(await loadAccessKeys(dirB, NO_SYSTEM_ENCRYPTION)).toEqual({
      home: 'krk_home_concurrent_111111111111',
      office: 'krk_office_concurrent_2222222222',
    })

    // Idempotent follow-up sync pushes nothing.
    expect((await managerA.sync()).pushed).toBe(0)
    expect((await managerB.sync()).pushed).toBe(0)

    // Deleting "home" on Device A removes ONLY "home" on Device B while keeping "office".
    settingsA.removeOwnRelay('home')
    keysA = await deleteAccessKeyFor(dirA, NO_SYSTEM_ENCRYPTION, 'home')
    expect((await managerA.sync()).deleted).toBe(2)
    expect((await managerB.sync()).status).toBe('ok')
    expect(settingsB.get().remote.ownRelays.map((r) => r.id)).toEqual(['office'])
    expect(await loadAccessKeys(dirB, NO_SYSTEM_ENCRYPTION)).toEqual({
      office: 'krk_office_concurrent_2222222222',
    })
  })

  it('guards service:own-relay-key:* with secrets.ownRelay on decryption failure and recovers cleanly (#7538)', async () => {
    const dirA = await makeTempDir('kettu-sync-own-unavailable-a-')
    const dirB = await makeTempDir('kettu-sync-own-unavailable-b-')
    const settingsA = await loadSettings(dirA)
    const settingsB = await loadSettings(dirB)

    const PREFIX = Buffer.from('ENC:')
    let decryptLockedA = false
    const makeCipher = (isLocked: () => boolean): IdentityCipher => ({
      available: async () => true,
      encrypt: async (text: string) => Buffer.concat([PREFIX, Buffer.from(text, 'utf8')]),
      decrypt: async (buf: Buffer) => {
        if (isLocked()) throw new Error('OS keychain/DPAPI decryption unavailable')
        if (!buf.subarray(0, PREFIX.length).equals(PREFIX)) throw new Error('bad ciphertext')
        return { result: buf.subarray(PREFIX.length).toString('utf8'), shouldReEncrypt: false }
      },
      plainText: () => false,
    })
    const cipherA = makeCipher(() => decryptLockedA)
    const cipherB = makeCipher(() => false)

    // Seed Device A with two encrypted self-hosted relay keys and an unrelated Cloudflare token.
    await setAccessKeyFor(dirA, cipherA, 'home', 'krk_home_secret_1111111111111111')
    await setAccessKeyFor(dirA, cipherA, 'lab', 'krk_lab_secret_22222222222222222')
    let cfTokenA: string | null = 'cf-token-initial'
    let cfTokenB: string | null = null

    let revision = 0
    const store = new Map<
      string,
      {
        domain: ConfigSyncDomain
        itemId: string
        schemaVersion: number
        vaultGeneration: number
        etag: string
        revision: number
        updatedAt: number
        deleted: boolean
        ciphertext: Uint8Array
        deviceId: string | null
      }
    >()
    const backend: SyncStorageBackend = {
      id: 'kettu-cloud',
      status: async () => ({
        enabled: true,
        vaultGeneration: 1,
        cursor: revision,
        usedBytes: 0,
        quotaBytes: 1024 * 1024,
      }),
      list: async (params) => {
        const since = params?.since ?? 0
        const items: SyncRemoteItemMeta[] = []
        for (const item of store.values()) {
          if (item.revision <= since) continue
          if (params?.domain && item.domain !== params.domain) continue
          if (!params?.includeDeleted && item.deleted) continue
          items.push({
            domain: item.domain,
            itemId: item.itemId,
            schemaVersion: item.schemaVersion,
            etag: item.etag,
            revision: item.revision,
            updatedAt: item.updatedAt,
            deleted: item.deleted,
            sizeBytes: item.ciphertext.byteLength,
            deviceId: item.deviceId,
          })
        }
        items.sort((a, b) => a.revision - b.revision)
        return { vaultGeneration: 1, nextCursor: revision, items }
      },
      get: async (domain, itemId): Promise<SyncRemoteGetResult> => {
        const found = store.get(`${domain}\0${itemId}`)
        if (!found) return null
        if (found.deleted) {
          return {
            deleted: true,
            revision: found.revision,
            updatedAt: found.updatedAt,
            etag: found.etag,
          }
        }
        return {
          deleted: false,
          domain: found.domain,
          itemId: found.itemId,
          schemaVersion: found.schemaVersion,
          vaultGeneration: found.vaultGeneration,
          etag: found.etag,
          revision: found.revision,
          updatedAt: found.updatedAt,
          ciphertext: new Uint8Array(found.ciphertext),
          deviceId: found.deviceId,
        }
      },
      put: async (params) => {
        const key = `${params.domain}\0${params.itemId}`
        const cur = store.get(key)
        if (params.ifNoneMatch === '*' && cur && !cur.deleted) {
          return { ok: false as const, reason: 'etag_mismatch' as const, currentEtag: cur.etag }
        }
        if (params.ifMatch && (!cur || cur.etag !== params.ifMatch)) {
          return {
            ok: false as const,
            reason: 'etag_mismatch' as const,
            currentEtag: cur?.etag ?? null,
          }
        }
        revision += 1
        const etag = `e-${revision}`
        const updatedAt = Date.now()
        store.set(key, {
          domain: params.domain,
          itemId: params.itemId,
          schemaVersion: params.schemaVersion,
          vaultGeneration: 1,
          etag,
          revision,
          updatedAt,
          deleted: false,
          ciphertext: new Uint8Array(params.ciphertext),
          deviceId: params.deviceId ?? null,
        })
        return { ok: true as const, etag, revision, updatedAt, vaultGeneration: 1, usedBytes: 0 }
      },
      delete: async (params) => {
        const key = `${params.domain}\0${params.itemId}`
        const cur = store.get(key)
        if (!cur || cur.deleted) return { ok: false as const, reason: 'not_found' as const }
        revision += 1
        const updatedAt = Date.now()
        store.set(key, { ...cur, deleted: true, revision, updatedAt, etag: `del-${revision}` })
        return { ok: true as const, revision, updatedAt, vaultGeneration: 1, usedBytes: 0 }
      },
      reset: async () => {
        store.clear()
        revision = 0
        return { vaultGeneration: 2, usedBytes: 0 }
      },
    }

    const enabledDomains: ConfigSyncDomain[] = ['settings', 'hosts-network', 'secrets']
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()

    let ownRelayStoreA = await OwnRelayAccessKeysStore.load(dirA, cipherA)
    const ownRelayStoreB = await OwnRelayAccessKeysStore.load(dirB, cipherB)
    let recoveredCountA = 0

    const buildAdapterA = () =>
      new DesktopLocalSyncAdapter({
        userDataPath: dirA,
        settings: settingsA,
        ownRelayKeys: {
          read: () =>
            ownRelayStoreA.readForSync(() => {
              recoveredCountA += 1
            }),
          set: async (id, key) => {
            await ownRelayStoreA.set(id, key)
          },
          delete: async (id) => {
            await ownRelayStoreA.delete(id)
          },
        },
        cloudflareToken: {
          read: async () => cfTokenA,
          write: async (token) => {
            cfTokenA = token
          },
        },
      })
    const adapterB = new DesktopLocalSyncAdapter({
      userDataPath: dirB,
      settings: settingsB,
      ownRelayKeys: {
        read: () => ownRelayStoreB.readForSync(),
        set: async (id, key) => {
          await ownRelayStoreB.set(id, key)
        },
        delete: async (id) => {
          await ownRelayStoreB.delete(id)
        },
      },
      cloudflareToken: {
        read: async () => cfTokenB,
        write: async (token) => {
          cfTokenB = token
        },
      },
    })

    const managerA1 = trackManager(
      new ConfigSyncManager({
        accountId: 'acc-7538',
        deviceId: 'dev-a',
        dataDir: path.join(dirA, 'sync'),
        keyStore: keyStoreA,
        backend,
        adapter: buildAdapterA(),
        enabledDomains,
        requireExecutableGate: false,
      }),
    )
    const managerB = trackManager(
      new ConfigSyncManager({
        accountId: 'acc-7538',
        deviceId: 'dev-b',
        dataDir: path.join(dirB, 'sync'),
        keyStore: keyStoreB,
        backend,
        adapter: adapterB,
        enabledDomains,
        requireExecutableGate: false,
      }),
    )

    const { recoveryCode } = await managerA1.initializeNewKey()
    await managerB.importRecoveryCode(recoveryCode)

    // Baseline sync: both devices converge on home + lab own-relay keys and cfToken.
    expect((await managerA1.sync()).status).toBe('ok')
    expect((await managerB.sync()).status).toBe('ok')
    expect(await loadAccessKeys(dirB, cipherB)).toEqual({
      home: 'krk_home_secret_1111111111111111',
      lab: 'krk_lab_secret_22222222222222222',
    })
    expect(cfTokenB).toBe('cf-token-initial')

    // Simulate Device A restarting while OS keychain/DPAPI decryption is locked.
    decryptLockedA = true
    const startupErrors: unknown[] = []
    ownRelayStoreA = await OwnRelayAccessKeysStore.load(dirA, cipherA, (err) => {
      startupErrors.push(err)
    })
    expect(startupErrors).toHaveLength(1)
    expect(ownRelayStoreA.isUnreadable()).toBe(true)
    expect(ownRelayStoreA.current()).toEqual({})

    const adapterA2 = buildAdapterA()
    const localWhileLocked = await adapterA2.readLocalInput()
    expect(localWhileLocked.unavailableScopes).toContain('secrets.ownRelay')
    expect(localWhileLocked.secretsVault?.ownRelayKeys).toBeUndefined()

    const managerA2 = trackManager(
      new ConfigSyncManager({
        accountId: 'acc-7538',
        deviceId: 'dev-a',
        dataDir: path.join(dirA, 'sync'),
        keyStore: keyStoreA,
        backend,
        adapter: adapterA2,
        enabledDomains,
        requireExecutableGate: false,
      }),
    )

    // Modify unrelated domains on Device A (settings + cloudflareToken) while ownRelay is locked.
    settingsA.update({ remote: { allowUserForwards: false } })
    cfTokenA = 'cf-token-updated-while-locked'

    const lockedSyncA = await managerA2.sync()
    expect(lockedSyncA.status).toBe('ok')
    expect(lockedSyncA.deleted).toBe(0)
    expect(store.get(`secrets\0${encodeSyncItemId('service:own-relay-key:home')}`)?.deleted).toBe(
      false,
    )
    expect(store.get(`secrets\0${encodeSyncItemId('service:own-relay-key:lab')}`)?.deleted).toBe(
      false,
    )

    // Device B pulls unrelated updates normally and keeps all self-hosted relay keys intact.
    expect((await managerB.sync()).status).toBe('ok')
    expect(settingsB.get().remote.allowUserForwards).toBe(false)
    expect(cfTokenB).toBe('cf-token-updated-while-locked')
    expect(await loadAccessKeys(dirB, cipherB)).toEqual({
      home: 'krk_home_secret_1111111111111111',
      lab: 'krk_lab_secret_22222222222222222',
    })

    // While Device A is still locked, Device B updates `lab` and adds `office`.
    await ownRelayStoreB.set('lab', 'krk_lab_rotated_3333333333333333')
    await ownRelayStoreB.set('office', 'krk_office_secret_44444444444444')
    expect((await managerB.sync()).status).toBe('ok')

    // Device A syncs while still locked: defers remote own-relay updates without failing or deleting.
    const deferredSyncA = await managerA2.sync()
    expect(deferredSyncA.status).toBe('ok')
    expect(deferredSyncA.deleted).toBe(0)
    expect(ownRelayStoreA.isUnreadable()).toBe(true)

    // Unlock OS keychain/DPAPI on Device A: next sync auto-recovers store and applies deferred updates.
    decryptLockedA = false
    const recoveredSyncA = await managerA2.sync()
    expect(recoveredSyncA.status).toBe('ok')
    expect(recoveredSyncA.deleted).toBe(0)
    expect(ownRelayStoreA.isUnreadable()).toBe(false)
    expect(recoveredCountA).toBe(1)
    expect(await loadAccessKeys(dirA, cipherA)).toEqual({
      home: 'krk_home_secret_1111111111111111',
      lab: 'krk_lab_rotated_3333333333333333',
      office: 'krk_office_secret_44444444444444',
    })
    expect(ownRelayStoreA.current()).toEqual({
      home: 'krk_home_secret_1111111111111111',
      lab: 'krk_lab_rotated_3333333333333333',
      office: 'krk_office_secret_44444444444444',
    })

    // Normal deletion reconciliation still works once readable: deleting `home` removes it on Device B.
    await ownRelayStoreA.delete('home')
    const deleteSyncA = await managerA2.sync()
    expect(deleteSyncA.status).toBe('ok')
    expect(deleteSyncA.deleted).toBe(1)
    expect(store.get(`secrets\0${encodeSyncItemId('service:own-relay-key:home')}`)?.deleted).toBe(
      true,
    )
    expect((await managerB.sync()).status).toBe('ok')
    expect(await loadAccessKeys(dirB, cipherB)).toEqual({
      lab: 'krk_lab_rotated_3333333333333333',
      office: 'krk_office_secret_44444444444444',
    })
  })
})
