import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginBackgroundDecl } from '@shared/plugin-background'
import { BackgroundPlugins, type BackgroundPlugin } from './background-plugins'

const MINUTE = 60_000
const ID = 'p00000000000a'

beforeEach(() => void vi.useFakeTimers({ now: Date.UTC(2026, 11, 1, 9) }))
afterEach(() => void vi.useRealTimers())

const every15: PluginBackgroundDecl = {
  start: false,
  schedules: [{ name: 'default', every: 15 * MINUTE }],
}

/** A computer with one plugin; `restart` is Kettu started again with what was kept. */
function computer(declared: PluginBackgroundDecl | null) {
  const plugin = { id: ID, on: true, declared }
  const disk = new Map<string, unknown>()
  const wakes: { name: string; due: number; missed: number }[] = []
  let state: 'active' | 'disabled' | 'idle' = 'idle'
  let loads = 0
  let broken = false
  let slow: Promise<void> | null = null
  const start = (): BackgroundPlugins =>
    new BackgroundPlugins({
      plugins: () => [plugin as BackgroundPlugin],
      read: (id) => Promise.resolve(disk.get(id) ?? null),
      write: (id, kept) => {
        disk.set(id, JSON.parse(JSON.stringify(kept)))
        return Promise.resolve()
      },
      forget: () => {},
      state: () => state,
      wake: (_id, wake) => {
        if (broken) return Promise.reject(new Error('It throws'))
        if (slow) return slow
        if (state === 'idle') loads++
        state = 'active'
        if (wake) wakes.push(wake)
        return Promise.resolve()
      },
      changed: () => {},
      log: () => {},
    })
  return {
    plugin,
    disk,
    wakes,
    start,
    /** Loading takes until the promise settles. */
    waits: (until: Promise<void> | null) => void (slow = until),
    loads: () => loads,
    breaks: (now: boolean) => void (broken = now),
    stop: (next: 'idle' | 'disabled') => void (state = next),
  }
}

const pass = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)

describe('waking a plugin on its schedules', () => {
  it('wakes it at the interval of the manifest, never before the host is up', async () => {
    const { start, wakes } = computer(every15)
    const plugins = start()
    await pass(60 * MINUTE)
    expect(wakes).toEqual([])
    const begun = Date.now()
    await plugins.begin()
    await pass(14 * MINUTE)
    expect(wakes).toEqual([])
    await pass(17 * MINUTE)
    expect(wakes).toEqual([
      { name: 'default', due: begun + 15 * MINUTE, missed: 0 },
      { name: 'default', due: begun + 30 * MINUTE, missed: 0 },
    ])
    expect(plugins.info(ID)?.lastWokeAt).toBe(begun + 30 * MINUTE)
    plugins.dispose()
  })

  it('makes one wake of those that a sleep missed, and goes on from there', async () => {
    const { start, wakes } = computer(every15)
    const plugins = start()
    await plugins.begin()
    const begun = Date.now()
    await pass(MINUTE)
    vi.setSystemTime(begun + 100 * MINUTE)
    await pass(31_000)
    expect(wakes).toEqual([{ name: 'default', due: begun + 15 * MINUTE, missed: 5 }])
    await pass(14 * MINUTE)
    expect(wakes).toHaveLength(1)
    await pass(2 * MINUTE)
    expect(wakes).toHaveLength(2)
    expect(wakes[1]!.missed).toBe(0)
    plugins.dispose()
  })

  it('keeps what the script scheduled and cancelled across a restart', async () => {
    const { start, wakes } = computer(every15)
    const before = start()
    await before.begin()
    const at = Date.now() + 90 * MINUTE
    await before.schedule(ID, 'once', { at })
    await before.schedule(ID, 'hourly', { every: 60 * MINUTE })
    expect(await before.cancel(ID, 'default')).toBe(true)
    expect(await before.cancel(ID, 'default')).toBe(false)
    before.dispose()

    vi.setSystemTime(Date.now() + 30 * MINUTE)
    const after = start()
    await after.begin()
    expect((await after.list(ID)).schedules.map(({ name }) => name)).toEqual(['hourly', 'once'])
    await pass(70 * MINUTE)
    expect(wakes.map(({ name, due }) => [name, due])).toEqual([
      ['hourly', at - 30 * MINUTE],
      ['once', at],
    ])
    await pass(24 * 60 * MINUTE)
    expect(wakes.filter(({ name }) => name === 'once')).toHaveLength(1)
    after.dispose()
  })

  it('leaves a plugin that is off alone, and follows a manifest that changed', async () => {
    const { plugin, start, wakes } = computer(every15)
    const plugins = start()
    await plugins.begin()
    plugin.on = false
    await plugins.settle()
    await pass(60 * MINUTE)
    expect(wakes).toEqual([])
    plugin.on = true
    plugin.declared = { start: false, schedules: [{ name: 'daily', every: 1440 * MINUTE }] }
    await plugins.settle()
    expect((await plugins.list(ID)).schedules.map(({ name }) => name)).toEqual(['daily'])
    plugins.dispose()
  })

  it.each(['before it was let go of', 'after it was looked at'])(
    'does not wake one turned off, %s, and goes on once it is on again',
    async (when) => {
      const { plugin, disk, start, wakes } = computer(every15)
      const plugins = start()
      await plugins.begin()
      const begun = Date.now()
      const kept = disk.get(ID)
      plugin.on = false
      if (when === 'after it was looked at') {
        await plugins.settle()
        expect((await plugins.list(ID)).schedules).toEqual([
          { name: 'default', every: 15 * MINUTE, nextAt: begun + 15 * MINUTE },
        ])
        // Looking at it does not take it in.
        expect(plugins.info(ID)?.schedules).toEqual([])
      }
      await pass(50 * MINUTE)
      await expect(plugins.schedule(ID, 'late', { every: MINUTE })).rejects.toThrow(/stopped/)
      await expect(plugins.cancel(ID, 'default')).rejects.toThrow(/stopped/)
      expect(wakes).toEqual([])
      expect(disk.get(ID)).toBe(kept)
      plugin.on = true
      await plugins.settle()
      await pass(0)
      expect(wakes).toEqual([{ name: 'default', due: begun + 15 * MINUTE, missed: 2 }])
      await pass(15 * MINUTE)
      expect(wakes).toHaveLength(2)
      // Advance into the final look window right before the next due wake, then dispose:
      // disposing must cancel the pending wake timer so nothing wakes at the due time.
      await pass(15 * MINUTE - 1_000)
      plugins.dispose()
      await pass(60 * MINUTE)
      expect(wakes).toHaveLength(2)
    },
  )
})

describe('a plugin that runs with Kettu', () => {
  it('is loaded once the host is up and again after its process went', async () => {
    const { start, stop, loads } = computer({ start: true, schedules: [] })
    const plugins = start()
    await pass(MINUTE)
    expect(loads()).toBe(0)
    await plugins.begin()
    await pass(0)
    expect(loads()).toBe(1)
    stop('idle')
    plugins.stopped(ID)
    plugins.stopped(ID)
    await pass(5_000)
    expect(loads()).toBe(2)
    // One stopped for crashing too often stays down until the user turns it on again.
    stop('disabled')
    plugins.stopped(ID)
    await pass(60 * MINUTE)
    expect(loads()).toBe(2)
    plugins.dispose()
  })

  it('writes nothing for one turned off while it was being loaded', async () => {
    const { plugin, disk, start, waits } = computer({ ...every15, start: true })
    const plugins = start()
    let loaded = (): void => {}
    waits(new Promise((resolve) => (loaded = resolve)))
    await plugins.begin()
    await pass(0)
    const kept = disk.get(ID)
    plugin.on = false
    await plugins.settle()
    loaded()
    await pass(MINUTE)
    expect(disk.get(ID)).toBe(kept)
    expect(plugins.info(ID)?.schedules).toEqual([])
    plugins.dispose()
  })

  it('waits longer each time it does not load', async () => {
    const { start, breaks, loads } = computer({ start: true, schedules: [] })
    const plugins = start()
    breaks(true)
    await plugins.begin()
    await pass(30_000)
    breaks(false)
    await pass(5 * MINUTE)
    expect(loads()).toBe(1)
    plugins.dispose()
  })
})
