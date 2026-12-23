// What changed between two versions of a diagram, node by node, and the places in one that a link
// names: its pages and their nodes.

import { nodeName } from './drawing'
import type { Box, Diagram, DiagramEdge, DiagramNode, DiagramPage } from './format'
import { edgeKeys, isPlaced, parseDiagram } from './format'

export interface ChangedNode {
  /** Its page's id, and its own on it. */
  page: string
  id: string
  /** Its words on one line. */
  name: string
  change: 'added' | 'changed' | 'removed'
  /** Where a removed node stood, so its place can still be shown. */
  box?: Box
}

/** A node as a change sees it: a lane's size follows its nodes, so it is no change of its own. */
function nodeState(node: DiagramNode): string {
  const { shape, text, color, lane, x, y, w, h } = node
  return JSON.stringify([shape, text, color, lane, ...(shape === 'lane' ? [] : [x, y, w, h])])
}

function edgeState(edge: DiagramEdge): string {
  const { text, route, dashed, arrow, color, fromSide, toSide } = edge
  return JSON.stringify([
    text ?? '',
    route ?? 'elbow',
    dashed ?? false,
    arrow ?? 'end',
    color,
    fromSide,
    toSide,
  ])
}

function edgesOf(page: DiagramPage | undefined): Map<string, DiagramEdge> {
  if (!page) return new Map()
  const keys = edgeKeys(page.edges)
  return new Map(page.edges.map((edge, i) => [keys[i]!, edge]))
}

/**
 * The nodes that differ, page by page in the later diagram's order. An edge is told by the node it
 * leaves, or the one it reaches when that is new itself, since it has no place of its own.
 */
export function changedNodes(before: Diagram, after: Diagram): ChangedNode[] {
  const out: ChangedNode[] = []
  const oldPages = new Map(before.pages.map((page) => [page.id, page]))
  for (const page of after.pages) {
    const old = oldPages.get(page.id)
    const was = new Map(old?.nodes.map((node) => [node.id, node]))
    const now = new Map(page.nodes.map((node) => [node.id, node]))
    const change = new Map<string, 'added' | 'changed'>()
    for (const node of page.nodes) {
      const other = was.get(node.id)
      if (!other) change.set(node.id, 'added')
      else if (nodeState(other) !== nodeState(node)) change.set(node.id, 'changed')
    }
    const oldEdges = edgesOf(old)
    const newEdges = edgesOf(page)
    for (const [key, edge] of [...oldEdges, ...newEdges]) {
      const a = oldEdges.get(key)
      const b = newEdges.get(key)
      if (a && b && edgeState(a) === edgeState(b)) continue
      const ends = [edge.from, edge.to]
      // An edge to or from a node that came or went says nothing new.
      if (ends.some((id) => change.get(id) === 'added' || !now.has(id))) continue
      if (!ends.some((id) => change.has(id))) change.set(edge.from, 'changed')
    }
    for (const node of page.nodes) {
      const kind = change.get(node.id)
      if (kind) out.push({ page: page.id, id: node.id, name: nodeName(node), change: kind })
    }
    for (const node of old?.nodes ?? []) if (!now.has(node.id)) out.push(removed(page.id, node))
  }
  const kept = new Set(after.pages.map((page) => page.id))
  for (const page of before.pages) {
    if (kept.has(page.id)) continue
    for (const node of page.nodes) out.push(removed(page.id, node))
  }
  return out
}

function removed(page: string, node: DiagramNode): ChangedNode {
  return {
    page,
    id: node.id,
    name: nodeName(node),
    change: 'removed',
    ...(isPlaced(node) && { box: { x: node.x, y: node.y, w: node.w, h: node.h } }),
  }
}

/** The nodes a later diagram changed; null when either does not read. */
export function compareDiagrams(before: string, after: string): ChangedNode[] | null {
  const old = parseDiagram(before)
  const now = parseDiagram(after)
  if (!('diagram' in old) || !('diagram' in now)) return null
  return changedNodes(old.diagram, now.diagram)
}

/** A diagram's pages and nodes as links name them. */
export function diagramOutline(diagram: Diagram): {
  pages: { id: string; name: string }[]
  nodes: { page: string; id: string; name: string }[]
} {
  return {
    pages: diagram.pages.map(({ id, name }) => ({ id, name })),
    nodes: diagram.pages.flatMap((page) =>
      page.nodes.map((node) => ({ page: page.id, id: node.id, name: nodeName(node) })),
    ),
  }
}
