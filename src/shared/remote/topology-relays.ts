// Which relays the topology draws as nodes and which it sums up in a chip for each pool, and where
// they go in the relays' band. Pure: the caller tells how wide a node or a chip is.

import type { RelayPool, Topology, TopoRelay } from './topology'

/** The pools from left to right. */
const POOL_ORDER: readonly RelayPool[] = ['main', 'community', 'official', 'own']

const CHIP_PREFIX = 'relays:'

export const relayChipId = (pool: RelayPool): string => `${CHIP_PREFIX}${pool}`

/** The pool a chip's id names, or null for any other node's. */
export function relayChipPool(id: string): RelayPool | null {
  return POOL_ORDER.find((pool) => relayChipId(pool) === id) ?? null
}

/** A box in the band: the middle of its top edge, and the most it may be wide. */
export interface RelaySlot {
  id: string
  x: number
  y: number
  w: number
}

export interface RelayChip {
  id: string
  pool: RelayPool
  /** The relays it stands for, fastest first. */
  relays: TopoRelay[]
}

export interface RelayBand {
  /** The relays drawn as nodes, from left to right. */
  nodes: string[]
  chips: RelayChip[]
  /** The nodes' and the chips' places, from the band's top left. */
  slots: RelaySlot[]
  height: number
}

export interface RelayBandInput {
  topology: Topology
  /** Relays the shown standby paths use, by id. */
  wanted: ReadonlySet<string>
  /** The nodes drawn before, so the ones that stay keep their places. */
  before: readonly string[]
  /** The band's width inside its padding. */
  width: number
  gap: number
  /** The nodes' row in a band with no rows of chips above it, and the heights of both. */
  row: { y: number; h: number; bottom: number }
  chip: { y: number; h: number }
  nodeWidth: (relay: TopoRelay) => number
  chipWidth: (pool: RelayPool, count: number) => number
}

const roundTrip = (relay: TopoRelay): number => relay.rtt ?? Number.POSITIVE_INFINITY

const poolRank = (relay: TopoRelay): number => POOL_ORDER.indexOf(relay.pool)

const byName = (a: TopoRelay, b: TopoRelay): number =>
  (a.name ?? a.origin).localeCompare(b.name ?? b.origin) || (a.id < b.id ? -1 : 1)

export function byRoundTrip(a: TopoRelay, b: TopoRelay): number {
  const x = roundTrip(a)
  const y = roundTrip(b)
  return x === y ? byName(a, b) : x - y
}

/**
 * The relays that may be nodes, the first to keep first: those a connection runs through, a down
 * one before the others and then by their connections, those a shown standby path uses, and the
 * user's own.
 */
function candidates(
  topology: Topology,
  wanted: ReadonlySet<string>,
): { used: TopoRelay[]; rest: TopoRelay[] } {
  const count = new Map<string, number>()
  for (const link of topology.links) {
    if (link.relay) count.set(link.relay, (count.get(link.relay) ?? 0) + 1)
  }
  const links = (relay: TopoRelay): number => count.get(relay.id) ?? 0
  const stable = (a: TopoRelay, b: TopoRelay): number => poolRank(a) - poolRank(b) || byName(a, b)
  const used = topology.relays
    .filter((relay) => links(relay) > 0)
    .sort(
      (a, b) =>
        Number(b.state === 'down') - Number(a.state === 'down') ||
        links(b) - links(a) ||
        stable(a, b),
    )
  const idle = topology.relays.filter((relay) => links(relay) === 0)
  const standby = idle.filter((relay) => wanted.has(relay.id)).sort(stable)
  const own = idle.filter((relay) => relay.pool === 'own' && !wanted.has(relay.id)).sort(stable)
  return { used: [...used, ...standby], rest: own }
}

function chipsOf(topology: Topology, nodes: readonly TopoRelay[]): RelayChip[] {
  const drawn = new Set(nodes.map((relay) => relay.id))
  return POOL_ORDER.flatMap((pool) => {
    const relays = topology.relays.filter((relay) => relay.pool === pool && !drawn.has(relay.id))
    return relays.length > 0
      ? [{ id: relayChipId(pool), pool, relays: relays.sort(byRoundTrip) }]
      : []
  })
}

/**
 * The nodes from left to right: one that stays keeps its place, and a new one takes a freed place.
 * With none new the last one takes it, so when links move over one by one, the relay they move to
 * ends up where the old one was and the others are where they were.
 */
function ordered(nodes: readonly TopoRelay[], before: readonly string[]): string[] {
  const ids = new Set(nodes.map((relay) => relay.id))
  const fresh = nodes
    .filter((relay) => !before.includes(relay.id))
    .sort((a, b) => poolRank(a) - poolRank(b) || byName(a, b))
    .map((relay) => relay.id)
  if (!before.some((id) => ids.has(id))) return fresh
  const places = before.map((id) => (ids.has(id) ? id : (fresh.shift() ?? null)))
  const order: (string | null)[] = [...places, ...fresh]
  for (let free = order.indexOf(null); free >= 0; free = order.indexOf(null)) {
    const last = order.pop()!
    if (free < order.length) order[free] = last
  }
  return order.filter((id) => id !== null)
}

/** Boxes side by side in `width` from `from`: in equal cells when they fit, else evenly spaced. */
function spread(widths: readonly number[], from: number, width: number, gap: number): number[] {
  const n = widths.length
  const cell = width / Math.max(1, n)
  if (n < 2 || widths.every((w) => w + gap <= cell)) {
    return widths.map((_, i) => from + (i + 0.5) * cell)
  }
  const space = (width - widths.reduce((sum, w) => sum + w, 0)) / (n - 1)
  let x = from
  return widths.map((w) => {
    const middle = x + w / 2
    x += w + space
    return middle
  })
}

const packed = (widths: readonly number[], gap: number): number =>
  widths.reduce((sum, w) => sum + w, 0) + gap * Math.max(0, widths.length - 1)

export function relayBand(input: RelayBandInput): RelayBand {
  const { topology, width, gap, row, chip } = input
  const { used, rest } = candidates(topology, input.wanted)
  const nodeWidth = (relay: TopoRelay): number => Math.min(width, input.nodeWidth(relay))
  const chipWidths = (chips: readonly RelayChip[]): number[] =>
    chips.map((entry) => Math.min(width, input.chipWidth(entry.pool, entry.relays.length)))
  /** The width of the nodes and the chips for the rest in one row. */
  const together = (nodes: readonly TopoRelay[]): number =>
    packed([...nodes.map(nodeWidth), ...chipWidths(chipsOf(topology, nodes))], gap)

  // One row when the relays in use fit beside the chips; otherwise the chips get rows of their own
  // above, where they do not take a relay's room.
  const inline = together(used) <= width
  const all = [...used, ...rest]
  const least = inline ? used.length : 0
  let count = all.length
  while (count > least) {
    const nodes = all.slice(0, count)
    const taken = inline ? together(nodes) : packed(nodes.map(nodeWidth), gap)
    if (taken <= width) break
    count--
  }
  const nodes = all.slice(0, count)
  const chips = chipsOf(topology, nodes)
  const order = ordered(nodes, input.before)
  const byId = new Map(nodes.map((relay) => [relay.id, relay]))
  const nodeWidths = order.map((id) => nodeWidth(byId.get(id)!))
  const chipW = chipWidths(chips)
  const slots: RelaySlot[] = []

  if (inline) {
    const chipsWidth = packed(chipW, gap)
    const room = order.length > 0 && chips.length > 0 ? width - chipsWidth - gap : width
    spread(nodeWidths, 0, room, gap).forEach((x, i) => {
      slots.push({ id: order[i]!, x, y: row.y, w: nodeWidths[i]! })
    })
    const y = row.y + (row.h - chip.h) / 2
    const from = order.length > 0 ? width - chipsWidth : 0
    spread(chipW, from, width - from, gap).forEach((x, i) => {
      slots.push({ id: chips[i]!.id, x, y, w: chipW[i]! })
    })
    return { nodes: order, chips, slots, height: row.y + row.h + row.bottom }
  }

  const lines: number[][] = []
  chips.forEach((_, i) => {
    const line = lines.at(-1)
    if (line && packed([...line.map((at) => chipW[at]!), chipW[i]!], gap) <= width) line.push(i)
    else lines.push([i])
  })
  lines.forEach((line, index) => {
    const widths = line.map((i) => chipW[i]!)
    spread(widths, 0, width, gap).forEach((x, i) => {
      slots.push({
        id: chips[line[i]!]!.id,
        x,
        y: chip.y + index * (chip.h + gap),
        w: widths[i]!,
      })
    })
  })
  const y = lines.length > 0 ? Math.max(row.y, chip.y + lines.length * (chip.h + gap)) : row.y
  spread(nodeWidths, 0, width, gap).forEach((x, i) => {
    slots.push({ id: order[i]!, x, y, w: nodeWidths[i]! })
  })
  return { nodes: order, chips, slots, height: y + row.h + row.bottom }
}
