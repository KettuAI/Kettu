import { describe, expect, it } from 'vitest'
import {
  botGroupKey,
  botGroupPartOn,
  botGroupRowIds,
  botGroupRows,
  changeBotGroupParts,
  parseBotGroups,
  type BotGroupsState,
} from './bot-groups'

const groups = (...names: string[]): BotGroupsState => ({
  groups: names.map((name, order) => ({ id: `id-${name}`, name, order })),
  members: {},
})

describe('parseBotGroups', () => {
  it('leaves out members whose group is gone and entries that do not read', () => {
    expect(
      parseBotGroups({
        groups: [{ id: 'g1', name: ' Ops ', order: 3 }, { id: 'g 2', name: 'Bad' }, null],
        members: { a: 'g1', b: 'gone', c: 7, '': 'g1' },
      }),
    ).toEqual({ groups: [{ id: 'g1', name: 'Ops', order: 0 }], members: { a: 'g1' } })
    expect(parseBotGroups(undefined)).toEqual({ groups: [], members: {} })
  })

  it('parses Bot pins and group pinnedAt leniently and normalizes unknown pinScope to absent', () => {
    expect(
      parseBotGroups({
        groups: [
          { id: 'g1', name: 'Ops', order: 0, pinnedAt: 50 },
          { id: 'g2', name: 'Dev', order: 1, pinnedAt: -5 },
        ],
        members: { a: 'g1' },
        pins: {
          a: { pinnedAt: 10, pinScope: 'sidebar' },
          b: { pinnedAt: 20, pinScope: 'future' },
          c: { pinnedAt: 'bad' },
          '': { pinnedAt: 30 },
        },
      }),
    ).toEqual({
      groups: [
        { id: 'g1', name: 'Ops', order: 0, pinnedAt: 50 },
        { id: 'g2', name: 'Dev', order: 1 },
      ],
      members: { a: 'g1' },
      pins: {
        a: { pinnedAt: 10, pinScope: 'sidebar' },
        b: { pinnedAt: 20 },
      },
    })
  })
})

describe('botGroupRows', () => {
  const hosts = [
    { hostId: null, state: groups('Ops', 'Review') },
    { hostId: 'mini', state: groups('Research', 'ops ') },
    { hostId: 'old', state: undefined },
  ]

  it('merges the groups of one name across computers, and only when asked to', () => {
    const merged = botGroupRows(hosts, { merge: true })
    expect(merged.map((row) => row.name)).toEqual(['Ops', 'Review', 'Research'])
    expect(merged[0]!.parts).toEqual([
      { hostId: null, groupId: 'id-Ops' },
      { hostId: 'mini', groupId: 'id-ops ' },
    ])
    expect(botGroupPartOn(merged[0]!, 'mini')?.groupId).toBe('id-ops ')
    expect(botGroupPartOn(merged[1]!, 'mini')).toBeNull()
    expect(botGroupRowIds(merged).get(botGroupKey(merged[0]!.parts[1]!))).toBe(merged[0]!.id)
    expect(botGroupRows(hosts)).toHaveLength(4)
  })

  it('places merged rows by any of their groups, and unplaced ones after them', () => {
    const order = [
      botGroupKey({ hostId: 'mini', groupId: 'id-Research' }),
      botGroupKey({ hostId: 'mini', groupId: 'id-ops ' }),
    ]
    const rows = botGroupRows(hosts, { merge: true, order })
    expect(rows.map((row) => [row.name, row.order])).toEqual([
      ['Research', 0],
      ['Ops', 1],
      ['Review', 2],
    ])
  })
})

describe('changeBotGroupParts', () => {
  it('tells the computers that failed apart from those that changed', async () => {
    const parts = [
      { hostId: null, groupId: 'a' },
      { hostId: 'mini', groupId: 'b' },
    ]
    const result = await changeBotGroupParts(parts, async ({ hostId }) => {
      if (hostId === 'mini') throw new Error('offline')
      return 'renamed'
    })
    expect(result.done).toEqual([{ part: parts[0], value: 'renamed' }])
    expect(result.failed).toEqual([{ part: parts[1], error: new Error('offline') }])
  })
})
