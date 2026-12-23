// A diagram written over another: its nodes are matched by id, the ones that had a place keep it,
// and only the new ones are placed. A renamed node has the same id and stays where it was.

import {
  type Diagram,
  type DiagramEdge,
  type DiagramNode,
  type DiagramPage,
  type PlacedPage,
  edgeKeys,
  isPlaced,
} from './format'
import { placeNodes } from './layout'
import { nodeLines, nodeSize } from './measure'

/** `node` with the place and size it had, unless it was given one or moved to another lane. */
function keepPlace(node: DiagramNode, before: DiagramNode | undefined): DiagramNode {
  if (!before || !isPlaced(before)) return node
  const { x, y } = before
  const given = node.x !== undefined
  if (!given && node.lane !== before.lane) return node
  // A node that takes another shape takes that shape's size too.
  const sized = node.shape === before.shape
  const w = node.w ?? (sized ? before.w : undefined)
  const h = node.h ?? (sized ? before.h : undefined)
  const size = nodeSize({ ...node, ...(w && { w }), ...(h && { h }) })
  return { ...node, ...(given ? {} : { x, y }), ...size }
}

/** Nodes whose new words no longer fit grow downwards, as far as nothing stands there. */
function growToFit(nodes: DiagramNode[], before: ReadonlyMap<string, DiagramNode>): DiagramNode[] {
  return nodes.map((node) => {
    const old = before.get(node.id)
    if (!isPlaced(node) || node.shape === 'lane' || !old || old.text === node.text) return node
    if (node.h !== old.h || !nodeLines(node).cut) return node
    const { h } = nodeSize({ ...node, h: undefined })
    const lane = nodes.find((other) => other.id === node.lane)
    const blocked =
      (lane && isPlaced(lane) && node.y + h > lane.y + lane.h) ||
      nodes.some(
        (other) =>
          other !== node &&
          other.shape !== 'lane' &&
          isPlaced(other) &&
          other.x < node.x + node.w &&
          node.x < other.x + other.w &&
          other.y < node.y + h + 8 &&
          node.y < other.y + other.h,
      )
    return blocked ? node : { ...node, h }
  })
}

/** The diagram with every node placed, those `base` holds where they stood in it. */
export function placeDiagram(
  diagram: Diagram,
  base: Diagram | null = null,
): Omit<Diagram, 'pages'> & { pages: PlacedPage[] } {
  const pages = new Map(base?.pages.map((page) => [page.id, page]))
  return {
    ...diagram,
    pages: diagram.pages.map((page) => {
      const before = new Map(pages.get(page.id)?.nodes.map((node) => [node.id, node]))
      const kept = page.nodes.map((node) => keepPlace(node, before.get(node.id)))
      return placeNodes({ ...page, nodes: growToFit(kept, before) })
    }),
  }
}

/** A page as Mermaid text gives it: what the text leaves unsaid is undefined, not a default. */
export interface MermaidPage {
  /** From the front matter's title. */
  name?: string
  direction?: DiagramPage['direction']
  /** `shape` and `text` are missing on a node the text only names. */
  nodes: (Omit<DiagramNode, 'shape' | 'text'> & { shape?: DiagramNode['shape']; text?: string })[]
  edges: DiagramEdge[]
}

/**
 * The page with what the Mermaid text says, keeping what Mermaid has no words for: places, sizes,
 * how edges run, and the colors, notes and loose texts the text says nothing about.
 */
export function mergeMermaid(page: DiagramPage, text: MermaidPage): DiagramPage {
  const before = new Map(page.nodes.map((node) => [node.id, node]))
  const named = new Set(text.nodes.map((node) => node.id))
  const nodes = text.nodes.map((node): DiagramNode => {
    const old = before.get(node.id)
    const lane = node.lane
    const merged: DiagramNode = {
      ...old,
      id: node.id,
      shape: node.shape ?? old?.shape ?? 'step',
      text: node.text ?? old?.text ?? node.id,
      color: node.color ?? old?.color,
    }
    if (lane === undefined) delete merged.lane
    else merged.lane = lane
    return merged
  })
  const lanes = new Set(nodes.filter((node) => node.shape === 'lane').map((node) => node.id))
  const kept = page.nodes
    .filter((node) => (node.shape === 'note' || node.shape === 'text') && !named.has(node.id))
    .map((node) => {
      if (node.lane === undefined || lanes.has(node.lane)) return node
      const loose = { ...node }
      delete loose.lane
      return loose
    })
  const ids = new Set([...nodes, ...kept].map((node) => node.id))
  const oldKeys = edgeKeys(page.edges)
  const old = new Map(page.edges.map((edge, i) => [oldKeys[i]!, edge]))
  const keys = edgeKeys(text.edges)
  const edges = text.edges.map((edge, i): DiagramEdge => {
    const was = old.get(keys[i]!)
    if (!was) return edge
    const { route, color, fromSide, toSide } = was
    return { route, color, fromSide, toSide, ...edge }
  })
  // The edges of a note the text leaves out stay with it.
  page.edges.forEach((edge) => {
    const own = kept.some((node) => node.id === edge.from || node.id === edge.to)
    if (own && ids.has(edge.from) && ids.has(edge.to)) edges.push(edge)
  })
  return {
    ...page,
    name: text.name ?? page.name,
    direction: text.direction ?? page.direction,
    nodes: [...nodes, ...kept],
    edges,
  }
}
