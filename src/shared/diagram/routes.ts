// The ways edges take between nodes. An edge first tries the plain elbows a person would draw and
// takes the best that crosses nothing; when every one of them runs through a node, a search over
// the clear lines between the nodes finds the way around. Nothing here is stored: the same page
// always gives the same routes.

import type { Box, DiagramEdge, Direction, PlacedNode, PlacedPage, Side } from './format'
import { edgeKeys } from './format'
import { flatten } from './layout'
import { LABEL_SIZE, clipText, textWidth } from './measure'
import { OUT, type Point, STUB, center, port } from './ports'
import { SHORT, TURNED, type TreeWay, treeWays } from './trees'

export interface EdgePath {
  /** As `edgeKeys` names it. */
  key: string
  edge: DiagramEdge
  /** The corners, both ends included; a curve's four control points when `curved`. */
  points: Point[]
  curved: boolean
  /** Its words on one line and the box they stand in; null without words. */
  label: (Box & { text: string }) | null
}

/** How far a route keeps from the nodes it passes. */
const CLEAR = 14
/** Between edges that share a side. */
const SPREAD = 14
export const LABEL_HEIGHT = 20
const MAX_LABEL = 180

/** How far a line that comes back on the side it left by stands off, and the next one past it. */
const WIDE = [24, 36] as const

/** How wide the strips are that drawn lines are kept by. */
const STRIP = 8

const CROSSING = 900
const BEND = 26
/** Over another edge's words, which the line would run behind. */
const OVER_WORDS = 500
/** Over another edge. */
const OVER_LINE = 22
/** How near a lane's border a line counts as lying on it, and what each point of that costs. */
const BORDER = 8
const ON_BORDER = 3
/** What a way may cost beyond its length before a better one is searched for. */
const POOR = 60
/** The most lines the search looks along in all, over a page; past it an edge takes its best elbow. */
const SEARCH_BUDGET = 1_500_000

/** The most edges on a page whose ways are also weighed by what they cross and searched again. */
const FINE_EDGES = 160

function crosses(a: Point, b: Point, box: Box, clear: number): boolean {
  return (
    Math.max(a.x, b.x) > box.x - clear &&
    Math.min(a.x, b.x) < box.x + box.w + clear &&
    Math.max(a.y, b.y) > box.y - clear &&
    Math.min(a.y, b.y) < box.y + box.h + clear
  )
}

/** Whether a slanted line meets a box, by the part of it left inside each of the box's sides. */
function cuts(a: Point, b: Point, box: Box): boolean {
  let from = 0
  let to = 1
  for (const [p, d, low, high] of [
    [a.x, b.x - a.x, box.x, box.x + box.w],
    [a.y, b.y - a.y, box.y, box.y + box.h],
  ] as const) {
    if (d === 0) {
      if (p <= low || p >= high) return false
      continue
    }
    const t0 = (low - p) / d
    const t1 = (high - p) / d
    from = Math.max(from, Math.min(t0, t1))
    to = Math.min(to, Math.max(t0, t1))
  }
  return from < to
}

/** Without points that repeat or lie on the way between their neighbours. */
function tidy(points: readonly Point[]): Point[] {
  const out: Point[] = []
  for (const point of points) {
    const last = out.at(-1)
    if (last && Math.abs(last.x - point.x) < 0.01 && Math.abs(last.y - point.y) < 0.01) continue
    const before = out.at(-2)
    if (
      last &&
      before &&
      ((Math.abs(before.x - last.x) < 0.01 &&
        Math.abs(last.x - point.x) < 0.01 &&
        (last.y - before.y) * (point.y - last.y) > 0) ||
        (Math.abs(before.y - last.y) < 0.01 &&
          Math.abs(last.y - point.y) < 0.01 &&
          (last.x - before.x) * (point.x - last.x) > 0))
    ) {
      out[out.length - 1] = point
      continue
    }
    out.push(point)
  }
  return out
}

/** How long a level or upright line is. */
function span(a: Point, b: Point): number {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y)
}

function lengthCost(points: readonly Point[]): number {
  let cost = (points.length - 2) * BEND
  for (let i = 1; i < points.length; i++) {
    cost += Math.abs(points[i]!.x - points[i - 1]!.x) + Math.abs(points[i]!.y - points[i - 1]!.y)
  }
  return cost
}

interface Line {
  a: Point
  b: Point
  /** The edge's ends: lines of edges that share one may lie on each other. */
  from: string
  to: string
  edge?: DiagramEdge
}

/** Whether a line crosses another, one of them level and the other upright. */
function over(a: Point, b: Point, line: Line): boolean {
  const level = a.y === b.y
  if (level === (line.a.y === line.b.y)) return false
  const [p, q, r, t] = level ? [a, b, line.a, line.b] : [line.a, line.b, a, b]
  return (
    r.x > Math.min(p.x, q.x) &&
    r.x < Math.max(p.x, q.x) &&
    p.y > Math.min(r.y, t.y) &&
    p.y < Math.max(r.y, t.y)
  )
}

export interface Zone extends Box {
  has: ReadonlySet<string>
}

/** How much of a level or upright line lies in a box or along its edge. */
function inside(a: Point, b: Point, box: Box, near: number): number {
  if (!crosses(a, b, box, near)) return 0
  const x = Math.min(Math.max(a.x, b.x), box.x + box.w) - Math.max(Math.min(a.x, b.x), box.x)
  const y = Math.min(Math.max(a.y, b.y), box.y + box.h) - Math.max(Math.min(a.y, b.y), box.y)
  return Math.max(0, x) + Math.max(0, y)
}

class Router {
  private readonly nodes: Map<string, PlacedNode>
  private readonly solid: PlacedNode[]
  private readonly borders: Line[]
  /** The lines drawn so far that run level or upright, by which strip of the page they run in. */
  private readonly drawn = {
    level: new Map<number, Line[]>(),
    upright: new Map<number, Line[]>(),
  }
  private budget = SEARCH_BUDGET
  /** The words of the other edges, once they have their places. */
  words: readonly Box[] = []
  /** Groups, each with the nodes in it: a line that belongs to neither end's group goes around. */
  zones: readonly Zone[] = []

  constructor(
    page: { nodes: readonly PlacedNode[] },
    /** Whether the page is small enough to weigh what a way crosses. */
    private readonly fine: boolean,
    /** Whether the page has no lanes, where a line has no short bends. */
    private readonly plain: boolean,
  ) {
    this.nodes = new Map(page.nodes.map((node) => [node.id, node]))
    this.solid = page.nodes.filter((node) => node.shape !== 'lane')
    this.borders = page.nodes
      .filter((node) => node.shape === 'lane')
      .flatMap((lane) => borders(lane).map(([a, b]) => ({ a, b, from: '', to: '' })))
  }

  node(id: string): PlacedNode {
    return this.nodes.get(id)!
  }

  /** What an edge must go around: every node but its ends, and but what covers its ends. */
  private around(edge: DiagramEdge, start: Point, end: Point): PlacedNode[] {
    const holds = (box: Box, p: Point): boolean =>
      p.x > box.x && p.x < box.x + box.w && p.y > box.y && p.y < box.y + box.h
    return this.solid.filter(
      (node) =>
        node.id !== edge.from && node.id !== edge.to && !holds(node, start) && !holds(node, end),
    )
  }

  /** What a way costs from its `least` on, or more than `most` once it is past that. */
  private cost(
    points: readonly Point[],
    edge: DiagramEdge,
    around: readonly Box[],
    least: number,
    most: number,
  ): number {
    let cost = least
    const ends = [this.node(edge.from), this.node(edge.to)].filter((n) => n.shape !== 'lane')
    // Room for the arrowhead, and for the line to be seen leaving.
    if (points.length > 2) {
      for (const [a, b] of [
        [points[0]!, points[1]!],
        [points.at(-1)!, points.at(-2)!],
      ] as const) {
        if (span(a, b) < CLEAR) cost += 200
      }
    }
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]!
      const b = points[i]!
      if (cost >= most) return cost
      if (this.plain && span(a, b) < SHORT) cost += 200
      for (const box of around) {
        if (crosses(a, b, box, 0)) cost += CROSSING
        else if (crosses(a, b, box, CLEAR - 4)) {
          // On a page without lanes it does not run along the very edge of one either.
          cost += this.plain && crosses(a, b, box, CLEAR / 2) ? 300 : 60
        }
      }
      // Back through the node it left, or through the one it reaches.
      for (const box of ends) if (crosses(a, b, box, -1)) cost += CROSSING
      cost += this.nuisance(a, b, edge)
    }
    return cost
  }

  /** What a line costs for what it lies on or runs over, nodes aside. */
  private nuisance(a: Point, b: Point, edge: DiagramEdge): number {
    let cost = 0
    for (const line of this.beside(a, b)) {
      const shared = line.from === edge.from || line.to === edge.to
      cost += this.together(a, b, line, 5) * (shared ? 0.1 : 3)
    }
    for (const border of this.borders) cost += this.together(a, b, border, BORDER) * ON_BORDER
    for (const box of this.words) if (crosses(a, b, box, 3)) cost += OVER_WORDS
    for (const zone of this.zones) {
      if (!zone.has.has(edge.from) && !zone.has.has(edge.to)) cost += inside(a, b, zone, 6) * 3
      for (const [p, q] of borders(zone)) {
        cost += this.together(a, b, { a: p, b: q, from: '', to: '' }, BORDER) * ON_BORDER
      }
    }
    if (this.fine) {
      // Only the strips of the other way that it runs through can hold a line it crosses.
      const flat = a.y === b.y
      const strips = flat ? this.drawn.upright : this.drawn.level
      const [p, q] = flat ? [a.x, b.x] : [a.y, b.y]
      const last = Math.floor(Math.max(p, q) / STRIP)
      for (let at = Math.floor(Math.min(p, q) / STRIP); at <= last; at++) {
        for (const line of strips.get(at) ?? []) {
          if (over(a, b, line)) cost += this.plain ? OVER_LINE * 8 : OVER_LINE
        }
      }
    }
    return cost
  }

  /** The drawn lines that run the way `a` to `b` does, close enough to lie on it. */
  private beside(a: Point, b: Point): Line[] {
    const way = a.y === b.y ? 'level' : a.x === b.x ? 'upright' : null
    if (!way) return []
    const strip = Math.floor((way === 'level' ? a.y : a.x) / STRIP)
    return [strip - 1, strip, strip + 1].flatMap((at) => this.drawn[way].get(at) ?? [])
  }

  /** How far two level or upright lines run on top of each other. */
  private together(a: Point, b: Point, line: Line, near: number): number {
    if (a.y === b.y && line.a.y === line.b.y && Math.abs(a.y - line.a.y) < near) {
      return Math.max(
        0,
        Math.min(Math.max(a.x, b.x), Math.max(line.a.x, line.b.x)) -
          Math.max(Math.min(a.x, b.x), Math.min(line.a.x, line.b.x)),
      )
    }
    if (a.x === b.x && line.a.x === line.b.x && Math.abs(a.x - line.a.x) < near) {
      return Math.max(
        0,
        Math.min(Math.max(a.y, b.y), Math.max(line.a.y, line.b.y)) -
          Math.max(Math.min(a.y, b.y), Math.min(line.a.y, line.b.y)),
      )
    }
    return 0
  }

  /** The elbows from one side to another: straight over the middle, or round either end. */
  private elbows(
    start: Point,
    out: Side,
    end: Point,
    into: Side,
    from: Box,
    to: Box,
    stub = STUB,
  ): Point[][] {
    const a = { x: start.x + OUT[out].x * stub, y: start.y + OUT[out].y * stub }
    const b = { x: end.x + OUT[into].x * stub, y: end.y + OUT[into].y * stub }
    const ways: Point[][] = []
    const level = OUT[out].x !== 0
    const flat = OUT[into].x !== 0
    if (level && flat) {
      const xs = [
        (a.x + b.x) / 2,
        a.x,
        b.x,
        (a.x + b.x) / 2 + 24,
        (a.x + b.x) / 2 - 24,
        Math.min(from.x, to.x) - STUB - 8,
        Math.max(from.x + from.w, to.x + to.w) + STUB + 8,
      ]
      for (const x of xs)
        ways.push([
          { x, y: a.y },
          { x, y: b.y },
        ])
      const ys = [
        (a.y + b.y) / 2,
        Math.min(from.y, to.y) - STUB - 8,
        Math.max(from.y + from.h, to.y + to.h) + STUB + 8,
      ]
      for (const y of ys) ways.push([a, { x: a.x, y }, { x: b.x, y }, b])
    } else if (!level && !flat) {
      const ys = [
        (a.y + b.y) / 2,
        a.y,
        b.y,
        (a.y + b.y) / 2 + 24,
        (a.y + b.y) / 2 - 24,
        Math.min(from.y, to.y) - STUB - 8,
        Math.max(from.y + from.h, to.y + to.h) + STUB + 8,
      ]
      for (const y of ys)
        ways.push([
          { x: a.x, y },
          { x: b.x, y },
        ])
      const xs = [
        (a.x + b.x) / 2,
        Math.min(from.x, to.x) - STUB - 8,
        Math.max(from.x + from.w, to.x + to.w) + STUB + 8,
      ]
      for (const x of xs) ways.push([a, { x, y: a.y }, { x, y: b.y }, b])
    } else {
      ways.push([level ? { x: b.x, y: a.y } : { x: a.x, y: b.y }])
      ways.push([a, level ? { x: a.x, y: b.y } : { x: b.x, y: a.y }, b])
    }
    return ways
      .map((way) => tidy([start, ...way, end]))
      .filter((points) => {
        // The first line leaves the way its side faces, and the last one arrives from outside.
        const first = points[1]!
        const last = points.at(-2)!
        return (
          (first.x - start.x) * OUT[out].x + (first.y - start.y) * OUT[out].y > 1 &&
          (last.x - end.x) * OUT[into].x + (last.y - end.y) * OUT[into].y > 1
        )
      })
  }

  /** The best plain elbow over the sides an edge may use, with those sides. */
  best(
    edge: DiagramEdge,
    outs: readonly Side[],
    intos: readonly Side[],
    offsets: { out: number; into: number },
    used?: ReadonlyMap<string, number>,
  ): { points: Point[]; out: Side; into: Side; clear: boolean; poor: boolean } {
    const from = this.node(edge.from)
    const to = this.node(edge.to)
    const ways: { points: Point[]; out: Side; into: Side; around: Box[]; least: number }[] = []
    for (const out of outs) {
      const start = port(from, out, offsets.out)
      for (const into of intos) {
        const end = port(to, into, offsets.into)
        const around = this.around(edge, start, end)
        const crowd = used
          ? this.crowded(from, out, 'out', used) + this.crowded(to, into, 'into', used)
          : 0
        for (const points of this.elbows(start, out, end, into, from, to)) {
          ways.push({ points, out, into, around, least: crowd + lengthCost(points) })
        }
        if (!this.plain || out !== into) continue
        // From a side to the same side it stands off a little further, where there is room.
        for (const way of ways) if (way.out === out && way.into === into) way.least += 40
        for (const stub of WIDE) {
          for (const points of this.elbows(start, out, end, into, from, to, stub)) {
            ways.push({ points, out, into, around, least: crowd + lengthCost(points) })
          }
        }
      }
    }
    // The shortest first, so the rest need no look once they are longer than the best is dear.
    ways.sort((a, b) => a.least - b.least)
    let best: { points: Point[]; out: Side; into: Side; cost: number } | null = null
    for (const { points, out, into, around, least } of ways) {
      if (best && least >= best.cost) break
      const cost = this.cost(points, edge, around, least, best?.cost ?? Infinity)
      if (!best || cost < best.cost) best = { points, out, into, cost }
    }
    if (!best) {
      const out = outs[0]!
      const into = intos[0]!
      const start = port(from, out, offsets.out)
      const end = port(to, into, offsets.into)
      return {
        points: tidy([start, { x: end.x, y: start.y }, end]),
        out,
        into,
        clear: false,
        poor: true,
      }
    }
    const poor = this.price(best.points, edge) - lengthCost(best.points) > POOR
    return { ...best, clear: this.clear(best.points, edge), poor }
  }

  /** What a way costs in all, to tell the better of two. */
  price(points: readonly Point[], edge: DiagramEdge): number {
    const around = this.around(edge, points[0]!, points.at(-1)!)
    return this.cost(points, edge, around, lengthCost(points), Infinity)
  }

  /**
   * What it costs to share a side: a decision's ways out part at its corners, and one line comes
   * in where others go out only when there is no better place.
   */
  private crowded(
    node: PlacedNode,
    side: Side,
    end: 'out' | 'into',
    used: ReadonlyMap<string, number>,
  ): number {
    const same = used.get(`${end} ${side} ${node.id}`) ?? 0
    const other = used.get(`${end === 'out' ? 'into' : 'out'} ${side} ${node.id}`) ?? 0
    const decision = node.shape === 'decision'
    return same * (decision ? 120 : 12) + (other > 0 ? (decision ? 420 : 70) : 0)
  }

  clear(points: readonly Point[], edge: DiagramEdge): boolean {
    const around = this.around(edge, points[0]!, points.at(-1)!)
    return points.every((b, i) => {
      if (i === 0) return true
      const a = points[i - 1]!
      return !around.some((box) => cuts(a, b, box))
    })
  }

  /**
   * The cheapest way over the clear lines beside the nodes, or null when there is none or the
   * page has used up its search.
   */
  search(edge: DiagramEdge, out: Side, into: Side, offsets: { out: number; into: number }) {
    const start = port(this.node(edge.from), out, offsets.out)
    const end = port(this.node(edge.to), into, offsets.into)
    const around = this.around(edge, start, end)
    // Its own ends are in the way too, once it has left them.
    const ends = [this.node(edge.from), this.node(edge.to)].filter((n) => n.shape !== 'lane')
    const boxes = [...around, ...ends]
    const a = { x: start.x + OUT[out].x * CLEAR, y: start.y + OUT[out].y * CLEAR }
    const b = { x: end.x + OUT[into].x * CLEAR, y: end.y + OUT[into].y * CLEAR }
    const sorted = (values: number[]): number[] => [...new Set(values)].sort((p, q) => p - q)
    const beside = [...boxes, ...this.words, ...this.zones]
    const xs = sorted([a.x, b.x, ...beside.flatMap((n) => [n.x - CLEAR, n.x + n.w + CLEAR])])
    const ys = sorted([a.y, b.y, ...beside.flatMap((n) => [n.y - CLEAR, n.y + n.h + CLEAR])])
    const wide = xs.length
    const count = wide * ys.length
    if (this.budget < count) return null
    // The nodes across each of the lines, looked up once.
    const acrossRow: Box[][] = []
    const acrossCol: Box[][] = []
    const blocked = (p: Point, q: Point, row: number, col: number): boolean => {
      const near =
        p.y === q.y
          ? (acrossRow[row] ??= boxes.filter((n) => p.y > n.y && p.y < n.y + n.h))
          : (acrossCol[col] ??= boxes.filter((n) => p.x > n.x && p.x < n.x + n.w))
      this.budget -= 1
      return near.some((box) => crosses(p, q, box, 0))
    }
    // A state is a crossing of two lines and which way it was reached: 0 level, 1 upright.
    const at = (i: number): Point => ({
      x: xs[(i >> 1) % wide]!,
      y: ys[Math.floor((i >> 1) / wide)]!,
    })
    const cell = (p: Point): number => ys.indexOf(p.y) * wide + xs.indexOf(p.x)
    const first = cell(a) * 2 + (OUT[out].x === 0 ? 1 : 0)
    const goal = cell(b)
    const cost = new Float64Array(count * 2).fill(Infinity)
    const came = new Int32Array(count * 2).fill(-1)
    cost[first] = 0
    const heap = new Heap()
    // The least that is left from a crossing, which leads the search to its end.
    const left = (p: Point): number => Math.abs(p.x - b.x) + Math.abs(p.y - b.y)
    heap.push(first, left(a))
    for (;;) {
      const state = heap.pop()
      if (state === undefined || this.budget <= 0) return null
      if (state.id >> 1 === goal) {
        const points = [end, b]
        for (let i = state.id; i >= 0; i = came[i]!) {
          points.push(at(i))
        }
        return tidy([...points, start].reverse())
      }
      const p = at(state.id)
      const spent = cost[state.id]!
      if (state.cost > spent + left(p) + 0.001) continue
      const col = (state.id >> 1) % wide
      const row = Math.floor((state.id >> 1) / wide)
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        const x = xs[col + dx]
        const y = ys[row + dy]
        if (x === undefined || y === undefined) continue
        const q = { x, y }
        const way = dx === 0 ? 1 : 0
        const id = ((row + dy) * wide + col + dx) * 2 + way
        const least =
          spent + Math.abs(x - p.x) + Math.abs(y - p.y) + (way === (state.id & 1) ? 0 : BEND)
        if (least >= cost[id]! || blocked(p, q, row, col)) continue
        const next = least + this.nuisance(p, q, edge)
        if (next >= cost[id]!) continue
        cost[id] = next
        came[id] = state.id
        heap.push(id, next + left(q))
      }
    }
  }

  /** A way without the short bends that can be drawn straight, by moving one of the lines beside. */
  smooth(points: Point[], edge: DiagramEdge): Point[] {
    let out = points
    for (let i = 1; i + 2 < out.length; i++) {
      const [a, b] = [out[i]!, out[i + 1]!]
      if (span(a, b) >= SHORT) continue
      const level = a.y === b.y
      const moved = (from: number, to: number, by: Point): Point[] =>
        tidy(
          out.map((p, n) =>
            n < from || n > to ? p : level ? { x: by.x, y: p.y } : { x: p.x, y: by.y },
          ),
        )
      // The line before it moves onto the one after, or the other way; the ends hold still.
      const tries = [
        ...(i > 1 ? [moved(i - 1, i, b)] : []),
        ...(i + 3 < out.length ? [moved(i + 1, i + 2, a)] : []),
      ].filter((way) => this.clear(way, edge))
      const best = tries.sort((x, y) => this.price(x, edge) - this.price(y, edge))[0]
      if (!best) continue
      out = best
      i = 0
    }
    return out
  }

  draw(edge: DiagramEdge, points: readonly Point[]): void {
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]!
      const b = points[i]!
      const way = a.y === b.y ? 'level' : a.x === b.x ? 'upright' : null
      if (!way) continue
      const at = Math.floor((way === 'level' ? a.y : a.x) / STRIP)
      const lines = this.drawn[way].get(at)
      const line = { a, b, from: edge.from, to: edge.to, edge }
      if (lines) lines.push(line)
      else this.drawn[way].set(at, [line])
    }
  }

  /** Takes back the lines of one edge, or of all. */
  forget(edge?: DiagramEdge): void {
    for (const strips of [this.drawn.level, this.drawn.upright]) {
      for (const [at, lines] of strips) {
        const kept = edge ? lines.filter((line) => line.edge !== edge) : []
        if (kept.length > 0) strips.set(at, kept)
        else strips.delete(at)
      }
    }
  }
}

class Heap {
  private readonly items: { id: number; cost: number }[] = []

  push(id: number, cost: number): void {
    const items = this.items
    let i = items.push({ id, cost }) - 1
    while (i > 0) {
      const up = (i - 1) >> 1
      if (items[up]!.cost <= items[i]!.cost) break
      ;[items[up], items[i]] = [items[i]!, items[up]!]
      i = up
    }
  }

  pop(): { id: number; cost: number } | undefined {
    const items = this.items
    const top = items[0]
    const last = items.pop()
    if (top === undefined || last === undefined || items.length === 0) return top
    items[0] = last
    for (let i = 0; ;) {
      let least = i
      for (const child of [2 * i + 1, 2 * i + 2]) {
        if (child < items.length && items[child]!.cost < items[least]!.cost) least = child
      }
      if (least === i) return top
      ;[items[least], items[i]] = [items[i]!, items[least]!]
      i = least
    }
  }
}

function borders(box: Box): [Point, Point][] {
  const right = box.x + box.w
  const bottom = box.y + box.h
  return [
    [
      { x: box.x, y: box.y },
      { x: right, y: box.y },
    ],
    [
      { x: box.x, y: bottom },
      { x: right, y: bottom },
    ],
    [
      { x: box.x, y: box.y },
      { x: box.x, y: bottom },
    ],
    [
      { x: right, y: box.y },
      { x: right, y: bottom },
    ],
  ]
}

function selfLoop(node: PlacedNode, n: number): Point[] {
  const start = port(node, 'right', 0)
  const end = port(node, 'top', 0)
  const x = node.x + node.w + STUB + n * 10
  const y = node.y - STUB - n * 10
  return [start, { x, y: start.y }, { x, y }, { x: end.x, y }, end]
}

function curvePoint(p: readonly Point[], t: number): Point {
  const u = 1 - t
  const mix = (a: number, b: number, c: number, d: number): number =>
    u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d
  return {
    x: mix(p[0]!.x, p[1]!.x, p[2]!.x, p[3]!.x),
    y: mix(p[0]!.y, p[1]!.y, p[2]!.y, p[3]!.y),
  }
}

/** A curve as short straight lines, to test and to label it. */
export function curveLines(points: readonly Point[]): Point[] {
  return Array.from({ length: 17 }, (_, i) => curvePoint(points, i / 16))
}

function sideTo(node: PlacedNode, other: PlacedNode): Side {
  const a = center(node)
  const b = center(other)
  const dx = b.x - a.x
  const dy = b.y - a.y
  return Math.abs(dx) * node.h >= Math.abs(dy) * node.w
    ? dx >= 0
      ? 'right'
      : 'left'
    : dy >= 0
      ? 'bottom'
      : 'top'
}

const ALL: readonly Side[] = ['right', 'bottom', 'left', 'top']

/** Whether an edge leads back against the way the page reads. */
function leadsBack(router: Router, edge: DiagramEdge, direction: Direction): boolean {
  const from = flatten(router.node(edge.from), direction)
  const to = flatten(router.node(edge.to), direction)
  return to.a + to.la <= from.a
}

/**
 * The sides an edge that is in no tree may use on a page without lanes. One that leads back goes
 * from side to side, and one that leads on never leaves backwards.
 */
function sidesOf(
  page: Pick<PlacedPage, 'nodes' | 'edges' | 'direction'>,
  router: Router,
  edge: DiagramEdge,
  at: number,
  used: ReadonlyMap<string, number>,
): { outs: readonly Side[]; intos: readonly Side[] } {
  const direction = page.direction ?? 'right'
  const { start, end, low, high } = TURNED[direction]
  const from = flatten(router.node(edge.from), direction)
  const to = flatten(router.node(edge.to), direction)
  const beside = { outs: [high, low], intos: [high, low] }
  if (leadsBack(router, edge, direction)) {
    // Where the ways out of a decision take both its sides, it comes in with what leads there.
    const taken = [high, low].every((side) => used.has(`out ${side} ${edge.to}`))
    return router.node(edge.to).shape === 'decision' && taken
      ? { outs: [high, low], intos: [high, low, start] }
      : beside
  }
  if (from.a + from.la > to.a) return { outs: ALL, intos: ALL }
  // The second edge between the same two would lie on the first.
  const twin = page.edges.findIndex((other) => other.from === edge.from && other.to === edge.to)
  if (twin !== at) return beside
  const straight = router.best(edge, [end], [start], { out: 0, into: 0 })
  if (straight.clear && !straight.poor && straight.points.length <= 4) {
    return { outs: [end], intos: [start] }
  }
  return { outs: [end, high, low], intos: [start, high, low] }
}

/** Every edge of the page with the way it takes. */
export function routeEdges(
  page: Pick<PlacedPage, 'nodes' | 'edges' | 'direction'>,
  apart = false,
  zones: readonly Zone[] = [],
): EdgePath[] {
  const fine = page.edges.length <= FINE_EDGES
  const plain = page.nodes.every((node) => node.shape !== 'lane')
  const router = new Router(page, fine, plain)
  router.zones = zones
  const trees =
    plain && !apart
      ? treeWays(page, (points, edge) => router.clear(points, edge))
      : new Map<number, TreeWay>()
  const drawTrees = (): void => {
    for (const [i, { points }] of trees) router.draw(page.edges[i]!, points)
  }
  const keys = edgeKeys(page.edges)
  // First each edge alone, to learn which sides it uses.
  const used = new Map<string, number>()
  const use = (edge: DiagramEdge, { out, into }: { out: Side; into: Side }): void => {
    for (const at of [`out ${out} ${edge.from}`, `into ${into} ${edge.to}`]) {
      used.set(at, (used.get(at) ?? 0) + 1)
    }
  }
  for (const [i, tree] of trees) use(page.edges[i]!, tree)
  drawTrees()
  const free = page.edges.map(() => ({ outs: ALL, intos: ALL }))
  const sides: ({ points: Point[]; out: Side; into: Side } | null)[] = page.edges.map(() => null)
  // On a page without lanes those that lead back come last, to the sides the others leave free.
  const late = page.edges.map((edge) => plain && leadsBack(router, edge, page.direction ?? 'right'))
  const all = [...page.edges.keys()]
  for (const i of [...all.filter((n) => !late[n]), ...all.filter((n) => late[n])]) {
    const edge = page.edges[i]!
    if (edge.from === edge.to) continue
    const open = plain ? sidesOf(page, router, edge, i, used) : { outs: ALL, intos: ALL }
    if (edge.fromSide) open.outs = [edge.fromSide]
    if (edge.toSide) open.intos = [edge.toSide]
    free[i] = open
    const tree = trees.get(i)
    sides[i] = tree ?? null
    if (tree) continue
    const found = router.best(edge, open.outs, open.intos, { out: 0, into: 0 }, used)
    sides[i] = found
    use(edge, found)
    router.draw(edge, found.points)
  }
  router.forget()
  drawTrees()

  // Then those that share a side are set apart, in the order of where they go.
  const shared = new Map<string, { edge: number; end: 'out' | 'into'; toward: number }[]>()
  sides.forEach((side, i) => {
    if (!side || trees.has(i)) return
    const edge = page.edges[i]!
    for (const end of ['out', 'into'] as const) {
      const id = end === 'out' ? edge.from : edge.to
      const upright = OUT[side[end]].x !== 0
      // Where it turns to after leaving, or comes from before arriving.
      const points = end === 'out' ? side.points : side.points.toReversed()
      const turn = points[2] ?? points[1]!
      const own = center(router.node(id))
      const at = `${side[end]} ${id}`
      // The sooner it turns, the further out it stands, so that no two cross right there.
      const first = Math.abs(points[1]!.x - points[0]!.x) + Math.abs(points[1]!.y - points[0]!.y)
      const toward = Math.sign(Math.round(upright ? turn.y - own.y : turn.x - own.x)) / (1 + first)
      shared.set(at, [...(shared.get(at) ?? []), { edge: i, end, toward }])
    }
  })
  const offsets = page.edges.map(() => ({ out: 0, into: 0 }))
  for (const [at, ends] of shared) {
    const [side, id] = at.split(' ') as [Side, string]
    const node = router.node(id)
    if (ends.length < 2 || node.shape === 'decision') continue
    const length = OUT[side].x !== 0 ? node.h : node.w
    const step = Math.min(SPREAD, (length * 0.7) / (ends.length - 1))
    ends.sort((a, b) => a.toward - b.toward || a.edge - b.edge)
    // One that goes straight on stays in the middle, and the others stand beside it.
    const straight = ends.findIndex((end) => end.toward === 0)
    const middle = straight >= 0 ? straight : (ends.length - 1) / 2
    ends.forEach((end, i) => {
      offsets[end.edge]![end.end] = (i - middle) * step
    })
  }

  // Two sides that face each other a little off line are joined straight.
  page.edges.forEach((edge, i) => {
    const side = sides[i]
    if (
      !side ||
      trees.has(i) ||
      OUT[side.out].x !== -OUT[side.into].x ||
      OUT[side.out].y !== -OUT[side.into].y
    ) {
      return
    }
    const from = router.node(edge.from)
    const to = router.node(edge.to)
    const upright = OUT[side.out].x !== 0
    const offset = offsets[i]!
    const own = center(from)
    const other = center(to)
    const off = upright
      ? own.y + offset.out - (other.y + offset.into)
      : own.x + offset.out - (other.x + offset.into)
    if (off === 0) return
    for (const end of ['into', 'out'] as const) {
      const node = end === 'into' ? to : from
      const alone = shared.get(`${side[end]} ${node.id}`)!.length === 1
      const next = offset[end] + (end === 'into' ? off : -off)
      const half = (upright ? node.h : node.w) / 2
      if (!alone || node.shape === 'decision' || Math.abs(next) > half * 0.6) continue
      offset[end] = next
      return
    }
  })

  const elbow = (
    edge: DiagramEdge,
    side: { out: Side; into: Side },
    offset: { out: number; into: number },
  ): Point[] => {
    const short = router.best(edge, [side.out], [side.into], offset)
    if (short.clear && !(short.poor && fine)) return short.points
    const from = router.node(edge.from)
    const to = router.node(edge.to)
    const found =
      router.search(edge, side.out, side.into, offset) ??
      (short.clear
        ? null
        : router.search(edge, edge.fromSide ?? sideTo(from, to), edge.toSide ?? sideTo(to, from), {
            out: 0,
            into: 0,
          }))
    if (!found) return short.points
    return !short.clear || router.price(found, edge) < router.price(short.points, edge)
      ? found
      : short.points
  }
  const way: typeof elbow = (edge, side, offset) => {
    const points = elbow(edge, side, offset)
    return plain ? router.smooth(points, edge) : points
  }

  const loops = new Map<string, number>()
  const paths = page.edges.map((edge, i): Omit<EdgePath, 'label'> => {
    const key = keys[i]!
    const from = router.node(edge.from)
    const to = router.node(edge.to)
    const side = sides[i]
    if (!side) {
      const n = loops.get(edge.from) ?? 0
      loops.set(edge.from, n + 1)
      const points = selfLoop(from, n)
      router.draw(edge, points)
      return { key, edge, points, curved: false }
    }
    const offset = offsets[i]!
    if (edge.route === 'line') {
      const points = [
        port(from, edge.fromSide ?? sideTo(from, to), edge.fromSide ? offset.out : 0),
        port(to, edge.toSide ?? sideTo(to, from), edge.toSide ? offset.into : 0),
      ]
      if (router.clear(points, edge)) {
        router.draw(edge, points)
        return { key, edge, points, curved: false }
      }
    }
    if (edge.route === 'curve') {
      const start = port(from, side.out, offset.out)
      const end = port(to, side.into, offset.into)
      const pull = Math.max(30, Math.hypot(end.x - start.x, end.y - start.y) * 0.4)
      const points = [
        start,
        { x: start.x + OUT[side.out].x * pull, y: start.y + OUT[side.out].y * pull },
        { x: end.x + OUT[side.into].x * pull, y: end.y + OUT[side.into].y * pull },
        end,
      ]
      if (router.clear(curveLines(points), edge)) return { key, edge, points, curved: true }
    }
    const tree = trees.get(i)
    if (tree) return { key, edge, points: tree.points, curved: false }
    const points = way(edge, side, offset)
    router.draw(edge, points)
    return { key, edge, points, curved: false }
  })

  const solid = page.nodes.filter((node) => node.shape !== 'lane')
  const lines = paths.map((path) => (path.curved ? curveLines(path.points) : path.points))
  const labels: EdgePath['label'][] = paths.map(() => null)
  const label = (i: number): void => {
    const { text } = paths[i]!.edge
    const taken = labels.filter((other, n) => other !== null && n !== i) as Box[]
    if (text) labels[i] = placeLabel(text, i, lines, solid, taken)
  }
  paths.forEach((_, i) => label(i))
  // Then the edges that run behind the words of another go around them.
  for (let round = 0; fine && round < 3; round++) {
    let moved = false
    paths.forEach((path, i) => {
      const words = labels.filter((other, n): other is Box & { text: string } =>
        n === i ? false : other !== null,
      )
      const side = sides[i]
      const runs = path.points.some(
        (b, n) => n > 0 && words.some((box) => cuts(path.points[n - 1]!, b, box)),
      )
      if (!runs || !side || path.curved || path.edge.route === 'line') return
      router.forget(path.edge)
      router.words = words
      let points = way(path.edge, side, offsets[i]!)
      // Or it leaves or arrives on another side.
      const { outs, intos } = free[i]!
      const round = trees.has(i)
        ? points
        : router.best(path.edge, outs, intos, { out: 0, into: 0 }, used).points
      if (router.price(round, path.edge) + POOR < router.price(points, path.edge)) points = round
      if (
        router.price(points, path.edge) < router.price(path.points, path.edge) &&
        (router.clear(points, path.edge) || !router.clear(path.points, path.edge))
      ) {
        path.points = points
        lines[i] = points
        label(i)
        moved = true
      }
      router.draw(path.edge, path.points)
    })
    if (!moved) break
    paths.forEach((_, i) => label(i))
  }
  return paths.map((path, i) => ({ ...path, label: labels[i]! }))
}

/** Where an edge's words stand: on its longest clear stretch, off nodes and other words. */
function placeLabel(
  words: string,
  at: number,
  lines: readonly (readonly Point[])[],
  solid: readonly Box[],
  taken: readonly Box[],
): Box & { text: string } {
  const text = clipText(words, MAX_LABEL, LABEL_SIZE)
  const w = Math.ceil(textWidth(text, LABEL_SIZE)) + 12
  const h = LABEL_HEIGHT
  const points = lines[at]!
  let best: Box = { x: 0, y: 0, w, h }
  let least = Infinity
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!
    const b = points[i]!
    const level = Math.abs(a.x - b.x) >= Math.abs(a.y - b.y)
    const length = Math.hypot(a.x - b.x, a.y - b.y)
    for (const t of [0.5, 0.35, 0.65, 0.25, 0.75, 0.15, 0.85]) {
      const box = {
        x: a.x + (b.x - a.x) * t - w / 2,
        y: a.y + (b.y - a.y) * t - h / 2,
        w,
        h,
      }
      const hit = (other: Box, clear: number): boolean =>
        box.x < other.x + other.w + clear &&
        other.x < box.x + w + clear &&
        box.y < other.y + other.h + clear &&
        other.y < box.y + h + clear
      let cost = Math.abs(t - 0.5) * 40 - Math.min(length, 200) * 0.3
      // Words longer than the stretch they stand on cover its corners.
      cost += Math.max(0, (level ? w + 16 : h + 12) - length) * 1.5
      for (const node of solid) if (hit(node, 2)) cost += 500
      for (const label of taken) if (hit(label, 2)) cost += 400
      lines.forEach((other, n) => {
        if (n === at) return
        for (let j = 1; j < other.length; j++) {
          if (crosses(other[j - 1]!, other[j]!, box, 0) && cuts(other[j - 1]!, other[j]!, box))
            cost += 160
        }
      })
      if (cost < least) {
        least = cost
        best = box
      }
    }
  }
  return { ...best, text }
}
