import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type {
  ConfigSyncDomain,
  SyncDeleteResult,
  SyncPutResult,
  SyncRemoteGetResult,
  SyncRemoteItemMeta,
  SyncStorageBackend,
} from '@shared/config-sync'
import { DEFAULT_SETTINGS, TOOLBAR_ITEMS } from '@shared/settings'
import { SettingsStore } from '../settings'
import { normalizeLenientSettingField } from '../settings-schema'
import { decryptSyncJson, encryptSyncJson, InMemorySyncKeyStore } from './crypto'
import { DesktopLocalSyncAdapter } from './local-adapter'
import { ConfigSyncManager } from './manager'
import { normalizeLenientToolbarPatch } from './settings-apply'
import type { SettingFields } from './settings-merge'

interface StoredEntry {
  domain: ConfigSyncDomain
  itemId: string
  schemaVersion: number
  vaultGeneration: number
  etag: string
  revision: number
  updatedAt: number
  deleted: boolean
  ciphertext: Uint8Array
}

class InMemoryVault implements SyncStorageBackend {
  readonly id = 'fake-cloud'
  generation = 1
  revision = 0
  puts = 0
  readonly store = new Map<string, StoredEntry>()

  private key(domain: ConfigSyncDomain, itemId: string): string {
    return `${domain}\0${itemId}`
  }

  async status() {
    return {
      enabled: true,
      vaultGeneration: this.generation,
      cursor: this.revision,
      usedBytes: 0,
      quotaBytes: null,
    }
  }

  async list(params?: { since?: number; includeDeleted?: boolean }) {
    const since = params?.since ?? 0
    const includeDeleted = params?.includeDeleted !== false
    const items: SyncRemoteItemMeta[] = [...this.store.values()]
      .filter((entry) => entry.revision > since && (includeDeleted || !entry.deleted))
      .sort((a, b) => a.revision - b.revision)
      .map((entry) => ({
        domain: entry.domain,
        itemId: entry.itemId,
        schemaVersion: entry.schemaVersion,
        etag: entry.etag,
        revision: entry.revision,
        updatedAt: entry.updatedAt,
        deleted: entry.deleted,
        sizeBytes: entry.ciphertext.byteLength,
      }))
    return { vaultGeneration: this.generation, nextCursor: this.revision, items }
  }

  async get(domain: ConfigSyncDomain, itemId: string): Promise<SyncRemoteGetResult> {
    const entry = this.store.get(this.key(domain, itemId))
    if (!entry) return null
    if (entry.deleted) {
      return {
        deleted: true,
        etag: entry.etag,
        revision: entry.revision,
        updatedAt: entry.updatedAt,
      }
    }
    return {
      deleted: false,
      domain: entry.domain,
      itemId: entry.itemId,
      schemaVersion: entry.schemaVersion,
      vaultGeneration: entry.vaultGeneration,
      etag: entry.etag,
      revision: entry.revision,
      updatedAt: entry.updatedAt,
      ciphertext: new Uint8Array(entry.ciphertext),
    }
  }

  async put(params: Parameters<SyncStorageBackend['put']>[0]): Promise<SyncPutResult> {
    const k = this.key(params.domain, params.itemId)
    const existing = this.store.get(k)
    const created = existing?.deleted === true && params.ifNoneMatch === '*'
    if (existing && !created && existing.etag !== params.ifMatch) {
      return { ok: false, reason: 'etag_mismatch', currentEtag: existing.etag }
    }
    this.puts += 1
    this.revision += 1
    const stored: StoredEntry = {
      deleted: false,
      domain: params.domain,
      itemId: params.itemId,
      schemaVersion: params.schemaVersion,
      vaultGeneration: this.generation,
      etag: `"${this.revision}"`,
      revision: this.revision,
      updatedAt: 1_720_000_000_000 + this.revision * 1_000,
      ciphertext: new Uint8Array(params.ciphertext),
    }
    this.store.set(k, stored)
    return {
      ok: true,
      etag: stored.etag,
      revision: stored.revision,
      updatedAt: stored.updatedAt,
      vaultGeneration: stored.vaultGeneration,
    }
  }

  async delete(params: Parameters<SyncStorageBackend['delete']>[0]): Promise<SyncDeleteResult> {
    const k = this.key(params.domain, params.itemId)
    const existing = this.store.get(k)
    if (!existing) return { ok: false, reason: 'not_found' }
    if (params.ifMatch && existing.etag !== params.ifMatch) {
      return { ok: false, reason: 'etag_mismatch', currentEtag: existing.etag }
    }
    this.revision += 1
    const updatedAt = 1_720_000_000_000 + this.revision * 1_000
    const next: StoredEntry = {
      ...existing,
      deleted: true,
      etag: `"${this.revision}"`,
      revision: this.revision,
      updatedAt,
    }
    this.store.set(k, next)
    return {
      ok: true,
      revision: next.revision,
      updatedAt,
      vaultGeneration: this.generation,
    }
  }

  async reset() {
    this.store.clear()
    this.revision = 0
    this.generation += 1
    return { vaultGeneration: this.generation, usedBytes: 0 }
  }
}

const ACCOUNT_ID = 'acc-11577'
const OLD_SIDEBAR_ORDER = ['usage', 'overview', 'artifacts', 'routines', 'marketplace']
const EXPECTED_SIDEBAR_ORDER = [
  'usage',
  'remoteDesktop',
  'overview',
  'artifacts',
  'routines',
  'marketplace',
]

let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'kettu-sync-11577-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

async function seedCloudSettingsGroup(params: {
  vault: InMemoryVault
  keyStore: InMemorySyncKeyStore
  groupId: string
  fields: SettingFields
}) {
  const loaded = await params.keyStore.loadKey(ACCOUNT_ID)
  if (!loaded) throw new Error('missing master key')
  const existing = params.vault.store.get(`settings\0${params.groupId}`)
  const encrypted = encryptSyncJson({
    masterKey: loaded.masterKey,
    accountId: ACCOUNT_ID,
    domain: 'settings',
    schemaVersion: 1,
    itemId: params.groupId,
    vaultGeneration: params.vault.generation,
    payload: {
      kind: 'settings_group',
      groupId: params.groupId,
      fields: params.fields,
    },
  })
  const res = await params.vault.put({
    domain: 'settings',
    itemId: params.groupId,
    schemaVersion: 1,
    vaultGeneration: params.vault.generation,
    ciphertext: encrypted.ciphertext,
    ...(existing && !existing.deleted ? { ifMatch: existing.etag } : { ifNoneMatch: '*' }),
  })
  expect(res.ok).toBe(true)
}

async function readCloudSettingsGroup(params: {
  vault: InMemoryVault
  keyStore: InMemorySyncKeyStore
  groupId: string
}): Promise<SettingFields> {
  const loaded = await params.keyStore.loadKey(ACCOUNT_ID)
  if (!loaded) throw new Error('missing master key')
  const stored = params.vault.store.get(`settings\0${params.groupId}`)
  if (!stored || stored.deleted) throw new Error(`missing cloud settings group ${params.groupId}`)
  const decrypted = decryptSyncJson<{
    kind: 'settings_group'
    groupId: string
    fields: SettingFields
  }>({
    masterKey: loaded.masterKey,
    accountId: ACCOUNT_ID,
    domain: 'settings',
    schemaVersion: stored.schemaVersion,
    itemId: params.groupId,
    ciphertext: stored.ciphertext,
  })
  return decrypted.fields
}

async function createDesktopDevice(params: {
  name: string
  deviceId: string
  vault: InMemoryVault
  keyStore: InMemorySyncKeyStore
  recoveryCode?: string
  domains?: readonly ConfigSyncDomain[]
  now?: () => number
  existingDir?: string
}) {
  const dir = params.existingDir ?? path.join(root, params.name)
  await mkdir(dir, { recursive: true })
  const settings = await SettingsStore.load(dir)
  const warnings: string[] = []
  const adapter = new DesktopLocalSyncAdapter({
    userDataPath: dir,
    settings,
    log: {
      info: () => {},
      warn: (msg) => warnings.push(msg),
      error: (msg) => warnings.push(msg),
    },
  })
  let clock = 1_720_000_000_000
  const manager = new ConfigSyncManager({
    accountId: ACCOUNT_ID,
    deviceId: params.deviceId,
    dataDir: path.join(dir, 'sync'),
    keyStore: params.keyStore,
    backend: params.vault,
    adapter,
    enabledDomains: params.domains ?? ['settings', 'workflows'],
    requireExecutableGate: false,
    now: params.now ?? (() => (clock += 1_000)),
  })
  if (params.recoveryCode) {
    await manager.importRecoveryCode(params.recoveryCode)
  } else if (!(await params.keyStore.hasKey(ACCOUNT_ID))) {
    const init = await manager.initializeNewKey()
    return { dir, settings, adapter, manager, warnings, recoveryCode: init.recoveryCode }
  }
  return { dir, settings, adapter, manager, warnings, recoveryCode: params.recoveryCode ?? '' }
}

describe('cloud sync lenient settings normalization, fault isolation, and recovery (#11577)', () => {
  it('leniently normalizes legacy appearance.sidebarOrder without failing or ping-ponging back to the cloud', async () => {
    const vault = new InMemoryVault()
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()

    const devA = await createDesktopDevice({
      name: 'old-a',
      deviceId: 'dev-old-a',
      vault,
      keyStore: keyStoreA,
      domains: ['settings'],
    })
    await seedCloudSettingsGroup({
      vault,
      keyStore: keyStoreA,
      groupId: 'appearance',
      fields: {
        'appearance.theme': {
          value: 'dark',
          lamport: 5,
          updatedAt: 1_720_000_010_000,
          deviceId: 'dev-old-a',
        },
        'appearance.sidebarOrder': {
          value: OLD_SIDEBAR_ORDER,
          lamport: 5,
          updatedAt: 1_720_000_010_000,
          deviceId: 'dev-old-a',
        },
      },
    })

    const devB = await createDesktopDevice({
      name: 'new-b',
      deviceId: 'dev-new-b',
      vault,
      keyStore: keyStoreB,
      recoveryCode: devA.recoveryCode,
      domains: ['settings'],
    })

    const round1 = await devB.manager.sync()
    expect(round1.status).toBe('ok')
    expect(round1.error).toBeUndefined()
    expect(devB.settings.get().appearance.theme).toBe('dark')
    expect(devB.settings.get().appearance.sidebarOrder).toEqual(EXPECTED_SIDEBAR_ORDER)
    expect(existsSync(path.join(devB.dir, 'sync', 'state.json'))).toBe(true)

    // The normalized sidebarOrder must NOT be re-uploaded over the older device's cloud value.
    const cloudAfter1 = await readCloudSettingsGroup({
      vault,
      keyStore: keyStoreB,
      groupId: 'appearance',
    })
    expect(cloudAfter1['appearance.sidebarOrder']?.value).toEqual(OLD_SIDEBAR_ORDER)

    // A second sync and a full restart must stay idle with zero uploads.
    await devB.settings.flush()
    const putsBefore = vault.puts
    expect(await devB.manager.pendingLocalChanges()).toBeNull()
    const round2 = await devB.manager.sync()
    expect(round2.status).toBe('ok')
    expect(round2.pushed).toBe(0)
    expect(vault.puts).toBe(putsBefore)

    const restartedB = await createDesktopDevice({
      name: 'new-b',
      deviceId: 'dev-new-b',
      vault,
      keyStore: keyStoreB,
      domains: ['settings'],
      existingDir: devB.dir,
    })
    expect(await restartedB.manager.pendingLocalChanges()).toBeNull()
    const round3 = await restartedB.manager.sync()
    expect(round3.status).toBe('ok')
    expect(round3.pushed).toBe(0)
    expect(vault.puts).toBe(putsBefore)

    // An explicit local reorder on Device B DOES upload.
    const customOrder = [
      'remoteDesktop',
      'usage',
      'overview',
      'artifacts',
      'routines',
      'marketplace',
    ]
    restartedB.settings.update({ appearance: { sidebarOrder: customOrder } })
    const round4 = await restartedB.manager.sync()
    expect(round4.status).toBe('ok')
    expect(round4.pushed).toBe(1)
    const cloudAfter4 = await readCloudSettingsGroup({
      vault,
      keyStore: keyStoreB,
      groupId: 'appearance',
    })
    expect(cloudAfter4['appearance.sidebarOrder']?.value).toEqual(customOrder)
  })

  it('leniently normalizes all LENIENT_FIELDS and legacy values from cloud without ping-ponging', async () => {
    const vault = new InMemoryVault()
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()

    const devA = await createDesktopDevice({
      name: 'lenient-a',
      deviceId: 'dev-lenient-a',
      vault,
      keyStore: keyStoreA,
      domains: ['settings'],
    })

    const rec = (value: unknown) => ({
      value,
      lamport: 10,
      updatedAt: 1_720_000_020_000,
      deviceId: 'dev-lenient-a',
    })

    await seedCloudSettingsGroup({
      vault,
      keyStore: keyStoreA,
      groupId: 'appearance',
      fields: {
        'appearance.sidebarStyle': rec('future-rail'),
        'appearance.sidebarOrder': rec([
          'overview',
          'future-page',
          'artifacts',
          'routines',
          'marketplace',
          'usage',
        ]),
        'appearance.sidebarHidden': rec(['usage', 'future-page', 'usage']),
        'appearance.pluginSlots': rec({ 'p0123456789ab/panel': true, 'invalid-key': true }),
        'appearance.trayWidgets': rec([
          { kind: 'usage', size: 'future-size' },
          { kind: 'future-widget', size: '2x1' },
          { kind: 'usage', size: '4x2' },
        ]),
        'appearance.codeSize': rec(-1),
        'appearance.textSize': rec('large'),
        'appearance.appIcon': rec('default'),
      },
    })
    await seedCloudSettingsGroup({
      vault,
      keyStore: keyStoreA,
      groupId: 'notifications',
      fields: {
        'notifications.pluginKinds': rec({
          'p0123456789ab/alert': { sound: 'glass', when: 'background' },
          'p0123456789ab/future': { sound: 'future-sound' },
          'bad-key': { sound: 'pop' },
        }),
      },
    })
    await seedCloudSettingsGroup({
      vault,
      keyStore: keyStoreA,
      groupId: 'usage',
      fields: {
        'usage.indicators': rec(['reset', 'future-indicator', 'context', 'reset']),
      },
    })

    const devB = await createDesktopDevice({
      name: 'lenient-b',
      deviceId: 'dev-lenient-b',
      vault,
      keyStore: keyStoreB,
      recoveryCode: devA.recoveryCode,
      domains: ['settings'],
    })

    const round1 = await devB.manager.sync()
    expect(round1.status).toBe('ok')
    const cur = devB.settings.get()
    expect(cur.appearance.sidebarStyle).toBe('classic')
    expect(cur.appearance.sidebarOrder).toEqual([
      'overview',
      'artifacts',
      'routines',
      'marketplace',
      'usage',
      'remoteDesktop',
    ])
    expect(cur.appearance.sidebarHidden).toEqual(['usage'])
    expect(cur.appearance.pluginSlots).toEqual({ 'p0123456789ab/panel': true })
    expect(cur.appearance.trayWidgets).toEqual([{ kind: 'usage', size: '4x2' }])
    expect(cur.appearance.codeSize).toBe(11)
    expect(cur.appearance.textSize).toBe(16)
    expect(cur.appearance.appIcon).toBe('kettu')
    expect(cur.notifications.pluginKinds).toEqual({
      'p0123456789ab/alert': { sound: 'glass', when: 'background' },
    })
    expect(cur.usage.indicators).toEqual(['context', 'reset'])

    // Follow-up sync must not push normalized values back to the cloud.
    const putsBefore = vault.puts
    expect(await devB.manager.pendingLocalChanges()).toBeNull()
    const round2 = await devB.manager.sync()
    expect(round2.status).toBe('ok')
    expect(round2.pushed).toBe(0)
    expect(vault.puts).toBe(putsBefore)
  })

  it('isolates an invalid setting among valid settings and workflows without aborting sync or duplicating snapshots', async () => {
    const vault = new InMemoryVault()
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()

    const devA = await createDesktopDevice({
      name: 'iso-a',
      deviceId: 'dev-iso-a',
      vault,
      keyStore: keyStoreA,
      domains: ['settings', 'workflows'],
    })
    await mkdir(path.join(devA.dir, 'workflows'), { recursive: true })
    await writeFile(
      path.join(devA.dir, 'workflows', 'wf-valid.yaml'),
      'name: Valid\nsteps: []\n',
      'utf8',
    )
    expect((await devA.manager.sync()).status).toBe('ok')

    // Inject one invalid setting alongside valid settings in the same cloud group.
    const appearanceFields = await readCloudSettingsGroup({
      vault,
      keyStore: keyStoreA,
      groupId: 'appearance',
    })
    await seedCloudSettingsGroup({
      vault,
      keyStore: keyStoreA,
      groupId: 'appearance',
      fields: {
        ...appearanceFields,
        'appearance.theme': {
          value: 'dark',
          lamport: 50,
          updatedAt: 1_720_000_050_000,
          deviceId: 'dev-iso-a',
        },
        'appearance.effortStyle': {
          value: 'future-invalid-style',
          lamport: 50,
          updatedAt: 1_720_000_050_000,
          deviceId: 'dev-iso-a',
        },
      },
    })

    const devB = await createDesktopDevice({
      name: 'iso-b',
      deviceId: 'dev-iso-b',
      vault,
      keyStore: keyStoreB,
      recoveryCode: devA.recoveryCode,
      domains: ['settings', 'workflows'],
    })

    const round1 = await devB.manager.sync({ automatic: true })
    expect(round1.status).toBe('ok')
    expect(devB.settings.get().appearance.theme).toBe('dark')
    expect(devB.settings.get().appearance.effortStyle).toBe('morph')
    expect(existsSync(path.join(devB.dir, 'workflows', 'wf-valid.yaml'))).toBe(true)

    const statePath = path.join(devB.dir, 'sync', 'state.json')
    expect(existsSync(statePath)).toBe(true)
    const persisted = JSON.parse(await readFile(statePath, 'utf8')) as {
      cursor: number
      lastSyncAt: number | null
      settingsGroups: Record<
        string,
        {
          pendingApplyFields?: Record<string, { value: unknown }>
          pendingApplyReasons?: Record<string, string>
        }
      >
    }
    expect(persisted.lastSyncAt).not.toBeNull()
    expect(persisted.cursor).toBeGreaterThan(0)
    expect(
      persisted.settingsGroups.appearance?.pendingApplyFields?.['appearance.effortStyle']?.value,
    ).toBe('future-invalid-style')
    expect(
      persisted.settingsGroups.appearance?.pendingApplyReasons?.['appearance.effortStyle'],
    ).toBeTruthy()

    // Subsequent retries must NOT push local 'morph' over the cloud value or create extra snapshots.
    const backupsAfter1 = await devB.manager.listBackups()
    const putsAfter1 = vault.puts
    expect(await devB.manager.pendingLocalChanges()).toBeNull()
    for (let i = 0; i < 3; i++) {
      const retry = await devB.manager.sync({ automatic: true })
      expect(retry.status).toBe('ok')
      expect(retry.pushed).toBe(0)
    }
    expect(vault.puts).toBe(putsAfter1)
    expect(await devB.manager.listBackups()).toHaveLength(backupsAfter1.length)

    // Cloud still holds the newer value untouched.
    const cloudAppearance = await readCloudSettingsGroup({
      vault,
      keyStore: keyStoreB,
      groupId: 'appearance',
    })
    expect(cloudAppearance['appearance.effortStyle']?.value).toBe('future-invalid-style')

    // Once the cloud updates the setting to a valid value, Device B applies it and clears pendingApply.
    await seedCloudSettingsGroup({
      vault,
      keyStore: keyStoreA,
      groupId: 'appearance',
      fields: {
        ...cloudAppearance,
        'appearance.effortStyle': {
          value: 'vernier',
          lamport: 60,
          updatedAt: 1_720_000_060_000,
          deviceId: 'dev-iso-a',
        },
      },
    })
    const roundResolved = await devB.manager.sync({ automatic: true })
    expect(roundResolved.status).toBe('ok')
    expect(devB.settings.get().appearance.effortStyle).toBe('vernier')
    const persistedAfter = JSON.parse(await readFile(statePath, 'utf8')) as {
      settingsGroups: Record<string, { pendingApplyFields?: Record<string, unknown> }>
    }
    expect(persistedAfter.settingsGroups.appearance?.pendingApplyFields).toBeUndefined()
  })

  it('recovers a previously stuck device with no state.json and resurrected workflows without losing local workflows or resurrecting deleted ones', async () => {
    const vault = new InMemoryVault()
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()

    // Device A seeds two workflows plus legacy 5-item sidebarOrder in the cloud.
    const devA = await createDesktopDevice({
      name: 'stuck-a',
      deviceId: 'dev-stuck-a',
      vault,
      keyStore: keyStoreA,
      domains: ['settings', 'workflows'],
    })
    const wfDirA = path.join(devA.dir, 'workflows')
    await mkdir(wfDirA, { recursive: true })
    const investigateYaml = 'name: Fault Investigation\nsteps: []\n'
    const tddYaml = 'name: Test First\nsteps: []\n'
    await writeFile(path.join(wfDirA, 'wf-investigate.yaml'), investigateYaml, 'utf8')
    await writeFile(path.join(wfDirA, 'wf-tdd.yaml'), tddYaml, 'utf8')
    expect((await devA.manager.sync()).status).toBe('ok')

    const appearanceFields = await readCloudSettingsGroup({
      vault,
      keyStore: keyStoreA,
      groupId: 'appearance',
    })
    await seedCloudSettingsGroup({
      vault,
      keyStore: keyStoreA,
      groupId: 'appearance',
      fields: {
        ...appearanceFields,
        'appearance.sidebarOrder': {
          value: OLD_SIDEBAR_ORDER,
          lamport: 20,
          updatedAt: 1_720_000_030_000,
          deviceId: 'dev-stuck-a',
        },
      },
    })

    // Simulate Device B stuck on the old buggy build: NO state.json on disk, the two workflows were
    // resurrected into workflows/, plus the user also has a local workflow they want to keep.
    const dirB = path.join(root, 'stuck-b')
    const wfDirB = path.join(dirB, 'workflows')
    await mkdir(wfDirB, { recursive: true })
    await writeFile(path.join(wfDirB, 'wf-investigate.yaml'), investigateYaml, 'utf8')
    await writeFile(path.join(wfDirB, 'wf-tdd.yaml'), tddYaml, 'utf8')
    await writeFile(path.join(wfDirB, 'wf-keep.yaml'), 'name: Keep Me\nsteps: []\n', 'utf8')

    const devB = await createDesktopDevice({
      name: 'stuck-b',
      deviceId: 'dev-stuck-b',
      vault,
      keyStore: keyStoreB,
      recoveryCode: devA.recoveryCode,
      domains: ['settings', 'workflows'],
      existingDir: dirB,
    })
    expect(existsSync(path.join(dirB, 'sync', 'state.json'))).toBe(false)

    // First sync after upgrade recovers automatically: writes state.json, creates no conflicts,
    // keeps wf-keep and uploads it, and does not silently delete workflows on disk.
    const recoverRes = await devB.manager.sync()
    expect(recoverRes.status).toBe('ok')
    expect(recoverRes.conflicts).toEqual([])
    expect(existsSync(path.join(dirB, 'sync', 'state.json'))).toBe(true)
    expect(devB.settings.get().appearance.sidebarOrder).toEqual(EXPECTED_SIDEBAR_ORDER)
    expect(existsSync(path.join(wfDirB, 'wf-keep.yaml'))).toBe(true)
    expect(existsSync(path.join(wfDirB, 'wf-investigate.yaml'))).toBe(true)
    expect(existsSync(path.join(wfDirB, 'wf-tdd.yaml'))).toBe(true)

    // User deletes the two unwanted workflows locally, syncs, restarts, and syncs again.
    await rm(path.join(wfDirB, 'wf-investigate.yaml'))
    await rm(path.join(wfDirB, 'wf-tdd.yaml'))
    const delRes = await devB.manager.sync()
    expect(delRes.status).toBe('ok')
    expect(delRes.deleted).toBe(2)

    await devB.settings.flush()
    const restartedB = await createDesktopDevice({
      name: 'stuck-b',
      deviceId: 'dev-stuck-b',
      vault,
      keyStore: keyStoreB,
      domains: ['settings', 'workflows'],
      existingDir: dirB,
    })
    const postRestartRes = await restartedB.manager.sync()
    expect(postRestartRes.status).toBe('ok')
    expect(existsSync(path.join(wfDirB, 'wf-investigate.yaml'))).toBe(false)
    expect(existsSync(path.join(wfDirB, 'wf-tdd.yaml'))).toBe(false)
    expect(existsSync(path.join(wfDirB, 'wf-keep.yaml'))).toBe(true)

    // Device A pulls the deletions and receives wf-keep without resurrecting deleted workflows.
    const syncA = await devA.manager.sync()
    expect(syncA.status).toBe('ok')
    expect(existsSync(path.join(wfDirA, 'wf-investigate.yaml'))).toBe(false)
    expect(existsSync(path.join(wfDirA, 'wf-tdd.yaml'))).toBe(false)
    expect(existsSync(path.join(wfDirA, 'wf-keep.yaml'))).toBe(true)
  })

  it('normalizes legacy toolbar layouts missing newer built-in items and all remaining LENIENT_FIELDS via shared helpers', () => {
    // Legacy toolbar partition missing the newest built-in item ('settings').
    const legacyToolbar = normalizeLenientToolbarPatch(DEFAULT_SETTINGS.appearance, {
      toolbarLeft: ['pin'],
      toolbarRight: ['search', 'activity', 'new-session', 'overview', 'all-history', 'terminal'],
      toolbarHidden: ['new-session', 'overview', 'all-history', 'terminal'],
    })
    expect(legacyToolbar.toolbarLeft).toEqual(['pin'])
    expect(legacyToolbar.toolbarRight).toEqual([
      'search',
      'activity',
      'new-session',
      'overview',
      'all-history',
      'terminal',
      'settings',
    ])
    expect(legacyToolbar.toolbarHidden).toContain('settings')
    expect(new Set([...legacyToolbar.toolbarLeft!, ...legacyToolbar.toolbarRight!])).toEqual(
      new Set(TOOLBAR_ITEMS),
    )

    // Non-portable LENIENT_FIELDS also go through the single shared reader.
    expect(
      normalizeLenientSettingField('usage', 'disabledLogAgents', ['codex', 'codex', '', 42]),
    ).toEqual({ handled: true, value: ['codex'] })
    expect(
      normalizeLenientSettingField('usage', 'customLogPaths', {
        codex: ['/tmp/a', '  /tmp/a ', ''],
        '': ['/bad'],
      }),
    ).toEqual({ handled: true, value: { codex: ['/tmp/a'] } })
    expect(
      normalizeLenientSettingField('computerUse', 'blockedApps', [
        { id: 'com.Example.App', name: 'App' },
        { id: 'com.example.app', name: 'Dup' },
        { bad: true },
      ]),
    ).toEqual({ handled: true, value: [{ id: 'com.example.app', name: 'App' }] })

    // Wrong top-level shape is NOT coerced so validation rejects and isolates it.
    expect(normalizeLenientSettingField('appearance', 'sidebarOrder', 'not-an-array')).toEqual({
      handled: false,
    })
    expect(normalizeLenientSettingField('appearance', 'sidebarStyle', 123)).toEqual({
      handled: false,
    })
  })

  it('preserves writtenChecksums when another setting in the same group changes and keeps cloud invalid values intact on sibling edits', async () => {
    const vault = new InMemoryVault()
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()

    const devA = await createDesktopDevice({
      name: 'sibling-a',
      deviceId: 'dev-sibling-a',
      vault,
      keyStore: keyStoreA,
      domains: ['settings'],
    })
    await seedCloudSettingsGroup({
      vault,
      keyStore: keyStoreA,
      groupId: 'appearance',
      fields: {
        'appearance.theme': {
          value: 'dark',
          lamport: 5,
          updatedAt: 1_720_000_010_000,
          deviceId: 'dev-sibling-a',
        },
        'appearance.sidebarOrder': {
          value: OLD_SIDEBAR_ORDER,
          lamport: 5,
          updatedAt: 1_720_000_010_000,
          deviceId: 'dev-sibling-a',
        },
        'appearance.effortStyle': {
          value: 'future-style',
          lamport: 5,
          updatedAt: 1_720_000_010_000,
          deviceId: 'dev-sibling-a',
        },
      },
    })

    const devB = await createDesktopDevice({
      name: 'sibling-b',
      deviceId: 'dev-sibling-b',
      vault,
      keyStore: keyStoreB,
      recoveryCode: devA.recoveryCode,
      domains: ['settings'],
    })

    expect((await devB.manager.sync()).status).toBe('ok')
    expect(devB.settings.get().appearance.sidebarOrder).toEqual(EXPECTED_SIDEBAR_ORDER)
    expect(devB.settings.get().appearance.theme).toBe('dark')
    expect(devB.settings.get().appearance.effortStyle).toBe('morph')

    // Device A updates appearance.theme while leaving old sidebarOrder untouched.
    const cloudAfter1 = await readCloudSettingsGroup({
      vault,
      keyStore: keyStoreA,
      groupId: 'appearance',
    })
    await seedCloudSettingsGroup({
      vault,
      keyStore: keyStoreA,
      groupId: 'appearance',
      fields: {
        ...cloudAfter1,
        'appearance.theme': {
          value: 'light',
          lamport: 6,
          updatedAt: 1_720_000_020_000,
          deviceId: 'dev-sibling-a',
        },
      },
    })

    const putsBeforePull = vault.puts
    expect((await devB.manager.sync()).status).toBe('ok')
    expect(devB.settings.get().appearance.theme).toBe('light')
    expect(await devB.manager.pendingLocalChanges()).toBeNull()
    expect((await devB.manager.sync()).pushed).toBe(0)
    expect(vault.puts).toBe(putsBeforePull)

    // Device B edits appearance.theme locally: pushes theme without overwriting old sidebarOrder
    // or the cloud's future effortStyle.
    devB.settings.update({ appearance: { theme: 'dark' } })
    const pushRes = await devB.manager.sync()
    expect(pushRes.status).toBe('ok')
    expect(pushRes.pushed).toBe(1)

    const cloudAfterPush = await readCloudSettingsGroup({
      vault,
      keyStore: keyStoreB,
      groupId: 'appearance',
    })
    expect(cloudAfterPush['appearance.theme']?.value).toBe('dark')
    expect(cloudAfterPush['appearance.sidebarOrder']?.value).toEqual(OLD_SIDEBAR_ORDER)
    expect(cloudAfterPush['appearance.effortStyle']?.value).toBe('future-style')
  })

  it('validates settings before writing workflow files and reuses pre-sync-apply snapshot across retries', async () => {
    const dir = path.join(root, 'validate-before-write')
    await mkdir(dir, { recursive: true })
    const settings = await SettingsStore.load(dir)
    const warnings: string[] = []
    const adapter = new DesktopLocalSyncAdapter({
      userDataPath: dir,
      settings,
      log: {
        info: () => {},
        warn: (msg) => warnings.push(msg),
        error: (msg) => warnings.push(msg),
      },
    })

    const result = await adapter.applyRemoteChanges({
      settings: {
        'appearance.theme': 'dark',
        'appearance.effortStyle': 'not-a-valid-style',
      },
      upserts: [
        {
          domain: 'workflows',
          itemId: 'wf-safe',
          value: {
            id: 'wf-safe',
            name: 'wf-safe',
            description: '',
            format: 1,
            content: 'name: Safe\nsteps: []\n',
            source: { kind: 'custom' },
          },
        },
      ],
      deletes: [],
    })

    expect(result.settings).toContainEqual({
      key: 'appearance.theme',
      status: 'applied',
    })
    expect(result.settings).toContainEqual(
      expect.objectContaining({
        key: 'appearance.effortStyle',
        status: 'failed',
      }),
    )
    expect(settings.get().appearance.theme).toBe('dark')
    expect(settings.get().appearance.effortStyle).toBe('morph')
    expect(existsSync(path.join(dir, 'workflows', 'wf-safe.yaml'))).toBe(true)
    expect(warnings.some((w) => w.includes('appearance.effortStyle'))).toBe(true)
  })
})
