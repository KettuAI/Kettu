// The relays' band of the topology: one node for each pool that connections run through, and one
// chip for every relay that is in none. A user opens the topology for their own network, and there
// can be hundreds of relays, so the band says which pool is used and leaves the lists to the
// details. Pure: the caller tells how wide a node or the chip is.

import type { RelayPool, Topology, TopoRelay } from './topology'

/** The pools from left to right, where the sides they serve do not say otherwise. */
const POOL_ORDER: readonly RelayPool[] = ['main', 'community', 'official', 'own']

const POOL_PREFIX = 'relays:'

export const poolNodeId = (pool: RelayPool): string => `${POOL_PREFIX}${pool}`

/** The pool a node's id names, or null for any other node's. */
export function poolOfNode(id: string): RelayPool | null {
  return POOL_ORDER.find((pool) => poolNodeId(pool) === id) ?? null
}

/** The chip that counts the relays no node names. */
export const MORE_RELAYS = `${POOL_PREFIX}more`

/** The node that stands for a relay: its pool's. */
export function poolNodeOf(topology: Topology): (relay: string) => string {
  const nodes = new Map(topology.relays.map((relay) => [relay.id, poolNodeId(relay.pool)]))
  return (relay) => nodes.get(relay) ?? relay
}

export interface PoolNode {
  id: string
  pool: RelayPool
  /** The relays in use, one that is down first and then the one with the most connections. */
  relays: TopoRelay[]
  /** Only standby paths run through it, whose relays it names. */
  idle: boolean
}

const byName = (a: TopoRelay, b: TopoRelay): number =>
  (a.name ?? a.origin).localeCompare(b.name ?? b.origin) || (a.id < b.id ? -1 : 1)

export function byRoundTrip(a: TopoRelay, b: TopoRelay): number {
  const x = a.rtt ?? Number.POSITIVE_INFINITY
  const y = b.rtt ?? Number.POSITIVE_INFINITY
  return x === y ? byName(a, b) : x - y
}

/** The pools connections run through, and those only the `wanted` relays' standby paths do. */
export function poolNodes(topology: Topology, wanted: ReadonlySet<string> = new Set()): PoolNode[] {
  const count = new Map<string, number>()
  for (const link of topology.links) {
    if (link.relay) count.set(link.relay, (count.get(link.relay) ?? 0) + 1)
  }
  const links = (relay: TopoRelay): number => count.get(relay.id) ?? 0
  const down = (relay: TopoRelay): number => Number(relay.state === 'down')
  return POOL_ORDER.flatMap((pool) => {
    const all = topology.relays.filter((relay) => relay.pool === pool)
    const used = all
      .filter((relay) => links(relay) > 0)
      .sort((a, b) => down(b) - down(a) || links(b) - links(a) || byName(a, b))
    const idle = used.length === 0
    const relays = idle ? all.filter((relay) => wanted.has(relay.id)).sort(byName) : used
    return relays.length > 0 ? [{ id: poolNodeId(pool), pool, relays, idle }] : []
  })
}

/** A box in the band: the middle of its top edge, and the most it may be wide. */
export interface RelaySlot {
  id: string
  x: number
  y: number
  w: number
}

export interface RelayBand {
  /** From left to right. */
  pools: PoolNode[]
  /** How many relays no node names. */
  more: number
  /** The nodes' places and the chip's, from the band's top left. */
  slots: RelaySlot[]
  /** Whether the nodes stand below the band's name and the chip, rather than between them. */
  stacked: boolean
  height: number
}

export interface RelayBandInput {
  topology: Topology
  /** Relays the shown standby paths use, by id. */
  wanted: ReadonlySet<string>
  /** The pools' nodes that serve the left column alone (-1) or the right one alone (1). */
  sides?: ReadonlyMap<string, number>
  /** The band's width inside its padding. */
  width: number
  gap: number
  row: { y: number; h: number; bottom: number }
  chipH: number
  /** The widths of the band's name, at its left end, and of what it says with no pool in use. */
  label: number
  empty: number
  nodeWidth: (node: PoolNode) => number
  chipWidth: (more: number, whole: boolean) => number
}

/** The most room between two nodes, in gaps. */
const SPREAD = 6

const packed = (widths: readonly number[], gap: number): number =>
  widths.reduce((sum, w) => sum + w, 0) + gap * Math.max(0, widths.length - 1)

/** The middles of boxes side by side around the middle of the room from `from` to `to`. */
function around(widths: readonly number[], from: number, to: number, gap: number): number[] {
  const free = to - from - packed(widths, gap)
  const space = gap + Math.max(0, Math.min((SPREAD - 1) * gap, free / Math.max(1, widths.length)))
  let x = (from + to - packed(widths, space)) / 2
  return widths.map((w) => {
    const middle = x + w / 2
    x += w + space
    return middle
  })
}

export function relayBand(input: RelayBandInput): RelayBand {
  const { topology, sides, width, gap, row, chipH } = input
  const side = (node: PoolNode): number => sides?.get(node.id) ?? 0
  const pools = poolNodes(topology, input.wanted).toSorted((a, b) => side(a) - side(b))
  const more = topology.relays.length - pools.reduce((sum, node) => sum + node.relays.length, 0)
  const widths = pools.map((node) => Math.min(width, input.nodeWidth(node)))
  const chip = more > 0 ? Math.min(width, input.chipWidth(more, pools.length === 0)) : 0
  const start = input.label > 0 ? input.label + gap : 0
  const end = chip > 0 ? chip + gap : 0
  const taken = pools.length > 0 ? packed(widths, gap) : Math.min(width, input.empty)
  const stacked = start + end > 0 && taken > width - start - end
  const slots: RelaySlot[] = []
  let bottom = row.y + row.h
  if (stacked) {
    // Rows of their own, as many as it takes.
    const rows: number[][] = []
    widths.forEach((w, i) => {
      const last = rows.at(-1)
      if (last && packed([...last.map((at) => widths[at]!), w], gap) <= width) last.push(i)
      else rows.push([i])
    })
    const top = row.y + chipH + gap
    rows.forEach((indexes, line) => {
      const y = top + line * (row.h + gap)
      const own = indexes.map((i) => widths[i]!)
      around(own, 0, width, gap).forEach((x, i) => {
        slots.push({ id: pools[indexes[i]!]!.id, x, y, w: own[i]! })
      })
    })
    bottom = top + Math.max(1, rows.length) * (row.h + gap) - gap
  } else {
    // In the middle of the band, above the center's node, unless an end takes that room.
    const even = Math.max(start, end)
    const [from, to] = taken <= width - 2 * even ? [even, width - even] : [start, width - end]
    around(widths, from, to, gap).forEach((x, i) => {
      slots.push({ id: pools[i]!.id, x, y: row.y, w: widths[i]! })
    })
  }
  if (chip > 0) {
    const y = stacked ? row.y : row.y + (row.h - chipH) / 2
    slots.push({ id: MORE_RELAYS, x: width - chip / 2, y, w: chip })
  }
  return { pools, more, slots, stacked, height: bottom + row.bottom }
}
