// Flowcharts, state, class and entity diagrams in a reply, laid out to be read in one look inside
// the column of text they stand in. Mermaid only parses them. A picture that is too wide the way
// its author wrote it gets shorter lines, then folds its chains into rows, stacks its groups as
// bands or turns; of the ways that fit, the lowest one is taken.

import type { Box, DiagramEdge, Direction, NodeShape, PlacedNode } from './format'
import { placeNodes, type Spacing } from './layout'
import type { Point } from './ports'
import type { MermaidGraphData, MermaidGraphNode } from './reply-data'
import {
  around,
  corners,
  decodeEntities,
  type Drawing,
  frame,
  LINE,
  linesOf,
  MAIN,
  MARGIN,
  pull,
  r1,
  type ReplyPicture,
  SUB,
  svgText,
  tip,
  wrapWords,
} from './reply-draw'
import {
  GROUP_HUE_ORDER,
  nearestReplyHue,
  type ReplyDiagramTheme,
  type ReplyHue,
  resolveReplyHueName,
} from './reply-palette'
import { routeEdges, type Zone } from './routes'

type LeafKind = 'step' | 'pill' | 'decision' | 'data' | 'note' | 'dot' | 'ring' | 'table' | 'bar'

interface Leaf extends Box {
  is: 'leaf'
  id: string
  kind: LeafKind
  parent?: string
  hue: ReplyHue
  /** Its label as written, a line each. */
  source: string[]
  rows: { t: string; main: boolean }[]
  head?: string
  tag?: string
  cells?: string[][]
  cols?: number[]
  /** The first row of the second half of a class: its methods. */
  split?: number
}

interface Group extends Box {
  is: 'group'
  id: string
  label: string
  parent?: string
  /** The way it reads, when its author wrote one. */
  dir?: Direction
  hue: ReplyHue
  depth: number
  /** Its nodes in rows, which spread when the group is made wider. */
  grid?: { rows: string[][]; gap: number; chain: boolean }
}

type Kid = Leaf | Group

interface Link {
  from: string
  to: string
  label: string
  dashed: boolean
  thick: boolean
  hidden: boolean
  a: string
  b: string
}

/** What Mermaid parsed, read once; every way to lay it out starts from it. */
interface Graph {
  groups: Group[]
  leaves: Leaf[]
  links: Link[]
  direction: Direction
}

const SHAPES: Readonly<Record<string, LeafKind>> = {
  diamond: 'decision',
  diam: 'decision',
  decision: 'decision',
  question: 'decision',
  choice: 'decision',
  hexagon: 'decision',
  hex: 'decision',
  cylinder: 'data',
  cyl: 'data',
  database: 'data',
  db: 'data',
  stadium: 'pill',
  pill: 'pill',
  terminal: 'pill',
  circle: 'pill',
  doublecircle: 'pill',
  dbl_circ: 'pill',
  stateStart: 'dot',
  start: 'dot',
  stateEnd: 'ring',
  stop: 'ring',
  fork: 'bar',
  join: 'bar',
  note: 'note',
  rect_left_inv_arrow: 'note',
  odd: 'note',
  'notch-rect': 'note',
  card: 'note',
}

const PAD = 14
const TITLE = 33
const TABLE_HEAD = 30
const TABLE_ROW = 21
/** Between nodes that nothing joins, and between groups one under another. */
const LOOSE = 10
const BANDS = 14
const SPACING: Spacing = { rank: 34, node: 18, part: 26, words: 46, beside: 28, track: 10 }
/** Lines that lead back need a way through beside the nodes. */
const LOOPED: Spacing = { ...SPACING, node: 34 }

/** One way to lay a graph out; `cost` is how much lower it has to be to win over the others. */
interface Plan {
  /** The longest line of a node's words. */
  max: number
  /** Whether chains may fold and rows may turn into columns. */
  turn: boolean
  direction?: Direction
  cost: number
}

const AS_WRITTEN: Plan = { max: 176, turn: false, cost: 0 }
const TIGHTER: readonly Plan[] = [
  { max: 128, turn: false, cost: 0 },
  { max: 176, turn: true, cost: 60 },
  { max: 128, turn: true, cost: 90 },
  { max: 104, turn: true, cost: 120 },
]

function directionOf(name: string | undefined): Direction {
  const key = (name ?? '').trim().toUpperCase()
  return key === 'LR' ? 'right' : key === 'RL' ? 'left' : key === 'BT' ? 'up' : 'down'
}

const level = (d: Direction): boolean => d === 'right' || d === 'left'

function shapeFor(k: Kid): NodeShape {
  return k.is === 'leaf' && k.kind === 'decision' ? 'decision' : 'step'
}

/**
 * Who stands in which group. A group written inside one of its own name, or two inside each other,
 * come as a ring; the link that would close it is left out, so every walk upwards ends.
 */
function parentsOf(
  nodes: readonly MermaidGraphNode[],
  groups: ReadonlySet<string>,
): Map<string, string> {
  // A note and its state share a group that is not drawn.
  const hidden = new Map(
    nodes.filter((n) => n.isGroup && !groups.has(n.id)).map((n) => [n.id, n.parentId]),
  )
  const parent = new Map<string, string>()
  for (const n of nodes) {
    let own = n.parentId
    for (let i = 0; own !== undefined && hidden.has(own) && i <= hidden.size; i++) {
      own = hidden.get(own)
    }
    if (own === undefined || !groups.has(own) || parent.has(n.id)) continue
    let at: string | undefined = own
    while (at !== undefined && at !== n.id) at = parent.get(at)
    if (at === undefined) parent.set(n.id, own)
  }
  return parent
}

function authorHue(node: MermaidGraphNode, d: Drawing): ReplyHue | undefined {
  for (const token of `${node.cssClasses ?? ''}`.split(/\s+/)) {
    const hue = resolveReplyHueName(token)
    if (hue) return hue
  }
  const styles = [...(node.cssCompiledStyles ?? []), ...(node.cssStyles ?? [])]
  const last = (name: string): string | undefined =>
    styles
      .map((s) => new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;!]+)`, 'i').exec(s)?.[1]?.trim())
      .filter((v): v is string => !!v && !/^(?:none|transparent)$/i.test(v))
      .pop()
  const raw = last('fill') ?? last('stroke')
  const color = raw && d.resolveColor(raw)
  return color ? nearestReplyHue(color) : undefined
}

function leafOf(n: MermaidGraphNode, parent: string | undefined): Leaf {
  const lines = linesOf(n.label)
  const kind = n.shape === 'erBox' || n.shape === 'classBox' ? 'table' : SHAPES[n.shape ?? '']
  const leaf: Leaf = {
    is: 'leaf',
    id: n.id,
    kind: kind ?? 'step',
    parent,
    hue: 'blue',
    source: lines.length > 0 ? lines : [n.id],
    rows: [],
    x: 0,
    y: 0,
    w: 0,
    h: 0,
  }
  if (leaf.kind === 'table') leaf.head = lines[0] ?? n.id
  if (n.shape === 'erBox') {
    leaf.cells = (n.attributes ?? []).map((a) => [
      a.name ?? '',
      a.type ?? '',
      (a.keys ?? []).join(' '),
    ])
  }
  if (n.shape === 'classBox') {
    const text = (m: { text?: string }): string[] => [
      decodeEntities(m.text ?? '').replaceAll('\\', ''),
    ]
    const members = n.members ?? []
    const methods = n.methods ?? []
    leaf.tag = n.annotations?.[0] ? `\u00ab${n.annotations[0]}\u00bb` : undefined
    leaf.cells = [...members.map(text), ...methods.map(text)]
    leaf.split = members.length > 0 && methods.length > 0 ? members.length : undefined
  }
  return leaf
}

function readGraph(data: MermaidGraphData, direction: string, flow: boolean, d: Drawing): Graph {
  const nodes = data.nodes ?? []
  const named = new Set(nodes.filter((n) => n.isGroup && n.shape !== 'noteGroup').map((n) => n.id))
  const parent = parentsOf(nodes, named)
  const groups = new Map<string, Group>()
  const leaves = new Map<string, Leaf>()
  const given = new Map<string, ReplyHue>()
  for (const n of nodes) {
    if (named.has(n.id)) {
      if (!n.isGroup || groups.has(n.id)) continue
      let depth = 0
      for (let p = parent.get(n.id); p !== undefined; p = parent.get(p)) depth++
      groups.set(n.id, {
        is: 'group',
        id: n.id,
        label: linesOf(n.label).join(' '),
        parent: parent.get(n.id),
        dir: n.dir ? directionOf(n.dir) : undefined,
        hue: 'gray',
        depth,
        x: 0,
        y: 0,
        w: 0,
        h: 0,
      })
    } else if (!n.isGroup && !leaves.has(n.id)) {
      leaves.set(n.id, leafOf(n, parent.get(n.id)))
      const hue = authorHue(n, d)
      if (hue) given.set(n.id, hue)
    }
  }
  const within = (id: string, group: string): boolean => {
    let p = parent.get(id)
    while (p !== undefined && p !== group) p = parent.get(p)
    return p !== undefined
  }
  const links: Link[] = []
  for (const e of data.edges ?? []) {
    const known = (id: string): boolean => groups.has(id) || leaves.has(id)
    if (!known(e.start) || !known(e.end)) continue
    let from = e.start
    let to = e.end
    // A line between a group and something inside it runs between nodes, as there is no way
    // between the two boxes.
    if (groups.has(from) && (from === to || within(to, from))) {
      from = [...leaves.keys()].filter((id) => within(id, from)).at(-1) ?? from
    }
    if (groups.has(to) && (e.start === to || within(from, to))) {
      to = [...leaves.keys()].find((id) => within(id, to)) ?? to
    }
    if (from === to && (e.start !== e.end || groups.has(e.start))) continue
    links.push({
      from,
      to,
      label: linesOf(e.label).join(' '),
      dashed: e.pattern === 'dotted' || e.pattern === 'dashed',
      thick: e.thickness === 'thick',
      hidden: [e.pattern, e.thickness, e.stroke].includes('invisible'),
      a: e.arrowTypeStart ?? 'none',
      b: e.arrowTypeEnd ?? 'none',
    })
  }
  // Mermaid lists a flowchart's groups from the last to the first.
  const listed = flow ? [...groups.values()].toReversed() : [...groups.values()]
  const graph = { groups: listed, leaves: [...leaves.values()], links }
  color(graph, parent, given)
  return { ...graph, direction: directionOf(direction) }
}

/** The author's colors first, then a choice's, the group's, and what a node does in the flow. */
function color(
  { groups, leaves, links }: Omit<Graph, 'direction'>,
  parent: ReadonlyMap<string, string>,
  given: ReadonlyMap<string, ReplyHue>,
): void {
  const tops = groups.filter((g) => g.parent === undefined)
  const hues = new Map(
    tops.map((g, i) => [
      g.id,
      tops.length === 1 ? 'gray' : GROUP_HUE_ORDER[i % GROUP_HUE_ORDER.length]!,
    ]),
  )
  const groupHue = (id: string): ReplyHue => {
    let top = id
    for (let p = parent.get(id); p !== undefined; p = parent.get(p)) top = p
    return hues.get(top) ?? 'gray'
  }
  for (const g of groups) g.hue = groupHue(g.id)
  const marks = new Set(
    leaves.filter((n) => n.kind === 'dot' || n.kind === 'ring').map((n) => n.id),
  )
  const real = links.filter(
    (l) => l.from !== l.to && !l.hidden && !marks.has(l.from) && !marks.has(l.to),
  )
  const ins = new Set(real.map((l) => l.to))
  const outs = new Set(real.map((l) => l.from))
  for (const n of leaves) {
    const own = given.get(n.id)
    const group = n.parent === undefined ? 'gray' : groupHue(n.parent)
    if (own) n.hue = own
    else if (n.kind === 'decision' || n.kind === 'note') n.hue = 'amber'
    else if (group !== 'gray') n.hue = group
    else if (n.kind === 'data') n.hue = 'teal'
    else if (outs.has(n.id) && !ins.has(n.id)) n.hue = 'violet'
    else if (ins.has(n.id) && !outs.has(n.id)) n.hue = 'green'
  }
}

/** Whether the edges among these nodes lead back to where they came from. */
function loops(ids: ReadonlySet<string>, edges: readonly DiagramEdge[]): boolean {
  const own = edges.filter((e) => ids.has(e.from) && ids.has(e.to) && e.from !== e.to)
  const waiting = new Map([...ids].map((id) => [id, 0]))
  const next = new Map<string, string[]>()
  for (const e of own) {
    waiting.set(e.to, waiting.get(e.to)! + 1)
    next.set(e.from, [...(next.get(e.from) ?? []), e.to])
  }
  const ready = [...ids].filter((id) => waiting.get(id) === 0)
  for (let i = 0; i < ready.length; i++) {
    for (const to of next.get(ready[i]!) ?? []) {
      waiting.set(to, waiting.get(to)! - 1)
      if (waiting.get(to) === 0) ready.push(to)
    }
  }
  return ready.length < ids.size
}

/** A graph laid out one way. */
class Arrangement {
  readonly groups: Group[]
  readonly leaves: Leaf[]
  readonly byId: ReadonlyMap<string, Kid>
  /** The way each group's own nodes ended up reading; the whole picture's under undefined. */
  readonly dirs = new Map<string | undefined, Direction>()
  /** Links from the end of one row of a folded chain to the start of the next. */
  readonly folds = new Set<Link>()
  private readonly kids = new Map<string | undefined, Kid[]>()

  constructor(
    private readonly graph: Graph,
    private readonly plan: Plan,
    private readonly d: Drawing,
    order?: ReadonlyMap<string, number>,
  ) {
    this.groups = graph.groups.map((g) => ({ ...g }))
    this.leaves = graph.leaves.map((n) => ({ ...n }))
    if (order) this.leaves.sort((p, q) => (order.get(p.id) ?? 0) - (order.get(q.id) ?? 0))
    const all: Kid[] = [...this.groups, ...this.leaves]
    this.byId = new Map(all.map((k) => [k.id, k]))
    for (const k of all) this.kids.set(k.parent, [...(this.kids.get(k.parent) ?? []), k])
    for (const n of this.leaves) this.size(n)
    this.lay(undefined, plan.direction ?? graph.direction, d.room - MARGIN * 2)
  }

  get width(): number {
    return around([...this.groups, ...this.leaves]).w
  }

  /** How good a way this is: lower is better, and a tall stack of words counts against it. */
  get cost(): number {
    const tall = this.leaves.some((n) => n.rows.length > 3) ? 90 : 0
    return around([...this.groups, ...this.leaves]).h + this.plan.cost + tall
  }

  within(id: string, group: string): boolean {
    for (let p: string | undefined = id; p !== undefined; p = this.byId.get(p)?.parent) {
      if (p === group) return true
    }
    return false
  }

  /** The way the innermost group around both ends of a link reads. */
  wayOf(l: Link): Direction {
    let p = this.byId.get(l.from)!.parent
    while (p !== undefined && !this.within(l.to, p)) p = this.byId.get(p)!.parent
    return this.dirs.get(p)!
  }

  private size(n: Leaf): void {
    const { measure } = this.d
    if (n.kind === 'dot') n.w = n.h = 10
    else if (n.kind === 'ring') n.w = n.h = 14
    else if (n.kind === 'bar') Object.assign(n, { w: 72, h: 4 })
    else if (n.kind === 'table') {
      const cells = n.cells ?? []
      const count = Math.max(1, ...cells.map((c) => c.length))
      n.cols = Array.from({ length: count }, (_, i) =>
        Math.max(0, ...cells.map((c) => (c[i] ? measure(c[i], SUB, 400) : 0))),
      )
      const inner =
        n.cols.reduce((a, b) => a + b, 0) + n.cols.filter((c, i) => i > 0 && c > 0).length * 12
      const words = Math.max(
        inner,
        measure(n.head!, MAIN, 600),
        n.tag ? measure(n.tag, 11, 400) : 0,
      )
      n.w = Math.max(108, Math.ceil(words + 24))
      n.h =
        TABLE_HEAD +
        (n.tag ? 13 : 0) +
        (cells.length > 0 ? cells.length * TABLE_ROW + 9 : 0) +
        (n.split ? 7 : 0)
    } else {
      const max = n.kind === 'decision' ? Math.min(this.plan.max, 150) : this.plan.max
      n.rows = n.source.flatMap((t, i) => {
        const main = i === 0 || n.source.length > 3
        const rows = wrapWords(t, max, main ? MAIN : SUB, main ? 500 : 400, measure)
        return rows.map((row) => ({ t: row, main }))
      })
      const w = Math.max(
        0,
        ...n.rows.map((r) => measure(r.t, r.main ? MAIN : SUB, r.main ? 500 : 400)),
      )
      n.w = Math.max(68, Math.ceil(w + (n.kind === 'decision' ? 40 : 26)))
      n.h = n.rows.length * LINE + (n.kind === 'data' ? 28 : 17)
    }
  }

  private kidsOf(id: string | undefined): Kid[] {
    return this.kids.get(id) ?? []
  }

  private move(k: Kid, dx: number, dy: number): void {
    k.x += dx
    k.y += dy
    if (k.is === 'group') for (const c of this.kidsOf(k.id)) this.move(c, dx, dy)
  }

  private put(k: Kid, x: number, y: number): void {
    this.move(k, x - k.x, y - k.y)
  }

  /** Lays a group's own nodes out from 0,0, then sizes the group around them. */
  private fill(g: Group, dir: Direction, room: number): void {
    g.grid = undefined
    const kids = this.kidsOf(g.id)
    for (const c of kids) if (c.is === 'leaf') this.size(c)
    const inner = this.lay(g.id, dir, room - PAD * 2)
    const title = g.label ? this.d.measure(g.label, SUB, 600) + PAD * 2 : 0
    const top = g.label ? TITLE : PAD
    g.w = Math.max(inner.w + PAD * 2, Math.ceil(title), 96)
    g.h = inner.h + top + PAD
    g.x = 0
    g.y = 0
    for (const c of kids) this.move(c, (g.w - inner.w) / 2, top)
  }

  /** The links between a group's own nodes, those further inside standing for the one around them. */
  private linksOf(id: string | undefined): {
    edges: DiagramEdge[]
    real: Link[]
    hidden: boolean
  } {
    const lift = (from: string): string => {
      let at = from
      for (let p = this.byId.get(at)?.parent; p !== id; p = this.byId.get(at)?.parent) {
        if (p === undefined) return ''
        at = p
      }
      return at
    }
    const seen = new Map<string, DiagramEdge>()
    const real: Link[] = []
    let hidden = false
    for (const l of this.graph.links) {
      const a = lift(l.from)
      const b = lift(l.to)
      if (!a || !b || a === b) continue
      if (l.hidden) {
        hidden = true
        continue
      }
      real.push(l)
      const had = seen.get(`${a}>${b}`)
      if (had) {
        if (l.label.length > (had.text ?? '').length) had.text = l.label
        continue
      }
      const boxed = this.byId.get(a)!.is === 'group' || this.byId.get(b)!.is === 'group'
      if (boxed && seen.has(`${b}>${a}`)) continue
      seen.set(`${a}>${b}`, { from: a, to: b, ...(l.label ? { text: l.label } : {}) })
    }
    return { edges: [...seen.values()], real, hidden }
  }

  /** Places the nodes of one group, or of the whole picture, from 0,0, inner groups first. */
  private lay(id: string | undefined, dir: Direction, room: number): { w: number; h: number } {
    const kids = this.kidsOf(id)
    this.dirs.set(id, dir)
    if (kids.length === 0) return { w: 40, h: 10 }
    for (const k of kids) if (k.is === 'group') this.fill(k, k.dir ?? dir, room)
    const { edges, real, hidden } = this.linksOf(id)
    if (edges.length === 0) this.layLoose(id, kids, hidden ? level(dir) : !level(dir), room)
    else if (!this.layChain(id, kids, edges, real, dir, room))
      this.layParts(id, kids, edges, dir, room)
    const box = around(kids)
    for (const k of kids) this.move(k, -box.x, -box.y)
    return box
  }

  /** Rows of nodes, of one width each when `even`. */
  private layRows(
    id: string | undefined,
    order: readonly Kid[],
    o: { cols: number; gap: number; down: number; even: boolean; chain?: boolean },
  ): void {
    const wide = o.even ? Math.max(...order.map((k) => k.w)) : 0
    const rows: string[][] = []
    let y = 0
    for (let i = 0; i < order.length; i += o.cols) {
      const row = order.slice(i, i + o.cols)
      const high = Math.max(...row.map((k) => k.h))
      let x = 0
      for (const k of row) {
        if (o.even && k.is === 'leaf') {
          k.w = wide
          k.h = high
        }
        this.put(k, x, y + (high - k.h) / 2)
        x += (o.even ? wide : k.w) + o.gap
      }
      rows.push(row.map((k) => k.id))
      y += high + o.down
    }
    const own = id === undefined ? undefined : this.byId.get(id)
    if (own?.is === 'group' && order.every((k) => k.is === 'leaf')) {
      own.grid = { rows, gap: o.gap, chain: o.chain ?? false }
    }
  }

  /** Nodes that nothing joins: a row that wraps, or a column of one width. */
  private layLoose(id: string | undefined, kids: Kid[], row: boolean, room: number): void {
    const wide = Math.max(...kids.map((k) => k.w))
    if (row && kids.length > 1) {
      const sum = kids.reduce((n, k) => n + k.w + LOOSE, -LOOSE)
      const fits = Math.max(1, Math.floor((room + LOOSE) / (wide + LOOSE)))
      const one = fits >= kids.length || sum <= room
      // Rows of about one length rather than a full one and a rest.
      const cols = one ? kids.length : Math.ceil(kids.length / Math.ceil(kids.length / fits))
      this.layRows(id, kids, { cols, gap: LOOSE, down: LOOSE, even: fits >= kids.length || !one })
      return
    }
    let y = 0
    for (const k of kids) {
      if (k.is === 'group') this.widen(k, wide)
      else k.w = wide
      this.put(k, 0, y)
      y += k.h + (k.is === 'group' ? BANDS : LOOSE)
    }
  }

  /** One node after another to the right, folded into rows of one length when they are too many. */
  private layChain(
    id: string | undefined,
    kids: Kid[],
    edges: readonly DiagramEdge[],
    real: readonly Link[],
    dir: Direction,
    room: number,
  ): boolean {
    if (dir !== 'right' || edges.length !== kids.length - 1) return false
    if (kids.some((k) => k.is === 'group' || k.kind === 'decision' || k.kind === 'table')) {
      return false
    }
    const next = new Map(edges.map((e) => [e.from, e.to]))
    const ends = new Set(edges.map((e) => e.to))
    const first = kids.filter((k) => !ends.has(k.id))
    if (first.length !== 1 || next.size !== edges.length || ends.size !== edges.length) return false
    const order: Kid[] = [first[0]!]
    for (let to = next.get(first[0]!.id); to; to = next.get(to)) order.push(this.byId.get(to)!)
    // Nodes in a ring beside the chain have as many edges as the chain lacks.
    if (order.length < kids.length) return false
    const words = Math.max(
      0,
      ...edges.map((e) => (e.text ? this.d.measure(e.text, SUB, 400) + SPACING.beside : 0)),
    )
    const wide = Math.max(...order.map((k) => k.w))
    const count = order.length
    const gap = Math.max(SPACING.rank, words)
    const sum = order.reduce((n, k) => n + k.w + gap, -gap)
    if (sum <= room || !this.plan.turn) {
      const even = count * wide + (count - 1) * gap <= room
      this.layRows(id, order, { cols: count, gap, down: 0, even, chain: true })
      return true
    }
    for (let rows = 2; rows <= Math.ceil(count / 2); rows++) {
      const cols = Math.ceil(count / rows)
      const between = Math.max(
        26,
        words,
        Math.min(SPACING.rank, (room - cols * wide) / Math.max(1, cols - 1)),
      )
      if (cols * wide + (cols - 1) * between > room) continue
      if (id === undefined) {
        const share = Math.floor((room - (cols - 1) * between) / cols)
        for (const k of order) k.w = Math.max(wide, Math.min(share, 132))
      }
      this.layRows(id, order, { cols, gap: between, down: 34, even: true, chain: true })
      for (let i = cols; i < count; i += cols) {
        for (const l of real) {
          if (l.from === order[i - 1]!.id && l.to === order[i]!.id) this.folds.add(l)
        }
      }
      return true
    }
    return false
  }

  /** Everything else: ranks along the way it reads, each joined part on its own. */
  private layParts(
    id: string | undefined,
    kids: Kid[],
    edges: readonly DiagramEdge[],
    dir: Direction,
    room: number,
  ): void {
    const parts = partsOf(kids, edges)
    if (level(dir)) this.alignPaths(kids, parts, edges, room)
    let way = dir
    let boxes = parts.map((part) => this.layRanks(part, edges, way))
    const wide = (list: readonly Box[]): number => Math.max(...list.map((b) => b.w))
    if (this.plan.turn && level(dir) && wide(boxes) > room) {
      const before = wide(boxes)
      const reset = (loose: Direction): void => {
        for (const k of kids) {
          if (k.is === 'leaf') this.size(k)
          // Under one another, a group of loose nodes reads as a row.
          else if (!k.dir && this.linksOf(k.id).edges.length === 0) this.fill(k, loose, room)
        }
      }
      reset('down')
      const down = parts.map((part) => this.layRanks(part, edges, 'down'))
      if (wide(down) < before) {
        way = 'down'
        boxes = down
      } else {
        reset(dir)
        boxes = parts.map((part) => this.layRanks(part, edges, dir))
      }
    }
    this.dirs.set(id, way)
    parts.forEach((part, i) => this.evenOut(part, boxes[i]!, level(way)))
    let x = 0
    let y = 0
    let high = 0
    parts.forEach((part, i) => {
      const box = boxes[i]!
      if (level(way)) {
        for (const k of part) this.move(k, 0, y)
        const boxed = part.length > 1 && part.some((k) => k.is === 'group')
        y += box.h + (boxed ? BANDS : SPACING.node)
        return
      }
      if (x > 0 && x + box.w > room) {
        x = 0
        y += high + SPACING.part
        high = 0
      }
      for (const k of part) this.move(k, x, y)
      x += box.w + SPACING.part
      high = Math.max(high, box.h)
    })
  }

  private layRanks(part: readonly Kid[], edges: readonly DiagramEdge[], dir: Direction): Box {
    const flat = level(dir)
    const ids = new Set(part.map((k) => k.id))
    const tables = part.some((k) => k.is === 'leaf' && k.kind === 'table')
    // The signs at the ends of a table's lines need room of their own.
    const placed = placeNodes(
      {
        id: 'p',
        name: '',
        direction: dir,
        nodes: part.map((k) => ({
          id: k.id,
          shape: shapeFor(k),
          text: '',
          w: k.w + (flat && tables ? 14 : 0),
          h: k.h + (!flat && tables ? 14 : 0),
        })),
        edges: edges.filter((e) => ids.has(e.from)),
      },
      !flat && loops(ids, edges) ? LOOPED : SPACING,
    )
    for (const n of placed.nodes) {
      const k = this.byId.get(n.id)!
      this.put(k, n.x + (n.w - k.w) / 2, n.y + (n.h - k.h) / 2)
    }
    if (flat && !tables) {
      const plain = part.filter(
        (k) => k.is === 'leaf' && (k.kind === 'step' || k.kind === 'pill' || k.kind === 'data'),
      )
      const columns = Map.groupBy(plain, (k) => Math.round(k.x + k.w / 2))
      for (const column of columns.values()) {
        const wide = Math.max(...column.map((k) => k.w))
        for (const k of column) {
          k.x -= (wide - k.w) / 2
          k.w = wide
        }
      }
    }
    const box = around(part)
    for (const k of part) this.move(k, -box.x, -box.y)
    return { ...box, x: 0, y: 0 }
  }

  /** Several plain paths one under another stand in columns of one width while there is room. */
  private alignPaths(
    kids: readonly Kid[],
    parts: readonly Kid[][],
    edges: readonly DiagramEdge[],
    room: number,
  ): void {
    const next = new Map(edges.map((e) => [e.from, e.to]))
    const ends = new Set(edges.map((e) => e.to))
    if (parts.length < 2 || next.size !== edges.length || ends.size !== edges.length) return
    if (kids.some((k) => k.is === 'group')) return
    const columns: Kid[][] = []
    for (const k of kids) {
      if (ends.has(k.id) || !next.has(k.id)) continue
      let i = 0
      for (let at: string | undefined = k.id; at; at = next.get(at)) {
        ;(columns[i++] ??= []).push(this.byId.get(at)!)
      }
    }
    const wide = columns.map((c) => Math.max(...c.map((k) => k.w)))
    if (wide.reduce((a, b) => a + b, 0) + (wide.length - 1) * SPACING.rank > room) return
    columns.forEach((c, i) => {
      for (const k of c) k.w = wide[i]!
    })
  }

  /** Groups one under another are bands of one width, and those side by side of one height. */
  private evenOut(part: readonly Kid[], box: Box, flat: boolean): void {
    if (part.length < 2) return
    const groups = part.filter((k) => k.is === 'group')
    if (groups.length < part.length) return
    const clear = (p: Box, q: Box): boolean =>
      flat ? p.x >= q.x + q.w || q.x >= p.x + p.w : p.y >= q.y + q.h || q.y >= p.y + p.h
    if (!groups.every((p) => groups.every((q) => p === q || clear(p, q)))) return
    if (!flat) {
      box.w = Math.max(...groups.map((g) => g.w))
      for (const g of groups) {
        this.widen(g, box.w)
        this.put(g, 0, g.y)
      }
      return
    }
    box.h = Math.max(...groups.map((g) => g.h))
    for (const g of groups) {
      for (const c of this.kidsOf(g.id)) this.move(c, 0, (box.h - g.h) / 2)
      g.h = box.h
      this.put(g, g.x, 0)
    }
  }

  /** Makes a group wider, spreading the rows of nodes inside it. */
  private widen(g: Group, wide: number): void {
    if (g.w >= wide) return
    const kids = this.kidsOf(g.id)
    const by = (wide - g.w) / 2
    g.w = wide
    if (!g.grid) {
      for (const c of kids) this.move(c, by, 0)
      return
    }
    const { rows, gap, chain } = g.grid
    const inner = wide - PAD * 2
    const cols = Math.max(...rows.map((r) => r.length))
    const share = Math.floor((inner - (cols - 1) * gap) / cols)
    const each = Math.min(chain ? 150 : 190, share)
    const even = each >= Math.max(...kids.map((c) => c.w))
    for (const row of rows) {
      const own = row.map((id) => this.byId.get(id)!)
      if (even) {
        const span = cols * each + (cols - 1) * gap
        own.forEach((c, i) => {
          c.w = each
          c.x = g.x + PAD + (inner - span) / 2 + i * (each + gap)
        })
        continue
      }
      const sum = own.reduce((n, c) => n + c.w, 0)
      const single = rows.length === 1
      const between =
        single && own.length > 1 ? Math.min(gap * 1.6, (inner - sum) / (own.length - 1)) : gap
      let x = g.x + PAD + (single ? (inner - sum - between * (own.length - 1)) / 2 : 0)
      for (const c of own) {
        c.x = x
        x += c.w + between
      }
    }
  }
}

/** The nodes that edges join with one another, in the order they are written. */
function partsOf(kids: readonly Kid[], edges: readonly DiagramEdge[]): Kid[][] {
  const head = new Map(kids.map((k) => [k.id, k.id]))
  const find = (id: string): string => {
    let at = id
    while (head.get(at) !== at) at = head.get(at)!
    head.set(id, at)
    return at
  }
  for (const e of edges) head.set(find(e.from), find(e.to))
  return [...Map.groupBy(kids, (k) => find(k.id)).values()]
}

/** How many links cross when each is drawn straight. */
function crossings(a: Arrangement, links: readonly Link[]): number {
  const lines = links.map((l) => {
    const p = a.byId.get(l.from)!
    const q = a.byId.get(l.to)!
    return {
      l,
      p: { x: p.x + p.w / 2, y: p.y + p.h / 2 },
      q: { x: q.x + q.w / 2, y: q.y + q.h / 2 },
    }
  })
  const side = (a: Point, b: Point, c: Point): number =>
    Math.sign((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x))
  let n = 0
  lines.forEach((s, i) => {
    for (const t of lines.slice(i + 1)) {
      if ([t.l.from, t.l.to].some((id) => id === s.l.from || id === s.l.to)) continue
      if (
        side(s.p, s.q, t.p) * side(s.p, s.q, t.q) < 0 &&
        side(t.p, t.q, s.p) * side(t.p, t.q, s.q) < 0
      )
        n++
    }
  })
  return n
}

/** Past this many links the picture is taken as it is written, without counting what crosses. */
const FINE_LINKS = 160

/**
 * The same way with the loose nodes of each group in the order of what they are joined to
 * elsewhere, when that crosses fewer lines and is no wider.
 */
function untangled(graph: Graph, plan: Plan, d: Drawing, made: Arrangement): Arrangement {
  const links = graph.links.filter((l) => !l.hidden && l.from !== l.to)
  if (graph.groups.length === 0 || links.length > FINE_LINKS) return made
  const now = crossings(made, links)
  if (now === 0) return made
  const at = new Map<string, { sum: number; n: number }>()
  for (const [own, other] of links.flatMap((l) => [
    [l.from, l.to],
    [l.to, l.from],
  ])) {
    const a = made.byId.get(own!)!
    const b = made.byId.get(other!)!
    if (a.parent === b.parent) continue
    const had = at.get(own!) ?? { sum: 0, n: 0 }
    // One of the two is the same for all when the groups stand in a line.
    at.set(own!, { sum: had.sum + b.x + b.w / 2 + b.y + b.h / 2, n: had.n + 1 })
  }
  const order = new Map(
    graph.leaves.map((n, i) => {
      const seen = at.get(n.id)
      return [n.id, seen ? seen.sum / seen.n : 1e6 + i]
    }),
  )
  const next = new Arrangement(graph, plan, d, order)
  const fits = next.width <= Math.max(made.width, d.room - MARGIN * 2)
  return fits && crossings(next, links) < now ? next : made
}

function arrange(graph: Graph, d: Drawing): Arrangement {
  const room = d.room - MARGIN * 2
  const first = new Arrangement(graph, AS_WRITTEN, d)
  if (first.width <= room) return untangled(graph, AS_WRITTEN, d, first)
  const ways = TIGHTER.map((plan) => ({ plan, made: new Arrangement(graph, plan, d) }))
  if (!level(graph.direction) && ways.every(({ made }) => made.width > room)) {
    const plan: Plan = { ...AS_WRITTEN, direction: 'right', cost: 200 }
    ways.push({ plan, made: new Arrangement(graph, plan, d) })
  }
  const fits = ways.filter(({ made }) => made.width <= room)
  const best =
    fits.toSorted((p, q) => p.made.cost - q.made.cost)[0] ??
    ways.toSorted((p, q) => p.made.width - q.made.width)[0]!
  return untangled(graph, best.plan, d, best.made)
}

/** A flowchart, state, class or entity diagram; null when there is nothing in it to draw. */
export function drawGraph(
  data: MermaidGraphData,
  direction: string,
  flow: boolean,
  d: Drawing,
): ReplyPicture | null {
  const graph = readGraph(data, direction, flow, d)
  if (graph.leaves.length === 0) return null
  const made = arrange(graph, d)
  const { groups, leaves, byId, folds } = made
  const { base, hues } = d.theme
  const washOf = (g: Group): string => (g.depth % 2 ? base.bg : hues[g.hue].wash)
  const out: string[] = []
  const over: string[] = []
  const boxes: Box[] = [...groups, ...leaves]
  for (const g of groups.toSorted((p, q) => p.depth - q.depth)) {
    out.push(
      `<rect x="${r1(g.x)}" y="${r1(g.y)}" width="${r1(g.w)}" height="${r1(g.h)}" rx="12" fill="${washOf(g)}"/>`,
    )
    if (!g.label) continue
    const ink = hues[g.hue].ink
    out.push(
      svgText(g.label, g.x + PAD, g.y + 21, { size: SUB, weight: 600, fill: ink, anchor: 'start' }),
    )
  }

  const draw = (l: Link, points: Point[], label: Point | null): void => {
    if (points.length < 2) return
    const end = tip(l.b, points.at(-1)!, points.at(-2)!, base.edge, base.bg)
    const start = tip(l.a, points[0]!, points[1]!, base.edge, base.bg)
    points[points.length - 1] = pull(points.at(-1)!, points.at(-2)!, end.back)
    points[0] = pull(points[0]!, points[1]!, start.back)
    out.push(
      `<path d="${corners(points, 8)}" fill="none" stroke="${base.edge}" stroke-width="${l.thick ? 2 : 1.25}"${l.dashed ? ' stroke-dasharray="3.5 3.5"' : ''}/>`,
    )
    over.push(end.svg, start.svg)
    for (const p of points) boxes.push({ x: p.x - 4, y: p.y - 4, w: 8, h: 8 })
    if (!l.label || !label) return
    const w = d.measure(l.label, SUB, 400) + 8
    const on = groups
      .filter((g) => label.x > g.x && label.x < g.x + g.w && label.y > g.y && label.y < g.y + g.h)
      .toSorted((p, q) => q.depth - p.depth)[0]
    over.push(
      `<rect x="${r1(label.x - w / 2)}" y="${r1(label.y - 8)}" width="${r1(w)}" height="16" rx="4" fill="${on ? washOf(on) : base.bg}"/>`,
      svgText(l.label, label.x, label.y + 4, { size: SUB, fill: base.text2 }),
    )
    boxes.push({ x: label.x - w / 2, y: label.y - 9, w, h: 18 })
  }

  const shown = graph.links.filter((l) => !l.hidden)
  const routed = shown.filter((l) => !folds.has(l))
  routes(made, routed, d).forEach(({ points, label }, i) => draw(routed[i]!, points, label))
  for (const l of folds) {
    const a = byId.get(l.from)!
    const b = byId.get(l.to)!
    const y = (a.y + a.h + b.y) / 2
    const x0 = a.x + a.w / 2
    const x1 = b.x + b.w / 2
    const points = [
      { x: x0, y: a.y + a.h },
      { x: x0, y },
      { x: x1, y },
      { x: x1, y: b.y },
    ]
    draw(l, points, { x: (x0 + x1) / 2, y })
  }
  for (const n of leaves) out.push(drawNode(n, d.theme))
  return frame([...out, ...over], around(boxes), d.fontFamily)
}

/** The ways the lines take around the nodes, the groups' names and the groups they pass. */
function routes(
  made: Arrangement,
  links: readonly Link[],
  d: Drawing,
): { points: Point[]; label: Point | null }[] {
  const { groups, leaves, byId } = made
  const root = made.dirs.get(undefined)!
  const ends = new Set(links.flatMap((l) => [l.from, l.to]))
  const at = (k: Kid): PlacedNode => ({
    id: k.id,
    shape: shapeFor(k),
    text: '',
    x: k.x,
    y: k.y,
    w: k.w,
    h: k.h,
  })
  const nodes: PlacedNode[] = [
    ...leaves.map(at),
    ...groups.filter((g) => ends.has(g.id)).map(at),
    ...groups
      .filter((g) => g.label && !ends.has(g.id))
      .map((g) => ({
        id: `title ${g.id}`,
        shape: 'text' as const,
        text: '',
        x: g.x + PAD,
        y: g.y + 8,
        w: d.measure(g.label, SUB, 600) + 4,
        h: 17,
      })),
  ]
  const all: Kid[] = [...leaves, ...groups]
  const zones: Zone[] = groups.map((g) => ({
    x: g.x,
    y: g.y,
    w: g.w,
    h: g.h,
    has: new Set(all.filter((k) => made.within(k.id, g.id)).map((k) => k.id)),
  }))
  const edges = links.map((l): DiagramEdge => {
    const way = made.wayOf(l)
    const a = byId.get(l.from)!
    const b = byId.get(l.to)!
    const edge: DiagramEdge = { from: l.from, to: l.to, ...(l.label ? { text: l.label } : {}) }
    // Inside a group that reads another way than the picture, a line follows the group.
    if (way === root) return edge
    if (way === 'right' && b.x >= a.x + a.w) return { ...edge, fromSide: 'right', toSide: 'left' }
    if (way === 'left' && a.x >= b.x + b.w) return { ...edge, fromSide: 'left', toSide: 'right' }
    if (way === 'down' && b.y >= a.y + a.h) return { ...edge, fromSide: 'bottom', toSide: 'top' }
    return edge
  })
  const tables = leaves.some((n) => n.kind === 'table')
  return routeEdges({ direction: root, nodes, edges }, tables, zones).map(({ points, label }) => ({
    points: points.map((p) => ({ ...p })),
    label: label && { x: label.x + label.w / 2, y: label.y + label.h / 2 },
  }))
}

function drawNode(n: Leaf, { base, hues }: ReplyDiagramTheme): string {
  const { x, y, w, h } = n
  const hue = hues[n.hue]
  const mid = x + w / 2
  const cy = y + h / 2
  const circle = (r: number, paint: string): string =>
    `<circle cx="${r1(mid)}" cy="${r1(cy)}" r="${r}" ${paint}/>`
  if (n.kind === 'dot') return circle(4.5, `fill="${base.edge}"`)
  if (n.kind === 'ring') {
    return (
      circle(6.2, `fill="${base.bg}" stroke="${base.edge}" stroke-width="1.25"`) +
      circle(3, `fill="${base.edge}"`)
    )
  }
  if (n.kind === 'bar') {
    return `<rect x="${r1(x)}" y="${r1(y)}" width="${w}" height="${h}" rx="2" fill="${base.edge}"/>`
  }
  if (n.kind === 'table') return drawTable(n, base, hue)
  const paint = n.kind === 'note' ? `fill="${hue.fill}"` : `fill="${hue.fill}" stroke="${hue.line}"`
  let shape: string
  let dy = 0
  if (n.kind === 'decision') {
    // Flat, with a point on the left and the right: as high as a step with the same words.
    const t = Math.min(13, h / 2.6)
    const outline = [
      { x: mid, y },
      { x: x + w - t, y },
      { x: x + w, y: cy },
      { x: x + w - t, y: y + h },
      { x: x + t, y: y + h },
      { x, y: cy },
      { x: x + t, y },
      { x: mid, y },
    ]
    shape = `<path d="${corners(outline, 5)}Z" ${paint}/>`
  } else if (n.kind === 'data') {
    const rim = 5.5
    const arc = `A${r1(w / 2)} ${rim} 0 0`
    dy = 4
    shape =
      `<path d="M${r1(x)} ${r1(y + rim)}${arc} 1 ${r1(x + w)} ${r1(y + rim)}V${r1(y + h - rim)}` +
      `${arc} 1 ${r1(x)} ${r1(y + h - rim)}Z" ${paint}/>` +
      `<path d="M${r1(x)} ${r1(y + rim)}${arc} 0 ${r1(x + w)} ${r1(y + rim)}" fill="none" stroke="${hue.line}"/>`
  } else {
    const rx = n.kind === 'pill' ? r1(Math.min(h / 2, 18)) : '8'
    shape = `<rect x="${r1(x)}" y="${r1(y)}" width="${r1(w)}" height="${r1(h)}" rx="${rx}" ${paint}/>`
  }
  const first = cy + dy - ((n.rows.length - 1) * LINE) / 2 + 4.4
  const words = n.rows.map((r, i) =>
    svgText(r.t, mid, first + i * LINE, {
      size: r.main ? MAIN : SUB,
      weight: r.main ? 500 : 400,
      fill: hue.ink,
      opacity: r.main ? 1 : 0.78,
    }),
  )
  return shape + words.join('')
}

function drawTable(
  n: Leaf,
  base: ReplyDiagramTheme['base'],
  hue: ReplyDiagramTheme['hues'][ReplyHue],
): string {
  const { x, y, w, h } = n
  const cells = n.cells ?? []
  const top = y + TABLE_HEAD + (n.tag ? 13 : 0)
  const rect = (paint: string): string =>
    `<rect x="${r1(x)}" y="${r1(y)}" width="${r1(w)}" height="${r1(h)}" rx="9" ${paint}/>`
  const out = [rect(`fill="${cells.length > 0 ? base.bg : hue.fill}"`)]
  if (cells.length > 0) {
    out.push(
      `<path d="M${r1(x)} ${r1(top)}V${r1(y + 9)}a9 9 0 0 1 9 -9H${r1(x + w - 9)}a9 9 0 0 1 9 9V${r1(top)}Z" fill="${hue.fill}"/>`,
    )
  }
  if (n.tag) out.push(svgText(n.tag, x + w / 2, y + 15, { size: 11, fill: hue.ink }))
  out.push(svgText(n.head!, x + w / 2, y + (n.tag ? 30 : 19.5), { weight: 600, fill: hue.ink }))
  cells.forEach((row, i) => {
    const line = top + 18 + i * TABLE_ROW + (n.split && i >= n.split ? 7 : 0)
    if (n.split && i === n.split) {
      out.push(`<path d="M${r1(x)} ${r1(line - 17.5)}H${r1(x + w)}" stroke="${base.rule}"/>`)
    }
    let left = x + 12
    row.forEach((t, k) => {
      if (t && k === 2) {
        const o = { size: 10.5, weight: 600, fill: hue.ink, anchor: 'end' as const }
        out.push(svgText(t, x + w - 12, line, o))
      } else if (t) {
        const fill = k === 1 ? base.text2 : base.text
        out.push(svgText(t, left, line, { size: SUB, fill, anchor: 'start' }))
      }
      left += (n.cols?.[k] ?? 0) + 12
    })
  })
  out.push(rect(`fill="none" stroke="${hue.line}"`))
  return out.join('')
}
