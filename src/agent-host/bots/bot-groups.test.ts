import { chmodSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotGroupsState } from '@shared/bot-groups'
import { BotGroups } from './bot-groups'

let dir: string
let heard: BotGroupsState[]
let logged: () => void

const open = (bots = ['a', 'b', 'c']): BotGroups =>
  new BotGroups({
    userDataPath: dir,
    log: () => logged(),
    load: async () => {},
    hasBot: (botId) => bots.includes(botId),
    changed: (state) => heard.push(state),
  })

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-groups-'))
  heard = []
  logged = () => {}
})

afterEach(async () => {
  await allowWrites().catch(() => {})
  await rm(dir, { recursive: true, force: true })
})

const fileOf = () => path.join(dir, 'state', 'bot-groups.json')
const onDisk = async () => JSON.parse(await readFile(fileOf(), 'utf8')) as unknown
/** A folder that takes no new files makes every write fail. */
const failWrites = () => chmod(path.dirname(fileOf()), 0o555)
const allowWrites = () => chmod(path.dirname(fileOf()), 0o755)

describe('BotGroups', () => {
  it('is on disk before it answers, and there again after a restart', async () => {
    const groups = open()
    const ops = await groups.create(' Ops ', ['a', 'unknown'])
    const review = await groups.create('Review')
    await groups.assign('b', review.id)
    await groups.reorder([review.id, ops.id])
    await groups.rename(ops.id, 'Operations')

    const state = {
      groups: [
        { id: review.id, name: 'Review', order: 0 },
        { id: ops.id, name: 'Operations', order: 1 },
      ],
      members: { a: ops.id, b: review.id },
    }
    const file = path.join(dir, 'state', 'bot-groups.json')
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 1, ...state })
    expect(await open().list()).toEqual(state)
    expect(heard.at(-1)).toEqual(state)
  })

  it('ungroups the members of a dissolved group and keeps a group its last Bot left', async () => {
    const groups = open()
    const ops = await groups.create('Ops', ['a', 'b'])
    const review = await groups.create('Review', ['c'])
    await groups.forget('c')
    await groups.delete(ops.id)
    expect(await groups.list()).toEqual({
      groups: [{ id: review.id, name: 'Review', order: 0 }],
      members: {},
    })
  })

  it('refuses groups and Bots it does not have', async () => {
    const groups = open()
    const ops = await groups.create('Ops')
    await expect(groups.assign('a', 'gone')).rejects.toMatchObject({ code: 'not_found' })
    await expect(groups.assign('unknown', ops.id)).rejects.toMatchObject({ code: 'not_found' })
    await expect(groups.rename(ops.id, '  ')).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(groups.delete('gone')).rejects.toMatchObject({ code: 'not_found' })
    expect((await groups.list()).members).toEqual({})
  })

  it('puts a Bot that moved in into the group of that name, made once', async () => {
    const groups = open()
    const ops = await groups.create('Ops')
    await groups.join('a', 'ops')
    await groups.join('b', 'Research')
    await groups.join('c', 'research')
    const { groups: listed, members } = await groups.list()
    expect(listed.map((group) => group.name)).toEqual(['Ops', 'Research'])
    expect(members).toEqual({ a: ops.id, b: listed[1]!.id, c: listed[1]!.id })
    expect(await groups.nameFor('b')).toBe('Research')
  })

  it('refuses every change to a file of a newer version and leaves it alone', async () => {
    const newer = JSON.stringify({ version: 2, groups: [], members: {} })
    await mkdir(path.dirname(fileOf()), { recursive: true })
    await writeFile(fileOf(), newer)
    const groups = open()
    await expect(groups.create('Ops', ['a'])).rejects.toMatchObject({ code: 'unavailable' })
    await expect(groups.join('a', 'Ops')).rejects.toMatchObject({ code: 'unavailable' })
    expect(await groups.list()).toEqual({ groups: [], members: {} })
    expect(heard).toEqual([])
    expect(await readFile(fileOf(), 'utf8')).toBe(newer)
  })

  it('keeps the groups as they were when a change cannot be written', async () => {
    const groups = open()
    const ops = await groups.create('Ops', ['a'])
    const infra = await groups.create('Infra')
    const before = await groups.list()
    heard = []
    await failWrites()
    await expect(groups.create('Review')).rejects.toMatchObject({ code: 'unavailable' })
    await expect(groups.rename(ops.id, 'Lost')).rejects.toMatchObject({ code: 'unavailable' })
    await expect(groups.assign('b', ops.id)).rejects.toMatchObject({ code: 'unavailable' })
    await expect(groups.reorder([infra.id, ops.id])).rejects.toMatchObject({ code: 'unavailable' })
    await expect(groups.delete(ops.id)).rejects.toMatchObject({ code: 'unavailable' })
    expect(await groups.list()).toEqual(before)
    expect(heard).toEqual([])
    expect(await onDisk()).toEqual({ version: 1, ...before })
  })

  it('never writes a refused change when the file is written again later', async () => {
    const groups = open()
    const ops = await groups.create('Ops', ['a'])
    const before = await groups.list()
    await failWrites()
    await expect(groups.rename(ops.id, 'Lost')).rejects.toMatchObject({ code: 'unavailable' })
    await allowWrites()
    await rm(fileOf())
    // Whatever the file writes by itself next is what a restart would find.
    const written = await vi.waitFor(onDisk, { timeout: 10_000, interval: 50 })
    expect(written).toEqual({ version: 1, ...before })
  }, 15_000)

  it('keeps a change that came right after a refused one, without the refused one', async () => {
    const groups = open()
    const ops = await groups.create('Ops')
    await failWrites()
    // The disk takes writes again as soon as the first one failed.
    logged = () => chmodSync(path.dirname(fileOf()), 0o755)
    const refused = groups.rename(ops.id, 'Lost')
    const second = groups.assign('a', ops.id)
    await expect(refused).rejects.toMatchObject({ code: 'unavailable' })
    await second
    const state = { groups: [{ id: ops.id, name: 'Ops', order: 0 }], members: { a: ops.id } }
    expect(await groups.list()).toEqual(state)
    expect(await onDisk()).toEqual({ version: 1, ...state })
    expect(heard.at(-1)).toEqual(state)
  })

  it('pins and unpins Bots and Bot groups across scopes and cleans up on forget', async () => {
    let clock = 100
    const withClock = () =>
      new BotGroups({
        userDataPath: dir,
        log: () => logged(),
        now: () => ++clock,
        load: async () => {},
        hasBot: (botId) => ['a', 'b'].includes(botId),
        changed: (state) => heard.push(state),
      })
    const groups = withClock()
    const ops = await groups.create('Ops', ['a'])
    await groups.pinBot('a', true)
    await groups.pinBot('a', true, 'global') // same place is a no-op
    expect((await groups.list()).pins).toEqual({ a: { pinnedAt: 101 } })

    // Switching place updates pinnedAt and sets pinScope: 'sidebar'.
    await groups.pinBot('a', true, 'sidebar')
    expect((await groups.list()).pins).toEqual({ a: { pinnedAt: 102, pinScope: 'sidebar' } })

    // Group pinning sets pinnedAt and persists across reload.
    const pinnedGroup = await groups.pinGroup(ops.id, true)
    expect(pinnedGroup.pinnedAt).toBe(103)
    expect(await withClock().list()).toEqual({
      groups: [{ id: ops.id, name: 'Ops', order: 0, pinnedAt: 103 }],
      members: { a: ops.id },
      pins: { a: { pinnedAt: 102, pinScope: 'sidebar' } },
    })

    await groups.pinGroup(ops.id, false)
    expect((await groups.list()).groups[0]!.pinnedAt).toBeUndefined()

    await groups.forget('a')
    expect(await groups.list()).toEqual({
      groups: [{ id: ops.id, name: 'Ops', order: 0 }],
      members: {},
    })
    await expect(groups.pinBot('unknown', true)).rejects.toMatchObject({ code: 'not_found' })
    await expect(groups.pinGroup('gone', true)).rejects.toMatchObject({ code: 'not_found' })
  })

  it('preserves Bot pins and group pinnedAt across create, rename, delete, reorder, assign, and join', async () => {
    let clock = 200
    const withClock = () =>
      new BotGroups({
        userDataPath: dir,
        log: () => logged(),
        now: () => ++clock,
        load: async () => {},
        hasBot: (botId) => ['a', 'b', 'c'].includes(botId),
        changed: (state) => heard.push(state),
      })
    const groups = withClock()

    // Pin one Bot on its computer and one Bot globally, plus one pinned group.
    const pinnedGrp = await groups.create('Core', ['a'])
    await groups.pinGroup(pinnedGrp.id, true)
    await groups.pinBot('a', true, 'global')
    await groups.pinBot('b', true, 'sidebar')
    const expectedPins = {
      a: { pinnedAt: 202 },
      b: { pinnedAt: 203, pinScope: 'sidebar' as const },
    }
    const expectPreserved = async () => {
      const state = await groups.list()
      expect(state.pins).toEqual(expectedPins)
      expect(state.groups.find((g) => g.id === pinnedGrp.id)?.pinnedAt).toBe(201)
      expect(heard.at(-1)?.pins).toEqual(expectedPins)
      expect(heard.at(-1)?.groups.find((g) => g.id === pinnedGrp.id)?.pinnedAt).toBe(201)
    }

    // 1. create (with and without initial members)
    const extra = await groups.create('Extra', ['c'])
    await expectPreserved()

    // 2. rename (both the pinned group and another group)
    await groups.rename(pinnedGrp.id, 'Core Renamed')
    await expectPreserved()
    await groups.rename(extra.id, 'Extra Renamed')
    await expectPreserved()

    // 3. reorder
    await groups.reorder([extra.id, pinnedGrp.id])
    await expectPreserved()

    // 4. assign (move into a group and remove from a group)
    await groups.assign('b', extra.id)
    await expectPreserved()
    await groups.assign('b', null)
    await expectPreserved()

    // 5. join (into an existing group, then creating a brand-new group)
    await groups.join('b', 'extra renamed')
    await expectPreserved()
    await groups.join('c', 'Joined Fresh')
    await expectPreserved()

    // 6. delete (dissolve an unpinned group while keeping pinned group & Bot pins)
    await groups.delete(extra.id)
    await expectPreserved()

    // Reload from disk to verify persistence didn't lose anything.
    const reloaded = await withClock().list()
    expect(reloaded.pins).toEqual(expectedPins)
    expect(reloaded.groups.find((g) => g.id === pinnedGrp.id)?.pinnedAt).toBe(201)
  })
})
