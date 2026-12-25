// A page as shapes, lines and words with their places, which the app, the published page and the
// exported picture all draw from, so a diagram looks the same wherever it is.

import type { Box, DiagramNode, DiagramPage, PlacedNode } from './format'
import { placeNodes } from './layout'
import { FONT_SIZE, LANE_TITLE, LINE_HEIGHT, clipText, nodeLines, stackedTitle } from './measure'
import { DATA_RIM, type Point } from './ports'
import { type EdgePath, routeEdges } from './routes'

export interface DrawnNode {
  node: PlacedNode
  /** Its outline as SVG path data, empty for loose text. */
  outline: string
  /** A line over the outline: a data node's rim, a note's fold. */
  detail: string
  lines: { text: string; x: number; y: number }[]
  anchor: 'middle' | 'start'
  /** Whether its words did not all fit. */
  cut: boolean
}

export interface DrawnLane {
  node: PlacedNode
  /** The strip its name stands in. */
  strip: Box
  /** Its name in one part, or a part for each line when it runs down, turned about its middle. */
  title: { text: string; x: number; y: number; turn: 0 | 90 | -90 }[]
}

export interface DrawnEdge extends EdgePath {
  line: string
  /** Its arrowheads as SVG path data. */
  heads: string
}

export interface PageDrawing {
  /** Everything drawn lies inside it. */
  bounds: Box
  lanes: DrawnLane[]
  nodes: DrawnNode[]
  edges: DrawnEdge[]
}

function n(value: number): string {
  return String(Math.round(value * 100) / 100)
}

function at(x: number, y: number): string {
  return `${n(x)} ${n(y)}`
}

export function roundRect({ x, y, w, h }: Box, radius: number): string {
  const r = Math.min(radius, w / 2, h / 2)
  const arc = (px: number, py: number): string => `A${n(r)} ${n(r)} 0 0 1 ${at(px, py)}`
  return (
    `M${at(x + r, y)}H${n(x + w - r)}${arc(x + w, y + r)}V${n(y + h - r)}${arc(x + w - r, y + h)}` +
    `H${n(x + r)}${arc(x, y + h - r)}V${n(y + r)}${arc(x + r, y)}Z`
  )
}

function outline(node: PlacedNode): { outline: string; detail: string } {
  const { x, y, w, h } = node
  switch (node.shape) {
    case 'text':
      return { outline: '', detail: '' }
    case 'start-end':
      return { outline: roundRect(node, h / 2), detail: '' }
    case 'decision':
      return {
        outline: `M${at(x + w / 2, y)}L${at(x + w, y + h / 2)}L${at(x + w / 2, y + h)}L${at(x, y + h / 2)}Z`,
        detail: '',
      }
    case 'data': {
      const rim = Math.min(DATA_RIM, h / 4)
      const arc = (px: number, py: number, sweep: 0 | 1): string =>
        `A${n(w / 2)} ${n(rim)} 0 0 ${sweep} ${at(px, py)}`
      return {
        outline:
          `M${at(x, y + rim)}${arc(x + w, y + rim, 1)}V${n(y + h - rim)}` +
          `${arc(x, y + h - rim, 1)}Z`,
        detail: `M${at(x, y + rim)}${arc(x + w, y + rim, 0)}`,
      }
    }
    case 'note': {
      const fold = Math.min(14, w / 3, h / 3)
      return {
        outline: `M${at(x, y)}H${n(x + w - fold)}L${at(x + w, y + fold)}V${n(y + h)}H${n(x)}Z`,
        detail: `M${at(x + w - fold, y)}V${n(y + fold)}H${n(x + w)}`,
      }
    }
    default:
      return { outline: roundRect(node, 8), detail: '' }
  }
}

function drawNode(node: PlacedNode): DrawnNode {
  const { lines, cut } = nodeLines(node)
  const start = node.shape === 'note' || node.shape === 'text'
  const x = start ? node.x + (node.shape === 'note' ? 12 : 0) : node.x + node.w / 2
  // The words of a data node stand in the middle of its front, below the rim.
  const middle = node.y + node.h / 2 + (node.shape === 'data' ? DATA_RIM / 2 : 0)
  const first = middle - ((lines.length - 1) * LINE_HEIGHT) / 2 + FONT_SIZE * 0.35
  return {
    node,
    ...outline(node),
    lines: lines.map((text, i) => ({ text, x, y: first + i * LINE_HEIGHT })),
    anchor: start ? 'start' : 'middle',
    cut,
  }
}

function drawLane(node: PlacedNode, page: DiagramPage): DrawnLane {
  const direction = page.direction ?? 'right'
  const upright = direction === 'right' || direction === 'left'
  const strip: Box = upright
    ? {
        x: direction === 'right' ? node.x : node.x + node.w - LANE_TITLE,
        y: node.y,
        w: LANE_TITLE,
        h: node.h,
      }
    : {
        x: node.x,
        y: direction === 'down' ? node.y : node.y + node.h - LANE_TITLE,
        w: node.w,
        h: LANE_TITLE,
      }
  const x = strip.x + strip.w / 2
  const y = strip.y + strip.h / 2
  const stacked = upright ? stackedTitle(node.text, node.h - 16) : null
  return {
    node,
    strip,
    title: stacked
      ? stacked.parts.map(({ text, at, turn }) => ({
          text,
          x,
          y: y - stacked.length / 2 + at,
          turn,
        }))
      : [
          {
            text: clipText(node.text, (upright ? node.h : node.w) - 16),
            x,
            y,
            turn: upright ? -90 : 0,
          },
        ],
  }
}

/** A way as path data, its corners rounded. */
function corners(points: readonly Point[], radius: number): string {
  let path = `M${at(points[0]!.x, points[0]!.y)}`
  for (let i = 1; i < points.length - 1; i++) {
    const before = points[i - 1]!
    const p = points[i]!
    const after = points[i + 1]!
    const a = Math.hypot(p.x - before.x, p.y - before.y)
    const b = Math.hypot(after.x - p.x, after.y - p.y)
    const r = Math.min(radius, a / 2, b / 2)
    if (r < 0.5) {
      path += `L${at(p.x, p.y)}`
      continue
    }
    path +=
      `L${at(p.x + ((before.x - p.x) * r) / a, p.y + ((before.y - p.y) * r) / a)}` +
      `Q${at(p.x, p.y)} ${at(p.x + ((after.x - p.x) * r) / b, p.y + ((after.y - p.y) * r) / b)}`
  }
  const last = points.at(-1)!
  return `${path}L${at(last.x, last.y)}`
}

function head(tip: Point, from: Point): string {
  const length = Math.hypot(tip.x - from.x, tip.y - from.y) || 1
  const ux = (tip.x - from.x) / length
  const uy = (tip.y - from.y) / length
  const back = { x: tip.x - ux * 9, y: tip.y - uy * 9 }
  return (
    `M${at(tip.x, tip.y)}L${at(back.x - uy * 4.5, back.y + ux * 4.5)}` +
    `L${at(back.x + uy * 4.5, back.y - ux * 4.5)}Z`
  )
}

export function drawEdge(path: EdgePath): DrawnEdge {
  const { points } = path
  const arrow = path.edge.arrow ?? 'end'
  const line = path.curved
    ? `M${at(points[0]!.x, points[0]!.y)}C${points
        .slice(1)
        .map((p) => at(p.x, p.y))
        .join(' ')}`
    : corners(points, path.edge.route === 'curve' ? 28 : 8)
  return {
    ...path,
    line,
    heads:
      (arrow === 'none' ? '' : head(points.at(-1)!, points.at(-2)!)) +
      (arrow === 'both' ? head(points[0]!, points[1]!) : ''),
  }
}

export function boundsOf(boxes: Iterable<Box>): Box {
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const box of boxes) {
    x0 = Math.min(x0, box.x)
    y0 = Math.min(y0, box.y)
    x1 = Math.max(x1, box.x + box.w)
    y1 = Math.max(y1, box.y + box.h)
  }
  return x0 === Infinity ? { x: 0, y: 0, w: 0, h: 0 } : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

export function drawPage(source: DiagramPage): PageDrawing {
  // A stored page is placed already; one that is not still draws.
  const page = placeNodes(source)
  const edges = routeEdges(page).map(drawEdge)
  const boxes: Box[] = [
    ...page.nodes,
    ...edges.flatMap((edge) => [
      ...edge.points.map((p) => ({ x: p.x - 5, y: p.y - 5, w: 10, h: 10 })),
      ...(edge.label ? [edge.label] : []),
    ]),
  ]
  return {
    bounds: boundsOf(boxes),
    lanes: page.nodes.filter((node) => node.shape === 'lane').map((node) => drawLane(node, page)),
    nodes: page.nodes.filter((node) => node.shape !== 'lane').map(drawNode),
    edges,
  }
}

/** What leads to a node and what it leads to, all the way, with the edges between them. */
export function streamOf(
  page: Pick<DiagramPage, 'edges'>,
  id: string,
  keys: readonly string[],
): { nodes: Set<string>; edges: Set<string> } {
  const nodes = new Set([id])
  const edges = new Set<string>()
  for (const [near, far] of [
    ['from', 'to'],
    ['to', 'from'],
  ] as const) {
    const seen = new Set([id])
    const queue = [id]
    for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
      page.edges.forEach((edge, i) => {
        if (edge[near] !== at) return
        edges.add(keys[i]!)
        nodes.add(edge[far])
        if (!seen.has(edge[far])) {
          seen.add(edge[far])
          queue.push(edge[far])
        }
      })
    }
  }
  return { nodes, edges }
}

/** A node's words on one line, as lists and messages name it. */
export function nodeName(node: Pick<DiagramNode, 'text'>, chars = 80): string {
  const text = [...node.text.replace(/\s+/g, ' ').trim()]
  return text.length > chars
    ? `${text
        .slice(0, chars - 1)
        .join('')
        .trimEnd()}\u2026`
    : text.join('')
}
