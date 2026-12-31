// Custom SVG renderer for Mermaid diagrams inside replies: Mermaid parses the source text into
// its diagram database; node sizing, nested group layout, orthogonal rounded edge routing, color
// assignment, and SVG output are all handled here on top of Kettu's shared diagram engine.

import type { Box, DiagramEdge, Direction, NodeShape, PlacedNode } from './format'
import { placeNodes } from './layout'
import { textWidth } from './measure'
import type { Point } from './ports'
import {
  GROUP_HUE_ORDER,
  nearestReplyHue,
  resolveReplyHueName,
  type ReplyDiagramTheme,
  type ReplyHue,
} from './reply-palette'
import { routeEdges, type Zone } from './routes'

export type TextMeasureFn = (text: string, size: number, weight: number) => number
export type ColorResolveFn = (raw: string) => string | null

export interface ReplyMermaidOptions {
  theme: ReplyDiagramTheme
  fontFamily: string
  /** Available horizontal width in CSS pixels; wide horizontal graphs reflow vertically when tight. */
  room?: number
  measureText?: TextMeasureFn
  resolveColor?: ColorResolveFn
}

export interface ReplyMermaidPicture {
  svg: string
  width: number
  height: number
}

/** Minimal parsed Mermaid graph node shape read from `db.getData().nodes`. */
export interface MermaidGraphNode {
  id: string
  label?: string
  shape?: string
  isGroup?: boolean
  parentId?: string
  cssClasses?: string
  cssStyles?: readonly string[]
  cssCompiledStyles?: readonly string[]
  attributes?: readonly { type?: string; name?: string; keys?: readonly string[] }[]
  annotations?: readonly string[]
  members?: readonly { text?: string }[]
  methods?: readonly { text?: string }[]
}

/** Minimal parsed Mermaid graph edge shape read from `db.getData().edges`. */
export interface MermaidGraphEdge {
  start: string
  end: string
  label?: string
  pattern?: string
  stroke?: string
  thickness?: string
  arrowTypeStart?: string
  arrowTypeEnd?: string
}

export interface MermaidGraphData {
  nodes: readonly MermaidGraphNode[]
  edges: readonly MermaidGraphEdge[]
  direction?: string
}

export interface MermaidSequenceActor {
  name: string
  description?: string
}

export interface MermaidSequenceMessage {
  type: number
  from?: string
  to?: string
  message?: string
  placement?: number
  activate?: boolean
}

export interface MermaidSequenceBox {
  name?: string
  fill?: string
  actorKeys?: readonly string[]
}

export interface MermaidSequenceDb {
  getActors: () =>
    | Map<string, MermaidSequenceActor>
    | Iterable<[string, MermaidSequenceActor] | MermaidSequenceActor>
  getMessages: () => readonly MermaidSequenceMessage[]
  getBoxes?: () => readonly MermaidSequenceBox[]
}

export interface ParsedMermaidDiagram {
  type: string
  db: {
    getData?: () => MermaidGraphData
    getDirection?: () => string
    getActors?: MermaidSequenceDb['getActors']
    getMessages?: MermaidSequenceDb['getMessages']
    getBoxes?: MermaidSequenceDb['getBoxes']
  }
}

type LeafKind = 'step' | 'pill' | 'decision' | 'data' | 'note' | 'dot' | 'ring' | 'table' | 'bar'

interface Leaf extends Box {
  id: string
  kind: LeafKind
  parent?: string
  hue: ReplyHue
  given?: ReplyHue
  rows: { t: string; main: boolean }[]
  head?: string
  tag?: string
  cells?: string[][]
  cols?: number[]
  split?: number
}

interface Group extends Box {
  id: string
  label: string
  parent?: string
  hue: ReplyHue
  depth: number
}

interface Link {
  from: string
  to: string
  label: string
  dashed: boolean
  thick: boolean
  invisible: boolean
  a: string
  b: string
}

const SHAPES: Readonly<Record<string, LeafKind>> = {
  diamond: 'decision',
  diam: 'decision',
  decision: 'decision',
  question: 'decision',
  choice: 'decision',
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

const ROW_HEIGHT = 26
const TABLE_HEAD = 34

const HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '\u2013',
  mdash: '\u2014',
  hellip: '\u2026',
  rarr: '\u2192',
  larr: '\u2190',
  harr: '\u2194',
  laquo: '\u00ab',
  raquo: '\u00bb',
  times: '\u00d7',
  middot: '\u00b7',
}

function esc(t: string): string {
  return t
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function r1(v: number): string {
  return String(Math.round(v * 10) / 10)
}

function decodeEntities(raw: string): string {
  return raw.replace(/[#&](#?)([a-zA-Z0-9]{1,10});/g, (whole, hash: string, body: string) => {
    if (!hash) {
      const lower = body.toLowerCase()
      if (Object.hasOwn(HTML_ENTITIES, lower)) return HTML_ENTITIES[lower]!
    }
    const code = /^\d+$/.test(body)
      ? Number(body)
      : /^x[0-9a-f]+$/i.test(body)
        ? Number(`0${body}`)
        : NaN
    if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
      try {
        return String.fromCodePoint(code)
      } catch {
        return whole
      }
    }
    return whole
  })
}

function linesOf(label: unknown): string[] {
  if (typeof label !== 'string' && typeof label !== 'number') return []
  const cleaned = decodeEntities(
    String(label)
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/?[a-z][^>]*>/gi, '')
      .replaceAll('\\n', '\n'),
  )
  return cleaned
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
}

function defaultMeasure(text: string, size: number, weight: number): number {
  const boost = weight >= 600 ? 1.05 : weight >= 500 ? 1.02 : 1
  return textWidth(text, size) * boost
}

function svgText(
  t: string,
  x: number,
  y: number,
  o: { size?: number; weight?: number; fill: string; anchor?: string; opacity?: number },
): string {
  const op = o.opacity !== undefined && o.opacity < 1 ? ` fill-opacity="${r1(o.opacity)}"` : ''
  return (
    `<text x="${r1(x)}" y="${r1(y)}" font-size="${o.size ?? 13}" font-weight="${o.weight ?? 400}" ` +
    `fill="${o.fill}"${op} text-anchor="${o.anchor ?? 'middle'}">${esc(t)}</text>`
  )
}

/** Breaks a line that is too long; CJK between characters, other text between words. */
function wrapLine(
  t: string,
  max: number,
  size: number,
  weight: number,
  measure: TextMeasureFn,
): string[] {
  const total = measure(t, size, weight)
  if (total <= max) return [t]
  const parts = t.match(
    /[\u2e80-\u9fff\uff00-\uffef][，。、！？：；）」』”]*|[^\s\u2e80-\u9fff\uff00-\uffef]+|\s+/g,
  ) ?? [t]
  const out: string[] = []
  let row = ''
  const n = Math.ceil(total / max)
  const even = Math.min(max, (total / n) * 1.12)
  for (const p of parts) {
    if (row.trim() && measure(row + p, size, weight) > even) {
      out.push(row.trim())
      row = p.trimStart()
    } else {
      row += p
    }
  }
  if (row.trim()) out.push(row.trim())
  return out
}

function sizeLeaf(n: Leaf, measure: TextMeasureFn): void {
  if (n.kind === 'dot') {
    n.w = 14
    n.h = 14
    return
  }
  if (n.kind === 'ring') {
    n.w = 18
    n.h = 18
    return
  }
  if (n.kind === 'bar') {
    n.w = 90
    n.h = 6
    return
  }
  if (n.kind === 'table') {
    const cells = n.cells ?? []
    const count = Math.max(1, ...cells.map((c) => c.length))
    n.cols = []
    for (let i = 0; i < count; i++) {
      n.cols.push(Math.max(0, ...cells.map((c) => (c[i] ? measure(c[i]!, 12, 400) : 0))))
    }
    const inner = n.cols.reduce((a, b) => a + b, 0) + (count - 1) * 14
    n.w = Math.max(
      120,
      Math.ceil(
        Math.max(inner, measure(n.head ?? n.id, 13, 600), n.tag ? measure(n.tag, 11, 400) : 0) + 32,
      ),
    )
    n.h =
      TABLE_HEAD +
      (n.tag ? 14 : 0) +
      (cells.length ? cells.length * ROW_HEIGHT + 11 : 0) +
      (n.split ? 6 : 0)
    return
  }
  const max = n.kind === 'decision' ? 120 : 200
  n.rows = n.rows.flatMap((r) =>
    wrapLine(r.t, r.main ? max : max + 20, r.main ? 13 : 12, r.main ? 500 : 400, measure).map(
      (t) => ({ t, main: r.main }),
    ),
  )
  const w = Math.max(0, ...n.rows.map((r) => measure(r.t, r.main ? 13 : 12, r.main ? 500 : 400)))
  const h = Math.max(18, n.rows.length * 18)
  if (n.kind === 'decision') {
    n.h = Math.max(64, Math.ceil(h * 2.1 + 20))
    n.w = Math.max(124, Math.ceil(w / Math.max(0.25, 1 - h / n.h) + 20))
  } else if (n.kind === 'data') {
    n.w = Math.max(112, Math.ceil(w + 36))
    n.h = h + 38
  } else {
    n.w = Math.max(112, Math.ceil(w + 36))
    n.h = h + 24
  }
}

function dirOf(d: string): Direction {
  const key = d.trim().toUpperCase()
  if (key === 'LR') return 'right'
  if (key === 'RL') return 'left'
  if (key === 'BT') return 'up'
  return 'down'
}

function shapeFor(n: Leaf): NodeShape {
  if (n.kind === 'decision') return 'decision'
  if (n.kind === 'pill') return 'start-end'
  if (n.kind === 'data') return 'data'
  return 'step'
}

function air(k: Leaf | Group): boolean {
  return 'kind' in k && k.kind === 'table'
}

/** Lays out one group's children as a page of their own, inner groups first, then places it whole. */
function layGroup(
  id: string | undefined,
  leaves: Leaf[],
  groups: Group[],
  links: Link[],
  dir: Direction,
  measure: TextMeasureFn,
): Box {
  const kids: (Leaf | Group)[] = [
    ...groups.filter((g) => g.parent === id),
    ...leaves.filter((n) => n.parent === id),
  ]
  for (const g of kids) {
    if (!('kind' in g)) layGroup(g.id, leaves, groups, links, dir, measure)
  }
  if (kids.length === 0) {
    if (id === undefined) return { x: 0, y: 0, w: 0, h: 0 }
    const g = groups.find((o) => o.id === id)!
    const title = measure(g.label, 12, 600) + 36
    Object.assign(g, { x: 0, y: 0, w: Math.max(120, Math.ceil(title)), h: 58 })
    return g
  }
  const parentOf = new Map<string, string | undefined>([
    ...groups.map((g) => [g.id, g.parent] as const),
    ...leaves.map((n) => [n.id, n.parent] as const),
  ])
  const lift = (x: string): string | undefined => {
    let c: string | undefined = x
    while (c !== undefined && parentOf.get(c) !== id) c = parentOf.get(c)
    return c
  }
  const seen = new Map<string, DiagramEdge>()
  for (const l of links) {
    const a = lift(l.from)
    const b = lift(l.to)
    if (a === undefined || b === undefined || a === b) continue
    const k = `${a}>${b}`
    const had = seen.get(k)
    const reverse = seen.has(`${b}>${a}`)
    if (!had && reverse && (groups.some((g) => g.id === a) || groups.some((g) => g.id === b))) {
      continue
    }
    if (!had) {
      seen.set(k, { from: a, to: b, ...(l.label ? { text: l.label } : {}) })
    } else if (l.label.length > (had.text ?? '').length) {
      had.text = l.label
    }
  }
  const across = dir === 'right' || dir === 'left'
  const edges = [...seen.values()]
  const pos = new Map<string, Box>()
  if (edges.length === 0 && kids.length > 1) {
    const wide = Math.max(...kids.map((k) => k.w))
    let at = 0
    if (id !== undefined && across) {
      for (const k of kids) {
        if ('kind' in k && (k.kind === 'step' || k.kind === 'pill' || k.kind === 'data')) {
          k.w = wide
        }
      }
    }
    for (const k of kids) {
      if (across) {
        pos.set(k.id, { x: (wide - k.w) / 2, y: at, w: k.w, h: k.h })
        at += k.h + 18
      } else {
        pos.set(k.id, { x: at, y: 0, w: k.w, h: k.h })
        at += k.w + 22
      }
    }
  } else {
    const placed = placeNodes({
      id: 'p',
      name: '',
      direction: dir,
      nodes: kids.map((k) => ({
        id: k.id,
        shape: 'kind' in k ? shapeFor(k) : 'step',
        text: '',
        w: k.w + (across && air(k) ? 28 : 0),
        h: k.h + (!across && air(k) ? 28 : 0),
      })),
      edges,
    })
    for (const n of placed.nodes) {
      const k = kids.find((o) => o.id === n.id)!
      pos.set(n.id, {
        x: n.x + (n.w - k.w) / 2,
        y: n.y + (n.h - k.h) / 2,
        w: k.w,
        h: k.h,
      })
    }
  }
  const move = (k: Leaf | Group, dx: number, dy: number): void => {
    k.x += dx
    k.y += dy
    if (!('kind' in k)) {
      for (const c of groups) if (c.parent === k.id) move(c, dx, dy)
      for (const c of leaves) if (c.parent === k.id) move(c, dx, dy)
    }
  }
  const boxes = [...pos.values()]
  const x0 = Math.min(...boxes.map((p) => p.x))
  const y0 = Math.min(...boxes.map((p) => p.y))
  for (const k of kids) {
    const p = pos.get(k.id)!
    move(k, p.x - x0 - k.x, p.y - y0 - k.y)
  }
  const w = Math.max(0, ...kids.map((k) => k.x + k.w))
  const h = Math.max(0, ...kids.map((k) => k.y + k.h))
  if (id === undefined) return { x: 0, y: 0, w, h }
  const g = groups.find((o) => o.id === id)!
  const hasLabel = g.label.trim() !== ''
  const title = hasLabel ? measure(g.label, 12, 600) + 36 : 0
  const extra = Math.max(0, (title - (w + 36)) / 2)
  const topPad = hasLabel ? 40 : 18
  for (const k of kids) move(k, 18 + extra, topPad)
  Object.assign(g, { x: 0, y: 0, w: w + 36 + extra * 2, h: h + topPad + 18 })
  return g
}

function corners(pts: readonly Point[], radius: number): string {
  let d = `M${r1(pts[0]!.x)} ${r1(pts[0]!.y)}`
  for (let i = 1; i < pts.length - 1; i++) {
    const p = pts[i]!
    const q = pts[i - 1]!
    const s = pts[i + 1]!
    const a = Math.hypot(p.x - q.x, p.y - q.y)
    const b = Math.hypot(s.x - p.x, s.y - p.y)
    const r = Math.min(radius, a / 2, b / 2) || 0
    if (!a || !b) continue
    d +=
      `L${r1(p.x + ((q.x - p.x) * r) / a)} ${r1(p.y + ((q.y - p.y) * r) / a)}` +
      `Q${r1(p.x)} ${r1(p.y)} ${r1(p.x + ((s.x - p.x) * r) / b)} ${r1(p.y + ((s.y - p.y) * r) / b)}`
  }
  const e = pts.at(-1)!
  return `${d}L${r1(e.x)} ${r1(e.y)}`
}

/** The sign at a line's end; `back` is how far the line stops short of it. */
function tip(
  kind: string,
  at: Point,
  from: Point,
  ink: string,
  ground: string,
): { svg: string; back: number } {
  const len = Math.hypot(at.x - from.x, at.y - from.y) || 1
  const ux = (at.x - from.x) / len
  const uy = (at.y - from.y) / len
  const p = (b: number, s: number) => `${r1(at.x - ux * b - uy * s)} ${r1(at.y - uy * b + ux * s)}`
  const line = (d: string) =>
    `<path d="${d}" fill="none" stroke="${ink}" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>`
  const ring = (b: number) =>
    `<circle cx="${r1(at.x - ux * b)}" cy="${r1(at.y - uy * b)}" r="3.6" fill="${ground}" stroke="${ink}" stroke-width="1.4"/>`
  switch (kind) {
    case 'none':
    case '':
      return { svg: '', back: 0 }
    case 'extension':
      return {
        svg: `<path d="M${p(1, 0)}L${p(12, 6.5)}L${p(12, -6.5)}Z" fill="${ground}" stroke="${ink}" stroke-width="1.4" stroke-linejoin="round"/>`,
        back: 12,
      }
    case 'composition':
    case 'aggregation':
      return {
        svg: `<path d="M${p(1, 0)}L${p(8, 5)}L${p(15, 0)}L${p(8, -5)}Z" fill="${kind === 'composition' ? ink : ground}" stroke="${ink}" stroke-width="1.4" stroke-linejoin="round"/>`,
        back: 15,
      }
    case 'arrow_circle':
      return { svg: ring(4.5), back: 8 }
    case 'arrow_cross':
      return { svg: line(`M${p(3, 4)}L${p(11, -4)}M${p(3, -4)}L${p(11, 4)}`), back: 0 }
    case 'only_one':
      return { svg: line(`M${p(6, 5)}L${p(6, -5)}M${p(10, 5)}L${p(10, -5)}`), back: 0 }
    case 'zero_or_one':
      return { svg: line(`M${p(6, 5)}L${p(6, -5)}`) + ring(13), back: 0 }
    case 'one_or_more':
      return {
        svg: line(`M${p(0, 5.5)}L${p(9, 0)}L${p(0, -5.5)}M${p(12, 5)}L${p(12, -5)}`),
        back: 0,
      }
    case 'zero_or_more':
      return { svg: line(`M${p(0, 5.5)}L${p(9, 0)}L${p(0, -5.5)}`) + ring(12.6), back: 0 }
    default:
      return {
        svg: `<path d="M${p(0.5, 0)}L${p(8, 3.9)}Q${p(6.4, 0)} ${p(8, -3.9)}Z" fill="${ink}" stroke="${ink}" stroke-width=".8" stroke-linejoin="round"/>`,
        back: 6,
      }
  }
}

function pull(at: Point, from: Point, back: number): Point {
  const l = Math.hypot(at.x - from.x, at.y - from.y) || 1
  return { x: at.x - ((at.x - from.x) * back) / l, y: at.y - ((at.y - from.y) * back) / l }
}

function frame(body: readonly string[], b: Box, fontFamily: string): ReplyMermaidPicture {
  const m = 6
  const w = Math.max(1, Math.ceil(b.w + m * 2))
  const h = Math.max(1, Math.ceil(b.h + m * 2))
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" ` +
    `viewBox="${r1(b.x - m)} ${r1(b.y - m)} ${w} ${h}" font-family="${esc(fontFamily)}">` +
    `${body.join('')}</svg>`
  return { svg, width: w, height: h }
}

function drawNode(n: Leaf, theme: ReplyDiagramTheme): string {
  const h = theme.hues[n.hue]
  const b = theme.base
  const { x, y, w } = n
  const H = n.h
  const mid = x + w / 2
  const edge = `fill="${h.fill}" stroke="${h.line}" stroke-width="1"`
  if (n.kind === 'dot')
    return `<circle cx="${r1(mid)}" cy="${r1(y + H / 2)}" r="6" fill="${b.edge}"/>`
  if (n.kind === 'ring') {
    return (
      `<circle cx="${r1(mid)}" cy="${r1(y + H / 2)}" r="8" fill="${b.bg}" stroke="${b.edge}" stroke-width="1.4"/>` +
      `<circle cx="${r1(mid)}" cy="${r1(y + H / 2)}" r="4" fill="${b.edge}"/>`
    )
  }
  if (n.kind === 'bar') {
    return `<rect x="${r1(x)}" y="${r1(y)}" width="${r1(w)}" height="${r1(H)}" rx="3" fill="${b.edge}"/>`
  }
  if (n.kind === 'table') {
    const cells = n.cells ?? []
    const cols = n.cols ?? []
    const top = TABLE_HEAD + (n.tag ? 14 : 0)
    const out = [
      `<rect x="${r1(x)}" y="${r1(y)}" width="${r1(w)}" height="${r1(H)}" rx="10" fill="${cells.length ? b.bg : h.fill}" stroke="${h.line}" stroke-width="1"/>`,
    ]
    if (cells.length) {
      out.push(
        `<path d="M${r1(x + 0.5)} ${r1(y + top)}V${r1(y + 10)}a9.5 9.5 0 0 1 9.5 -9.5H${r1(x + w - 10)}a9.5 9.5 0 0 1 9.5 9.5V${r1(y + top)}Z" fill="${h.fill}"/>`,
      )
    }
    if (n.tag) out.push(svgText(n.tag, mid, y + 16, { size: 11, fill: h.ink }))
    out.push(
      svgText(n.head ?? n.id, mid, y + (n.tag ? 33 : TABLE_HEAD / 2 + 4.6), {
        weight: 600,
        fill: h.ink,
      }),
    )
    cells.forEach((c, i) => {
      const extra = n.split !== undefined && i >= n.split ? 6 : 0
      const ty = y + top + 5 + i * ROW_HEIGHT + extra + 17
      let tx = x + 16
      if (n.split !== undefined && i === n.split && i > 0) {
        out.push(`<path d="M${r1(x + 1)} ${r1(ty - 20)}H${r1(x + w - 1)}" stroke="${b.rule}"/>`)
      }
      c.forEach((t, k) => {
        if (t) {
          out.push(
            svgText(t, tx, ty, {
              size: 12,
              anchor: 'start',
              weight: k === 1 && c.length > 1 ? 500 : 400,
              fill: c.length === 1 || k === 1 ? b.text : b.text2,
            }),
          )
        }
        tx += (cols[k] ?? 0) + 14
      })
    })
    return out.join('')
  }
  let shape: string
  let dy = 0
  if (n.kind === 'decision') {
    const k = 7
    const hw = w / 2
    const hh = H / 2
    const l = Math.hypot(hw, hh)
    const a = (hw * k) / l
    const c = (hh * k) / l
    const X = mid
    const Y = y + hh
    shape =
      `<path d="M${r1(X - a)} ${r1(y + c)}Q${r1(X)} ${r1(y)} ${r1(X + a)} ${r1(y + c)}` +
      `L${r1(x + w - a)} ${r1(Y - c)}Q${r1(x + w)} ${r1(Y)} ${r1(x + w - a)} ${r1(Y + c)}` +
      `L${r1(X + a)} ${r1(y + H - c)}Q${r1(X)} ${r1(y + H)} ${r1(X - a)} ${r1(y + H - c)}` +
      `L${r1(x + a)} ${r1(Y + c)}Q${r1(x)} ${r1(Y)} ${r1(x + a)} ${r1(Y - c)}Z" ${edge}/>`
  } else if (n.kind === 'data') {
    const e = 8
    dy = 5
    shape =
      `<path d="M${r1(x)} ${r1(y + e)}A${r1(w / 2)} ${e} 0 0 1 ${r1(x + w)} ${r1(y + e)}` +
      `V${r1(y + H - e)}A${r1(w / 2)} ${e} 0 0 1 ${r1(x)} ${r1(y + H - e)}Z" ${edge}/>` +
      `<path d="M${r1(x)} ${r1(y + e)}A${r1(w / 2)} ${e} 0 0 0 ${r1(x + w)} ${r1(y + e)}" fill="none" stroke="${h.line}"/>`
  } else {
    const rx = n.kind === 'pill' ? r1(Math.min(H / 2, 24)) : '10'
    shape = `<rect x="${r1(x)}" y="${r1(y)}" width="${r1(w)}" height="${r1(H)}" rx="${rx}" ${n.kind === 'note' ? `fill="${h.fill}"` : edge}/>`
  }
  const first = y + H / 2 + dy - (n.rows.length - 1) * 9 + 4.6
  return (
    shape +
    n.rows
      .map((r, i) =>
        svgText(r.t, mid, first + i * 18, {
          size: r.main ? 13 : 12,
          weight: r.main ? 500 : 400,
          fill: h.ink,
          opacity: r.main ? 1 : 0.78,
        }),
      )
      .join('')
  )
}

function within(
  p: string | undefined,
  id: string,
  parent: ReadonlyMap<string, string | undefined>,
): boolean {
  while (p !== undefined) {
    if (p === id) return true
    p = parent.get(p)
  }
  return false
}

function authorHue(node: MermaidGraphNode, resolveColor?: ColorResolveFn): ReplyHue | undefined {
  for (const token of `${node.cssClasses ?? ''}`.split(/\s+/)) {
    const hue = resolveReplyHueName(token)
    if (hue) return hue
  }
  const styles = [...(node.cssCompiledStyles ?? []), ...(node.cssStyles ?? [])]
  const fill = styles
    .map((s) => /(?:^|;)\s*fill\s*:\s*([^;!]+)/i.exec(s)?.[1]?.trim())
    .filter(
      (v): v is string => typeof v === 'string' && v !== '' && !/^(?:none|transparent)$/i.test(v),
    )
    .pop()
  const stroke = styles
    .map((s) => /(?:^|;)\s*stroke\s*:\s*([^;!]+)/i.exec(s)?.[1]?.trim())
    .filter(
      (v): v is string => typeof v === 'string' && v !== '' && !/^(?:none|transparent)$/i.test(v),
    )
    .pop()
  const raw = fill ?? stroke
  if (!raw) return undefined
  const normalized = resolveColor ? resolveColor(raw) : raw
  return normalized ? nearestReplyHue(normalized) : undefined
}

function drawGraph(
  data: MermaidGraphData,
  dirName: string,
  kindTag: 'flow' | 'class' | '',
  options: ReplyMermaidOptions,
): ReplyMermaidPicture | null {
  const { theme, fontFamily, room } = options
  const measure = options.measureText ?? defaultMeasure
  const C = theme.hues
  const b = theme.base

  const links: Link[] = (data.edges ?? []).map((e) => ({
    from: e.start,
    to: e.end,
    label: linesOf(e.label).join(' '),
    dashed: e.pattern === 'dotted' || e.pattern === 'dashed',
    thick: e.thickness === 'thick',
    invisible: e.pattern === 'invisible' || e.thickness === 'invisible' || e.stroke === 'invisible',
    a: e.arrowTypeStart ?? 'none',
    b: e.arrowTypeEnd ?? 'none',
  }))
  const groupIds = new Set(
    (data.nodes ?? []).filter((n) => n.isGroup && n.shape !== 'noteGroup').map((n) => n.id),
  )
  const leafSource = (data.nodes ?? []).filter((n) => !n.isGroup)
  if (leafSource.length === 0) return null

  const order = new Map<string, number>()
  const rawGroups = (data.nodes ?? []).filter((n) => groupIds.has(n.id))
  rawGroups
    .slice()
    .reverse()
    .forEach((n, i) => order.set(n.id, kindTag === 'flow' ? i : -i))
  const tables = leafSource.some((n) => n.shape === 'erBox')

  const build = (dir: Direction) => {
    const groups: Group[] = rawGroups
      .map((n) => ({
        id: n.id,
        label: linesOf(n.label).join(' ') || n.id,
        parent: n.parentId && groupIds.has(n.parentId) ? n.parentId : undefined,
        hue: 'gray' as ReplyHue,
        depth: 0,
        x: 0,
        y: 0,
        w: 0,
        h: 0,
      }))
      .sort((p, q) => (order.get(p.id) ?? 0) - (order.get(q.id) ?? 0))

    const leaves: Leaf[] = leafSource.map((n) => {
      const table = n.shape === 'erBox' || n.shape === 'classBox'
      const rows = linesOf(n.label)
      const kind: LeafKind = table ? 'table' : (SHAPES[n.shape ?? ''] ?? 'step')
      const effectiveRows =
        rows.length > 0
          ? rows
          : kind === 'dot' || kind === 'ring' || kind === 'bar'
            ? [' ']
            : [n.id]
      const leaf: Leaf = {
        id: n.id,
        parent: n.parentId && groupIds.has(n.parentId) ? n.parentId : undefined,
        x: 0,
        y: 0,
        w: 0,
        h: 0,
        hue: 'blue',
        kind,
        rows: effectiveRows.map((t, i) => ({ t, main: i === 0 || effectiveRows.length > 3 })),
        given: authorHue(n, options.resolveColor),
      }
      if (n.shape === 'erBox') {
        leaf.head = rows[0] ?? n.id
        leaf.cells = (n.attributes ?? []).map((a) => [
          a.type ?? '',
          a.name ?? '',
          (a.keys ?? []).join(' '),
        ])
      }
      if (n.shape === 'classBox') {
        const cleanMember = (m: { text?: string }) =>
          decodeEntities(m.text ?? '').replaceAll('\\', '')
        const members = n.members ?? []
        const methods = n.methods ?? []
        leaf.head = rows[0] ?? n.id
        leaf.tag = n.annotations?.[0] ? `\u00ab${n.annotations[0]}\u00bb` : undefined
        leaf.cells = [
          ...members.map((m) => [cleanMember(m)]),
          ...methods.map((m) => [cleanMember(m)]),
        ]
        leaf.split = methods.length > 0 ? members.length : undefined
      }
      return leaf
    })

    // Color precedence: author style -> decision/note -> top-level group -> data/role.
    const parent = new Map(groups.map((g) => [g.id, g.parent]))
    const top = (id?: string): string | undefined => {
      let cur = id
      while (cur !== undefined && parent.get(cur) !== undefined) cur = parent.get(cur)
      return cur
    }
    const dots = new Set(
      leaves.filter((n) => n.kind === 'dot' || n.kind === 'ring').map((n) => n.id),
    )
    const ins = new Set<string>()
    const outs = new Set<string>()
    for (const l of links) {
      if (l.from === l.to || l.invisible || dots.has(l.from) || dots.has(l.to)) continue
      outs.add(l.from)
      ins.add(l.to)
    }
    const tops = groups.filter((g) => g.parent === undefined)
    tops.forEach((g, i) => {
      g.hue = tops.length === 1 ? 'gray' : GROUP_HUE_ORDER[i % GROUP_HUE_ORDER.length]!
    })
    for (const g of groups) {
      const root = tops.find((t) => t.id === top(g.id))
      if (root) g.hue = root.hue
      let p = g.parent
      while (p !== undefined) {
        g.depth++
        p = parent.get(p)
      }
    }
    for (const n of leaves) {
      const g = top(n.parent)
      const gh = g !== undefined ? tops.find((t) => t.id === g)?.hue : undefined
      n.hue =
        n.given ??
        (n.kind === 'decision' || n.kind === 'note' ? 'amber' : undefined) ??
        (gh && gh !== 'gray' ? gh : undefined) ??
        (n.kind === 'data'
          ? 'teal'
          : !ins.has(n.id) && outs.has(n.id)
            ? 'violet'
            : !outs.has(n.id) && ins.has(n.id)
              ? 'green'
              : 'blue')
      sizeLeaf(n, measure)
    }

    // Equalize similar step widths so columns align neatly.
    const plain = leaves.filter((n) => n.kind === 'step' || n.kind === 'pill' || n.kind === 'data')
    const common = Math.min(148, Math.max(0, ...plain.map((n) => n.w)))
    for (const n of plain) {
      if (n.w < common) n.w = common
    }

    // Map group-endpoint edges to a leaf inside the group.
    const leafIds = new Set(leaves.map((n) => n.id))
    const real = links
      .map((l) => ({
        ...l,
        from: groupIds.has(l.from)
          ? (leaves.filter((n) => within(n.parent, l.from, parent)).at(-1)?.id ?? l.from)
          : l.from,
        to: groupIds.has(l.to)
          ? (leaves.find((n) => within(n.parent, l.to, parent))?.id ?? l.to)
          : l.to,
      }))
      .filter((l) => leafIds.has(l.from) && leafIds.has(l.to))

    layGroup(undefined, leaves, groups, real, dir, measure)

    // Order unjoined siblings inside groups toward their external counterparts to reduce crossings.
    if (groups.length > 0) {
      const at = dir === 'right' || dir === 'left' ? 'y' : 'x'
      const by = new Map(leaves.map((n) => [n.id, n]))
      const key = new Map(
        leaves.map((n, i) => {
          const others = real
            .flatMap((l) =>
              l.from === n.id ? [by.get(l.to)!] : l.to === n.id ? [by.get(l.from)!] : [],
            )
            .filter((m) => m.parent !== n.parent)
          const avg = others.length
            ? others.reduce((s, m) => s + m[at] + (at === 'y' ? m.h : m.w) / 2, 0) / others.length
            : 1e6 + i
          return [n.id, avg] as const
        }),
      )
      const sorted = [...leaves].sort((p, q) =>
        p.parent === q.parent ? (key.get(p.id) ?? 0) - (key.get(q.id) ?? 0) : 0,
      )
      for (const n of leaves) {
        n.x = 0
        n.y = 0
      }
      for (const g of groups) {
        g.x = 0
        g.y = 0
      }
      layGroup(undefined, sorted, groups, real, dir, measure)
    }

    // Snap slightly misaligned target groups onto incoming cross-group lines to avoid small jogs.
    const flat = dir === 'right' || dir === 'left'
    const ax = flat ? 'y' : 'x'
    const side = flat ? 'h' : 'w'
    const unit = (id: string) => top(leaves.find((m) => m.id === id)?.parent)
    const moved = new Set<string>()
    for (const l of real) {
      if (l.invisible) continue
      const from = leaves.find((n) => n.id === l.from)!
      const to = leaves.find((n) => n.id === l.to)!
      const g = unit(l.to)
      if (g === undefined || g === unit(l.from) || moved.has(g)) continue
      const by = from[ax] + from[side] / 2 - to[ax] - to[side] / 2
      moved.add(g)
      if (!by || Math.abs(by) > 16) continue
      const own = groups.find((o) => o.id === g)!
      const next: Box = { ...own, [ax]: own[ax] + by }
      const hit = (o: Box) =>
        next.x < o.x + o.w + 12 &&
        o.x < next.x + next.w + 12 &&
        next.y < o.y + o.h + 12 &&
        o.y < next.y + next.h + 12
      if (
        tops.some((o) => o !== own && hit(o)) ||
        leaves.some((n) => n.parent === undefined && hit(n))
      ) {
        continue
      }
      for (const o of groups) if (top(o.id) === g) o[ax] += by
      for (const n of leaves) if (unit(n.id) === g) n[ax] += by
    }

    // Route visible edges around nodes, group titles, and unrelated groups.
    const visibleLinks = real.filter((l) => !l.invisible)
    const titleObstacles: PlacedNode[] = groups
      .filter((g) => g.label.trim() !== '')
      .map((g) => ({
        id: `title ${g.id}`,
        shape: 'text',
        text: '',
        x: g.x + 14,
        y: g.y + 8,
        w: measure(g.label, 12, 600) + 6,
        h: 20,
      }))
    const zones: Zone[] = groups.map((g) => ({
      x: g.x,
      y: g.y,
      w: g.w,
      h: g.h,
      has: new Set(leaves.filter((n) => within(n.parent, g.id, parent)).map((n) => n.id)),
    }))
    const paths = routeEdges(
      {
        direction: dir,
        nodes: [
          ...leaves.map((n) => ({
            id: n.id,
            shape: shapeFor(n),
            text: '',
            x: n.x,
            y: n.y,
            w: n.w,
            h: n.h,
          })),
          ...titleObstacles,
        ],
        edges: visibleLinks.map((l) => ({
          from: l.from,
          to: l.to,
          ...(l.label ? { text: l.label } : {}),
          ...(l.dashed ? { dashed: true } : {}),
        })),
      },
      tables,
      zones,
    )
    return { groups, leaves, visibleLinks, paths }
  }

  const dir = dirOf(dirName)
  let made = build(dir)
  const across = (m: ReturnType<typeof build>) =>
    Math.max(0, ...m.leaves.map((n) => n.x + n.w), ...m.groups.map((g) => g.x + g.w))
  if (room && (dir === 'right' || dir === 'left') && across(made) * 0.75 > room) {
    const down = build('down')
    if (across(down) < across(made) * 0.8) {
      made = down
    }
  }

  const { groups, leaves, visibleLinks, paths } = made
  const out: string[] = []
  const over: string[] = []
  for (const g of [...groups].sort((p, q) => p.depth - q.depth)) {
    const h = C[g.hue]
    out.push(
      `<rect x="${r1(g.x)}" y="${r1(g.y)}" width="${r1(g.w)}" height="${r1(g.h)}" rx="16" fill="${g.depth % 2 ? b.bg : h.wash}"/>`,
    )
    if (g.label.trim() !== '') {
      out.push(
        svgText(g.label, g.x + 18, g.y + 24, {
          size: 12,
          weight: 600,
          fill: h.ink,
          anchor: 'start',
        }),
      )
    }
  }
  const boxes: Box[] = [...groups, ...leaves]
  const kinds = new Map(leaves.map((n) => [n.id, n.kind]))
  const meet = (pts: Point[], l: Link): Point[] => {
    if (pts.length < 2) return pts
    if (kinds.get(l.from) === 'decision') pts[0] = pull(pts[0]!, pts[1]!, -3.5)
    if (kinds.get(l.to) === 'decision') pts[pts.length - 1] = pull(pts.at(-1)!, pts.at(-2)!, -3)
    return pts
  }

  paths.forEach((path, i) => {
    const l = visibleLinks[i]!
    const pts = meet(
      path.points.map((p) => ({ ...p })),
      l,
    )
    if (pts.length < 2) return
    const endTip = tip(l.b, pts.at(-1)!, pts.at(-2)!, b.edge, b.bg)
    const startTip = tip(l.a, pts[0]!, pts[1]!, b.edge, b.bg)
    pts[pts.length - 1] = pull(pts.at(-1)!, pts.at(-2)!, endTip.back)
    pts[0] = pull(pts[0]!, pts[1]!, startTip.back)
    out.push(
      `<path d="${corners(pts, 10)}" fill="none" stroke="${b.edge}" stroke-width="${l.thick ? 2.2 : 1.4}"${l.dashed ? ' stroke-dasharray="4 4"' : ''}/>`,
    )
    over.push(endTip.svg, startTip.svg)
    for (const p of pts) boxes.push({ x: p.x - 6, y: p.y - 6, w: 12, h: 12 })
    if (path.label && l.label) {
      const lw = measure(l.label, 12, 400) + 10
      const m = { x: path.label.x + path.label.w / 2, y: path.label.y + path.label.h / 2 }
      const on = groups
        .filter((g) => m.x > g.x && m.x < g.x + g.w && m.y > g.y && m.y < g.y + g.h)
        .sort((p, q) => q.depth - p.depth)[0]
      const labelBg = on ? (on.depth % 2 ? b.bg : C[on.hue].wash) : b.bg
      over.push(
        `<rect x="${r1(m.x - lw / 2)}" y="${r1(m.y - 9)}" width="${r1(lw)}" height="18" rx="5" fill="${labelBg}"/>`,
        svgText(l.label, m.x, m.y + 4.2, { size: 12, fill: b.text2 }),
      )
      boxes.push({ x: m.x - lw / 2, y: m.y - 10, w: lw, h: 20 })
    }
  })

  for (const n of leaves) out.push(drawNode(n, theme))
  if (boxes.length === 0) return null
  const x = Math.min(...boxes.map((o) => o.x))
  const y = Math.min(...boxes.map((o) => o.y))
  return frame(
    [...out, ...over],
    {
      x,
      y,
      w: Math.max(...boxes.map((o) => o.x + o.w)) - x,
      h: Math.max(...boxes.map((o) => o.y + o.h)) - y,
    },
    fontFamily,
  )
}

interface SeqFrame {
  kind: string
  y0: number
  y1: number
  x0: number
  x1: number
  l0: number
  title: string
  parts: { y: number; title: string }[]
}

const SEQ_OPEN: Readonly<Record<number, string>> = {
  10: 'loop',
  12: 'alt',
  15: 'opt',
  19: 'par',
  22: 'rect',
  27: 'critical',
  30: 'break',
  32: 'par',
}
const SEQ_ELSE = new Set([13, 20, 28])
const SEQ_CLOSE = new Set([11, 14, 16, 21, 23, 29, 31])
const SEQ_DOTTED = new Set([1, 4, 6, 25, 34])
const SEQ_CROSS = new Set([3, 4])
const SEQ_OPEN_LINE = new Set([5, 6])

function drawSequence(
  db: MermaidSequenceDb,
  options: ReplyMermaidOptions,
): ReplyMermaidPicture | null {
  const { theme, fontFamily } = options
  const measure = options.measureText ?? defaultMeasure
  const C = theme.hues
  const b = theme.base

  const msgs = db.getMessages()
  const rawActors = db.getActors()
  const actors: MermaidSequenceActor[] = [...rawActors].map((entry) =>
    Array.isArray(entry) ? entry[1] : entry,
  )
  if (actors.length === 0) return null

  const idx = new Map(actors.map((a, i) => [a.name, i]))
  const labels = actors.map((a) => linesOf(a.description).join(' ') || a.name)
  const wide = labels.map((t) => Math.max(92, Math.ceil(measure(t, 13, 600) + 32)))
  const txt = (m: MermaidSequenceMessage) => linesOf(typeof m.message === 'string' ? m.message : '')

  // Size each adjacent gap to hold its longest message label.
  const gap = actors.slice(1).map((_, i) => (wide[i]! + wide[i + 1]!) / 2 + 40)
  const need = (i: number, j: number, w: number) => {
    const lo = Math.min(i, j)
    const hi = Math.max(i, j)
    const have = gap.slice(lo, hi).reduce((s, g) => s + g, 0)
    if (have < w) {
      for (let k = lo; k < hi; k++) gap[k]! += (w - have) / (hi - lo)
    }
  }
  let auto = false
  for (const m of msgs) {
    if (m.type === 26) auto = true
    if (m.from === undefined || m.to === undefined) continue
    const i = idx.get(m.from)
    const j = idx.get(m.to)
    if (i === undefined || j === undefined) continue
    const w = Math.max(0, ...txt(m).map((t) => measure(t, 12, 400))) + 36 + (auto ? 20 : 0)
    if (i === j) {
      if (i < gap.length) gap[i] = Math.max(gap[i]!, w + 46)
    } else if (m.type === 2) {
      need(i, j, w - 60)
    } else {
      need(i, j, w)
    }
  }
  const X: number[] = [0]
  gap.forEach((g, i) => X.push(X[i]! + g))

  const seqBoxes = (db.getBoxes?.() ?? []).filter((box) => (box.actorKeys?.length ?? 0) > 0)
  const headY = seqBoxes.length > 0 ? 28 : 0
  const headH = 38
  const top = headY + headH
  const body: string[] = []
  const back: string[] = []
  const bars: string[] = []
  const boxes: Box[] = []
  const open: SeqFrame[] = []
  const active = new Map<string, number[]>()
  let y = top + 14
  let n = 0
  const depth = (a: string) => active.get(a)?.length ?? 0
  const reach = (x0: number, x1: number, line = x0) => {
    for (const f of open) {
      f.x0 = Math.min(f.x0, x0)
      f.x1 = Math.max(f.x1, x1)
      f.l0 = Math.min(f.l0, line)
    }
  }
  const emitActivationBar = (actorName: string, startY: number, endY: number) => {
    const i = idx.get(actorName)
    if (i === undefined) return
    const x = X[i]! + depth(actorName) * 4
    const h = C[GROUP_HUE_ORDER[i % GROUP_HUE_ORDER.length]!]
    bars.push(
      `<rect x="${r1(x - 5)}" y="${r1(startY - 2)}" width="10" height="${r1(Math.max(14, endY - startY + 4))}" rx="5" fill="${h.fill}" stroke="${h.line}"/>`,
    )
  }

  for (const m of msgs) {
    const openKind = SEQ_OPEN[m.type]
    if (openKind) {
      y += 10
      open.push({
        kind: openKind,
        y0: y,
        y1: y,
        x0: Infinity,
        x1: -Infinity,
        l0: Infinity,
        title: m.type === 22 ? '' : txt(m).join(' '),
        parts: [],
      })
      y += m.type === 22 ? 6 : 26
      continue
    }
    if (SEQ_ELSE.has(m.type)) {
      const current = open.at(-1)
      if (!current) continue
      y += 12
      current.parts.push({ y, title: txt(m).join(' ') })
      y += 24
      continue
    }
    if (SEQ_CLOSE.has(m.type)) {
      const f = open.pop()
      if (!f) continue
      y += 14
      f.y1 = y
      const fallbackLeft = X[0]!
      const fallbackRight = X.at(-1)!
      const fx0 = Number.isFinite(f.x0) ? f.x0 : fallbackLeft
      const fx1 = Number.isFinite(f.x1) ? f.x1 : fallbackRight
      const fl0 = Number.isFinite(f.l0) ? f.l0 : fx0
      const kw = f.kind === 'rect' ? 0 : measure(f.kind, 11, 600) + 16
      const x0 = Math.min(fx0 - 14, fl0 - kw - 20)
      const x1 = Math.max(
        fx1 + 22,
        fl0 +
          Math.max(measure(f.title, 12, 400), ...f.parts.map((p) => measure(p.title, 12, 400))) +
          34,
      )
      reach(x0, x1 - 10, fl0)
      const g: string[] = [
        `<rect x="${r1(x0)}" y="${r1(f.y0)}" width="${r1(x1 - x0)}" height="${r1(f.y1 - f.y0)}" rx="14" fill="${open.length % 2 ? C.gray.fill : C.gray.wash}"/>`,
      ]
      if (kw > 0) {
        g.push(
          `<rect x="${r1(x0 + 8)}" y="${r1(f.y0 + 8)}" width="${r1(kw)}" height="18" rx="9" fill="${open.length % 2 ? b.bg : C.gray.fill}"/>`,
          svgText(f.kind, x0 + 8 + kw / 2, f.y0 + 20.8, {
            size: 11,
            weight: 600,
            fill: C.gray.ink,
          }),
          svgText(f.title, fl0 + 14, f.y0 + 21.2, { size: 12, fill: b.text2, anchor: 'start' }),
        )
      }
      for (const p of f.parts) {
        g.push(
          `<path d="M${r1(x0 + 12)} ${r1(p.y)}H${r1(x1 - 12)}" stroke="${b.rule}" stroke-dasharray="4 4"/>`,
          svgText(p.title, fl0 + 14, p.y + 19, { size: 12, fill: b.text2, anchor: 'start' }),
        )
      }
      back.unshift(g.join(''))
      boxes.push({ x: x0, y: f.y0, w: x1 - x0, h: f.y1 - f.y0 })
      y += 6
      continue
    }
    if (m.type === 17 && m.from !== undefined) {
      active.set(m.from, [...(active.get(m.from) ?? []), y])
      continue
    }
    if (m.type === 18 && m.from !== undefined) {
      const startY = active.get(m.from)?.pop()
      if (startY !== undefined) emitActivationBar(m.from, startY, y)
      continue
    }
    if (m.type === 26 || m.from === undefined || m.to === undefined) continue
    const i = idx.get(m.from)
    const j = idx.get(m.to)
    if (i === undefined || j === undefined) continue
    const rows = txt(m)
    if (m.type === 2) {
      y += 12
      const w0 = Math.max(0, ...rows.map((t) => measure(t, 12, 400))) + 28
      const h = Math.max(1, rows.length) * 17 + 13
      const mid = (X[i]! + X[j]!) / 2
      const w = Math.max(w0, Math.abs(X[j]! - X[i]!) + 60 * (i === j ? 0 : 1))
      const x = m.placement === 0 ? X[i]! - w - 12 : m.placement === 1 ? X[i]! + 12 : mid - w / 2
      body.push(
        `<rect x="${r1(x)}" y="${r1(y)}" width="${r1(w)}" height="${r1(h)}" rx="9" fill="${C.amber.fill}"/>`,
        ...rows.map((t, k) =>
          svgText(t, x + w / 2, y + 18 + k * 17, { size: 12, fill: C.amber.ink }),
        ),
      )
      boxes.push({ x, y, w, h })
      reach(x + 18, x + w - 18)
      y += h + 4
      continue
    }
    const dotted = SEQ_DOTTED.has(m.type)
    const arrowKind = SEQ_CROSS.has(m.type)
      ? 'arrow_cross'
      : SEQ_OPEN_LINE.has(m.type)
        ? 'none'
        : 'arrow_point'
    n++
    if (i === j) {
      y += 18
      const x = X[i]! + (depth(m.from) ? 6 : 0)
      const pts: Point[] = [
        { x, y },
        { x: x + 30, y },
        { x: x + 30, y: y + 22 },
        { x: x + 1, y: y + 22 },
      ]
      const endTip = tip(arrowKind, pts[3]!, pts[2]!, b.edge, b.bg)
      const w = Math.max(0, ...rows.map((t) => measure(t, 12, 400)))
      body.push(
        `<path d="${corners([pts[0]!, pts[1]!, pts[2]!, pull(pts[3]!, pts[2]!, endTip.back)], 8)}" fill="none" stroke="${b.edge}" stroke-width="1.4"${dotted ? ' stroke-dasharray="4 4"' : ''}/>`,
        endTip.svg,
        ...(auto
          ? [
              `<circle cx="${r1(x + 45)}" cy="${r1(y + 11)}" r="7.5" fill="${C.gray.fill}"/>`,
              svgText(String(n), x + 45, y + 14.7, { size: 10, weight: 600, fill: C.gray.ink }),
            ]
          : []),
        ...rows.map((t, k) =>
          svgText(t, x + 38 + (auto ? 20 : 0), y + 15.5 + k * 16 - (rows.length - 1) * 8, {
            size: 12,
            fill: b.text,
            anchor: 'start',
          }),
        ),
      )
      boxes.push({ x, y, w: w + 44 + (auto ? 20 : 0), h: 24 })
      reach(X[i]!, x + w + 30)
      y += 30
      continue
    }
    y += 14 + Math.max(1, rows.length) * 16
    const way = Math.sign(X[j]! - X[i]!)
    const a: Point = { x: X[i]! + (depth(m.from) ? 5 * way : 0), y }
    const z: Point = { x: X[j]! - way * (depth(m.to) || m.activate ? 6 : 1), y }
    const endTip = tip(arrowKind, z, a, b.edge, b.bg)
    const e = pull(z, a, endTip.back)
    const mx = (X[i]! + X[j]!) / 2
    body.push(
      `<path d="M${r1(a.x)} ${r1(y)}H${r1(e.x)}" stroke="${b.edge}" stroke-width="1.4"${dotted ? ' stroke-dasharray="4 4"' : ''}/>`,
      endTip.svg,
    )
    rows.forEach((s, k) =>
      body.push(
        svgText(s, mx + (auto && k === 0 ? 9 : 0), y - 7 - (rows.length - 1 - k) * 16, {
          size: 12,
          fill: b.text,
        }),
      ),
    )
    if (auto) {
      const lx = mx - measure(rows[0] ?? '', 12, 400) / 2 - 4
      body.push(
        `<circle cx="${r1(lx)}" cy="${r1(y - 11 - Math.max(0, rows.length - 1) * 16)}" r="7.5" fill="${C.gray.fill}"/>`,
        svgText(String(n), lx, y - 7.3 - Math.max(0, rows.length - 1) * 16, {
          size: 10,
          weight: 600,
          fill: C.gray.ink,
        }),
      )
    }
    reach(Math.min(X[i]!, X[j]!), Math.max(X[i]!, X[j]!))
    y += 4
  }

  // Close any activation bars left open at the end of the sequence.
  for (const [actorName, stack] of active) {
    while (stack.length > 0) {
      const startY = stack.pop()!
      emitActivationBar(actorName, startY, y)
    }
  }

  const end = y + 18
  const groupBoxes: string[] = []
  seqBoxes.forEach((sb, bi) => {
    const memberIndices = (sb.actorKeys ?? [])
      .map((k) => idx.get(k))
      .filter((v): v is number => v !== undefined)
    if (memberIndices.length === 0) return
    const x0 = Math.min(...memberIndices.map((i) => X[i]! - wide[i]! / 2)) - 12
    const x1 = Math.max(...memberIndices.map((i) => X[i]! + wide[i]! / 2)) + 12
    const givenColor = sb.fill
      ? options.resolveColor
        ? options.resolveColor(sb.fill)
        : sb.fill
      : null
    const hue =
      (sb.fill ? resolveReplyHueName(sb.fill) : undefined) ??
      (givenColor ? nearestReplyHue(givenColor) : undefined) ??
      GROUP_HUE_ORDER[bi % GROUP_HUE_ORDER.length]!
    const swatch = C[hue]
    groupBoxes.push(
      `<rect x="${r1(x0)}" y="0" width="${r1(x1 - x0)}" height="${r1(end + 6)}" rx="16" fill="${swatch.wash}"/>`,
    )
    const boxTitle = linesOf(sb.name).join(' ')
    if (boxTitle) {
      groupBoxes.push(
        svgText(boxTitle, (x0 + x1) / 2, 18, { size: 12, weight: 600, fill: swatch.ink }),
      )
    }
    boxes.push({ x: x0, y: 0, w: x1 - x0, h: end + 6 })
  })

  const rails = actors.map((_, i) => {
    const h = C[GROUP_HUE_ORDER[i % GROUP_HUE_ORDER.length]!]
    return `<path d="M${r1(X[i]!)} ${r1(top)}V${r1(end)}" stroke="${h.line}" stroke-width="1.2" stroke-dasharray="2 5" stroke-linecap="round"/>`
  })
  const heads = actors.map((_, i) => {
    const h = C[GROUP_HUE_ORDER[i % GROUP_HUE_ORDER.length]!]
    const left = X[i]! - wide[i]! / 2
    boxes.push({ x: left, y: headY, w: wide[i]!, h: end - headY })
    return (
      `<rect x="${r1(left)}" y="${r1(headY)}" width="${r1(wide[i]!)}" height="${headH}" rx="10" fill="${h.fill}" stroke="${h.line}"/>` +
      svgText(labels[i]!, X[i]!, headY + headH / 2 + 4.6, { weight: 600, fill: h.ink })
    )
  })

  const x = Math.min(...boxes.map((o) => o.x))
  const totalH = Math.max(end, ...boxes.map((o) => o.y + o.h))
  return frame(
    [...groupBoxes, ...back, ...rails, ...bars, ...body, ...heads],
    { x, y: 0, w: Math.max(...boxes.map((o) => o.x + o.w)) - x, h: totalH },
    fontFamily,
  )
}

/**
 * Draws a parsed Mermaid diagram using Kettu's layout, routing, and palette when the diagram type
 * is supported (`flowchart`, `stateDiagram`, `er`, `class`, `sequence`). Returns `null` for other
 * diagram types (`pie`, `gantt`, `mindmap`, `gitGraph`, etc.) so the caller can fall back to
 * Mermaid's SVG renderer.
 */
export function renderReplyMermaid(
  diagram: ParsedMermaidDiagram,
  options: ReplyMermaidOptions,
): ReplyMermaidPicture | null {
  if (diagram.type === 'sequence' && diagram.db.getActors && diagram.db.getMessages) {
    return drawSequence(
      {
        getActors: diagram.db.getActors.bind(diagram.db),
        getMessages: diagram.db.getMessages.bind(diagram.db),
        getBoxes: diagram.db.getBoxes?.bind(diagram.db),
      },
      options,
    )
  }
  if (/^(?:flowchart|stateDiagram|er|class)/.test(diagram.type) && diagram.db.getData) {
    const g = diagram.db.getData()
    const direction = g.direction ?? diagram.db.getDirection?.() ?? 'TB'
    const kindTag = /^class/.test(diagram.type) ? 'class' : /^flow/.test(diagram.type) ? 'flow' : ''
    return drawGraph(g, direction, kindTag, options)
  }
  return null
}
