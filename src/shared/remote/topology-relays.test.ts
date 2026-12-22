import { describe, expect, it } from 'vitest'
import type { RelayPool, RelayState, TopoLink, TopoRelay, Topology } from './topology'
import {
  MORE_RELAYS,
  poolNodeId,
  poolNodes,
  relayBand,
  type RelayBand,
  type RelayBandInput,
} from './topology-relays'

const POOLS: readonly RelayPool[] = ['official', 'community', 'own', 'main']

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

/** `count` relays, spread over the pools. */
const many = (count: number): TopoRelay[] =>
  Array.from({ length: count }, (_, i) =>
    relay(`r${String(i).padStart(3, '0')}`, {
      pool: POOLS[i % POOLS.length]!,
      rtt: 200 - (i % 90),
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

const LABEL = 70
const CHIP = 110

function band(view: Topology, options: Partial<RelayBandInput> = {}): RelayBand {
  return relayBand({
    topology: view,
    wanted: new Set(),
    width: 900,
    gap: 12,
    row: { y: 14, h: 50, bottom: 14 },
    chipH: 23,
    label: LABEL,
    empty: 180,
    nodeWidth: () => 160,
    chipWidth: () => CHIP,
    ...options,
  })
}

const names = (nodes: { relays: TopoRelay[] }[]): string[][] =>
  nodes.map((node) => node.relays.map((entry) => entry.id))

describe('poolNodes', () => {
  it('has one node for each pool in use, which names only the relays in use', () => {
    const relays = [
      relay('a'),
      relay('b'),
      relay('unused'),
      relay('sponsor', { pool: 'community' }),
      relay('fallback', { pool: 'main' }),
    ]
    const links = [link('1', 'a'), link('2', 'b'), link('3', 'b'), link('4', 'sponsor')]
    const nodes = poolNodes(topology(relays, links))
    expect(nodes.map((node) => node.id)).toEqual([poolNodeId('community'), poolNodeId('official')])
    // The one with the most connections comes first.
    expect(names(nodes)).toEqual([['sponsor'], ['b', 'a']])
  })

  it('puts a relay that is down first, and only while a connection depends on it', () => {
    const relays = [relay('a'), relay('b', { state: 'down' }), relay('c', { state: 'down' })]
    const links = [link('1', 'a'), link('2', 'a'), link('3', 'b')]
    expect(names(poolNodes(topology(relays, links)))).toEqual([['b', 'a']])
  })

  it("adds a shown standby path's pool, and names its relays only when none is in use", () => {
    const relays = [relay('used'), relay('spare'), relay('sponsor', { pool: 'community' })]
    const view = topology(relays, [link('1', 'used', 'sponsor')])
    expect(names(poolNodes(view))).toEqual([['used']])
    const nodes = poolNodes(view, new Set(['spare', 'sponsor']))
    expect(names(nodes)).toEqual([['sponsor'], ['used']])
    expect(nodes.map((node) => node.idle)).toEqual([true, false])
  })
})

describe('relayBand', () => {
  it('stays as it is however many relays there are, and counts the ones it does not name', () => {
    const links = [link('1', 'r000'), link('2', 'r001')]
    const few = band(topology(many(5), links))
    const hundreds = band(topology(many(500), links))
    expect([few.more, hundreds.more]).toEqual([3, 498])
    expect(hundreds.slots).toEqual(few.slots)
    expect(hundreds.height).toBe(few.height)
  })

  it('stands a pool in the middle, above the computer its trunk leads to', () => {
    const result = band(topology(many(40), [link('1', 'r000')]))
    expect(result.slots.find((slot) => slot.id === poolNodeId('official'))?.x).toBe(450)
    expect(result.stacked).toBe(false)
  })

  it('moves nothing when a connection moves to another relay of its pool', () => {
    const at = (id: string): RelayBand => band(topology(many(40), [link('1', id)]))
    expect(at('r004').slots).toEqual(at('r000').slots)
  })

  it('puts the pools of the left column left of those of the right one', () => {
    const view = topology(many(8), [link('1', 'r000'), link('2', 'r001')])
    const sides = new Map([
      [poolNodeId('official'), -1],
      [poolNodeId('community'), 1],
    ])
    expect(band(view, { sides }).pools.map((node) => node.pool)).toEqual(['official', 'community'])
  })

  it('has only the chip when no connection runs through a relay, and none without relays', () => {
    const idle = band(topology(many(7)))
    expect(idle.pools).toEqual([])
    expect(idle.slots.map((slot) => slot.id)).toEqual([MORE_RELAYS])
    expect(band(topology([])).slots).toEqual([])
  })

  it.each([0, 1, 2, 3, 4])('places %i pools without overlap, inside the band', (used) => {
    const relays = many(300)
    const links = relays.slice(0, used).map((entry, i) => link(`d${i}`, entry.id))
    for (const width of [150, 240, 380, 560, 900, 1400]) {
      for (const label of [0, LABEL]) {
        const result = band(topology(relays, links), {
          width,
          label,
          nodeWidth: (node) => (node.pool === 'own' ? 260 : 150),
        })
        expect(result.pools).toHaveLength(used)
        const height = (id: string): number => (id === MORE_RELAYS ? 23 : 50)
        const boxes = result.slots.map((slot) => ({
          from: slot.x - slot.w / 2,
          to: slot.x + slot.w / 2,
          top: slot.y,
          bottom: slot.y + height(slot.id),
        }))
        // The name's box, beside which or below which the nodes stand.
        if (label > 0 && width >= 240) {
          boxes.push({ from: 0, to: label, top: 14, bottom: result.stacked ? 37 : 64 })
        }
        boxes.forEach((box, i) => {
          expect(box.from).toBeGreaterThanOrEqual(-0.01)
          expect(box.to).toBeLessThanOrEqual(width + 0.01)
          expect(box.bottom).toBeLessThanOrEqual(result.height)
          for (const other of boxes.slice(i + 1)) {
            const apart =
              box.to <= other.from + 0.01 ||
              other.to <= box.from + 0.01 ||
              box.bottom <= other.top ||
              other.bottom <= box.top
            expect(apart, `${used} pools at ${width}`).toBe(true)
          }
        })
      }
    }
  })
})
