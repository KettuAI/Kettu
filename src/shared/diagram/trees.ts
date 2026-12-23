// The ways of the edges that lead on, on a page without lanes. They leave a node by the middle of
// its far side and arrive at the middle of the near side of the next, and those of one node turn
// on one line between the two rows, so that its ways out look like a tree. A decision sends one
// straight on and one to each side. What leads back, or has to go around nodes, is left to the
// router.

import type { DiagramEdge, Direction, PlacedNode, PlacedPage, Side } from './format'
import { type Flat, flatten, joined } from './layout'
import { LABEL_SIZE, textWidth } from './measure'
import { type Point, STUB, port } from './ports'

export interface TreeWay {
  points: Point[]
  out: Side
  into: Side
}

/** The room before an arrow's tip, and between two lines that turn beside one another. */
const TIP = 16
const TRACK = 14
/** The nearest a line runs beside a node. */
const CLOSE = 12
/** Lines nearer than this look like one. */
const ON = 8
/** A bend shorter than this is not drawn: the line goes straight. */
export const SHORT = 12

/** The sides of a node by the way the page reads. */
export const TURNED: Readonly<Record<Direction, Record<'start' | 'end' | 'low' | 'high', Side>>> = {
  right: { start: 'left', end: 'right', low: 'top', high: 'bottom' },
  left: { start: 'right', end: 'left', low: 'top', high: 'bottom' },
  down: { start: 'top', end: 'bottom', low: 'left', high: 'right' },
  up: { start: 'bottom', end: 'top', low: 'left', high: 'right' },
}

interface Spot extends Flat {
  node: PlacedNode
  /** Its middle across. */
  mid: number
  row: number
  /** The room between the rows of its part, one for each row but the last. */
  rooms: { low: number; high: number }[]
}

/** One edge into a node of the next row, from the line its source turns on. */
interface Pin {
  edge: number
  /** Where it comes down from its source. */
  top: number
  to: Spot
  offset: number
}

/** The edges of one node, or into one node, that turn on one line between two rows. */
interface Net {
  pins: Pin[]
  track: number
  /** Whether what it leads to is also reached straight, by a line it meets. */
  joins: boolean
}

function flatPoint(point: Point, direction: Direction): { a: number; c: number } {
  const { a, c } = flatten({ ...point, w: 0, h: 0 }, direction)
  return { a, c }
}

function pagePoint(a: number, c: number, direction: Direction): Point {
  switch (direction) {
    case 'right':
      return { x: a, y: c }
    case 'left':
      return { x: -a, y: c }
    case 'down':
      return { x: c, y: a }
    case 'up':
      return { x: c, y: -a }
  }
}

/** Every node with its row, which its own part of the page counts by itself. */
function spotsOf(page: Pick<PlacedPage, 'nodes' | 'edges'>, direction: Direction) {
  const spots = new Map<string, Spot>()
  const nodes = new Map(page.nodes.map((node) => [node.id, node]))
  for (const part of joined([...nodes.keys()], page.edges)) {
    const flats = part
      .map((id) => ({ node: nodes.get(id)!, ...flatten(nodes.get(id)!, direction) }))
      .sort((x, y) => x.a - y.a)
    const rooms: Spot['rooms'] = []
    let end = -Infinity
    for (const flat of flats) {
      if (flat.a > end && end > -Infinity) rooms.push({ low: end, high: flat.a })
      end = Math.max(end, flat.a + flat.la)
      spots.set(flat.node.id, { ...flat, mid: flat.c + flat.lc / 2, row: rooms.length, rooms })
    }
  }
  return spots
}

function foot(pin: Pin): number {
  return pin.to.mid + pin.offset
}

/** How far across a net reaches. */
function reach({ pins }: Net): { low: number; high: number } {
  const at = pins.flatMap((pin) => [pin.top, foot(pin)])
  return { low: Math.min(...at), high: Math.max(...at) }
}

/** Whether an edge comes down on the line another net comes down on. */
function runsOn(pin: Pin, other: Net): boolean {
  return other.pins.some(({ top }) => Math.abs(foot(pin) - top) < ON)
}

/** How many times two nets cross when `up` turns before `down`, far more when they run together. */
function crossings(up: Net, down: Net): number {
  const count = (at: number[], { low, high }: { low: number; high: number }): number =>
    [...new Set(at)].filter((c) => c > low + 1 && c < high - 1).length
  return (
    count(
      down.pins.map((pin) => pin.top),
      reach(up),
    ) +
    count(up.pins.map(foot), reach(down)) +
    (up.pins.some((pin) => runsOn(pin, down)) ? 100 : 0)
  )
}

function turns(net: Net): boolean {
  return net.pins.some((pin) => Math.abs(foot(pin) - pin.top) >= SHORT)
}

/** The nets, those that only lead to one and the same node made one. */
function gathered(nets: readonly Net[]): Net[] {
  const single = new Map<Spot, Net>()
  return nets.flatMap((net) => {
    if (net.pins.length > 1) return [net]
    const pin = net.pins[0]!
    const own = single.get(pin.to)
    if (!own) {
      single.set(pin.to, net)
      return [net]
    }
    own.pins.push(pin)
    return []
  })
}

/** The order in which the nets of one room turn, with the fewest crossings it finds. */
function sortNets(nets: Net[]): void {
  nets.sort((x, y) => x.pins[0]!.top - y.pins[0]!.top)
  if (nets.length > 80) return
  for (let pass = 0; pass < nets.length; pass++) {
    let moved = false
    for (let i = 1; i < nets.length; i++) {
      const [x, y] = [nets[i - 1]!, nets[i]!]
      if (crossings(y, x) >= crossings(x, y)) continue
      nets[i - 1] = y
      nets[i] = x
      moved = true
    }
    if (!moved) break
  }
}

/** Gives each net the first line on which it overlaps none before it; how many lines that takes. */
function track(nets: readonly Net[]): number {
  const laid: { net: Net; low: number; high: number }[] = []
  let count = 0
  for (const net of nets) {
    const { low, high } = reach(net)
    net.track = Math.max(
      0,
      ...laid.flatMap((one) =>
        one.low < high + 2 * ON && low < one.high + 2 * ON ? [one.net.track + 1] : [],
      ),
    )
    laid.push({ net, low, high })
    count = Math.max(count, net.track + 1)
  }
  return count
}

/** Where two nets would run together, those into one node come in beside its middle. */
function setApart(nets: readonly Net[]): boolean {
  const apart = new Set<Spot>()
  nets.forEach((up, i) => {
    for (const down of nets.slice(i + 1)) {
      for (const pin of up.pins) {
        if (runsOn(pin, down) && pin.to.node.shape !== 'decision') apart.add(pin.to)
      }
    }
  })
  for (const to of apart) {
    for (const side of [-1, 1]) {
      // The one that turns first comes down nearest to the middle.
      const own = nets.flatMap((net) => {
        const pins = net.pins.filter((p) => p.to === to && (p.top - to.mid) * side >= ON)
        return pins.length > 0 ? [pins] : []
      })
      const step = Math.min(TRACK, (to.lc * 0.35) / Math.max(1, own.length))
      own.forEach((pins, i) => {
        for (const pin of pins) pin.offset = side * step * (i + 1)
      })
    }
  }
  return apart.size > 0
}

/**
 * Where along a room each net turns. Without words they stand in its middle; with words, the nets
 * that part turn at its start and those that meet at its end, and the words stand between.
 */
function layNets(
  nets: readonly Net[],
  room: { low: number; high: number },
  words: number,
): Map<Net, number> {
  const low = room.low + STUB
  const high = room.high - TIP
  const early: Net[] = []
  const late: Net[] = []
  const into = new Map<Spot, number>()
  for (const { to } of nets.flatMap((net) => net.pins)) into.set(to, (into.get(to) ?? 0) + 1)
  for (const net of nets) {
    const meets = net.pins.every((pin) => pin.to === net.pins[0]!.to)
    const last = meets && (net.pins.length > 1 || into.get(net.pins[0]!.to)! > 1)
    ;(words > 0 && (last || net.joins) ? late : early).push(net)
  }
  sortNets(early)
  sortNets(late)
  if (setApart([...early, ...late])) {
    sortNets(early)
    sortNets(late)
  }
  const first = track(early)
  const second = track(late.toReversed())
  const steps = Math.max(0, first - 1) + Math.max(0, second - 1)
  const free = Math.max(high - low - words, ((high - low) * steps) / (steps + 1))
  const step = steps > 0 ? Math.min(TRACK, free / steps) : 0
  const start = words > 0 ? low : (low + high - step * (first - 1)) / 2
  return new Map([
    ...early.map((net) => [net, start + step * net.track] as const),
    ...late.map((net) => [net, high - step * net.track] as const),
  ])
}

/** The edges that lead on as trees, by their place in the page; the others are not in it. */
export function treeWays(
  page: Pick<PlacedPage, 'nodes' | 'edges' | 'direction'>,
  clear: (points: readonly Point[], edge: DiagramEdge) => boolean,
): Map<number, TreeWay> {
  const direction = page.direction ?? 'right'
  const side = TURNED[direction]
  const spots = spotsOf(page, direction)
  const byRow = new Map<Spot['rooms'], Spot[][]>()
  for (const spot of spots.values()) {
    const rows = byRow.get(spot.rooms) ?? []
    byRow.set(spot.rooms, rows)
    ;(rows[spot.row] ??= []).push(spot)
  }
  /** Whether a line may run along at `c` through the rows between two nodes. */
  const open = (from: Spot, to: Spot, c: number): boolean =>
    byRow
      .get(from.rooms)!
      .slice(from.row, to.row)
      .every((row) => row.every((n) => n === from || c <= n.c - CLOSE || c >= n.c + n.lc + CLOSE))

  const ways = new Map<number, TreeWay>()
  const seen = new Set<string>()
  const outs = new Map<Spot, { edge: number; to: Spot }[]>()
  page.edges.forEach((edge, i) => {
    const from = spots.get(edge.from)!
    const to = spots.get(edge.to)!
    if (from.rooms !== to.rooms || to.row <= from.row) return
    if (edge.route === 'line') return
    if ((edge.fromSide ?? side.end) !== side.end || (edge.toSide ?? side.start) !== side.start)
      return
    // A second edge between the same two would lie on the first.
    const key = `${edge.from} ${edge.to}`
    if (seen.has(key)) return
    seen.add(key)
    const own = outs.get(from)
    if (own) own.push({ edge: i, to })
    else outs.set(from, [{ edge: i, to }])
  })

  const nets = new Map<{ low: number; high: number }, Map<Spot, Net>>()
  const pin = (from: Spot, room: { low: number; high: number }, edge: number, to: Spot): void => {
    const here = nets.get(room) ?? new Map<Spot, Net>()
    nets.set(room, here)
    const net = here.get(from) ?? { pins: [], track: 0, joins: false }
    here.set(from, net)
    net.pins.push({ edge, top: from.mid, to, offset: 0 })
  }
  for (const [from, own] of outs) {
    let rest = own
    if (from.node.shape === 'decision' && own.length > 1) {
      const sorted = own.toSorted(
        (x, y) =>
          Math.min(x.to.row - from.row, 2) - Math.min(y.to.row - from.row, 2) ||
          Math.abs(x.to.mid - from.mid) - Math.abs(y.to.mid - from.mid),
      )
      rest = [sorted[0]!]
      const others = sorted.slice(1)
      for (const way of ['low', 'high'] as const) {
        const sign = way === 'low' ? -1 : 1
        const far = others
          .filter(({ to }) => (to.mid - from.mid) * sign >= from.lc / 2 + SHORT)
          .sort((x, y) => (y.to.mid - x.to.mid) * sign)[0]
        if (!far) continue
        const edge = page.edges[far.edge]!
        const start = port(from.node, side[way], 0)
        const end = port(far.to.node, side.start, 0)
        const turn = pagePoint(flatPoint(start, direction).a, far.to.mid, direction)
        const points = [start, turn, end]
        if (edge.fromSide || !open(from, far.to, far.to.mid) || !clear(points, edge)) continue
        ways.set(far.edge, { points, out: side[way], into: side.start })
      }
      rest.push(...others.filter(({ edge }) => !ways.has(edge)))
    }
    const next = rest.some(({ to }) => to.row === from.row + 1)
    for (const { edge, to } of rest) {
      const early = open(from, to, to.mid)
      const late = open(from, to, from.mid)
      const first = from.rooms[from.row]!
      // A long one turns with the others of its node, or else where it arrives.
      if (early && (next || !late)) pin(from, first, edge, to)
      else if (late) pin(from, from.rooms[to.row - 1]!, edge, to)
    }
  }

  for (const [room, here] of nets) {
    const own = gathered([...here.values()].filter(turns))
    const straight = [...here.values()].filter((net) => !turns(net))
    if (room.high - room.low < STUB + TIP) continue
    const ends = new Set(straight.flatMap((net) => net.pins.map((pin) => pin.to)))
    for (const net of own) net.joins = net.pins.length === 1 && ends.has(net.pins[0]!.to)
    // The words that stand in the room, but for those on a long line that turns alone.
    const upright = direction === 'right' || direction === 'left'
    const words = [...own, ...straight].flatMap((net) =>
      net.pins.flatMap(({ edge, to, top }) => {
        const { text } = page.edges[edge]!
        if (!text) return []
        const wide = Math.min(180, textWidth(text, LABEL_SIZE) + 12)
        const alone = net.pins.every((pin) => pin.edge === edge || pin.top !== top)
        if (alone && Math.abs(to.mid - top) > (upright ? 48 : wide + 32)) return []
        return [upright ? wide + 12 : 26]
      }),
    )
    const lines = layNets(own, room, Math.max(0, ...words))
    for (const net of [...own, ...straight]) {
      const at = lines.get(net) ?? 0
      for (const { edge, to, offset } of net.pins) {
        const line = page.edges[edge]!
        const from = spots.get(line.from)!
        let out = 0
        let into = offset
        const off = from.mid - to.mid
        if (offset === 0 && off !== 0 && Math.abs(off) < SHORT) {
          // A little off line: it goes straight, beside the middle of one of them.
          if (to.node.shape !== 'decision') into = off
          else if (from.node.shape !== 'decision') out = -off
        }
        const first = port(from.node, side.end, out)
        const last = port(to.node, side.start, into)
        const [a, b] = [flatPoint(first, direction).c, flatPoint(last, direction).c]
        const points =
          Math.abs(a - b) < SHORT
            ? [first, last]
            : [first, pagePoint(at, a, direction), pagePoint(at, b, direction), last]
        if (clear(points, line)) ways.set(edge, { points, out: side.end, into: side.start })
      }
    }
  }
  return ways
}
