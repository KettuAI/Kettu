import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { compareLwwClock } from './merge'
import { extractPortableSettings, PORTABLE_SETTINGS_KEYS } from './provider'
import {
  extendHistory,
  mergeSettings,
  mergeSettingValue,
  mergesSetting,
  sameValue,
  type SettingFields,
  type SettingRecord,
} from './settings-merge'

const MODELS = 'workflow.customModels'
const TEXT = 'general.sessionTitleConstraints'

/** How 0.1.96 and earlier merge: the later record replaces the other whole. */
function mergeAsBefore(local: SettingFields, remote: SettingFields): SettingFields {
  const merged = { ...local }
  for (const [key, theirs] of Object.entries(remote)) {
    const mine = local[key]
    if (!mine || compareLwwClock(theirs, mine) > 0) merged[key] = theirs
  }
  return structuredClone(merged)
}

/** A device that holds one group of settings, on this version or on 0.1.96. */
class Device {
  fields: SettingFields = {}
  base: SettingFields | undefined
  history: Record<string, SettingRecord[]> = {}
  lamport = 0

  constructor(
    readonly id: string,
    readonly old: boolean,
    private readonly clockOffset = 0,
  ) {}

  now(time: number) {
    return time + this.clockOffset
  }

  models(): string[] {
    return ((this.fields[MODELS]?.value ?? {}) as { codex?: string[] }).codex ?? []
  }

  edit(key: string, value: unknown, time: number) {
    if (sameValue(this.fields[key]?.value, value)) return
    this.fields[key] = {
      value,
      lamport: ++this.lamport,
      updatedAt: this.now(time),
      deviceId: this.id,
      ...(!this.old && mergesSetting(key) ? { merges: true as const } : {}),
    }
  }

  /** Merges the cloud's fields and returns what to upload, or null when nothing differs. */
  sync(cloud: SettingFields, time: number): SettingFields | null {
    if (this.old) {
      this.fields = mergeAsBefore(this.fields, cloud)
      for (const record of Object.values(this.fields)) {
        this.lamport = Math.max(this.lamport, record.lamport)
      }
    } else {
      const result = mergeSettings({
        local: this.fields,
        remote: cloud,
        base: this.base,
        history: this.history,
        lamport: this.lamport,
        now: this.now(time),
        deviceId: this.id,
      })
      expect(result.conflicts).toEqual([])
      this.fields = result.merged
      this.lamport = result.lamport
      this.history = extendHistory(this.history, this.base, cloud)
      this.history = extendHistory(this.history, cloud, this.fields)
      this.base = structuredClone(this.fields)
    }
    return sameValue(this.fields, cloud) ? null : structuredClone(this.fields)
  }
}

/** Devices of both versions that share one cloud. */
function world(devices: Device[]) {
  let cloud: SettingFields = {}
  let time = 1_000
  const sync = (device: Device) => {
    const upload = device.sync(structuredClone(cloud), (time += 10))
    if (upload) cloud = upload
    return upload !== null
  }
  return {
    sync,
    edit: (device: Device, value: unknown, key = MODELS) => device.edit(key, value, (time += 10)),
    settle: () => {
      for (let round = 0; round < 3; round++) devices.forEach(sync)
      expect(devices.map(sync)).toEqual(devices.map(() => false))
      for (const device of devices) {
        for (const [key, { value }] of Object.entries(cloud)) {
          expect(device.fields[key]?.value).toEqual(value)
        }
      }
    },
  }
}

describe('merging synced settings (#8680)', () => {
  it('knows every synced setting that holds more than one value', () => {
    const defaults = extractPortableSettings(DEFAULT_SETTINGS)
    const whole = PORTABLE_SETTINGS_KEYS.filter(
      (key) => typeof defaults[key] === 'object' && defaults[key] !== null && !mergesSetting(key),
    )
    // One choice each: a pinned agent goes with its model, and an order is one arrangement.
    expect(whole).toEqual([
      'general.lightModel',
      'general.thinkingTranslationModel',
      'appearance.modelLine',
      'appearance.sidebarOrder',
      'workflow.defaultStepAgent',
    ])
  })

  it.each([
    [
      'usage.indicators',
      ['context', 'quota', 'reset'],
      ['context', 'reset'],
      ['context', 'quota', 'reset', 'cacheHit'],
      ['context', 'reset', 'cacheHit'],
    ],
    ['appearance.sidebarHidden', ['usage'], [], ['usage', 'routines'], ['routines']],
    [
      'thread.alwaysOpenIn',
      { 'a.com': 'browser' },
      {},
      { 'a.com': 'session' },
      { 'a.com': 'session' },
    ],
    [
      'idleSessions',
      { inView: 30, limit: null },
      { inView: 60, limit: null },
      { inView: 30, limit: 5 },
      { inView: 60, limit: 5 },
    ],
    [
      'memory.providers',
      { defaultBackend: 'builtin' },
      { defaultBackend: 'x' },
      { defaultBackend: 'builtin', layerOverrides: { bot: 'y' } },
      { defaultBackend: 'x', layerOverrides: { bot: 'y' } },
    ],
    [
      'notifications.pluginKinds',
      { a: { sound: 'pop' } },
      { a: { sound: 'pop' }, b: { when: 'background' } },
      { a: { sound: 'none' } },
      { a: { sound: 'none' }, b: { when: 'background' } },
    ],
    [
      'appearance.trayWidgets',
      [
        { kind: 'usage', size: '4x2' },
        { kind: 'sound', size: '1x1' },
      ],
      [
        { kind: 'usage', size: '2x2' },
        { kind: 'sound', size: '1x1' },
      ],
      [
        { kind: 'usage', size: '4x2' },
        { kind: 'limits', size: '4x2' },
      ],
      [
        { kind: 'usage', size: '2x2' },
        { kind: 'limits', size: '4x2' },
      ],
    ],
  ])('merges %s entry by entry', (key, base, local, remote, expected) => {
    const result = { value: expected, conflicts: [] }
    expect(mergeSettingValue(key, base, local, remote, false)).toEqual(result)
    expect(mergeSettingValue(key, base, remote, local, false)).toEqual(result)
  })

  it.each([
    ['workflow.customModelTiers', { m: 'fast' }, { m: 'strong' }, { m: 'balanced' }, ['m']],
    ['startModes', {}, { codex: 'auto' }, { codex: 'read-only' }, ['codex']],
    [
      'atLimit',
      {},
      { codex: { mode: 'stop', to: [] } },
      { codex: { mode: 'wait', to: [] } },
      ['codex', 'mode'],
    ],
    ['thread.alwaysOpenIn', {}, { 'a.com': 'browser' }, { 'a.com': 'session' }, ['a.com']],
    [
      'appearance.trayWidgets',
      [{ kind: 'usage', size: '4x2' }],
      [{ kind: 'usage', size: '2x2' }],
      [{ kind: 'usage', size: '1x1' }],
      ['usage', 'size'],
    ],
  ])('leaves an entry of %s both sides changed to the user', (key, base, local, remote, entry) => {
    for (const later of [true, false]) {
      const result = mergeSettingValue(key, base, local, remote, later)
      expect(result).toEqual({ value: local, conflicts: [entry] })
      // It stays that way while the cloud has the other value.
      expect(mergeSettingValue(key, remote, local, remote, later).conflicts).toEqual([])
      expect(mergeSettingValue(key, remote, local, remote, later, [entry])).toEqual(result)
    }
  })

  it('stays within what the settings store takes', () => {
    const list = (name: string) => ({ codex: Array.from({ length: 80 }, (_, i) => `${name}${i}`) })
    const { value } = mergeSettingValue(MODELS, {}, list('a'), list('b'), true)
    const merged = value as { codex: string[] }
    expect(merged.codex).toHaveLength(100)
    expect(merged.codex.slice(0, 80)).toEqual(list('a').codex)
  })

  it.each([0, 5_000, -5_000])('merges with a device on 0.1.96, clock %i ms off', (offset) => {
    const fresh = new Device('dev_a', false)
    const old = new Device('dev_b', true, offset)
    const { edit, sync, settle } = world([fresh, old])
    edit(fresh, { codex: ['base', 'gone'] })
    settle()
    // The old device replaces a value it has not seen: what this one added comes back.
    edit(fresh, { codex: ['base', 'gone', 'new'] })
    edit(old, { codex: ['base', 'gone', 'x'] })
    edit(old, { codex: ['base', 'x', 'y'] })
    sync(fresh)
    sync(old)
    settle()
    expect(old.models().toSorted()).toEqual(['base', 'new', 'x', 'y'])
    // What it removes after seeing it stays removed.
    edit(old, { codex: ['base', 'x'] })
    settle()
    expect(fresh.models().toSorted()).toEqual(['base', 'x'])
  })

  it('keeps both texts when a device on 0.1.96 wrote over one it had not seen', () => {
    const at = (value: string, lamport: number, deviceId: string): SettingRecord => ({
      value,
      lamport,
      updatedAt: lamport,
      deviceId,
    })
    const mine = { [TEXT]: { ...at('mine', 3, 'dev_a'), merges: true as const } }
    const merge = (remote: SettingRecord) =>
      mergeSettings({
        local: mine,
        remote: { [TEXT]: remote },
        base: mine,
        history: { [TEXT]: [at('before', 1, 'dev_b')] },
        lamport: 3,
        now: 10,
        deviceId: 'dev_a',
      })
    expect(merge(at('theirs', 3, 'dev_b')).conflicts).toEqual([{ key: TEXT, entry: [] }])
    expect(merge(at('theirs', 4, 'dev_b'))).toMatchObject({
      conflicts: [],
      merged: { [TEXT]: { value: 'theirs' } },
    })
  })

  it.each(Array.from({ length: 40 }, (_, seed) => seed + 1))(
    'settles random changes beside a device on 0.1.96, seed %i',
    (seed) => {
      let state = seed
      const random = () => (state = (state * 48_271) % 2_147_483_647) / 2_147_483_647
      const devices = [
        new Device('dev_b', false),
        new Device('dev_a', true, 9_000),
        new Device('dev_c', false, -9_000),
        new Device('dev_d', true),
      ]
      const { edit, sync, settle } = world(devices)
      for (let step = 0; step < 60; step++) {
        const device = devices[Math.floor(random() * devices.length)]!
        const roll = random()
        if (roll < 0.3) edit(device, { codex: [...device.models(), `m${step}`] })
        else if (roll < 0.4) edit(device, { codex: device.models().slice(1) })
        else if (roll < 0.5) edit(device, roll < 0.45 ? 'dark' : 'light', 'appearance.theme')
        else sync(device)
      }
      settle()
    },
  )
})
