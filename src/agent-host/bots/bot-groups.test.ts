import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { BotGroupsState } from '@shared/bot-groups'
import { BotGroups } from './bot-groups'

let dir: string
let heard: BotGroupsState[]

const open = (bots = ['a', 'b', 'c']): BotGroups =>
  new BotGroups({
    userDataPath: dir,
    log: () => {},
    load: async () => {},
    hasBot: (botId) => bots.includes(botId),
    changed: (state) => heard.push(state),
  })

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-groups-'))
  heard = []
})

afterEach(() => rm(dir, { recursive: true, force: true }))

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
})
