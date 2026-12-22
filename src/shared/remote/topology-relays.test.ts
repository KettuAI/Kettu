import { describe, expect, it } from 'vitest'
import type { RelayPool, RelayState, TopoLink, TopoRelay, Topology } from './topology'
import {
  relayBand,
  relayChipId,
  relayChipPool,
  type RelayBand,
  type RelayBandInput,
} from './topology-relays'

const POOLS: readonly RelayPool[] = ['official', 'community', 'official', 'community', 'main']

function relay(id: string, fields: Partial<TopoRelay> = {}): TopoRelay {
  return {
    id,
    origin: `https://${id}.example`,
    pool: 'official',
    name: id,
    rtt: 20,
    state: 'connected' as RelayState,
    signedIn: ['computer:local'],
    ...fields,
  }
}

const many = (count: number): TopoRelay[] =>
  Array.from({ length: count }, (_, i) =>
    relay(`r${String(i).padStart(3, '0')}`, {
      pool: i === 7 ? 'own' : POOLS[i % POOLS.length]!,
      rtt: i % 9 === 0 ? null : 200 - i,
      state: i % 3 === 0 ? 'connected' : 'standby',
    }),
  )

function link(from: string, via: string | undefined, standby?: string): TopoLink {
  return {
    id: `${from}>host`,
    from,
    to: 'computer:local',
    via: 'official-relay',
    path: 'official',
    ...(via ? { relay: via } : {}),
    rtt: 20,
    rttScope: 'end',
    since: null,
    ...(standby
      ? { standby: { via: 'official-relay' as const, path: 'official' as const, relay: standby } }
      : {}),
    source: 'host',
  }
}

const topology = (relays: TopoRelay[], links: TopoLink[] = []): Topology => ({
  center: 'computer:local',
  ends: [],
  relays,
  links,
})

function band(view: Topology, options: Partial<RelayBandInput> = {}): RelayBand {
  return relayBand({
    topology: view,
    wanted: new Set(),
    before: [],
    width: 560,
    gap: 10,
    row: { y: 14, h: 26, bottom: 14 },
    chip: { y: 10, h: 23 },
    nodeWidth: () => 110,
    chipWidth: () => 120,
    ...options,
  })
}

const chipped = (result: RelayBand): string[] =>
  result.chips.flatMap((chip) => chip.relays.map((entry) => entry.id))

describe('relayBand', () => {
  it('draws the relays in use and sums up the rest by pool, fastest first', () => {
    const result = band(
      topology(
        [
          relay('used'),
          relay('slow', { rtt: 90 }),
          relay('unknown', { rtt: null }),
          relay('fast', { rtt: 9 }),
          relay('sponsor', { pool: 'community' }),
        ],
        [link('a', 'used')],
      ),
    )
    expect(result.nodes).toEqual(['used'])
    expect(result.chips.map((chip) => chip.id)).toEqual([
      relayChipId('community'),
      relayChipId('official'),
    ])
    expect(result.chips[1]!.relays.map((entry) => entry.id)).toEqual(['fast', 'slow', 'unknown'])
  })

  it('draws a relay that is down only while a connection depends on it', () => {
    const relays = [relay('one', { state: 'down' }), relay('two', { state: 'down' })]
    const result = band(topology(relays, [link('a', 'one')]))
    expect(result.nodes).toEqual(['one'])
    expect(chipped(result)).toEqual(['two'])
  })

  it("draws the user's own relays when there is room, and sums them up when there is none", () => {
    const relays = [
      relay('used'),
      ...['own1', 'own2', 'own3', 'own4', 'own5'].map((id) => relay(id, { pool: 'own' })),
    ]
    const wide = band(topology(relays, [link('a', 'used')]), { width: 900 })
    expect(wide.nodes).toHaveLength(6)
    expect(wide.chips).toEqual([])
    const narrow = band(topology(relays, [link('a', 'used')]), { width: 380 })
    expect(narrow.nodes).toContain('used')
    expect(chipped(narrow).length).toBeGreaterThan(0)
    expect(narrow.nodes.length + chipped(narrow).length).toBe(6)
  })

  it("adds a shown standby path's relays and no others", () => {
    const view = topology(
      [relay('used'), relay('spare'), relay('idle')],
      [link('a', 'used', 'spare')],
    )
    expect(band(view).nodes).toEqual(['used'])
    expect(band(view, { wanted: new Set(['spare']) }).nodes.toSorted()).toEqual(['spare', 'used'])
  })

  it('sums up the relays with the fewest connections first when they do not fit', () => {
    const relays = ['a', 'b', 'c', 'd'].map((id) => relay(id))
    const links = [
      ...['1', '2', '3'].map((id) => link(id, 'c')),
      ...['4', '5'].map((id) => link(id, 'a')),
      link('6', 'd'),
      link('7', 'b'),
    ]
    const result = band(topology(relays, links), { width: 240 })
    expect(result.nodes.toSorted()).toEqual(['a', 'c'])
    expect(chipped(result).toSorted()).toEqual(['b', 'd'])
    const failing = relays.map((entry) =>
      entry.id === 'b' ? { ...entry, state: 'down' as const } : entry,
    )
    expect(band(topology(failing, links), { width: 240 }).nodes.toSorted()).toEqual(['b', 'c'])
  })

  it('keeps the other nodes in place when a connection moves to another relay', () => {
    const relays = many(40)
    const at = (used: string[], before: string[]): RelayBand =>
      band(
        topology(
          relays,
          used.map((id, i) => link(`d${i}`, id)),
        ),
        { before, width: 900 },
      )
    const first = at(['r000', 'r010', 'r020'], [])
    const moved = at(['r000', 'r030', 'r020'], first.nodes)
    expect(moved.nodes).toHaveLength(first.nodes.length)
    expect(moved.nodes).toContain('r030')
    expect(chipped(moved)).toContain('r010')
    for (const id of ['r000', 'r020']) {
      const place = (result: RelayBand) => result.slots.find((slot) => slot.id === id)
      expect(place(moved)).toEqual(place(first))
    }
    // Its links may move one by one, with both relays in use for a moment.
    const between = at(['r000', 'r010', 'r020', 'r030'], first.nodes)
    const after = at(['r000', 'r030', 'r020'], between.nodes)
    for (const id of ['r000', 'r020']) {
      const place = (result: RelayBand) => result.slots.find((slot) => slot.id === id)
      expect(place(after)).toEqual(place(first))
    }
    // The same reading again changes nothing, which the graph relies on to settle.
    expect(at(['r000', 'r030', 'r020'], moved.nodes)).toEqual(moved)
  })

  it.each([0, 1, 5, 40, 100])('lists %i relays in groups without overlap', (count) => {
    const grid = { cell: () => 104, h: 22, gap: 2, pad: 8, head: 28, rows: 9.5, whole: 12 }
    const relays = many(count)
    for (const width of [240, 380, 560, 850, 1400]) {
      for (const used of [0, 2, 5]) {
        const links = relays.slice(0, used).map((entry, i) => link(`d${i}`, entry.id))
        const result = band(topology(relays, links), { width, grid })
        expect(result.nodes.length + chipped(result).length).toBe(count)
        for (const chip of result.chips) {
          const slot = result.slots.find((entry) => entry.id === chip.id)!
          const nodes = result.nodes.map((id) => relays.find((entry) => entry.id === id)!)
          expect(chip.whole).toBe(!nodes.some((entry) => entry.pool === chip.pool))
          // Every cell keeps its least width, and every row up to the limit shows.
          expect((slot.w - 2 * grid.pad + grid.gap) / slot.columns!).toBeGreaterThanOrEqual(
            Math.min(grid.cell(), width - 2 * grid.pad),
          )
          const all = Math.ceil(chip.relays.length / slot.columns!)
          const rows = all > grid.whole ? grid.rows : all
          expect(slot.h).toBe(grid.head + rows * (grid.h + grid.gap) - grid.gap + grid.pad)
        }
        result.slots.forEach((slot, i) => {
          expect(slot.x - slot.w / 2).toBeGreaterThanOrEqual(-0.01)
          expect(slot.x + slot.w / 2).toBeLessThanOrEqual(width + 0.01)
          expect(slot.y + (slot.h ?? 26)).toBeLessThanOrEqual(result.height)
          for (const other of result.slots.slice(i + 1)) {
            const apart =
              Math.abs(slot.x - other.x) >= (slot.w + other.w) / 2 - 0.01 ||
              slot.y + (slot.h ?? 26) <= other.y ||
              other.y + (other.h ?? 26) <= slot.y
            expect(apart).toBe(true)
          }
        })
      }
    }
  })

  it.each([0, 1, 5, 40, 100])('places %i relays without overlap, inside the band', (count) => {
    const relays = many(count)
    for (const width of [110, 126, 240, 380, 560, 900, 1400]) {
      for (const used of [0, 1, 2, 5, count]) {
        const links = relays.slice(0, used).map((entry, i) => link(`d${i}`, entry.id))
        const result = band(topology(relays, links), {
          width,
          nodeWidth: (entry) => 90 + (entry.id.charCodeAt(2) % 5) * 30,
          chipWidth: (pool) => (pool === 'own' ? 150 : 120),
        })
        const height = (id: string): number => (relayChipPool(id) ? 23 : 26)
        expect(result.nodes.length + chipped(result).length).toBe(count)
        expect(result.slots).toHaveLength(result.nodes.length + result.chips.length)
        result.slots.forEach((slot, i) => {
          expect(slot.x - slot.w / 2).toBeGreaterThanOrEqual(-0.01)
          expect(slot.x + slot.w / 2).toBeLessThanOrEqual(width + 0.01)
          expect(slot.y).toBeGreaterThanOrEqual(0)
          expect(slot.y + height(slot.id)).toBeLessThanOrEqual(result.height)
          for (const other of result.slots.slice(i + 1)) {
            const apart =
              Math.abs(slot.x - other.x) >= (slot.w + other.w) / 2 ||
              slot.y + height(slot.id) <= other.y ||
              other.y + height(other.id) <= slot.y
            expect(apart).toBe(true)
          }
        })
      }
    }
  })
})
