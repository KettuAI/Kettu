import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  SyncPutResult,
  SyncRemoteGetResult,
  SyncRemoteItemMeta,
  SyncStorageBackend,
} from '@shared/config-sync'
import { decryptSyncJson, encryptSyncJson, InMemorySyncKeyStore } from './crypto'
import { ConfigSyncManager, type LocalSyncAdapter, type SyncApplyBatch } from './manager'
import { applyPortableSettings, type ExportedSyncItems } from './provider'
import type { SettingFields } from './settings-merge'

const TITLES = 'general.sessionTitleConstraints'
const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

type Stored = Extract<SyncRemoteGetResult, { deleted: false }>

/** A vault that holds settings only and lets a test act just before an upload arrives. */
class FakeVault implements SyncStorageBackend {
  readonly id = 'fake'
  readonly store = new Map<string, Stored>()
  generation = 1
  revision = 0
  puts = 0
  beforePut: (() => Promise<void>) | null = null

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
    return this.store.get(itemId) ?? null
  }

  async put(params: Parameters<SyncStorageBackend['put']>[0]): Promise<SyncPutResult> {
    const race = this.beforePut
    this.beforePut = null
    await race?.()
    const existing = this.store.get(params.itemId)
    if (existing && existing.etag !== params.ifMatch) {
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

  async delete() {
    return { ok: false as const, reason: 'not_found' as const }
  }

  async reset() {
    this.store.clear()
    this.revision = 0
    this.generation += 1
    return { vaultGeneration: this.generation, usedBytes: 0 }
  }
}

class SettingsAdapter implements LocalSyncAdapter {
  failApplies = 0

  constructor(public settings: Record<string, unknown>) {}

  async readLocalInput() {
    return { settings: structuredClone(this.settings) }
  }

  async applyRemoteChanges(batch: SyncApplyBatch) {
    if (this.failApplies > 0) {
      this.failApplies -= 1
      throw new Error('disk full')
    }
    this.settings = applyPortableSettings(this.settings, batch.settings)
  }

  async restoreBackupState(state: ExportedSyncItems) {
    this.settings = applyPortableSettings(this.settings, state.settings)
  }
}

type Settings = Record<string, Record<string, unknown>>

function setup() {
  const vault = new FakeVault()
  let recoveryCode: string | null = null
  const keyStore = new InMemorySyncKeyStore()
  const device = async (deviceId: string, settings: Settings, clockOffset = 0) => {
    let clock = 1_720_000_000_000 + clockOffset
    const dataDir = await mkdtemp(join(tmpdir(), 'kettu-settings-sync-'))
    tempDirs.push(dataDir)
    const adapter = new SettingsAdapter(settings)
    const manager = new ConfigSyncManager({
      accountId: 'acc-8680',
      deviceId,
      dataDir,
      keyStore,
      backend: vault,
      adapter,
      enabledDomains: ['settings'],
      now: () => (clock += 100),
    })
    if (recoveryCode === null) recoveryCode = (await manager.initializeNewKey()).recoveryCode
    else await manager.importRecoveryCode(recoveryCode)
    return {
      adapter,
      manager,
      get: (key: string) => {
        const [section, field] = key.split('.') as [string, string]
        return (adapter.settings as Settings)[section]?.[field]
      },
      set: (key: string, value: unknown) => {
        const [section, field] = key.split('.') as [string, string]
        adapter.settings = {
          ...adapter.settings,
          [section]: { ...(adapter.settings as Settings)[section], [field]: value },
        }
      },
      sync: async () => {
        const result = await manager.sync()
        expect(result.error).toBeUndefined()
        expect(result.status).toBe('ok')
        return result
      },
    }
  }
  /** The fields of a group in the cloud. `edit` replaces them the way another version would. */
  const cloud = async (
    groupId: string,
    edit?: (fields: SettingFields) => SettingFields,
  ): Promise<SettingFields> => {
    const { masterKey } = (await keyStore.loadKey('acc-8680'))!
    const stored = vault.store.get(groupId)!
    const about = {
      masterKey,
      accountId: 'acc-8680',
      domain: 'settings' as const,
      schemaVersion: stored.schemaVersion,
      itemId: groupId,
    }
    const payload = decryptSyncJson<{ fields: SettingFields }>({
      ...about,
      ciphertext: stored.ciphertext,
    })
    if (!edit) return payload.fields
    const fields = edit(payload.fields)
    const { ciphertext } = encryptSyncJson({
      ...about,
      vaultGeneration: vault.generation,
      payload: { ...payload, fields },
    })
    vault.revision += 1
    vault.store.set(groupId, {
      ...stored,
      ciphertext,
      revision: vault.revision,
      etag: `"${vault.revision}"`,
    })
    return fields
  }
  return { vault, device, cloud }
}

const MODELS = 'workflow.customModels'
const THEME = 'appearance.theme'

function startSettings(): Settings {
  return {
    general: { sessionTitleConstraints: '' },
    appearance: { theme: 'system' },
    workflow: { customModels: { codex: ['base'] }, customModelTiers: {} },
  }
}

async function pair(offsetB = 0) {
  const { vault, device } = setup()
  const a = await device('dev_a', startSettings())
  await a.sync()
  const b = await device('dev_b', startSettings(), offsetB)
  await b.sync()
  await a.sync()
  return { vault, device, a, b }
}

type Device = Awaited<ReturnType<typeof pair>>['a']

/** Syncs until the devices agree, then checks that nothing is left to send. */
async function settle(vault: FakeVault, devices: Device[]) {
  for (let round = 0; round < 3; round++) for (const each of devices) await each.sync()
  const puts = vault.puts
  for (const each of devices) await each.sync()
  expect(vault.puts).toBe(puts)
  for (const each of devices) expect(each.adapter.settings).toEqual(devices[0]!.adapter.settings)
}

describe('settings sync between devices (#8680)', () => {
  it('keeps the custom model each device added', async () => {
    const { vault, a, b } = await pair()
    a.set(MODELS, { codex: ['base', 'from-a'] })
    b.set(MODELS, { codex: ['base', 'from-b'] })
    await a.sync()
    await b.sync()
    await settle(vault, [a, b])
    expect((a.get(MODELS) as { codex: string[] }).codex.toSorted()).toEqual([
      'base',
      'from-a',
      'from-b',
    ])
    expect(await a.manager.listConflicts()).toEqual([])
  })

  it('takes a snapshot when an upload that met a newer one replaces a local value', async () => {
    const { vault, a, b } = await pair(86_400_000)
    a.set(THEME, 'dark')
    b.set(THEME, 'light')
    vault.beforePut = async () => void (await b.sync())
    const before = (await a.manager.listBackups()).length
    const result = await a.sync()
    expect(a.get(THEME)).toBe('light')
    expect(await a.manager.listBackups()).toHaveLength(before + 1)
    expect(result.backupCreated).not.toBeNull()
    await a.manager.rollback(result.backupCreated!.id)
    expect(a.get(THEME)).toBe('dark')
  })

  it.each([-86_400_000, 86_400_000])(
    'lets the later change win with a clock %i ms off',
    async (offset) => {
      const { vault, a, b } = await pair(offset)
      a.set(THEME, 'dark')
      await a.sync()
      await b.sync()
      b.set(THEME, 'light')
      await b.sync()
      await settle(vault, [a, b])
      expect(a.get(THEME)).toBe('light')
      a.set(THEME, 'dark')
      await a.sync()
      await settle(vault, [a, b])
      expect(b.get(THEME)).toBe('dark')
    },
  )

  it.each([
    ['A first', false, 0],
    ['B first', true, 0],
    ['A first, B a day behind', false, -86_400_000],
    ['B first, B a day ahead', true, 86_400_000],
  ])('settles changes made at the same time alike: %s', async (_, reversed, offset) => {
    const { vault, a, b } = await pair(offset)
    a.set(THEME, 'dark')
    b.set(THEME, 'light')
    const order = reversed ? [b, a] : [a, b]
    for (const each of order) await each.sync()
    await settle(vault, order)
    expect(a.get(THEME)).toBe('light')
    const [snapshot] = await a.manager.listBackups()
    await a.manager.rollback(snapshot!.id)
    expect(a.get(THEME)).toBe('dark')
  })

  it('really deletes what one device removed, and keeps an entry the other changed', async () => {
    const { vault, a, b } = await pair()
    const TIERS = 'workflow.customModelTiers'
    a.set(MODELS, { codex: ['base', 'x'], pi: ['p'] })
    a.set(TIERS, { 'codex:x': 'fast', 'codex:base': 'fast' })
    await settle(vault, [a, b])
    a.set(MODELS, { codex: ['base'] })
    a.set(TIERS, {})
    b.set(MODELS, { codex: ['base', 'x', 'y'], pi: ['p'] })
    b.set(TIERS, { 'codex:x': 'fast', 'codex:base': 'strong' })
    await b.sync()
    await settle(vault, [a, b])
    expect(a.get(MODELS)).toEqual({ codex: ['base', 'y'] })
    expect(a.get(TIERS)).toEqual({ 'codex:base': 'strong' })
  })

  it('takes no snapshot when entries are only added', async () => {
    const { a, b } = await pair()
    a.set(MODELS, { codex: ['base', 'x'] })
    await a.sync()
    b.set(MODELS, { codex: ['base', 'y'] })
    const before = (await b.manager.listBackups()).length
    expect((await b.sync()).backupCreated).toBeNull()
    expect(await b.manager.listBackups()).toHaveLength(before)
    expect((b.get(MODELS) as { codex: string[] }).codex.toSorted()).toEqual(['base', 'x', 'y'])
  })

  it('adds what a joining device already has to what the cloud holds', async () => {
    const { vault, device, a, b } = await pair()
    a.set(TITLES, 'short')
    await settle(vault, [a, b])
    const settings = startSettings()
    settings.appearance!.theme = 'dark'
    settings.workflow!.customModels = { codex: ['mine'], pi: ['p'] }
    const c = await device('dev_c', settings)
    await c.sync()
    await settle(vault, [a, b, c])
    expect(a.get(MODELS)).toEqual({ codex: ['base', 'mine'], pi: ['p'] })
    expect(c.get(THEME)).toBe('system')
    expect(c.get(TITLES)).toBe('short')
  })

  it('merges into an edit made while a merged value could not be applied', async () => {
    const { vault, a, b } = await pair()
    a.set(MODELS, { codex: ['base', 'a1'] })
    b.set(MODELS, { codex: ['base', 'b1'] })
    a.set(TITLES, 'from a')
    vault.beforePut = async () => void (await b.sync())
    a.adapter.failApplies = 1
    expect((await a.manager.sync()).status).toBe('error')
    a.set(MODELS, { codex: ['a1', 'a2'] })
    await settle(vault, [a, b])
    expect((b.get(MODELS) as { codex: string[] }).codex.toSorted()).toEqual(['a1', 'a2', 'b1'])
    expect(b.get(TITLES)).toBe('from a')
  })

  describe('text changed on both devices', () => {
    async function conflicted(race: boolean) {
      const { vault, a, b } = await pair()
      a.set(TITLES, 'from a')
      b.set(TITLES, 'from b')
      if (race) vault.beforePut = async () => void (await b.sync())
      else await b.sync()
      const { conflicts } = await a.sync()
      expect(conflicts).toMatchObject([
        { domain: 'settings', itemId: TITLES, localValue: 'from a', remoteValue: 'from b' },
      ])
      await b.sync()
      // Nothing is replaced and nothing more is sent while the user has not chosen.
      const puts = vault.puts
      for (const each of [a, b, a]) await each.sync()
      expect(vault.puts).toBe(puts)
      expect([a.get(TITLES), b.get(TITLES)]).toEqual(['from a', 'from b'])
      expect(await a.manager.listConflicts()).toHaveLength(1)
      expect(await b.manager.listConflicts()).toEqual([])
      return { vault, a, b, id: conflicts[0]!.id }
    }

    it.each([
      ['local', 'from a', false],
      ['remote', 'from b', false],
      ['both', 'from a; from b', false],
      ['local', 'from a', true],
    ] as const)('keeps both until the user chooses %s', async (choice, expected, race) => {
      const { vault, a, b, id } = await conflicted(race)
      await a.manager.resolveConflict(id, choice)
      await settle(vault, [a, b])
      expect(b.get(TITLES)).toBe(expected)
      expect(await a.manager.listConflicts()).toEqual([])
    })

    it('still syncs other settings, and follows later edits of either side', async () => {
      const { vault, a, b, id } = await conflicted(false)
      a.set(THEME, 'dark')
      a.set(TITLES, 'from a, again')
      b.set(TITLES, 'from b, again')
      await b.sync()
      await a.sync()
      await b.sync()
      expect(b.get(THEME)).toBe('dark')
      expect(await a.manager.listConflicts()).toMatchObject([
        { id, localValue: 'from a, again', remoteValue: 'from b, again' },
      ])
      b.set(TITLES, 'from a, again')
      await b.sync()
      await settle(vault, [a, b])
      expect(await a.manager.listConflicts()).toEqual([])
    })

    it('refuses to keep both when they do not fit, and keeps the conflict', async () => {
      const { vault, a, b } = await pair()
      a.set(TITLES, 'a'.repeat(300))
      b.set(TITLES, 'b'.repeat(300))
      await b.sync()
      const { conflicts } = await a.sync()
      await expect(a.manager.resolveConflict(conflicts[0]!.id, 'both')).rejects.toThrow('longer')
      expect(await a.manager.listConflicts()).toHaveLength(1)
      await a.manager.resolveConflict(conflicts[0]!.id, 'remote')
      expect((await a.manager.listBackups()).length).toBeGreaterThan(0)
      await settle(vault, [a, b])
      expect(a.get(TITLES)).toBe('b'.repeat(300))
    })
  })

  it('loses no entry when the vault is reset', async () => {
    const { vault, a, b } = await pair()
    b.set(MODELS, { codex: ['base', 'b1'] })
    await b.sync()
    await a.manager.resetVault()
    await a.sync()
    expect((await b.manager.sync({ acceptGenerationReset: true })).status).toBe('ok')
    await settle(vault, [a, b])
    expect(a.get(MODELS)).toEqual({ codex: ['base', 'b1'] })
  })

  it.each([1, 2, 3, 4, 5, 6])(
    'settles random changes, seed %i',
    async (seed) => {
      const { vault, device, a, b } = await pair(-86_400_000)
      const c = await device('dev_c', startSettings(), 86_400_000)
      await c.sync()
      const devices = [a, b, c]
      const random = seededRandom(seed)
      const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!
      const added = new Set<string>()
      for (let step = 0; step < 40; step++) {
        const each = pick(devices)
        const roll = random()
        if (roll < 0.25) {
          const model = `m${step}`
          added.add(model)
          const models = each.get(MODELS) as Record<string, string[]>
          const agent = pick(['codex', 'pi'])
          each.set(MODELS, { ...models, [agent]: [...(models[agent] ?? []), model] })
        } else if (roll < 0.35) {
          each.set(THEME, pick(['dark', 'light', 'system']))
        } else if (roll < 0.45) {
          each.set('workflow.customModelTiers', { [`codex:${pick(['x', 'y'])}`]: 'fast' })
        } else if (roll < 0.7) {
          const other = pick(devices)
          vault.beforePut = other === each ? null : async () => void (await other.sync())
          await each.sync()
          vault.beforePut = null
        } else await each.sync()
      }
      await settle(vault, devices)
      const models = Object.values(a.get(MODELS) as Record<string, string[]>).flat()
      expect(models.toSorted()).toEqual(['base', ...added].toSorted())
    },
    30_000,
  )
})

describe('settings newer than 0.1.96 (#9593)', () => {
  const IDLE = { release: 'auto', outOfView: 5, inView: 30, limit: null }
  const start = (compact: boolean, indicators: string[]): Settings => ({
    idleSessions: { ...IDLE, compact },
    usage: { indicators },
    appearance: { theme: 'system' },
  })

  const omit = (fields: SettingFields, key: string): SettingFields =>
    Object.fromEntries(Object.entries(fields).filter(([name]) => name !== key))

  async function shared() {
    const { vault, device, cloud } = setup()
    const a = await device('dev_a', start(true, ['context', 'cacheHit']))
    await a.sync()
    return { vault, device, cloud, a }
  }

  it('uploads what 0.1.96 refuses under keys it skips', async () => {
    const { vault, device, cloud, a } = await shared()
    const idle = await cloud('agent-defaults')
    expect(idle.idleSessions?.value).toEqual(IDLE)
    expect(idle['idleSessions.compact']?.value).toBe(true)
    const usage = await cloud('usage')
    expect(usage['usage.indicators']?.value).toEqual(['context'])
    expect(usage['usage.indicators.cacheHit']?.value).toBe(true)

    const b = await device('dev_b', start(false, ['context', 'quota', 'reset']))
    await settle(vault, [a, b])
    expect(b.adapter.settings).toEqual(start(true, ['context', 'cacheHit']))
    b.set('idleSessions.compact', false)
    b.set('usage.indicators', ['context'])
    await b.sync()
    await settle(vault, [a, b])
    expect(a.adapter.settings).toEqual(start(false, ['context']))
  })

  it('keeps them when 0.1.96 writes the settings they belong to', async () => {
    const { cloud, a } = await shared()
    const written = (value: unknown) => ({
      value,
      lamport: 99,
      updatedAt: 1_730_000_000_000,
      deviceId: 'dev_old',
    })
    await cloud('agent-defaults', (fields) => ({
      ...fields,
      idleSessions: written({ ...IDLE, limit: 2 }),
    }))
    await cloud('usage', (fields) => ({
      ...fields,
      'usage.indicators': written(['context', 'reset']),
    }))
    await a.sync()
    expect(a.adapter.settings).toEqual({
      ...start(true, ['context', 'reset', 'cacheHit']),
      idleSessions: { ...IDLE, limit: 2, compact: true },
    })
  })

  it.each([false, true])(
    'takes and rewrites what a development build left in the cloud, met on upload: %s',
    async (onUpload) => {
      const { vault, device, cloud, a } = await shared()
      const leave = async () => {
        await cloud('agent-defaults', (fields) => {
          const { idleSessions, ...rest } = omit(fields, 'idleSessions.compact')
          return { ...rest, idleSessions: { ...idleSessions!, value: { ...IDLE, compact: true } } }
        })
        await cloud('usage', (fields) => {
          const rest = omit(fields, 'usage.indicators.cacheHit')
          const indicators = { ...rest['usage.indicators']!, value: ['context', 'cacheHit'] }
          return { ...rest, 'usage.indicators': indicators }
        })
      }
      if (onUpload) {
        a.set('idleSessions.limit', 3)
        vault.beforePut = leave
        await a.sync()
        await a.sync()
      } else await leave()
      const b = await device('dev_b', start(false, ['context', 'quota', 'reset']))
      await b.sync()
      await settle(vault, [a, b])
      expect(b.adapter.settings).toEqual({
        ...start(true, ['context', 'cacheHit']),
        idleSessions: { ...IDLE, limit: onUpload ? 3 : null, compact: true },
      })
      expect((await cloud('agent-defaults')).idleSessions?.value).not.toHaveProperty('compact')
      expect((await cloud('usage'))['usage.indicators']?.value).toEqual(['context'])
    },
  )
})

/** Mulberry32, so that a failing run can be repeated. */
function seededRandom(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}
