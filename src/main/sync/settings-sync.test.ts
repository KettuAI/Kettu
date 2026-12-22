import { closeBehavior, closeBehaviorPatch, type CloseBehavior } from '@shared/close-behavior'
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
import {
  ConfigSyncManager,
  type LocalSyncAdapter,
  type SyncApplyBatch,
  type SyncRunOptions,
} from './manager'
import { compareLwwClock } from './merge'
import { applyPortableSettings, type ExportedSyncItems } from './provider'
import type { SettingFields } from './settings-merge'

const TITLES = 'general.sessionTitleConstraints'
const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

type Stored = Omit<Extract<SyncRemoteGetResult, { deleted: false }>, 'deleted'> & {
  deleted: boolean
}

/** A vault that lets a test act just before an upload arrives or an item is read. */
class FakeVault implements SyncStorageBackend {
  readonly id = 'fake'
  readonly store = new Map<string, Stored>()
  generation = 1
  revision = 0
  puts = 0
  beforePut: (() => Promise<void>) | null = null
  beforeGet: (() => void) | null = null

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
    const act = this.beforeGet
    this.beforeGet = null
    act?.()
    return (this.store.get(itemId) as SyncRemoteGetResult | undefined) ?? null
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

  async delete(
    params: Parameters<SyncStorageBackend['delete']>[0],
  ): ReturnType<SyncStorageBackend['delete']> {
    const existing = this.store.get(params.itemId)
    if (!existing) return { ok: false, reason: 'not_found' }
    if (params.ifMatch && existing.etag !== params.ifMatch) {
      return { ok: false, reason: 'etag_mismatch', currentEtag: existing.etag }
    }
    this.revision += 1
    const { domain, itemId } = params
    const updatedAt = 1_720_000_000_000 + this.revision
    const gone = { etag: `"${this.revision}"`, revision: this.revision, updatedAt }
    this.store.set(itemId, { ...existing, ...gone, domain, itemId, deleted: true })
    return { ok: true, ...gone, vaultGeneration: this.generation }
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
  readonly commands = new Map<string, string>()

  constructor(public settings: Record<string, unknown>) {}

  async readLocalInput() {
    return {
      settings: structuredClone(this.settings),
      commandsRoles: [...this.commands].map(([id, content]) => ({
        id,
        kind: 'command' as const,
        name: id,
        content,
      })),
    }
  }

  async applyRemoteChanges(batch: SyncApplyBatch) {
    if (this.failApplies > 0) {
      this.failApplies -= 1
      throw new Error('disk full')
    }
    this.settings = applyPortableSettings(this.settings, batch.settings)
    for (const { value } of batch.upserts) {
      const { id, content } = value as { id: string; content: string }
      this.commands.set(id, content)
    }
    for (const { itemId } of batch.deletes) this.commands.delete(itemId.replace('command:', ''))
  }

  async restoreBackupState(state: ExportedSyncItems) {
    this.settings = applyPortableSettings(this.settings, state.settings)
    for (const { id, content } of Object.values(state['commands-roles'])) {
      this.commands.set(id, content)
    }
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
      enabledDomains: ['settings', 'commands-roles'],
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
      sync: async (options?: SyncRunOptions) => {
        const result = await manager.sync(options)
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
  const { vault, device, cloud } = setup()
  const a = await device('dev_a', startSettings())
  await a.sync()
  const b = await device('dev_b', startSettings(), offsetB)
  await b.sync()
  await a.sync()
  return { vault, device, cloud, a, b }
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

const TIERS = 'workflow.customModelTiers'

describe('entries changed on both devices (#8680)', () => {
  async function conflicted(race = false) {
    const { vault, a, b } = await pair()
    a.set(TIERS, { 'codex:x': 'fast', 'codex:y': 'fast' })
    await settle(vault, [a, b])
    a.set(TIERS, { 'codex:x': 'strong', 'codex:y': 'fast', 'codex:a': 'fast' })
    b.set(TIERS, { 'codex:x': 'balanced', 'codex:y': 'fast', 'codex:b': 'fast' })
    if (race) vault.beforePut = async () => void (await b.sync())
    else await b.sync()
    const { conflicts } = await a.sync()
    expect(conflicts).toMatchObject([
      { itemId: TIERS, entry: ['codex:x'], localValue: 'strong', remoteValue: 'balanced' },
    ])
    return { vault, a, b, id: conflicts[0]!.id }
  }

  it.each([false, true])('keeps both and still merges the other entries: %s', async (race) => {
    const { vault, a, b } = await conflicted(race)
    await b.sync()
    const rest = { 'codex:y': 'fast', 'codex:a': 'fast', 'codex:b': 'fast' }
    expect(a.get(TIERS)).toEqual({ 'codex:x': 'strong', ...rest })
    expect(b.get(TIERS)).toEqual({ 'codex:x': 'balanced', ...rest })
    const puts = vault.puts
    for (const each of [a, b, a, b]) expect((await each.sync()).conflicts).toEqual([])
    expect(vault.puts).toBe(puts)

    a.set(TIERS, { 'codex:x': 'fast', ...rest })
    await a.sync()
    expect(vault.puts).toBe(puts)
    expect(await a.manager.listConflicts()).toMatchObject([{ localValue: 'fast' }])
    a.set(TIERS, { 'codex:x': 'fast', ...rest, 'codex:late': 'fast' })
    await a.sync()
    await b.sync()
    expect(b.get(TIERS)).toEqual({ 'codex:x': 'balanced', ...rest, 'codex:late': 'fast' })
    expect(await a.manager.listConflicts()).toHaveLength(1)
    expect(await b.manager.listConflicts()).toEqual([])
  })

  it.each([
    ['local', 'strong'],
    ['remote', 'balanced'],
  ] as const)('settles on the side the user chooses: %s', async (choice, expected) => {
    const { vault, a, b, id } = await conflicted()
    await expect(a.manager.resolveConflict(id, 'both')).rejects.toThrow('one of them')
    await a.manager.resolveConflict(id, choice)
    await settle(vault, [a, b])
    expect(b.get(TIERS)).toEqual({
      'codex:x': expected,
      'codex:y': 'fast',
      'codex:a': 'fast',
      'codex:b': 'fast',
    })
    expect(await a.manager.listConflicts()).toEqual([])
  })

  it('is settled once both sides agree or one removes the entry', async () => {
    const { vault, a, b } = await conflicted()
    b.set(TIERS, { 'codex:y': 'fast' })
    await b.sync()
    await settle(vault, [a, b])
    expect(b.get(TIERS)).toMatchObject({ 'codex:x': 'strong' })
    expect(await a.manager.listConflicts()).toEqual([])
  })

  it('lets the later one win where every entry is a single choice', async () => {
    const { vault, a, b } = await pair()
    const SOUNDS = 'notifications.sounds'
    a.set(SOUNDS, { finished: 'chime' })
    b.set(SOUNDS, { finished: 'bell' })
    await a.sync()
    await b.sync()
    await settle(vault, [a, b])
    expect(a.get(SOUNDS)).toEqual({ finished: 'bell' })
    expect(await b.manager.listConflicts()).toEqual([])
  })
})

describe('edits made while a sync runs (#8680)', () => {
  it('keeps a setting changed after the pull began', async () => {
    const { vault, a, b } = await pair()
    a.set(THEME, 'dark')
    a.set(MODELS, { codex: ['base', 'from-a'] })
    a.set(TITLES, 'from a')
    await a.sync()
    let gets = 0
    const edit = () => {
      // The last of the groups is read last, when the local settings were read long ago.
      if (++gets < 3) vault.beforeGet = edit
      else {
        b.set(THEME, 'light')
        b.set(MODELS, { codex: ['base', 'from-b'] })
        b.set(TITLES, 'from b')
      }
    }
    vault.beforeGet = edit
    await b.sync()
    expect(b.get(THEME)).toBe('light')
    expect(b.get(TITLES)).toBe('from b')
    await b.sync()
    expect(await b.manager.listConflicts()).toMatchObject([
      { itemId: TITLES, localValue: 'from b', remoteValue: 'from a' },
    ])
    await b.manager.resolveConflict((await b.manager.listConflicts())[0]!.id, 'local')
    await settle(vault, [a, b])
    expect(a.get(THEME)).toBe('light')
    expect((a.get(MODELS) as { codex: string[] }).codex.toSorted()).toEqual([
      'base',
      'from-a',
      'from-b',
    ])
  })

  it('keeps an item changed after the pull began, and one the cloud deleted', async () => {
    const { vault, a, b } = await pair()
    a.adapter.commands.set('one', 'v1')
    a.adapter.commands.set('two', 'v1')
    await settle(vault, [a, b])
    a.adapter.commands.set('one', 'from a')
    a.adapter.commands.delete('two')
    await a.sync()
    vault.beforeGet = () => {
      b.adapter.commands.set('one', 'from b')
      b.adapter.commands.set('two', 'from b')
    }
    await b.sync()
    expect([...b.adapter.commands.values()]).toEqual(['from b', 'from b'])
    await b.sync()
    expect([...b.adapter.commands.values()]).toEqual(['from b', 'from b'])
    expect(await b.manager.listConflicts()).toMatchObject([
      { itemId: 'command:one', localValue: { content: 'from b' } },
      { itemId: 'command:two', localValue: { content: 'from b' }, remoteValue: null },
    ])
  })

  it.each([
    ['changed', 'v3', { content: 'v3' }],
    ['deleted', null, null],
  ])('keeps an item changed while its upload found it %s', async (_, theirs, remoteValue) => {
    const { vault, a, b } = await pair()
    const { commands } = a.adapter
    commands.set('one', 'v1')
    await settle(vault, [a, b])
    // Changed and changed back, so it is sent again without a change to defend.
    commands.set('one', 'v2')
    vault.beforePut = () => Promise.reject(new Error('offline'))
    expect((await a.manager.sync()).status).toBe('error')
    commands.set('one', 'v1')
    vault.beforePut = async () => {
      if (theirs) b.adapter.commands.set('one', theirs)
      else b.adapter.commands.delete('one')
      await b.sync()
      vault.beforeGet = () => void commands.set('one', 'v4')
    }
    await a.sync()
    expect(commands.get('one')).toBe('v4')
    await a.sync()
    expect(commands.get('one')).toBe('v4')
    expect(await a.manager.listConflicts()).toMatchObject([
      { itemId: 'command:one', localValue: { content: 'v4' }, remoteValue },
    ])
  })
})

describe('snapshots (#8680)', () => {
  it('takes one only when an item is replaced or deleted', async () => {
    const { a, b } = await pair()
    a.adapter.commands.set('one', 'v1')
    a.adapter.commands.set('two', 'v1')
    await a.sync()
    const before = (await b.manager.listBackups()).length
    expect((await b.sync()).backupCreated).toBeNull()
    expect(b.adapter.commands.size).toBe(2)
    a.adapter.commands.set('one', 'v2')
    await a.sync()
    const { backupCreated } = await b.sync()
    a.adapter.commands.delete('two')
    await a.sync()
    expect((await b.sync()).backupCreated).not.toBeNull()
    expect(await b.manager.listBackups()).toHaveLength(before + 2)
    await b.manager.rollback(backupCreated!.id)
    expect(Object.fromEntries(b.adapter.commands)).toEqual({ one: 'v1', two: 'v1' })
  })

  it('counts those of automatic syncs apart from the others', async () => {
    const { a, b } = await pair()
    a.set(THEME, 'dark')
    await a.sync()
    const manual = (await b.sync()).backupCreated!
    expect(manual.automatic).toBeUndefined()
    for (let round = 0; round < 12; round++) {
      a.set(THEME, round % 2 === 0 ? 'light' : 'dark')
      await a.sync()
      expect((await b.sync({ automatic: true })).backupCreated).toMatchObject({ automatic: true })
    }
    const backups = await b.manager.listBackups()
    expect(backups.filter((snapshot) => snapshot.automatic)).toHaveLength(10)
    expect(backups.map(({ id }) => id)).toContain(manual.id)
  }, 30_000)

  it('does not take the same one again while a change cannot be applied', async () => {
    const { a, b } = await pair()
    a.set(THEME, 'dark')
    await a.sync()
    const before = (await b.manager.listBackups()).length
    b.adapter.failApplies = 5
    for (let round = 0; round < 5; round++) {
      expect((await b.manager.sync({ automatic: true })).status).toBe('error')
    }
    expect(await b.manager.listBackups()).toHaveLength(before + 1)
  })
})

describe('taking turns with a device on 0.1.96 (#8680)', () => {
  it('loses nothing whichever changes and syncs first', async () => {
    const { vault, cloud, a, b } = await pair()
    // The rules of 0.1.96: the later record by its clocks replaces the other whole.
    let old = await cloud('workflow')
    let lamport = 0
    let time = 1_720_000_000_000
    const oldSync = () =>
      cloud('workflow', (remote) => {
        for (const [key, theirs] of Object.entries(remote)) {
          if (!old[key] || compareLwwClock(theirs, old[key]) > 0) old[key] = theirs
          lamport = Math.max(lamport, theirs.lamport)
        }
        return (old = structuredClone(old))
      })
    const oldEdit = (key: string, value: unknown) => {
      time += 60_000
      old[key] = { value, lamport: ++lamport, updatedAt: time, deviceId: 'dev_old' }
    }
    const models = (value: unknown) => (value as { codex: string[] }).codex
    const added = ['base']
    for (let turn = 0; turn < 6; turn++) {
      const mine = `a${turn}`
      const theirs = `old${turn}`
      added.push(mine, theirs)
      a.set(MODELS, { codex: [...models(a.get(MODELS)), mine] })
      a.set(TIERS, { ...(a.get(TIERS) as object), [`codex:${mine}`]: 'fast' })
      await a.sync()
      // Every other turn it changes the settings without having seen the last upload.
      if (turn % 2 === 0) await oldSync()
      oldEdit(MODELS, { codex: [...models(old[MODELS]!.value), theirs] })
      oldEdit(TIERS, { ...(old[TIERS]!.value as object), [`codex:${theirs}`]: 'strong' })
      await oldSync()
      await a.sync()
      await b.sync()
    }
    await oldSync()
    await settle(vault, [a, b])
    expect(models(a.get(MODELS)).toSorted()).toEqual(added.toSorted())
    expect(Object.keys(a.get(TIERS) as object)).toHaveLength(12)
    expect(models(old[MODELS]!.value).toSorted()).toEqual(added.toSorted())
    expect(await a.manager.listConflicts()).toEqual([])
  })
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

describe('what closing the window does, with a device on 0.1.96 (#8675)', () => {
  const startWith = (choice: CloseBehavior): Settings => ({
    general: { ...closeBehaviorPatch(choice).general, trayIcon: true },
    remote: { enabled: false },
  })
  const choiceOf = (settings: Record<string, unknown>) => closeBehavior(settings as never)

  it('reaches it as running in the background, beside a key it skips', async () => {
    const { vault, device, cloud } = setup()
    const a = await device('dev_a', startWith('quit'))
    const b = await device('dev_b', startWith('quit'))
    for (const [choice, background] of [
      ['minimize', true],
      ['quit', false],
      ['hide', true],
    ] as const) {
      const { general } = closeBehaviorPatch(choice)
      for (const [name, value] of Object.entries(general!)) a.set(`general.${name}`, value)
      await a.sync()
      await settle(vault, [a, b])
      expect(choiceOf(b.adapter.settings)).toBe(choice)
      const fields = await cloud('general')
      expect(fields['general.background']?.value).toBe(background)
      expect(fields['general.minimizeOnClose']?.value).toBe(choice === 'minimize')
    }
  })

  it('takes what 0.1.96 writes, which knows only running in the background', async () => {
    const { vault, device, cloud } = setup()
    const a = await device('dev_a', startWith('minimize'))
    await a.sync()
    let lamport = 90
    const oldWrites = (background: boolean) =>
      cloud('general', (fields) => ({
        ...fields,
        'general.background': {
          value: background,
          lamport: ++lamport,
          updatedAt: 1_730_000_000_000 + lamport,
          deviceId: 'dev_old',
        },
      }))
    await oldWrites(false)
    await settle(vault, [a])
    expect(choiceOf(a.adapter.settings)).toBe('quit')
    await oldWrites(true)
    await settle(vault, [a])
    expect(choiceOf(a.adapter.settings)).toBe('minimize')

    // Settings that never held the new key, as a vault only 0.1.96 wrote, hide the window.
    const c = setup()
    const old = await c.device('dev_old', { general: { background: true, trayIcon: true } })
    await old.sync()
    const d = await c.device('dev_d', startWith('quit'))
    await d.sync()
    expect(choiceOf(d.adapter.settings)).toBe('hide')
  })
})

describe('the days 0.1.96 deletes archived Bot work after (#9615)', () => {
  const BOTS = { maxConcurrent: null, allowAgentHandoff: true }
  const defaults = (): Settings => ({ bots: { ...BOTS } })

  it.each([90, null])('leaves %s days as another device has them', async (days) => {
    const { vault, device, cloud } = setup()
    const a = await device('dev_a', { bots: { ...BOTS, archivedWorkRetentionDays: days } })
    await a.sync()
    const b = await device('dev_b', defaults())
    await b.sync()
    b.set('bots.maxConcurrent', 4)
    await settle(vault, [b, a])
    const expected = { ...BOTS, maxConcurrent: 4, archivedWorkRetentionDays: days }
    expect((await cloud('agent-defaults')).bots?.value).toEqual(expected)
    expect(a.adapter.settings).toEqual({ bots: expected })
    expect(b.adapter.settings).toEqual({ bots: expected })
    const { puts } = vault
    await settle(vault, [a, b])
    expect(vault.puts).toBe(puts)
  })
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
