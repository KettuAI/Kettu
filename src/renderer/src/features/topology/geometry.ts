// Where the topology's nodes sit and how its links run between them: ports spread along the side
// of a node that faces the other end, cubic curves between them, and a hop several links share
// drawn once. Pure, so the card, the full view and the all-computers view lay out the same way.

import type { PathKind, TopoLink, Topology } from '@shared/remote/topology'
import type { RelayBand, RelayGrid } from '@shared/remote/topology-relays'

export type GraphLayout = 'compact' | 'full' | 'fleet'

export type Side = 't' | 'b' | 'l' | 'r'

export interface Point {
  x: number
  y: number
}

/** How a node is placed: in the relay row, at the center, in a side column, or as a tile. */
export type Slot = 'relay' | 'center' | 'left' | 'right' | 'tile'

export interface NodeBox {
  id: string
  slot: Slot
  x: number
  y: number
  w: number
  h: number
  /** The right column's first node takes its relay links from its top. */
  up?: boolean
}

export type EdgeState = 'active' | 'standby' | 'signal' | 'login' | 'failed'

export interface EdgeSpec {
  key: string
  link?: TopoLink
  hops: [string, string][]
  path: PathKind
  state: EdgeState
}

export interface Hop {
  a: string
  b: string
  p: Point
  c1: Point
  c2: Point
  q: Point
  d: string
  /** Another link draws this hop already; this one only runs its particles along it. */
  dup: boolean
  length: number
}

export interface EdgeGeom extends EdgeSpec {
  geo: Hop[]
  length: number
}

const NORMAL: Record<Side, [number, number]> = { t: [0, -1], b: [0, 1], l: [-1, 0], r: [1, 0] }

/** The relays the shown standby paths use: every link's, or those of the selected end's links. */
export function standbyRelays(
  topology: Topology,
  options: { showStandby: boolean; selected: string | null },
): Set<string> {
  const out = new Set<string>()
  for (const link of topology.links) {
    if (!options.showStandby && options.selected !== link.from && options.selected !== link.to) {
      continue
    }
    if (link.standby?.relay) out.add(link.standby.relay)
    if (link.signal) out.add(link.signal)
  }
  return out
}

/**
 * The links' edges as drawn: active and failed, the standby and signaling paths, the sign-ins. A
 * path through a relay a chip stands for runs through the chip.
 */
export function edgeSpecs(
  topology: Topology,
  shown: ReadonlySet<string>,
  chips: RelayBand['chips'],
  options: { showStandby: boolean; selected: string | null; compact: boolean },
): EdgeSpec[] {
  const down = new Set(topology.relays.filter((r) => r.state === 'down').map((r) => r.id))
  const chipOf = new Map(chips.flatMap((chip) => chip.relays.map((r) => [r.id, chip.id])))
  const nodeOf = (relay: string): string => chipOf.get(relay) ?? relay
  const out: EdgeSpec[] = []
  for (const link of topology.links) {
    if (!shown.has(link.from) || !shown.has(link.to)) continue
    const via = link.relay ? nodeOf(link.relay) : undefined
    const hops: [string, string][] = via
      ? [
          [link.from, via],
          [via, link.to],
        ]
      : [[link.from, link.to]]
    const failed = link.relay !== undefined && down.has(link.relay)
    out.push({ key: link.id, link, hops, path: link.path, state: failed ? 'failed' : 'active' })
    if (options.compact) continue
    const standby = link.standby
    const mine = options.selected === link.from || options.selected === link.to
    const wanted = options.showStandby || mine
    if (standby?.relay && wanted) {
      out.push({
        key: `${link.id}:standby`,
        link,
        hops: [
          [link.from, nodeOf(standby.relay)],
          [nodeOf(standby.relay), link.to],
        ],
        path: standby.path,
        state: 'standby',
      })
    }
    if (link.signal && (wanted || shown.has(link.signal))) {
      const relay = topology.relays.find((r) => r.id === link.signal)
      out.push({
        key: `${link.id}:signal`,
        link,
        hops: [
          [link.from, nodeOf(link.signal)],
          [nodeOf(link.signal), link.to],
        ],
        path: relay?.pool ?? 'community',
        state: 'signal',
      })
    }
  }
  // A computer's sign-in to a relay no link of its runs through: a keep-alive line.
  for (const relay of topology.relays) {
    if (!shown.has(relay.id)) continue
    for (const computer of relay.signedIn) {
      if (!shown.has(computer)) continue
      const carries = out.some(
        (edge) =>
          edge.state === 'active' &&
          edge.hops.some(
            ([a, b]) => (a === computer && b === relay.id) || (b === computer && a === relay.id),
          ),
      )
      if (carries) continue
      out.push({
        key: `login:${computer}:${relay.id}`,
        hops: [[computer, relay.id]],
        path: relay.pool,
        state: relay.state === 'down' ? 'failed' : 'login',
      })
    }
  }
  // A chip's sign-ins are one line, from this computer when it is signed in to any of its relays.
  for (const chip of chips) {
    const signedIn = new Set(chip.relays.flatMap((relay) => relay.signedIn))
    const computers = topology.ends.filter((end) => signedIn.has(end.id) && shown.has(end.id))
    const computer =
      computers.find((end) => end.id === topology.center) ??
      computers.find((end) => end.self) ??
      computers[0]
    if (!computer) continue
    out.push({
      key: `login:${chip.id}`,
      hops: [[computer.id, chip.id]],
      path: chip.pool,
      state: 'login',
    })
  }
  const order: Record<EdgeState, number> = { login: 0, signal: 1, standby: 2, failed: 3, active: 4 }
  return out.sort((a, b) => order[a.state] - order[b.state])
}

const center = (box: NodeBox): Point => ({ x: box.x + box.w / 2, y: box.y + box.h / 2 })

function sideFor(node: NodeBox, other: NodeBox): Side {
  if (node.slot === 'relay') return 'b'
  if (node.slot === 'tile') {
    if (other.slot === 'relay') return 't'
    if (other.slot === 'tile') return 'b'
    return center(other).x < center(node).x ? 'l' : 'r'
  }
  if (node.slot === 'center') {
    if (other.slot === 'relay') return 't'
    return center(other).x < center(node).x ? 'l' : 'r'
  }
  if (other.slot === 'relay' && node.up) return 't'
  return node.slot === 'left' ? 'r' : 'l'
}

function curve(
  p: Point,
  s1: Side,
  q: Point,
  s2: Side,
  compact: boolean,
  signIn = false,
): Omit<Hop, 'a' | 'b' | 'dup'> {
  const [n1x, n1y] = NORMAL[s1]
  const [n2x, n2y] = NORMAL[s2]
  const dist = Math.hypot(q.x - p.x, q.y - p.y)
  let d = compact
    ? Math.max(18, Math.min(60, dist * 0.32))
    : Math.max(36, Math.min(170, dist * 0.45))
  if (s1 === s2) d = Math.max(70, Math.abs(q.y - p.y) * 0.55 + Math.abs(q.x - p.x) * 0.3)
  // A sign-in runs along the band before it drops to its computer, clear of the nodes beside it.
  const drop = Math.abs(q.y - p.y)
  const [d1, d2] = signIn && !compact ? [drop * 0.9, Math.min(28, drop * 0.2)] : [d, d]
  const c1 = { x: p.x + n1x * d1, y: p.y + n1y * d1 }
  const c2 = { x: q.x + n2x * d2, y: q.y + n2y * d2 }
  const f = (n: number): string => n.toFixed(1)
  const chord = Math.hypot(q.x - p.x, q.y - p.y)
  const polygon =
    Math.hypot(c1.x - p.x, c1.y - p.y) +
    Math.hypot(c2.x - c1.x, c2.y - c1.y) +
    Math.hypot(q.x - c2.x, q.y - c2.y)
  return {
    p,
    c1,
    c2,
    q,
    d: `M${f(p.x)},${f(p.y)} C${f(c1.x)},${f(c1.y)} ${f(c2.x)},${f(c2.y)} ${f(q.x)},${f(q.y)}`,
    length: (chord + polygon) / 2,
  }
}

/** Lays the edges out between the placed nodes: a port for each, a curve for each hop. */
export function layoutEdges(
  specs: EdgeSpec[],
  boxes: ReadonlyMap<string, NodeBox>,
  compact: boolean,
): EdgeGeom[] {
  type Attachment = { other: NodeBox; key: string }
  const attachments = new Map<string, Attachment[]>()
  const attach = (node: string, side: Side, other: NodeBox, key: string): void => {
    const id = `${node}:${side}`
    const list = attachments.get(id) ?? []
    list.push({ other, key })
    attachments.set(id, list)
  }
  type Plan = { a: string; b: string; sa: Side; sb: Side; key: string; rev: boolean; dup: boolean }
  const shared = new Map<string, Plan>()
  const planned: { spec: EdgeSpec; plans: Plan[] }[] = []
  for (const spec of specs) {
    const plans: Plan[] = []
    let ok = true
    for (const [a, b] of spec.hops) {
      const A = boxes.get(a)
      const B = boxes.get(b)
      if (!A || !B) {
        ok = false
        break
      }
      const hk = `${[a, b].sort().join('~')}|${spec.path}|${spec.state}`
      const prev = shared.get(hk)
      if (prev && spec.state !== 'login') {
        const rev = prev.a !== a
        plans.push({
          ...prev,
          a,
          b,
          sa: rev ? prev.sb : prev.sa,
          sb: rev ? prev.sa : prev.sb,
          rev,
          dup: true,
        })
        continue
      }
      const sa = sideFor(A, B)
      const sb = sideFor(B, A)
      const key = `${spec.key}|${a}>${b}`
      attach(a, sa, B, `${key}|a`)
      attach(b, sb, A, `${key}|b`)
      const plan: Plan = { a, b, sa, sb, key, rev: false, dup: false }
      shared.set(hk, plan)
      plans.push(plan)
    }
    if (ok) planned.push({ spec, plans })
  }
  const ports = new Map<string, Point>()
  for (const [id, list] of attachments) {
    const [node, side] = id.split(/:(?=[tblr]$)/) as [string, Side]
    const box = boxes.get(node)!
    const horizontal = side === 't' || side === 'b'
    list.sort((p, q) => {
      const pc = center(p.other)
      const qc = center(q.other)
      return (horizontal ? pc.x - qc.x : pc.y - qc.y) || (p.key < q.key ? -1 : 1)
    })
    const length = horizontal ? box.w : box.h
    const n = list.length
    const span = Math.min(length * (horizontal ? 0.72 : 0.6), (n - 1) * (horizontal ? 16 : 11))
    const c = center(box)
    list.forEach((item, i) => {
      const off = n === 1 ? 0 : -span / 2 + (span * i) / (n - 1)
      const point =
        side === 't'
          ? { x: c.x + off, y: box.y }
          : side === 'b'
            ? { x: c.x + off, y: box.y + box.h }
            : side === 'l'
              ? { x: box.x, y: c.y + off }
              : { x: box.x + box.w, y: c.y + off }
      ports.set(item.key, point)
    })
  }
  return planned.map(({ spec, plans }) => {
    const geo: Hop[] = plans.map((plan) => {
      const p = ports.get(`${plan.key}|${plan.rev ? 'b' : 'a'}`)!
      const q = ports.get(`${plan.key}|${plan.rev ? 'a' : 'b'}`)!
      const signIn = spec.state === 'login'
      return {
        a: plan.a,
        b: plan.b,
        dup: plan.dup,
        ...curve(p, plan.sa, q, plan.sb, compact, signIn),
      }
    })
    return { ...spec, geo, length: geo.reduce((sum, hop) => sum + hop.length, 0) }
  })
}

/** The point at `t` (0 to 1) of a hop's curve. */
export function hopPoint(hop: Hop, t: number): Point {
  const u = 1 - t
  const a = u * u * u
  const b = 3 * u * u * t
  const c = 3 * u * t * t
  const d = t * t * t
  return {
    x: a * hop.p.x + b * hop.c1.x + c * hop.c2.x + d * hop.q.x,
    y: a * hop.p.y + b * hop.c1.y + c * hop.c2.y + d * hop.q.y,
  }
}

/** The point a fraction `f` along an edge's hops, by their lengths. */
export function edgePoint(edge: EdgeGeom, f: number): Point | null {
  if (edge.geo.length === 0 || edge.length <= 0) return null
  let at = f * edge.length
  for (const hop of edge.geo) {
    if (at <= hop.length) return hopPoint(hop, hop.length > 0 ? at / hop.length : 0)
    at -= hop.length
  }
  const last = edge.geo[edge.geo.length - 1]!
  return hopPoint(last, 1)
}

export interface Placement {
  /** Each node's anchor: where its box goes once its size is known. */
  anchors: Map<string, { x: number; y: number; ax: number; ay: number; slot: Slot; up?: boolean }>
  /** The cloud band's box. */
  cloud: { x: number; y: number; w: number; h: number }
  /** Where the "N more" chip goes, when there is one. */
  more: Point | null
  /** The same for the right column. */
  moreRight: Point | null
  /** Where each side's label goes. */
  zones: { left: Point | null; right: Point | null }
  /** The least height that holds it all; a lower stage scrolls. */
  height: number
}

export interface Columns {
  center: string | null
  left: string[]
  right: string[]
  tiles: string[]
  more: number
  moreRight: number
  /** How many rows, from the top, a link reaches on either side. */
  linked?: number
}

/** The relays' band: its box's top and sides, and where its nodes and chips sit in it. */
export const BAND = {
  compact: { top: 10, side: 10, pad: 10, gap: 10, row: { y: 14, h: 26, bottom: 14 }, chipY: 10 },
  full: { top: 16, side: 20, pad: 14, gap: 12, row: { y: 50, h: 50, bottom: 18 }, chipY: 32 },
}
export const CHIP_H = 23
/**
 * The full view's groups of relays, but for a cell's width, which their names decide. The half row
 * shows that a longer one scrolls.
 */
export const GRID: Omit<RelayGrid, 'cell'> = {
  h: 22,
  gap: 2,
  pad: 8,
  head: 28,
  rows: 9.5,
  whole: 12,
}

/** The least the center's and the tiles' sides keep clear of the columns. */
const CLEAR = 16
const TILE = { w: 132, h: 112, gap: 14 }

/** What the chips' own rows or the groups add to the band, which moves the rest down. */
const extraOf = (relays: RelayBand, row: { y: number; h: number; bottom: number }): number =>
  relays.height - (row.y + row.h + row.bottom)

/**
 * Where each node goes in a stage `width` × `height`, below the relays' `band`. A stage too narrow
 * for the columns and what is between them puts the center below them, and the tiles in rows.
 */
export function place(
  layout: GraphLayout,
  columns: Columns,
  relays: RelayBand,
  sizes: Readonly<Record<string, { w: number; h: number }>>,
  width: number,
  height: number,
): Placement {
  const anchors: Placement['anchors'] = new Map()
  const compact = layout === 'compact'
  const pad = compact ? 14 : 34
  const { top: bandTop, side, pad: bandPad, row } = BAND[compact ? 'compact' : 'full']
  const cloud = { x: side, y: bandTop, w: width - side * 2, h: relays.height }
  for (const slot of relays.slots) {
    anchors.set(slot.id, {
      x: cloud.x + bandPad + slot.x,
      y: cloud.y + slot.y,
      ax: 0.5,
      ay: 0,
      slot: 'relay',
    })
  }
  const extra = extraOf(relays, row)
  const below = (share: number): number => extra + (height - extra) * share
  const widest = (ids: string[]): number => Math.max(0, ...ids.map((id) => sizes[id]?.w ?? 0))
  const tallest = (ids: string[]): number => Math.max(0, ...ids.map((id) => sizes[id]?.h ?? 0))
  const leftEnd = columns.left.length > 0 ? pad + widest(columns.left) : 0
  if (layout === 'fleet') {
    const top = cloud.y + cloud.h + 56
    const least = Math.max(56, tallest(columns.left) + 6)
    const rows = columns.left.length + (columns.more > 0 ? 1 : 0)
    const step = Math.max(least, Math.min(86, (height - top - 40) / Math.max(1, rows)))
    columns.left.forEach((id, i) => {
      anchors.set(id, { x: pad, y: top + i * step, ax: 0, ay: 0, slot: 'left' })
    })
    const start = 0.35
    const end = Math.min(0.92, 1 - (pad / 2 + TILE.w / 2) / Math.max(1, width))
    const t = columns.tiles.length
    const between = ((end - start) * width) / Math.max(1, t - 1)
    const roomy =
      (t < 2 || between >= TILE.w + TILE.gap) && start * width - TILE.w / 2 >= leftEnd + CLEAR / 2
    // Lower for longer arcs, as far as the stage shows the tiles whole.
    const lowest = height - TILE.h / 2 - 16
    const y = Math.max(top + 100, Math.min(Math.max(top + 160, below(0.55)), lowest))
    let bottom = y + TILE.h / 2
    if (roomy) {
      columns.tiles.forEach((id, i) => {
        const x = (start + (t === 1 ? (end - start) / 2 : ((end - start) * i) / (t - 1))) * width
        anchors.set(id, { x, y, ax: 0.5, ay: 0.5, slot: 'tile' })
      })
    } else {
      const from = Math.max(pad, leftEnd + CLEAR)
      const room = width - pad - from
      const across = Math.min(t, Math.max(1, Math.floor(room / (TILE.w + TILE.gap))))
      const tall = Math.max(TILE.h, tallest(columns.tiles)) + TILE.gap
      columns.tiles.forEach((id, i) => {
        anchors.set(id, {
          x: from + ((i % across) + 0.5) * (room / across),
          y: top + (Math.floor(i / across) + 0.5) * tall,
          ax: 0.5,
          ay: 0.5,
          slot: 'tile',
        })
      })
      bottom = top + Math.ceil(t / across) * tall
    }
    return {
      anchors,
      cloud,
      more: columns.more > 0 ? { x: pad, y: top + columns.left.length * step + 4 } : null,
      moreRight: null,
      zones: { left: { x: pad, y: top - 26 }, right: null },
      height: Math.max(top + rows * least, bottom) + 20,
    }
  }
  // Tall groups of relays take from the room the lines have below them.
  const top = cloud.y + cloud.h + (compact ? 38 : Math.max(84, 120 - extraOf(relays, row) / 3))
  const rowStep = compact ? 48 : 90
  const least = Math.max(compact ? 44 : 62, tallest([...columns.left, ...columns.right]) + 6)
  const fit = (count: number): number =>
    Math.max(least, Math.min(rowStep, (height - top - 30) / Math.max(1, count)))
  const middle = columns.center ? (sizes[columns.center] ?? { w: 0, h: 0 }) : { w: 0, h: 0 }
  const rightStart = columns.right.length > 0 ? width - pad - widest(columns.right) : width
  const beside =
    (width - middle.w) / 2 >= leftEnd + CLEAR && (width + middle.w) / 2 <= rightStart - CLEAR
  const rightRows = columns.right.length + (columns.moreRight > 0 ? 1 : 0)
  const rows = Math.max(columns.left.length + (columns.more > 0 ? 1 : 0), rightRows)
  const leftStep = beside ? fit(columns.left.length + (columns.more > 0 ? 1 : 0)) : least
  const rightStep = beside ? fit(rightRows) : least
  // Below the rows with links, as many as there is room for, so that no link passes behind it.
  let clear = 0
  for (let row = 0; row < (columns.linked ?? 0); row++) {
    const under = top + row * Math.max(leftStep, rightStep) + least / 2 + 12 + middle.h / 2
    if (under + middle.h / 2 + 20 <= height) clear = under
  }
  const cy = beside
    ? compact
      ? Math.max(top + 30, below(0.6))
      : Math.max(top + 80, below(0.62), clear)
    : top + rows * least + CLEAR + middle.h / 2
  if (columns.center) {
    anchors.set(columns.center, { x: width / 2, y: cy, ax: 0.5, ay: 0.5, slot: 'center' })
  }
  columns.left.forEach((id, i) => {
    anchors.set(id, { x: pad, y: top + i * leftStep, ax: 0, ay: 0, slot: 'left' })
  })
  columns.right.forEach((id, i) => {
    anchors.set(id, {
      x: width - pad,
      y: top + i * rightStep,
      ax: 1,
      ay: 0,
      slot: 'right',
      ...(i === 0 ? { up: true } : {}),
    })
  })
  return {
    anchors,
    cloud,
    more: columns.more > 0 ? { x: pad, y: top + columns.left.length * leftStep + 4 } : null,
    moreRight:
      columns.moreRight > 0
        ? { x: width - pad, y: top + columns.right.length * rightStep + 4 }
        : null,
    zones: compact
      ? { left: null, right: null }
      : { left: { x: pad, y: top - 28 }, right: { x: width - pad, y: top - 28 } },
    height: Math.max(
      top + rows * least + 10,
      (beside ? top + (compact ? 30 : 80) : cy) + middle.h / 2 + 16,
    ),
  }
}

/** A node's box from its anchor and measured size. */
export function boxOf(
  id: string,
  anchor: Placement['anchors'] extends Map<string, infer A> ? A : never,
  size: { w: number; h: number },
): NodeBox {
  return {
    id,
    slot: anchor.slot,
    x: Math.round(anchor.x - anchor.ax * size.w),
    y: Math.round(anchor.y - anchor.ay * size.h),
    w: size.w,
    h: size.h,
    ...(anchor.up ? { up: true } : {}),
  }
}
