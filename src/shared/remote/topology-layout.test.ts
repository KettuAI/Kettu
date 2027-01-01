import { describe, expect, it } from 'vitest'
import type { RelayPool, TopoEnd, TopoLink, Topology } from './topology'
import {
  BAND,
  boxOf,
  CHIP_H,
  columnsOf,
  hopPoint,
  idleSpecs,
  layoutEdges,
  layoutMore,
  linkSpecs,
  place,
  relaySides,
  standbyRelays,
  type EdgeGeom,
  type GraphLayout,
  type NodeBox,
  type Point,
  type Unfolded,
} from './topology-layout'
import { MORE_RELAYS, poolNodeId, relayBand } from './topology-relays'

const HOST = 'computer:local'
const DEVICES = ['Phone', 'Browser', 'Pixel 12 Pro']
const COMPUTERS = [
  ...['WorkStation', 'WSL', 'Studio', 'Build server', 'Mac mini', 'NAS'],
  ...['Render box', 'Office PC', 'Lab', 'Gateway', 'Archive', 'Test bench'],
]
const POOLS: readonly RelayPool[] = ['official', 'community', 'official', 'own']

/**
 * A computer with three devices and `count` others: each through one of `relays` relays in turn, but
 * for every fifth, which is connected straight. With none all are straight.
 */
function network(count: number, relays: number, rtt = 20): Topology {
  const relayId = (i: number): string => `relay:https://r${i}.example`
  const via = (i: number): Pick<TopoLink, 'via' | 'path' | 'relay'> => {
    if (relays === 0 || i % 5 === 4) {
      return i % 2 ? { via: 'p2p', path: 'p2p' } : { via: 'lan-direct', path: 'direct' }
    }
    const pool = POOLS[(i % relays) % 4]!
    return { via: `${pool as 'own'}-relay`, path: pool, relay: relayId(i % relays) }
  }
  const link = (from: string, to: string, i: number): TopoLink => ({
    id: `${from}>${to}`,
    from,
    to,
    ...via(i),
    rtt: rtt + i,
    rttScope: 'end',
    since: null,
    source: 'host',
    ...(relays > 1
      ? { standby: { via: 'main-relay', path: 'main', relay: relayId((i + 1) % relays) } }
      : {}),
  })
  const computer = (i: number): TopoEnd => ({
    id: `computer:h${i}`,
    kind: 'computer',
    name: COMPUTERS[i] ?? `Computer ${i}`,
    type: 'linux',
    online: true,
  })
  return {
    center: HOST,
    ends: [
      { id: HOST, kind: 'computer', name: 'Laptop', type: 'win32', online: true, self: true },
      ...DEVICES.map((name, i): TopoEnd => ({
        id: `device:${i}`,
        kind: 'device',
        name,
        type: 'ios',
        online: true,
      })),
      ...Array.from({ length: count }, (_, i) => computer(i)),
    ],
    relays: Array.from({ length: relays + (relays > 0 ? 6 : 0) }, (_, i) => ({
      id: relayId(i),
      origin: `https://r${i}.example`,
      pool: i < relays ? POOLS[i % 4]! : ('community' as const),
      rtt: rtt + i,
      state: 'connected' as const,
      signedIn: [HOST],
    })),
    links: [
      ...DEVICES.map((_, i) => link(`device:${i}`, HOST, i + (i === 2 ? 2 : 0))),
      ...Array.from({ length: count }, (_, i) => link(HOST, `computer:h${i}`, i)),
    ],
  }
}

function nodeSize(end: TopoEnd | undefined, layout: GraphLayout): { w: number; h: number } {
  const name = end?.name ?? ''
  if (layout === 'fleet' && end?.kind === 'computer') return { w: 132, h: 78 }
  if (end?.id === HOST) return layout === 'compact' ? { w: 146, h: 50 } : { w: 260, h: 98 }
  const room = layout === 'compact' ? 50 : 70
  return { w: Math.min(200, room + name.length * 7), h: layout === 'compact' ? 38 : 50 }
}

interface SceneOptions {
  near?: string[]
  unfolded?: Unfolded
  showStandby?: boolean
}

function scene(
  topology: Topology,
  layout: GraphLayout,
  width: number,
  { near = [], unfolded, showStandby = false }: SceneOptions = {},
) {
  const compact = layout === 'compact'
  const metrics = BAND[compact ? 'compact' : 'full']
  const columns = columnsOf(topology, layout, unfolded)
  const band = relayBand({
    topology,
    wanted: showStandby && !compact ? standbyRelays(topology) : new Set(),
    sides: relaySides(topology, columns),
    width: width - 2 * (metrics.side + metrics.pad),
    gap: metrics.gap,
    row: metrics.row,
    chipH: CHIP_H,
    label: compact ? 0 : 80,
    empty: 180,
    nodeWidth: () => (compact ? 130 : 170),
    chipWidth: () => 112,
  })
  const ends = new Map(topology.ends.map((end) => [end.id, end]))
  const slots = new Map(band.slots.map((slot) => [slot.id, slot]))
  const ids = [
    ...(columns.center ? [columns.center] : []),
    ...band.slots.map((slot) => slot.id),
    ...columns.left,
    ...columns.right,
    ...columns.tiles,
  ]
  const most = width / 2 - (compact ? 30 : 56)
  const sizes = Object.fromEntries(
    ids.map((id) => {
      const slot = slots.get(id)
      if (slot) {
        return [id, { w: slot.w, h: id === MORE_RELAYS ? CHIP_H : metrics.row.h }]
      }
      const size = nodeSize(ends.get(id), layout)
      return [id, { ...size, w: id === HOST ? size.w : Math.min(most, size.w) }]
    }),
  )
  const placement = place(layout, columns, band, sizes, width, compact ? 340 : 676)
  const boxes = new Map<string, NodeBox>(
    ids.map((id) => [id, boxOf(id, placement.anchors.get(id)!, sizes[id]!)]),
  )
  const shown = new Set(ids)
  const { edges, plan } = layoutEdges(linkSpecs(topology, shown), boxes, placement.ways, HOST)
  const idle = idleSpecs(topology, shown, {
    showStandby,
    near: new Set(near),
    compact,
  })
  const more = layoutMore(idle, plan, boxes, placement.ways, HOST)
  return { boxes, edges, more, band, ids }
}

const STEP = 3

/** The points along what an edge itself draws, close together. */
function strokes(edge: EdgeGeom): Point[][] {
  return edge.geo
    .filter((hop) => hop.own !== null)
    .map((hop) => {
      const steps = Math.ceil(((hop.ownTo - hop.ownFrom) * hop.length) / STEP)
      return Array.from({ length: steps + 1 }, (_, i) =>
        hopPoint(hop, hop.ownFrom + ((hop.ownTo - hop.ownFrom) * i) / steps),
      )
    })
}

/** The cards an edge runs behind, on any of its way. */
function behind(edges: readonly EdgeGeom[], boxes: ReadonlyMap<string, NodeBox>): string[] {
  const hit = new Set<string>()
  for (const edge of edges) {
    for (const hop of edge.geo) {
      const steps = Math.ceil(hop.length / STEP)
      for (let i = 0; i <= steps; i++) {
        const { x, y } = hopPoint(hop, i / steps)
        for (const [id, box] of boxes) {
          if (x > box.x + 1 && x < box.x + box.w - 1 && y > box.y + 1 && y < box.y + box.h - 1) {
            hit.add(`${edge.key} behind ${id}`)
          }
        }
      }
    }
  }
  return [...hit]
}

function crossed(edges: readonly EdgeGeom[]): number {
  const turn = (p: Point, q: Point, r: Point): number =>
    (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x)
  const lines = edges.flatMap(strokes)
  let count = 0
  lines.forEach((one, i) => {
    for (const two of lines.slice(i + 1)) {
      for (let a = 1; a < one.length; a++) {
        const [p, q] = [one[a - 1]!, one[a]!]
        for (let b = 1; b < two.length; b++) {
          const [r, s] = [two[b - 1]!, two[b]!]
          if (Math.abs(p.x - r.x) > 2 * STEP || Math.abs(p.y - r.y) > 2 * STEP) continue
          if (turn(p, q, r) * turn(p, q, s) < 0 && turn(r, s, p) * turn(r, s, q) < 0) count++
        }
      }
    }
  })
  return count
}

const LAYOUTS: readonly [GraphLayout, number[]][] = [
  ['compact', [340, 420, 576, 760]],
  ['full', [372, 562, 902, 1500]],
  ['fleet', [372, 562, 902, 1500]],
]

/** Crossings of the free curves drawn before, for each view at its third width. */
const BEFORE: Record<string, Record<GraphLayout, number>> = {
  '1x0': { compact: 0, full: 0, fleet: 0 },
  '1x1': { compact: 1, full: 1, fleet: 3 },
  '1x4': { compact: 1, full: 1, fleet: 3 },
  '3x0': { compact: 0, full: 2, fleet: 3 },
  '3x1': { compact: 3, full: 3, fleet: 3 },
  '3x4': { compact: 6, full: 5, fleet: 8 },
  '12x0': { compact: 0, full: 4, fleet: 21 },
  '12x1': { compact: 4, full: 15, fleet: 27 },
  '12x4': { compact: 5, full: 38, fleet: 38 },
}

describe('the topology layout', () => {
  for (const count of [1, 3, 12, 40]) {
    for (const relays of [0, 1, 4]) {
      it(`keeps the lines of ${count} computers and ${relays} relays off the cards`, () => {
        const topology = network(count, relays)
        for (const [layout, widths] of LAYOUTS) {
          for (const width of widths) {
            const { boxes, edges, ids } = scene(topology, layout, width)
            const drawn = topology.links.filter(
              (link) => ids.includes(link.from) && ids.includes(link.to),
            )
            expect(edges.map((edge) => edge.key).toSorted()).toEqual(
              drawn.map((link) => link.id).toSorted(),
            )
            expect(behind(edges, boxes), `${layout} at ${width}`).toEqual([])
          }
        }
      })
    }
  }

  it.each(Object.entries(BEFORE))('crosses no more lines than before with %s', (key, before) => {
    const [count, relays] = key.split('x').map(Number)
    for (const [layout, widths] of LAYOUTS) {
      const { edges } = scene(network(count!, relays!), layout, widths[2]!)
      expect(crossed(edges), layout).toBeLessThanOrEqual(before[layout])
    }
  })

  it('gives the same result for the same input, whatever the round trips and the order', () => {
    const topology = network(12, 4)
    const shuffled: Topology = {
      ...network(12, 4, 90),
      ends: topology.ends.toReversed(),
      relays: network(12, 4, 90).relays.toReversed(),
    }
    for (const [layout, widths] of LAYOUTS) {
      const first = scene(topology, layout, widths[2]!)
      expect(scene(topology, layout, widths[2]!)).toEqual(first)
      const second = scene(shuffled, layout, widths[2]!)
      for (const id of first.ids) {
        expect(second.boxes.get(id), id).toEqual(first.boxes.get(id))
      }
      const drawn = (edges: EdgeGeom[]) => edges.map((e) => [e.key, e.geo.map((hop) => hop.d)])
      expect(drawn(second.edges)).toEqual(drawn(first.edges))
    }
  })

  it('moves the cards below by one row at most when a computer goes offline', () => {
    const topology = network(8, 2)
    const gone = 'computer:h3'
    const without: Topology = {
      ...topology,
      ends: topology.ends.map((end) => (end.id === gone ? { ...end, online: false } : end)),
      links: topology.links.filter((link) => link.to !== gone),
    }
    const before = columnsOf(topology, 'full')
    const after = columnsOf(without, 'full')
    expect(after.left).toEqual(before.left)
    expect(after.right.at(-1)).toBe(gone)
    expect(after.right.slice(0, -1)).toEqual(before.right.filter((id) => id !== gone))
  })

  it('stands the computers of one pool together', () => {
    const topology = network(8, 2)
    const poolOf = (id: string): string =>
      topology.links.find((link) => link.to === id)?.path ?? 'straight'
    const runs = columnsOf(topology, 'full')
      .right.map(poolOf)
      .filter((pool, i, all) => pool !== all[i - 1])
    expect(runs).toEqual([...new Set(runs)])
  })

  it('shows the folded ends of the column asked for, with room for every one', () => {
    const topology = network(40, 4)
    topology.ends.push(
      ...Array.from({ length: 30 }, (_, i): TopoEnd => ({
        id: `device:off${i}`,
        kind: 'device',
        name: `Phone ${i}`,
        type: 'ios',
        online: false,
      })),
    )
    const folded = columnsOf(topology, 'full')
    // Every device that is offline is folded.
    expect([folded.left.length, folded.right.length]).toEqual([3, 10])
    expect([folded.more, folded.moreRight]).toEqual([30, 30])

    const left = columnsOf(topology, 'full', { left: true, right: false })
    expect(left.left).toHaveLength(33)
    expect(left.right).toEqual(folded.right)
    const right = columnsOf(topology, 'full', { left: false, right: true })
    expect(right.right).toHaveLength(40)
    expect(right.left).toEqual(folded.left)
    // The chips stay, to fold them again.
    expect([left.more, right.moreRight]).toEqual([30, 30])
    // The selected one stays in sight, such as a device that was just disconnected.
    const chosen = columnsOf(topology, 'full', undefined, 'device:off7')
    expect(chosen.left).toEqual([...folded.left, 'device:off7'])
    expect(chosen.more).toBe(29)

    const few = columnsOf(network(3, 1), 'full', { left: true, right: true })
    expect([few.more, few.moreRight]).toEqual([0, 0])

    for (const layout of ['full', 'fleet'] as const) {
      for (const width of [372, 902]) {
        const { boxes, edges } = scene(topology, layout, width, {
          unfolded: { left: true, right: true },
        })
        expect(boxes.has('device:off29')).toBe(true)
        expect(behind(edges, boxes), `${layout} at ${width}`).toEqual([])
        const cards = [...boxes.values()].filter((box) => box.slot !== 'relay')
        const over = cards.flatMap((a, i) =>
          cards
            .slice(i + 1)
            .filter((b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h)
            .map((b) => `${a.id} over ${b.id}`),
        )
        expect(over, `${layout} at ${width}`).toEqual([])
      }
    }
  })

  it('draws the standby paths only when asked, and moves nothing for the ones it has a node for', () => {
    // Its three links run through one pool, and their standby relay is in the same one.
    const topology = network(3, 1)
    topology.links = topology.links.map((link) =>
      link.relay
        ? link
        : {
            ...link,
            standby: { via: 'official-relay', path: 'official', relay: topology.relays[0]!.id },
          },
    )
    const official = poolNodeId('official')
    const straight = network(12, 4)
    for (const [layout, widths] of LAYOUTS) {
      for (const width of widths) {
        const quiet = scene(topology, layout, width)
        expect(quiet.more).toEqual([])
        const asked = scene(topology, layout, width, { near: [official] })
        expect(asked.more.every((edge) => edge.state === 'standby')).toBe(true)
        expect(asked.edges).toEqual(quiet.edges)
        expect(behind(asked.more, asked.boxes), `${layout} at ${width}`).toEqual([])
        const all = scene(straight, layout, width, { showStandby: true })
        expect(all.more.length > 0).toBe(layout !== 'compact')
        expect(behind([...all.edges, ...all.more], all.boxes), `${layout} at ${width}`).toEqual([])
      }
    }
  })

  it('draws a trunk in the color of what works while one of its relays is down', () => {
    const topology = network(8, 4)
    const down = topology.links.find((link) => link.path === 'official')!.relay
    topology.relays = topology.relays.map((relay) =>
      relay.id === down ? { ...relay, state: 'down' as const } : relay,
    )
    const specs = linkSpecs(topology, new Set(topology.ends.map((end) => end.id)))
    const states = specs.map((spec) => spec.state)
    expect(new Set(states)).toEqual(new Set(['active', 'failed']))
    expect(states.lastIndexOf('active')).toBeLessThan(states.indexOf('failed'))
  })

  it('draws the trunk that links share once', () => {
    const { edges } = scene(network(3, 1), 'full', 902)
    const relayed = edges.filter((edge) => edge.link?.relay)
    // All but the first leave the relay on its line, and the center's hop is there already.
    const whole = relayed.flatMap((edge) => edge.geo).filter((hop) => hop.own === hop.d)
    expect(relayed.length).toBeGreaterThan(2)
    expect(whole).toHaveLength(1)
  })

  it('deduplicates standby and signal idle edges when a P2P link keeps its signaling relay as standby', () => {
    const relayA = 'relay:https://r0.example'
    const relayB = 'relay:https://r1.example'
    const makeTopology = (signalRelay: string, standbyRelay: string): Topology => ({
      center: HOST,
      ends: [
        { id: HOST, kind: 'computer', name: 'Laptop', type: 'darwin', online: true, self: true },
        { id: 'computer:h0', kind: 'computer', name: 'Studio', type: 'linux', online: true },
      ],
      relays: [
        {
          id: relayA,
          origin: 'https://r0.example',
          pool: 'official',
          rtt: 15,
          state: 'connected',
          signedIn: [HOST],
        },
        {
          id: relayB,
          origin: 'https://r1.example',
          pool: 'community',
          rtt: 28,
          state: 'connected',
          signedIn: [HOST],
        },
      ],
      links: [
        {
          id: `${HOST}>computer:h0`,
          from: HOST,
          to: 'computer:h0',
          via: 'p2p',
          path: 'p2p',
          rtt: 9,
          rttScope: 'end',
          since: 1,
          source: 'client',
          signal: signalRelay,
          standby: { via: 'official-relay', path: 'official', relay: standbyRelay },
        },
      ],
    })
    const sameShown = new Set([
      HOST,
      'computer:h0',
      relayA,
      relayB,
      poolNodeId('official'),
      poolNodeId('community'),
    ])
    const merged = idleSpecs(makeTopology(relayA, relayA), sameShown, {
      showStandby: true,
      near: new Set([HOST]),
      compact: false,
    })
    expect(merged.map((spec) => [spec.key, spec.state])).toEqual([
      [`${HOST}>computer:h0:standby`, 'standby'],
    ])

    const split = idleSpecs(makeTopology(relayB, relayA), sameShown, {
      showStandby: true,
      near: new Set([HOST]),
      compact: false,
    })
    expect(split.map((spec) => [spec.key, spec.state])).toEqual([
      [`${HOST}>computer:h0:signal`, 'signal'],
      [`${HOST}>computer:h0:standby`, 'standby'],
    ])
  })
})
