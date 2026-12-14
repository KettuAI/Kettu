// Tests for multi-relay E2EE Config Sync: per-ID `'own-relay:<id>'` backend listing & binding,
// legacy `'own-relay'` resolution, `hosts-network` multi-relay prefs, and `secrets` per-ID
// `service:own-relay-key:<id>` sync & deletion across machines (#5930).

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  isOwnRelaySyncBackendId,
  OWN_RELAY_SYNC_BACKEND_ID,
  ownRelaySyncBackendId,
  parseOwnRelaySyncBackendId,
} from '@shared/config-sync'
import { NO_SYSTEM_ENCRYPTION } from '../../daemon/key'
import { deleteAccessKeyFor, loadAccessKeys, setAccessKeyFor } from '../remote-identity'
import { SettingsStore } from '../settings'
import { DesktopLocalSyncAdapter } from './local-adapter'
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
    const settings = await SettingsStore.load(dir)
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
    const service = new ConfigSyncService({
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
    })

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
    const settingsA = await SettingsStore.load(dirA)
    const settingsB = await SettingsStore.load(dirB)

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

    // Read local state on machine A.
    const inputA = await adapterA.readLocalInput()
    expect(inputA.hostsNetwork?.relayPrefs).toMatchObject({
      relayMode: 'priority',
      officialRelay: true,
      communityRelay: false,
      webhookRelayId: 'lab',
      relayOrder: ['own:lab', 'official', 'own:home', 'community'],
    })
    expect(inputA.hostsNetwork?.relayPrefs?.ownRelays).toEqual([
      { id: 'home', name: 'Home', url: 'https://home.example.com', pin: null, enabled: true },
      { id: 'lab', name: 'Lab', url: 'https://lab.example.com', pin: null, enabled: true },
    ])
    expect(inputA.secretsVault?.ownRelayKeys).toEqual({
      home: 'krk_home_key_1111111111111111',
      lab: 'krk_lab_key_22222222222222222',
    })

    // Apply machine A's hosts-network and secrets onto machine B via adapter.applyRemoteChanges.
    await adapterB.applyRemoteChanges({
      settings: {},
      upserts: [
        {
          domain: 'hosts-network',
          itemId: 'relay_prefs',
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

    // Syncing deletion of `service:own-relay-key:home` removes ONLY home's key on machine B.
    await adapterB.applyRemoteChanges({
      settings: {},
      upserts: [],
      deletes: [{ domain: 'secrets', itemId: 'service:own-relay-key:home' }],
    })
    expect(await loadAccessKeys(dirB, NO_SYSTEM_ENCRYPTION)).toEqual({
      lab: 'krk_lab_key_22222222222222222',
    })
  })
})
