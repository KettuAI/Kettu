// Unit tests for multi-relay settings migration, caps, normalized order, per-ID key isolation,
// v1 -> v2 key storage migration, and immediate key purge on own-relay removal (#5930).

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { relayComboInit } from '@shared/remote/own-relay'
import { MAX_ENABLED_OWN_RELAYS, MAX_SAVED_OWN_RELAYS } from '@shared/remote/relay'
import { addOwnRelay, removeOwnRelay, updateOwnRelay } from './own-relay'
import {
  deleteAccessKeyFor,
  loadAccessKeys,
  OwnRelayAccessKeysStore,
  saveAccessKeys,
  setAccessKeyFor,
  type IdentityCipher,
} from './remote-identity'
import { SettingsStore } from './settings'
import { parseSettingsFile } from './settings-schema'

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

const plainCipher: IdentityCipher = {
  available: async () => false,
  encrypt: async (text) => Buffer.from(text, 'utf8'),
  decrypt: async (buf) => ({ result: buf.toString('utf8'), shouldReEncrypt: false }),
  plainText: () => true,
}

const fakeEncryptedCipher: IdentityCipher = {
  available: async () => true,
  encrypt: async (text) => Buffer.from(`ENC:${text}`, 'utf8'),
  decrypt: async (buf) => {
    const raw = buf.toString('utf8')
    if (!raw.startsWith('ENC:')) throw new Error('bad ciphertext')
    return { result: raw.slice(4), shouldReEncrypt: false }
  },
  plainText: () => false,
}

describe('multi-relay settings migration, caps, and legacy field sync (#5930)', () => {
  it('migrates legacy community-only config to priority mode with communityRelay enabled', () => {
    const { settings } = parseSettingsFile({
      version: 1,
      remote: { relay: true, ownRelayEnabled: false, ownRelay: null },
    })
    expect(settings.remote.relayMode).toBe('priority')
    expect(settings.remote.officialRelay).toBe(false)
    expect(settings.remote.communityRelay).toBe(true)
    expect(settings.remote.ownRelays).toEqual([])
    expect(settings.remote.relayOrder).toEqual(['official', 'community'])
    expect(settings.remote.relay).toBe(true)
    expect(settings.remote.ownRelayEnabled).toBe(false)
    expect(settings.remote.ownRelay).toBeNull()
  })

  it('migrates legacy dual-relay config (relay=true + ownRelayEnabled=true) to auto mode with default own entry', () => {
    const { settings } = parseSettingsFile({
      version: 1,
      remote: {
        relay: true,
        ownRelayEnabled: true,
        ownRelay: { url: 'https://relay.example.com', pin: null },
      },
    })
    expect(settings.remote.relayMode).toBe('auto')
    expect(settings.remote.officialRelay).toBe(false)
    expect(settings.remote.communityRelay).toBe(true)
    expect(settings.remote.ownRelays).toEqual([
      {
        id: 'default',
        name: null,
        url: 'https://relay.example.com',
        pin: null,
        enabled: true,
      },
    ])
    expect(settings.remote.relayOrder).toContain('own:default')
    expect(settings.remote.relayOrder).toContain('official')
    expect(settings.remote.relayOrder).toContain('community')
    expect(settings.remote.ownRelayEnabled).toBe(true)
    expect(settings.remote.ownRelay).toEqual({ url: 'https://relay.example.com', pin: null })
  })

  it('keeps legacy fields synchronized when mutating ownRelays, officialRelay, and communityRelay', async () => {
    const dir = await makeTempDir('kettu-multi-relay-settings-')
    const store = await SettingsStore.load(dir)

    const a = store.addOwnRelay({
      name: 'Home',
      url: 'https://home.example.com',
      pin: null,
      enabled: true,
    })
    const b = store.addOwnRelay({
      name: 'Office',
      url: 'https://office.example.com',
      pin: null,
      enabled: true,
    })
    store.reorderRelays([`own:${b.id}`, 'official', `own:${a.id}`, 'community'])
    expect(store.get().remote.ownRelayEnabled).toBe(true)
    // Primary legacy ownRelay tracks the first enabled own relay in relayOrder.
    expect(store.get().remote.ownRelay).toEqual({ url: 'https://office.example.com', pin: null })

    // Disable community and enable official: legacy `relay` remains true.
    store.update({ remote: { communityRelay: false, officialRelay: true } })
    expect(store.get().remote.relay).toBe(true)
    expect(store.get().remote.officialRelay).toBe(true)
    expect(store.get().remote.communityRelay).toBe(false)

    // Disable official too: legacy `relay` becomes false.
    store.update({ remote: { officialRelay: false } })
    expect(store.get().remote.relay).toBe(false)

    // Disable both own relays: legacy `ownRelayEnabled` becomes false.
    store.updateOwnRelay({ id: a.id, enabled: false })
    store.updateOwnRelay({ id: b.id, enabled: false })
    expect(store.get().remote.ownRelayEnabled).toBe(false)
  })
})

describe('per-ID isolated own-relay key storage and lifecycle (#5930)', () => {
  it('auto-migrates legacy v1 single-key file under "default" and isolates keys per entry ID', async () => {
    const dir = await makeTempDir('kettu-relay-keys-')
    const remoteDir = path.join(dir, 'remote')
    await mkdir(remoteDir, { recursive: true })
    const keyFile = path.join(remoteDir, 'relay-access-key.json')
    const legacyKey = 'krk_legacy_single_key_0123456789abcdef'
    await writeFile(
      keyFile,
      JSON.stringify({
        version: 1,
        privateKey: (await fakeEncryptedCipher.encrypt(legacyKey)).toString('base64'),
        encrypted: true,
        plainText: false,
      }),
    )

    // Loads legacy v1 file transparently under "default".
    expect(await loadAccessKeys(dir, fakeEncryptedCipher)).toEqual({ default: legacyKey })

    // Adding a second entry upgrades to v2 without touching "default".
    const keyB = 'krk_second_relay_key_fedcba9876543210'
    await setAccessKeyFor(dir, fakeEncryptedCipher, 'office', keyB)
    expect(await loadAccessKeys(dir, fakeEncryptedCipher)).toEqual({
      default: legacyKey,
      office: keyB,
    })

    // Raw file on disk holds ciphertext only when cipher is available.
    const raw = await readFile(keyFile, 'utf8')
    expect(raw).not.toContain(legacyKey)
    expect(raw).not.toContain(keyB)
    expect(JSON.parse(raw).version).toBe(2)

    // Deleting one ID removes ONLY that key.
    await deleteAccessKeyFor(dir, fakeEncryptedCipher, 'default')
    expect(await loadAccessKeys(dir, fakeEncryptedCipher)).toEqual({ office: keyB })

    // Deleting the last ID removes the file cleanly.
    await deleteAccessKeyFor(dir, fakeEncryptedCipher, 'office')
    expect(await loadAccessKeys(dir, fakeEncryptedCipher)).toEqual({})
  })

  it('enforces uniqueness, saved/enabled caps (8/5), key isolation, and immediate purge on delete', async () => {
    const dir = await makeTempDir('kettu-own-relay-ops-')
    const store = await SettingsStore.load(dir)
    let keys: Record<string, string> = {}
    const checkedPairs: Array<{ url: string; key: string | null }> = []
    let changedCount = 0

    const deps = {
      list: () => store.get().remote.ownRelays,
      keyOf: (id: string) => keys[id] ?? null,
      saveKeyFor: async (id: string, key: string) => {
        keys = await setAccessKeyFor(dir, plainCipher, id, key)
      },
      deleteKeyFor: async (id: string) => {
        keys = await deleteAccessKeyFor(dir, plainCipher, id)
      },
      add: (entry: Parameters<typeof store.addOwnRelay>[0]) => store.addOwnRelay(entry),
      update: (patch: Parameters<typeof store.updateOwnRelay>[0]) => store.updateOwnRelay(patch),
      remove: (id: string) => store.removeOwnRelay(id),
      changed: () => {
        changedCount += 1
      },
      check: vi.fn(async (opts: { url: string; key: string | null; pin: string | null }) => {
        checkedPairs.push({ url: opts.url, key: opts.key })
        return {
          ok: true as const,
          url: opts.url,
          pin: opts.pin,
          version: '0.2.0',
          features: ['access-key', 'sync', 'webhooks'],
        }
      }),
    }

    // Add 8 unique relays (MAX_SAVED_OWN_RELAYS): first 5 auto-enabled, next 3 saved disabled.
    const addedIds: string[] = []
    for (let i = 1; i <= MAX_SAVED_OWN_RELAYS; i++) {
      const res = await addOwnRelay(
        {
          url: `https://relay-${i}.example.com`,
          key: `krk_secret_key_for_relay_${String(i).padStart(2, '0')}_abcdef`,
          pin: null,
          name: `Relay ${i}`,
        },
        deps,
      )
      expect(res.ok).toBe(true)
      if (res.ok) addedIds.push(res.id!)
    }

    const saved = store.get().remote.ownRelays
    expect(saved).toHaveLength(MAX_SAVED_OWN_RELAYS)
    expect(saved.filter((entry) => entry.enabled)).toHaveLength(MAX_ENABLED_OWN_RELAYS)
    expect(saved.filter((entry) => !entry.enabled)).toHaveLength(
      MAX_SAVED_OWN_RELAYS - MAX_ENABLED_OWN_RELAYS,
    )

    // Duplicate URL is rejected before network probe.
    const dup = await addOwnRelay(
      {
        url: 'https://relay-1.example.com',
        key: 'krk_another_secret_key_0123456789',
        pin: null,
      },
      deps,
    )
    expect(dup).toEqual({ ok: false, problem: 'duplicate' })

    // 9th relay hits MAX_SAVED_OWN_RELAYS cap.
    const ninth = await addOwnRelay(
      {
        url: 'https://relay-9.example.com',
        key: 'krk_ninth_secret_key_0123456789ab',
        pin: null,
      },
      deps,
    )
    expect(ninth).toEqual({ ok: false, problem: 'limit_reached' })

    // Enabling a 6th relay while 5 are enabled is rejected with `limit_reached`.
    const sixthId = addedIds[5]!
    const enableSixth = await updateOwnRelay({ id: sixthId, enabled: true }, deps)
    expect(enableSixth).toEqual({ ok: false, problem: 'limit_reached' })

    // Verify settings.json NEVER contains any access key.
    await store.flush()
    const rawSettings = await readFile(path.join(dir, 'settings.json'), 'utf8')
    expect(rawSettings).not.toContain('krk_secret_key_for_relay_')

    // Verify relayComboInit maps EACH enabled relay strictly to ONLY its own key.
    const combo = relayComboInit(store.get().remote, true, keys)
    expect(combo.owns).toHaveLength(MAX_ENABLED_OWN_RELAYS)
    for (let i = 0; i < MAX_ENABLED_OWN_RELAYS; i++) {
      expect(combo.owns[i]!.url).toBe(`https://relay-${i + 1}.example.com`)
      expect(combo.owns[i]!.key).toBe(
        `krk_secret_key_for_relay_${String(i + 1).padStart(2, '0')}_abcdef`,
      )
    }

    // Deleting an entry IMMEDIATELY purges its key from BOTH memory AND disk, leaving others intact.
    const removedId = addedIds[0]!
    expect(await removeOwnRelay(removedId, deps)).toBe(true)
    expect(keys[removedId]).toBeUndefined()
    const reloaded = await loadAccessKeys(dir, plainCipher)
    expect(reloaded[removedId]).toBeUndefined()
    expect(reloaded[addedIds[1]!]).toBe('krk_secret_key_for_relay_02_abcdef')
    expect(changedCount).toBeGreaterThan(0)
  })

  it('rejects invalid relay names cleanly', async () => {
    const dir = await makeTempDir('kettu-own-relay-name-')
    const store = await SettingsStore.load(dir)
    const keys: Record<string, string> = {}
    const deps = {
      list: () => store.get().remote.ownRelays,
      keyOf: (id: string) => keys[id] ?? null,
      saveKeyFor: async (id: string, key: string) => {
        keys[id] = key
      },
      deleteKeyFor: async (id: string) => {
        delete keys[id]
      },
      add: (entry: Parameters<typeof store.addOwnRelay>[0]) => store.addOwnRelay(entry),
      update: (patch: Parameters<typeof store.updateOwnRelay>[0]) => store.updateOwnRelay(patch),
      remove: (id: string) => store.removeOwnRelay(id),
      changed: () => {},
      check: vi.fn(async (opts: { url: string; pin: string | null }) => ({
        ok: true as const,
        url: opts.url,
        pin: opts.pin,
        version: '0.2.0',
      })),
    }

    expect(
      await addOwnRelay(
        {
          url: 'https://relay.example.com',
          key: 'krk_valid_access_key_0123456789',
          pin: null,
          name: 'x'.repeat(65),
        },
        deps,
      ),
    ).toEqual({ ok: false, problem: 'invalid_name' })
    expect(deps.check).not.toHaveBeenCalled()
  })

  it('saves and reloads encrypted access keys map via saveAccessKeys', async () => {
    const dir = await makeTempDir('kettu-save-keys-')
    await saveAccessKeys(dir, fakeEncryptedCipher, {
      a: 'krk_aaaaaaaaaaaaaaaa_0123456789',
      b: 'krk_bbbbbbbbbbbbbbbb_0123456789',
    })
    expect(await loadAccessKeys(dir, fakeEncryptedCipher)).toEqual({
      a: 'krk_aaaaaaaaaaaaaaaa_0123456789',
      b: 'krk_bbbbbbbbbbbbbbbb_0123456789',
    })
  })
})

describe('atomic own-relay deletion and failure recovery (#7310)', () => {
  it('leaves settings, listeners, and keys intact when key-store decrypt or rewrite fails, and succeeds on retry', async () => {
    const dir = await makeTempDir('kettu-own-relay-delete-fail-')
    const store = await SettingsStore.load(dir)
    let keys: Record<string, string> = {}
    let failEncrypt = false
    let changedCount = 0

    const flakyCipher: IdentityCipher = {
      available: async () => true,
      encrypt: async (text) => {
        if (failEncrypt) throw new Error('keystore write unavailable')
        return fakeEncryptedCipher.encrypt(text)
      },
      decrypt: (buf) => fakeEncryptedCipher.decrypt(buf),
      plainText: () => false,
    }

    const deps = {
      list: () => store.get().remote.ownRelays,
      keyOf: (id: string) => keys[id] ?? null,
      saveKeyFor: async (id: string, key: string) => {
        keys = await setAccessKeyFor(dir, flakyCipher, id, key)
      },
      deleteKeyFor: async (id: string) => {
        keys = await deleteAccessKeyFor(dir, flakyCipher, id)
      },
      add: (entry: Parameters<typeof store.addOwnRelay>[0]) => store.addOwnRelay(entry),
      update: (patch: Parameters<typeof store.updateOwnRelay>[0]) => store.updateOwnRelay(patch),
      remove: (id: string) => store.removeOwnRelay(id),
      flush: () => store.flush(),
      changed: () => {
        changedCount += 1
      },
      check: vi.fn(async (opts: { url: string; pin: string | null }) => ({
        ok: true as const,
        url: opts.url,
        pin: opts.pin,
        version: '0.2.0',
      })),
    }

    const keyA = 'krk_relay_alpha_key_0123456789ab'
    const keyB = 'krk_relay_beta_key_fedcba9876543'
    const addedA = await addOwnRelay(
      { url: 'https://alpha.example.com', key: keyA, pin: null, name: 'Alpha' },
      deps,
    )
    const addedB = await addOwnRelay(
      { url: 'https://beta.example.com', key: keyB, pin: null, name: 'Beta' },
      deps,
    )
    expect(addedA.ok && addedB.ok).toBe(true)
    if (!addedA.ok || !addedB.ok) return
    const idA = addedA.id!
    const idB = addedB.id!
    await store.flush()

    const onChangeSpy = vi.fn()
    const unsubscribe = store.onChange(onChangeSpy)
    const changedBefore = changedCount

    // Case 1: Re-encrypt/write failure during deleteAccessKeyFor keeps settings & keys intact.
    failEncrypt = true
    await expect(removeOwnRelay(idA, deps)).rejects.toThrow('keystore write unavailable')
    expect(store.get().remote.ownRelays.map((entry) => entry.id)).toEqual([idA, idB])
    expect(store.get().remote.relayOrder).toContain(`own:${idA}`)
    expect(onChangeSpy).not.toHaveBeenCalled()
    expect(changedCount).toBe(changedBefore)
    expect(keys[idA]).toBe(keyA)
    expect(await loadAccessKeys(dir, fakeEncryptedCipher)).toEqual({ [idA]: keyA, [idB]: keyB })

    // Case 2: Corrupt encrypted key payload throws on loadAccessKeys without mutating settings.
    failEncrypt = false
    const keyFile = path.join(dir, 'remote', 'relay-access-key.json')
    const validKeyFileRaw = await readFile(keyFile, 'utf8')
    await writeFile(
      keyFile,
      JSON.stringify({
        version: 2,
        keys: Buffer.from('CORRUPT', 'utf8').toString('base64'),
        encrypted: true,
        plainText: false,
      }),
    )
    await expect(removeOwnRelay(idA, deps)).rejects.toThrow('bad ciphertext')
    expect(store.get().remote.ownRelays.map((entry) => entry.id)).toEqual([idA, idB])
    expect(onChangeSpy).not.toHaveBeenCalled()
    expect(changedCount).toBe(changedBefore)
    expect(keys[idA]).toBe(keyA)

    // Retry succeeds cleanly once storage recovers, and persists both key purge and settings removal.
    await writeFile(keyFile, validKeyFileRaw)
    expect(await removeOwnRelay(idA, deps)).toBe(true)
    expect(store.get().remote.ownRelays.map((entry) => entry.id)).toEqual([idB])
    expect(store.get().remote.relayOrder).not.toContain(`own:${idA}`)
    expect(onChangeSpy).toHaveBeenCalledTimes(1)
    expect(changedCount).toBe(changedBefore + 1)
    expect(keys).toEqual({ [idB]: keyB })
    expect(await loadAccessKeys(dir, fakeEncryptedCipher)).toEqual({ [idB]: keyB })

    // Settings were flushed before removeOwnRelay resolved, so reloading sees the removal too.
    const reloaded = await SettingsStore.load(dir)
    expect(reloaded.get().remote.ownRelays.map((entry) => entry.id)).toEqual([idB])
    unsubscribe()
  })

  it('restores the deleted access key if removing the relay from settings throws', async () => {
    const dir = await makeTempDir('kettu-own-relay-remove-rollback-')
    const store = await SettingsStore.load(dir)
    let keys: Record<string, string> = {}
    let shouldFailRemove = false
    let changedCount = 0
    const flushSpy = vi.fn(async () => store.flush())

    const deps = {
      list: () => store.get().remote.ownRelays,
      keyOf: (id: string) => keys[id] ?? null,
      saveKeyFor: async (id: string, key: string) => {
        keys = await setAccessKeyFor(dir, plainCipher, id, key)
      },
      deleteKeyFor: async (id: string) => {
        keys = await deleteAccessKeyFor(dir, plainCipher, id)
      },
      add: (entry: Parameters<typeof store.addOwnRelay>[0]) => store.addOwnRelay(entry),
      update: (patch: Parameters<typeof store.updateOwnRelay>[0]) => store.updateOwnRelay(patch),
      remove: (id: string) => {
        if (shouldFailRemove) throw new Error('settings mutation failed')
        return store.removeOwnRelay(id)
      },
      flush: flushSpy,
      changed: () => {
        changedCount += 1
      },
      check: vi.fn(async (opts: { url: string; pin: string | null }) => ({
        ok: true as const,
        url: opts.url,
        pin: opts.pin,
        version: '0.2.0',
      })),
    }

    const keyA = 'krk_rollback_relay_key_012345678'
    const added = await addOwnRelay(
      { url: 'https://rollback.example.com', key: keyA, pin: null, name: 'Rollback' },
      deps,
    )
    expect(added.ok).toBe(true)
    if (!added.ok) return
    const id = added.id!
    const changedBefore = changedCount

    shouldFailRemove = true
    await expect(removeOwnRelay(id, deps)).rejects.toThrow('settings mutation failed')
    expect(store.get().remote.ownRelays.map((entry) => entry.id)).toEqual([id])
    expect(keys[id]).toBe(keyA)
    expect(await loadAccessKeys(dir, plainCipher)).toEqual({ [id]: keyA })
    expect(flushSpy).not.toHaveBeenCalled()
    expect(changedCount).toBe(changedBefore)
  })

  it('purges an orphaned key when removing a missing relay ID without notifying listeners', async () => {
    const dir = await makeTempDir('kettu-own-relay-orphan-')
    const store = await SettingsStore.load(dir)
    const orphanKey = 'krk_orphan_relay_key_0123456789a'
    let keys = await setAccessKeyFor(dir, plainCipher, 'orphan', orphanKey)
    const flushSpy = vi.fn(async () => store.flush())
    const changedSpy = vi.fn()

    const removed = await removeOwnRelay('orphan', {
      list: () => store.get().remote.ownRelays,
      keyOf: (id) => keys[id] ?? null,
      saveKeyFor: async (id, key) => {
        keys = await setAccessKeyFor(dir, plainCipher, id, key)
      },
      deleteKeyFor: async (id) => {
        keys = await deleteAccessKeyFor(dir, plainCipher, id)
      },
      add: (entry) => store.addOwnRelay(entry),
      update: (patch) => store.updateOwnRelay(patch),
      remove: (id) => store.removeOwnRelay(id),
      flush: flushSpy,
      changed: changedSpy,
      check: vi.fn(async (opts) => ({
        ok: true as const,
        url: opts.url,
        pin: opts.pin,
        version: '0.2.0',
      })),
    })

    expect(removed).toBe(false)
    expect(keys).toEqual({})
    expect(await loadAccessKeys(dir, plainCipher)).toEqual({})
    expect(flushSpy).not.toHaveBeenCalled()
    expect(changedSpy).not.toHaveBeenCalled()
  })

  it('tracks unreadable startup state in OwnRelayAccessKeysStore and recovers once decryption succeeds (#7538)', async () => {
    const dir = await makeTempDir('kettu-own-relay-store-')
    const keyHome = 'krk_home_store_key_0123456789abc'
    const keyLab = 'krk_lab_store_key_fedcba98765432'
    let locked = false
    const toggleCipher: IdentityCipher = {
      available: async () => true,
      encrypt: (text) => fakeEncryptedCipher.encrypt(text),
      decrypt: async (buf) => {
        if (locked) throw new Error('keychain locked')
        return fakeEncryptedCipher.decrypt(buf)
      },
      plainText: () => false,
    }

    await setAccessKeyFor(dir, toggleCipher, 'home', keyHome)

    // Startup with locked keychain records unreadable state and refuses sync reads or blind writes.
    locked = true
    const startupErr = vi.fn()
    const store = await OwnRelayAccessKeysStore.load(dir, toggleCipher, startupErr)
    expect(startupErr).toHaveBeenCalledTimes(1)
    expect(store.isUnreadable()).toBe(true)
    expect(store.current()).toEqual({})
    await expect(store.readForSync()).rejects.toThrow('keychain locked')
    await expect(store.set('lab', keyLab)).rejects.toThrow('keychain locked')
    await expect(store.delete('home')).rejects.toThrow('keychain locked')
    expect(store.isUnreadable()).toBe(true)

    // Unlocking keychain lets concurrent readForSync() calls coalesce and recover cleanly once.
    locked = false
    const recovered = vi.fn()
    const [r1, r2] = await Promise.all([store.readForSync(recovered), store.readForSync(recovered)])
    expect(r1).toEqual({ home: keyHome })
    expect(r2).toEqual({ home: keyHome })
    expect(recovered).toHaveBeenCalledTimes(1)
    expect(store.isUnreadable()).toBe(false)
    expect(store.current()).toEqual({ home: keyHome })

    // Startup locked followed by unlock + direct set() preserves existing encrypted keys on disk.
    locked = true
    const store2 = await OwnRelayAccessKeysStore.load(dir, toggleCipher)
    expect(store2.isUnreadable()).toBe(true)
    locked = false
    await store2.set('lab', keyLab)
    expect(store2.isUnreadable()).toBe(false)
    expect(store2.current()).toEqual({ home: keyHome, lab: keyLab })
    expect(await loadAccessKeys(dir, toggleCipher)).toEqual({ home: keyHome, lab: keyLab })
  })
})

describe('updateOwnRelay post-probe recheck and key rollback (#7691)', () => {
  it('returns not_found without resurrecting an orphaned key when deleted during async probe', async () => {
    const dir = await makeTempDir('kettu-own-relay-update-delete-race-')
    const store = await SettingsStore.load(dir)
    let keys: Record<string, string> = {}
    let changedCount = 0
    let releaseProbe: (() => void) | null = null
    let probeStarted: (() => void) | null = null
    let pauseNextCheck = false

    const saveKeyFor = vi.fn(async (id: string, key: string) => {
      keys = await setAccessKeyFor(dir, plainCipher, id, key)
    })
    const deleteKeyFor = vi.fn(async (id: string) => {
      keys = await deleteAccessKeyFor(dir, plainCipher, id)
    })
    const updateSpy = vi.fn((patch: Parameters<typeof store.updateOwnRelay>[0]) =>
      store.updateOwnRelay(patch),
    )

    const deps = {
      list: () => store.get().remote.ownRelays,
      keyOf: (id: string) => keys[id] ?? null,
      saveKeyFor,
      deleteKeyFor,
      add: (entry: Parameters<typeof store.addOwnRelay>[0]) => store.addOwnRelay(entry),
      update: updateSpy,
      remove: (id: string) => store.removeOwnRelay(id),
      changed: () => {
        changedCount += 1
      },
      check: vi.fn(async (opts: { url: string; pin: string | null }) => {
        if (pauseNextCheck) {
          pauseNextCheck = false
          probeStarted?.()
          await new Promise<void>((resolve) => {
            releaseProbe = resolve
          })
        }
        return {
          ok: true as const,
          url: opts.url,
          pin: opts.pin,
          version: '0.2.0',
        }
      }),
    }

    const oldKey = 'krk_update_delete_old_0123456789'
    const newKey = 'krk_update_delete_new_fedcba9876'
    const added = await addOwnRelay(
      { url: 'https://alpha.example.com', key: oldKey, pin: null, name: 'Alpha' },
      deps,
    )
    expect(added.ok).toBe(true)
    if (!added.ok) return
    const id = added.id!

    saveKeyFor.mockClear()
    updateSpy.mockClear()

    pauseNextCheck = true
    const probeReady = new Promise<void>((resolve) => {
      probeStarted = resolve
    })
    const updatePromise = updateOwnRelay(
      { id, url: 'https://alpha-next.example.com', key: newKey },
      deps,
    )
    await probeReady

    // Delete the entry while the probe is in flight.
    expect(await removeOwnRelay(id, deps)).toBe(true)
    const changedAfterRemove = changedCount

    releaseProbe!()
    expect(await updatePromise).toEqual({ ok: false, problem: 'not_found' })
    expect(saveKeyFor).not.toHaveBeenCalled()
    expect(updateSpy).not.toHaveBeenCalled()
    expect(changedCount).toBe(changedAfterRemove)
    expect(keys[id]).toBeUndefined()
    expect(await loadAccessKeys(dir, plainCipher)).toEqual({})
  })

  it('returns duplicate without overwriting the stored key when a conflicting URL is added during async probe', async () => {
    const dir = await makeTempDir('kettu-own-relay-update-dup-race-')
    const store = await SettingsStore.load(dir)
    let keys: Record<string, string> = {}
    let changedCount = 0
    let releaseProbe: (() => void) | null = null
    let probeStarted: (() => void) | null = null
    let pauseNextCheck = false

    const saveKeyFor = vi.fn(async (id: string, key: string) => {
      keys = await setAccessKeyFor(dir, plainCipher, id, key)
    })
    const updateSpy = vi.fn((patch: Parameters<typeof store.updateOwnRelay>[0]) =>
      store.updateOwnRelay(patch),
    )

    const deps = {
      list: () => store.get().remote.ownRelays,
      keyOf: (id: string) => keys[id] ?? null,
      saveKeyFor,
      deleteKeyFor: async (id: string) => {
        keys = await deleteAccessKeyFor(dir, plainCipher, id)
      },
      add: (entry: Parameters<typeof store.addOwnRelay>[0]) => store.addOwnRelay(entry),
      update: updateSpy,
      remove: (id: string) => store.removeOwnRelay(id),
      changed: () => {
        changedCount += 1
      },
      check: vi.fn(async (opts: { url: string; pin: string | null }) => {
        if (pauseNextCheck) {
          pauseNextCheck = false
          probeStarted?.()
          await new Promise<void>((resolve) => {
            releaseProbe = resolve
          })
        }
        return {
          ok: true as const,
          url: opts.url,
          pin: opts.pin,
          version: '0.2.0',
        }
      }),
    }

    const oldKeyA = 'krk_alpha_original_key_012345678'
    const newKeyA = 'krk_alpha_updated_key_fedcba9876'
    const keyB = 'krk_beta_conflict_key_1122334455'
    const addedA = await addOwnRelay(
      { url: 'https://alpha.example.com', key: oldKeyA, pin: null, name: 'Alpha' },
      deps,
    )
    expect(addedA.ok).toBe(true)
    if (!addedA.ok) return
    const idA = addedA.id!

    pauseNextCheck = true
    const probeReady = new Promise<void>((resolve) => {
      probeStarted = resolve
    })
    const updatePromise = updateOwnRelay(
      { id: idA, url: 'https://conflict.example.com', key: newKeyA },
      deps,
    )
    await probeReady

    // Concurrently add another relay taking the same target URL.
    const addedB = await addOwnRelay(
      { url: 'https://conflict.example.com', key: keyB, pin: null, name: 'Beta' },
      deps,
    )
    expect(addedB.ok).toBe(true)
    if (!addedB.ok) return
    const idB = addedB.id!

    saveKeyFor.mockClear()
    updateSpy.mockClear()
    const changedBeforeResume = changedCount

    releaseProbe!()
    expect(await updatePromise).toEqual({ ok: false, problem: 'duplicate' })
    expect(saveKeyFor).not.toHaveBeenCalled()
    expect(updateSpy).not.toHaveBeenCalled()
    expect(changedCount).toBe(changedBeforeResume)
    expect(store.get().remote.ownRelays.find((entry) => entry.id === idA)?.url).toBe(
      'https://alpha.example.com',
    )
    expect(keys).toEqual({ [idA]: oldKeyA, [idB]: keyB })
    expect(await loadAccessKeys(dir, plainCipher)).toEqual({ [idA]: oldKeyA, [idB]: keyB })
  })

  it('returns limit_reached without overwriting the stored key when enabled cap fills during async probe', async () => {
    const dir = await makeTempDir('kettu-own-relay-update-cap-race-')
    const store = await SettingsStore.load(dir)
    let keys: Record<string, string> = {}
    let changedCount = 0
    let releaseProbe: (() => void) | null = null
    let probeStarted: (() => void) | null = null
    let pauseNextCheck = false

    const saveKeyFor = vi.fn(async (id: string, key: string) => {
      keys = await setAccessKeyFor(dir, plainCipher, id, key)
    })
    const updateSpy = vi.fn((patch: Parameters<typeof store.updateOwnRelay>[0]) =>
      store.updateOwnRelay(patch),
    )

    const deps = {
      list: () => store.get().remote.ownRelays,
      keyOf: (id: string) => keys[id] ?? null,
      saveKeyFor,
      deleteKeyFor: async (id: string) => {
        keys = await deleteAccessKeyFor(dir, plainCipher, id)
      },
      add: (entry: Parameters<typeof store.addOwnRelay>[0]) => store.addOwnRelay(entry),
      update: updateSpy,
      remove: (id: string) => store.removeOwnRelay(id),
      changed: () => {
        changedCount += 1
      },
      check: vi.fn(async (opts: { url: string; pin: string | null }) => {
        if (pauseNextCheck) {
          pauseNextCheck = false
          probeStarted?.()
          await new Promise<void>((resolve) => {
            releaseProbe = resolve
          })
        }
        return {
          ok: true as const,
          url: opts.url,
          pin: opts.pin,
          version: '0.2.0',
        }
      }),
    }

    // Seed MAX_ENABLED_OWN_RELAYS - 1 enabled entries plus one disabled target entry.
    for (let i = 1; i < MAX_ENABLED_OWN_RELAYS; i++) {
      const added = await addOwnRelay(
        {
          url: `https://cap-${i}.example.com`,
          key: `krk_cap_existing_key_${String(i).padStart(2, '0')}_012345`,
          pin: null,
          name: `Cap ${i}`,
        },
        deps,
      )
      expect(added.ok).toBe(true)
    }

    const oldTargetKey = 'krk_cap_target_old_key_012345678'
    const newTargetKey = 'krk_cap_target_new_key_fedcba987'
    const addedTarget = await addOwnRelay(
      { url: 'https://cap-target.example.com', key: oldTargetKey, pin: null, name: 'Target' },
      deps,
    )
    expect(addedTarget.ok).toBe(true)
    if (!addedTarget.ok) return
    const targetId = addedTarget.id!
    store.updateOwnRelay({ id: targetId, enabled: false })

    // Re-enabling target with a new URL & key passes pre-probe check (only 4 enabled).
    pauseNextCheck = true
    const probeReady = new Promise<void>((resolve) => {
      probeStarted = resolve
    })
    const updatePromise = updateOwnRelay(
      {
        id: targetId,
        url: 'https://cap-target-next.example.com',
        key: newTargetKey,
        enabled: true,
      },
      deps,
    )
    await probeReady

    // Fill the last enabled slot while target's probe is in flight.
    const filler = await addOwnRelay(
      {
        url: 'https://cap-filler.example.com',
        key: 'krk_cap_filler_key_0123456789abc',
        pin: null,
        name: 'Filler',
      },
      deps,
    )
    expect(filler.ok).toBe(true)

    saveKeyFor.mockClear()
    updateSpy.mockClear()
    const changedBeforeResume = changedCount

    releaseProbe!()
    expect(await updatePromise).toEqual({ ok: false, problem: 'limit_reached' })
    expect(saveKeyFor).not.toHaveBeenCalled()
    expect(updateSpy).not.toHaveBeenCalled()
    expect(changedCount).toBe(changedBeforeResume)
    const targetEntry = store.get().remote.ownRelays.find((entry) => entry.id === targetId)
    expect(targetEntry?.url).toBe('https://cap-target.example.com')
    expect(targetEntry?.enabled).toBe(false)
    expect(keys[targetId]).toBe(oldTargetKey)
    expect((await loadAccessKeys(dir, plainCipher))[targetId]).toBe(oldTargetKey)
  })

  it('rolls back the saved key when deps.update throws (both with and without a prior stored key)', async () => {
    const dir = await makeTempDir('kettu-own-relay-update-rollback-')
    const store = await SettingsStore.load(dir)
    let keys: Record<string, string> = {}
    let shouldFailUpdate = false
    let changedCount = 0

    const deps = {
      list: () => store.get().remote.ownRelays,
      keyOf: (id: string) => keys[id] ?? null,
      saveKeyFor: async (id: string, key: string) => {
        keys = await setAccessKeyFor(dir, plainCipher, id, key)
      },
      deleteKeyFor: async (id: string) => {
        keys = await deleteAccessKeyFor(dir, plainCipher, id)
      },
      add: (entry: Parameters<typeof store.addOwnRelay>[0]) => store.addOwnRelay(entry),
      update: (patch: Parameters<typeof store.updateOwnRelay>[0]) => {
        if (shouldFailUpdate) throw new Error('settings update failed')
        return store.updateOwnRelay(patch)
      },
      remove: (id: string) => store.removeOwnRelay(id),
      changed: () => {
        changedCount += 1
      },
      check: vi.fn(async (opts: { url: string; pin: string | null }) => ({
        ok: true as const,
        url: opts.url,
        pin: opts.pin,
        version: '0.2.0',
      })),
    }

    const oldKey = 'krk_update_rollback_old_01234567'
    const newKey = 'krk_update_rollback_new_fedcba98'
    const added = await addOwnRelay(
      { url: 'https://rollback-update.example.com', key: oldKey, pin: null, name: 'Rollback' },
      deps,
    )
    expect(added.ok).toBe(true)
    if (!added.ok) return
    const id = added.id!

    // Case 1: Existing key is restored on disk and in memory when deps.update throws.
    shouldFailUpdate = true
    const changedBefore = changedCount
    await expect(
      updateOwnRelay({ id, url: 'https://rollback-next.example.com', key: newKey }, deps),
    ).rejects.toThrow('settings update failed')
    expect(store.get().remote.ownRelays.find((entry) => entry.id === id)?.url).toBe(
      'https://rollback-update.example.com',
    )
    expect(keys[id]).toBe(oldKey)
    expect(await loadAccessKeys(dir, plainCipher)).toEqual({ [id]: oldKey })
    expect(changedCount).toBe(changedBefore)

    // Case 2: Entry with no prior stored key deletes the newly saved key if deps.update throws.
    keys = await deleteAccessKeyFor(dir, plainCipher, id)
    expect(keys[id]).toBeUndefined()
    await expect(
      updateOwnRelay({ id, url: 'https://rollback-next.example.com', key: newKey }, deps),
    ).rejects.toThrow('settings update failed')
    expect(keys[id]).toBeUndefined()
    expect(await loadAccessKeys(dir, plainCipher)).toEqual({})
    expect(changedCount).toBe(changedBefore)

    // Case 3: When both deps.update and key rollback throw, the primary settings error surfaces.
    keys = await setAccessKeyFor(dir, plainCipher, id, oldKey)
    let failRollbackSave = false
    const flakyRollbackDeps = {
      ...deps,
      saveKeyFor: async (relayId: string, key: string) => {
        if (failRollbackSave) throw new Error('rollback write failed')
        keys = await setAccessKeyFor(dir, plainCipher, relayId, key)
        failRollbackSave = true
      },
    }
    await expect(
      updateOwnRelay(
        { id, url: 'https://rollback-next.example.com', key: newKey },
        flakyRollbackDeps,
      ),
    ).rejects.toThrow('settings update failed')
    expect(changedCount).toBe(changedBefore)

    // Case 4: If saveKeyFor fails before deps.update, settings and prior key stay untouched.
    keys = await setAccessKeyFor(dir, plainCipher, id, oldKey)
    const updateSpy = vi.fn((patch: Parameters<typeof store.updateOwnRelay>[0]) =>
      store.updateOwnRelay(patch),
    )
    await expect(
      updateOwnRelay(
        { id, url: 'https://rollback-next.example.com', key: newKey },
        {
          ...deps,
          update: updateSpy,
          saveKeyFor: async () => {
            throw new Error('keystore write unavailable')
          },
        },
      ),
    ).rejects.toThrow('keystore write unavailable')
    expect(updateSpy).not.toHaveBeenCalled()
    expect(store.get().remote.ownRelays.find((entry) => entry.id === id)?.url).toBe(
      'https://rollback-update.example.com',
    )
    expect(keys[id]).toBe(oldKey)
    expect(await loadAccessKeys(dir, plainCipher)).toEqual({ [id]: oldKey })
    expect(changedCount).toBe(changedBefore)
  })

  it('cleans up or restores the saved key if a concurrent delete or duplicate races saveKeyFor', async () => {
    const dir = await makeTempDir('kettu-own-relay-update-save-race-')
    const store = await SettingsStore.load(dir)
    let keys: Record<string, string> = {}
    let changedCount = 0
    let onBeforeSaveResolve: (() => void) | null = null

    const updateSpy = vi.fn((patch: Parameters<typeof store.updateOwnRelay>[0]) =>
      store.updateOwnRelay(patch),
    )

    const deps = {
      list: () => store.get().remote.ownRelays,
      keyOf: (id: string) => keys[id] ?? null,
      saveKeyFor: async (id: string, key: string) => {
        keys = await setAccessKeyFor(dir, plainCipher, id, key)
        const hook = onBeforeSaveResolve
        onBeforeSaveResolve = null
        hook?.()
      },
      deleteKeyFor: async (id: string) => {
        keys = await deleteAccessKeyFor(dir, plainCipher, id)
      },
      add: (entry: Parameters<typeof store.addOwnRelay>[0]) => store.addOwnRelay(entry),
      update: updateSpy,
      remove: (id: string) => store.removeOwnRelay(id),
      changed: () => {
        changedCount += 1
      },
      check: vi.fn(async (opts: { url: string; pin: string | null }) => ({
        ok: true as const,
        url: opts.url,
        pin: opts.pin,
        version: '0.2.0',
      })),
    }

    // Case 1: Entry is concurrently deleted during saveKeyFor -> purged, no orphan key.
    const oldKeyA = 'krk_save_race_alpha_old_01234567'
    const newKeyA = 'krk_save_race_alpha_new_fedcba98'
    const addedA = await addOwnRelay(
      { url: 'https://save-race-a.example.com', key: oldKeyA, pin: null, name: 'A' },
      deps,
    )
    expect(addedA.ok).toBe(true)
    if (!addedA.ok) return
    const idA = addedA.id!

    updateSpy.mockClear()
    const changedBeforeDeleteRace = changedCount
    onBeforeSaveResolve = () => {
      store.removeOwnRelay(idA)
    }
    expect(
      await updateOwnRelay(
        { id: idA, url: 'https://save-race-a2.example.com', key: newKeyA },
        deps,
      ),
    ).toEqual({ ok: false, problem: 'not_found' })
    expect(updateSpy).not.toHaveBeenCalled()
    expect(changedCount).toBe(changedBeforeDeleteRace)
    expect(keys[idA]).toBeUndefined()
    expect(await loadAccessKeys(dir, plainCipher)).toEqual({})

    // Case 2: Duplicate URL is concurrently added during saveKeyFor -> restores prior key.
    const oldKeyB = 'krk_save_race_beta_old_012345678'
    const newKeyB = 'krk_save_race_beta_new_fedcba987'
    const addedB = await addOwnRelay(
      { url: 'https://save-race-b.example.com', key: oldKeyB, pin: null, name: 'B' },
      deps,
    )
    expect(addedB.ok).toBe(true)
    if (!addedB.ok) return
    const idB = addedB.id!

    updateSpy.mockClear()
    const changedBeforeDupRace = changedCount
    onBeforeSaveResolve = () => {
      store.addOwnRelay({
        name: 'Other',
        url: 'https://save-race-dup.example.com',
        pin: null,
        enabled: true,
      })
    }
    expect(
      await updateOwnRelay(
        { id: idB, url: 'https://save-race-dup.example.com', key: newKeyB },
        deps,
      ),
    ).toEqual({ ok: false, problem: 'duplicate' })
    expect(updateSpy).not.toHaveBeenCalled()
    expect(changedCount).toBe(changedBeforeDupRace)
    expect(keys[idB]).toBe(oldKeyB)
    expect((await loadAccessKeys(dir, plainCipher))[idB]).toBe(oldKeyB)
  })

  it('rejects a reused-key URL update if the stored key changes during probe and preserves concurrent non-edited fields', async () => {
    const dir = await makeTempDir('kettu-own-relay-update-fields-')
    const store = await SettingsStore.load(dir)
    let keys: Record<string, string> = {}
    let releaseProbe: (() => void) | null = null
    let probeStarted: (() => void) | null = null
    let pauseNextCheck = false

    const deps = {
      list: () => store.get().remote.ownRelays,
      keyOf: (id: string) => keys[id] ?? null,
      saveKeyFor: async (id: string, key: string) => {
        keys = await setAccessKeyFor(dir, plainCipher, id, key)
      },
      deleteKeyFor: async (id: string) => {
        keys = await deleteAccessKeyFor(dir, plainCipher, id)
      },
      add: (entry: Parameters<typeof store.addOwnRelay>[0]) => store.addOwnRelay(entry),
      update: (patch: Parameters<typeof store.updateOwnRelay>[0]) => store.updateOwnRelay(patch),
      remove: (id: string) => store.removeOwnRelay(id),
      changed: () => {},
      check: vi.fn(async (opts: { url: string; pin: string | null }) => {
        if (pauseNextCheck) {
          pauseNextCheck = false
          probeStarted?.()
          await new Promise<void>((resolve) => {
            releaseProbe = resolve
          })
        }
        return {
          ok: true as const,
          url: opts.url,
          pin: opts.pin,
          version: '0.2.0',
        }
      }),
    }

    const oldKey = 'krk_reused_key_old_0123456789abc'
    const rotatedKey = 'krk_reused_key_rotated_fedcba987'
    const newKey = 'krk_reused_key_new_1122334455667'
    const added = await addOwnRelay(
      { url: 'https://fields-old.example.com', key: oldKey, pin: null, name: 'Before' },
      deps,
    )
    expect(added.ok).toBe(true)
    if (!added.ok) return
    const id = added.id!

    // Updating URL without supplying a key fails cleanly if the stored key changes mid-probe.
    pauseNextCheck = true
    const probeReady1 = new Promise<void>((resolve) => {
      probeStarted = resolve
    })
    const urlOnlyUpdate = updateOwnRelay(
      { id, url: 'https://fields-new.example.com', key: null },
      deps,
    )
    await probeReady1
    keys = await setAccessKeyFor(dir, plainCipher, id, rotatedKey)
    releaseProbe!()
    expect(await urlOnlyUpdate).toEqual({ ok: false, problem: 'key' })
    expect(store.get().remote.ownRelays.find((entry) => entry.id === id)?.url).toBe(
      'https://fields-old.example.com',
    )

    // Updating URL + key without touching name/enabled preserves concurrent rename and disable.
    pauseNextCheck = true
    const probeReady2 = new Promise<void>((resolve) => {
      probeStarted = resolve
    })
    const connUpdate = updateOwnRelay(
      { id, url: 'https://fields-final.example.com', key: newKey },
      deps,
    )
    await probeReady2
    store.updateOwnRelay({ id, name: 'Concurrent Rename', enabled: false })
    releaseProbe!()
    const res = await connUpdate
    expect(res.ok).toBe(true)
    const entry = store.get().remote.ownRelays.find((e) => e.id === id)
    expect(entry).toMatchObject({
      name: 'Concurrent Rename',
      url: 'https://fields-final.example.com',
      enabled: false,
    })
    expect(keys[id]).toBe(newKey)
  })
})
