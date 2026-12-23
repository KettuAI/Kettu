import { afterEach, describe, expect, it } from 'vitest'
import { tempFolder } from '../../testing/temp'
import { BotRecords, localBotRecords } from '../bot-records'
import type { DmPeer, OwnerDmChat, StoredConnection, StoredGroup } from './manager'
import { ChannelPlaces, groupPage } from './places'

const opened: BotRecords[] = []

afterEach(async () => {
  for (const records of opened.splice(0)) await records.close()
})

function placesIn(dir: string): ChannelPlaces {
  const records = new BotRecords(
    localBotRecords(dir, () => {}),
    () => {},
    () => null,
  )
  opened.push(records)
  return new ChannelPlaces(
    records,
    (raw) => raw as StoredGroup,
    (raw) => raw as DmPeer,
  )
}

const group = (n: number, over: Partial<StoredGroup> = {}): StoredGroup =>
  ({ title: `Group ${n}`, state: 'joined', at: n, ...over }) as StoredGroup

const connectionOf = (groups: Record<string, StoredGroup>) =>
  new Map([['conn-1', { groups } as StoredConnection]])

describe('the groups of a channel connection', () => {
  const all = Object.fromEntries(Array.from({ length: 300 }, (_, n) => [`g${n}`, group(n)]))

  it('are all saved while the file keeps the latest, and come back whole', async () => {
    const dir = await tempFolder('kettu-bot-places-')
    const dms = new Map<string, OwnerDmChat>()
    const file = await placesIn(dir).save(connectionOf(all), dms)
    const inFile = file.connections['conn-1']!.groups
    expect(Object.keys(inFile).length).toBeLessThan(50)
    expect(inFile.g299).toBeDefined()

    const connections = connectionOf({ ...inFile, g299: group(299, { title: 'Renamed' }) })
    await placesIn(dir).restore(connections, dms)
    const back = connections.get('conn-1')!.groups
    expect(Object.keys(back)).toHaveLength(300)
    expect(back.g299!.title).toBe('Renamed')
    expect(back.g3).toEqual(all.g3)
  })

  it('page from the last mentioned one', () => {
    const groups = { ...all, g5: group(5, { lastAt: 1_000 }) }
    const first = groupPage(groups, null, 100)
    expect(first.groups[0]![0]).toBe('g5')
    const second = groupPage(groups, first.before, 100)
    const third = groupPage(groups, second.before, 100)
    expect(third.before).toBeNull()
    const ids = [first, second, third].flatMap((page) => page.groups.map(([id]) => id))
    expect(new Set(ids).size).toBe(300)
  })
})
