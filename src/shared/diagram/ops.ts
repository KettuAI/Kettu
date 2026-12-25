// Pure diagram editing operations shared by the renderer and host: node creation, port-based
// chaining, moving with lane carry, resizing, shape/color/text updates, bridging single-node
// deletion, multi-node alignment, lane-preserving tidy, and fast single-edge routing during drag.

import { drawEdge, type DrawnEdge, type PageDrawing } from './drawing'
import {
  type Box,
  type Diagram,
  type DiagramColor,
  type DiagramEdge,
  type DiagramNode,
  type DiagramPage,
  type Direction,
  type EdgeArrow,
  type EdgeRoute,
  type NodeShape,
  type PlacedNode,
  type PlacedPage,
  type Side,
  DIAGRAM_LIMITS,
  cleanText,
  edgeKeys,
  isPlaced,
} from './format'
import { placeNodes } from './layout'
import { nodeSize } from './measure'
import { OUT, type Point, port } from './ports'
import type { EdgePath } from './routes'

export interface ShapeDefaults {
  w: number
  h: number
  color?: DiagramColor
}

/** Initial dimensions for shapes created interactively, aligned with `measure.ts`. */
export const SHAPE_DEFAULTS: Readonly<Record<NodeShape, ShapeDefaults>> = {
  step: { w: 148, h: 52 },
  decision: { w: 148, h: 84 },
  'start-end': { w: 124, h: 44 },
  data: { w: 132, h: 68 },
  text: { w: 120, h: 30 },
  note: { w: 168, h: 76, color: 'amber' },
  lane: { w: 900, h: 140 },
}

export const OPPOSITE_SIDE: Readonly<Record<Side, Side>> = {
  top: 'bottom',
  bottom: 'top',
  left: 'right',
  right: 'left',
}

export function isFlowShape(shape: NodeShape): boolean {
  return shape !== 'note' && shape !== 'text' && shape !== 'lane'
}

/** Unique node id on `page`, skipping any `reserved` ids still referenced by undo history. */
export function nextNodeId(
  page: Pick<DiagramPage, 'nodes'>,
  prefix = 'n',
  reserved?: ReadonlySet<string>,
): string {
  const taken = new Set(page.nodes.map((node) => node.id))
  if (reserved) for (const id of reserved) taken.add(id)
  let n = page.nodes.length + 1
  while (taken.has(`${prefix}${n}`)) n++
  return `${prefix}${n}`
}

/** Unique edge id among `edges`. */
export function nextEdgeId(edges: readonly DiagramEdge[], prefix = 'e'): string {
  const taken = new Set(edges.flatMap((edge) => (edge.id !== undefined ? [edge.id] : [])))
  let n = edges.length + 1
  while (taken.has(`${prefix}${n}`)) n++
  return `${prefix}${n}`
}

/** Unique page id on `diagram`. */
export function nextPageId(diagram: Pick<Diagram, 'pages'>): string {
  const taken = new Set(diagram.pages.map((page) => page.id))
  let n = diagram.pages.length + 1
  while (taken.has(`p${n}`)) n++
  return `p${n}`
}

function boxesTouch(a: Box, b: Box, pad = 0): boolean {
  return (
    a.x < b.x + b.w + pad && b.x < a.x + a.w + pad && a.y < b.y + b.h + pad && b.y < a.y + a.h + pad
  )
}

function pointInBox(p: Point, b: Box): boolean {
  return p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h
}

/** Replaces one page inside `diagram` by id. */
export function replacePage(diagram: Diagram, nextPage: DiagramPage): Diagram {
  return {
    ...diagram,
    pages: diagram.pages.map((page) => (page.id === nextPage.id ? nextPage : page)),
  }
}

/** Infers whether edges run mostly left-to-right on `page`. */
export function pageRunsHorizontal(page: DiagramPage): boolean {
  if (page.nodes.some((n) => n.shape === 'lane')) {
    return page.direction !== 'down' && page.direction !== 'up'
  }
  if (page.direction === 'down' || page.direction === 'up') return false
  if (page.direction === 'right' || page.direction === 'left') return true
  const byId = new Map(page.nodes.map((n) => [n.id, n]))
  let score = 0
  for (const edge of page.edges) {
    const a = byId.get(edge.from)
    const b = byId.get(edge.to)
    if (a && b && isPlaced(a) && isPlaced(b)) {
      score += Math.abs(b.x - a.x) > Math.abs(b.y - a.y) ? 1 : -1
    }
  }
  return score >= 0
}

/** Preferred side to chain the next step from when pressing Tab. */
export function defaultChainSide(page: DiagramPage, preferred?: Side | null): Side {
  if (preferred) return preferred
  if (page.direction === 'down') return 'bottom'
  if (page.direction === 'up') return 'top'
  if (page.direction === 'left') return 'left'
  if (page.direction === 'right') return 'right'
  return pageRunsHorizontal(page) ? 'right' : 'bottom'
}

/** Finds the lane whose box contains the center of `box`, if any. */
export function laneAtBox(nodes: readonly DiagramNode[], box: Box): DiagramNode | undefined {
  const cx = box.x + box.w / 2
  const cy = box.y + box.h / 2
  return nodes.find((n) => n.shape === 'lane' && isPlaced(n) && pointInBox({ x: cx, y: cy }, n))
}

/** Expands any lane so it encloses the nodes belonging to it. */
export function expandLanesToFit(nodes: readonly DiagramNode[]): DiagramNode[] {
  const lanes = nodes.filter((n): n is PlacedNode => n.shape === 'lane' && isPlaced(n))
  if (lanes.length === 0) return [...nodes]
  const pads = 28
  let maxRight = Math.max(...lanes.map((l) => l.x + l.w))
  for (const node of nodes) {
    if (node.shape === 'lane' || !node.lane || !isPlaced(node)) continue
    if (node.x + node.w + pads > maxRight) maxRight = Math.round(node.x + node.w + pads)
  }
  return nodes.map((node) => {
    if (node.shape !== 'lane' || !isPlaced(node)) return node
    const children = nodes.filter(
      (other): other is PlacedNode => other.lane === node.id && isPlaced(other),
    )
    let { y, h } = node
    for (const child of children) {
      if (child.y + child.h + 16 > y + h) h = Math.round(child.y + child.h + 16 - y)
      if (child.y - 16 < y) {
        const diff = Math.round(y - (child.y - 16))
        y -= diff
        h += diff
      }
    }
    const w = Math.max(node.w, maxRight - node.x)
    return w === node.w && y === node.y && h === node.h ? node : { ...node, y, w, h }
  })
}

/** Picks a collision-free position `64px` past `fromNode` along `side`. */
export function findNextNodeSpot(
  page: DiagramPage,
  fromNode: PlacedNode,
  side: Side,
  shape: NodeShape,
): Point {
  const { w, h } = SHAPE_DEFAULTS[shape]
  const dir = OUT[side]
  const vertical = dir.y !== 0
  const gap = 64
  const baseX = fromNode.x + fromNode.w / 2 - w / 2 + dir.x * (fromNode.w / 2 + w / 2 + gap)
  const baseY = fromNode.y + fromNode.h / 2 - h / 2 + dir.y * (fromNode.h / 2 + h / 2 + gap)
  const solids = page.nodes.filter((n): n is PlacedNode => n.shape !== 'lane' && isPlaced(n))
  const isFree = (b: Box): boolean => !solids.some((other) => boxesTouch(b, other, 16))

  const candidate: Box = { x: baseX, y: baseY, w, h }
  for (let i = 0; i < 24 && !isFree(candidate); i++) {
    const offset = (i % 2 === 1 ? -1 : 1) * Math.ceil((i + 1) / 2) * (vertical ? w + 32 : h + 28)
    if (vertical) candidate.x = baseX + offset
    else candidate.y = baseY + offset
  }
  return { x: Math.round(candidate.x), y: Math.round(candidate.y) }
}

/** Creates a standalone node at `box` (or default size centered on `at`). */
export function addNodeAt(
  page: DiagramPage,
  shape: NodeShape,
  text: string,
  placement: { center: Point } | { box: Box },
  reserved?: ReadonlySet<string>,
): { page: DiagramPage; node: PlacedNode } {
  const defaults = SHAPE_DEFAULTS[shape]
  let box: Box
  if ('box' in placement) {
    box = {
      x: Math.round(placement.box.x),
      y: Math.round(placement.box.y),
      w: Math.max(shape === 'lane' ? 200 : 48, Math.round(placement.box.w)),
      h: Math.max(shape === 'text' ? 26 : 36, Math.round(placement.box.h)),
    }
  } else {
    let w = defaults.w
    if (shape === 'lane') {
      const lanes = page.nodes.filter((n): n is PlacedNode => n.shape === 'lane' && isPlaced(n))
      if (lanes.length > 0) w = Math.max(...lanes.map((l) => l.w))
    }
    box = {
      x: Math.round(placement.center.x - w / 2),
      y: Math.round(placement.center.y - defaults.h / 2),
      w,
      h: defaults.h,
    }
  }
  const lane = shape === 'lane' ? undefined : laneAtBox(page.nodes, box)?.id
  const node: PlacedNode = {
    id: nextNodeId(page, shape === 'lane' ? 'lane' : 'n', reserved),
    shape,
    text,
    ...(defaults.color !== undefined && { color: defaults.color }),
    ...(lane !== undefined && { lane }),
    ...box,
  }
  const nodes = expandLanesToFit([...page.nodes, node])
  return { page: { ...page, nodes }, node }
}

/** Creates a new node connected from `fromId`'s `side`, optionally placed at `dropPoint`. */
export function addConnectedNode(
  page: DiagramPage,
  fromId: string,
  side: Side,
  shape: NodeShape,
  text: string,
  dropPoint?: Point,
  reserved?: ReadonlySet<string>,
): { page: DiagramPage; node: PlacedNode; edgeKey: string } | null {
  const fromNode = page.nodes.find((n): n is PlacedNode => n.id === fromId && isPlaced(n))
  if (!fromNode) return null
  const defaults = SHAPE_DEFAULTS[shape]
  const pos: Point = dropPoint
    ? {
        x: Math.round(
          dropPoint.x - (side === 'left' ? defaults.w : side === 'right' ? 0 : defaults.w / 2),
        ),
        y: Math.round(
          dropPoint.y - (side === 'top' ? defaults.h : side === 'bottom' ? 0 : defaults.h / 2),
        ),
      }
    : findNextNodeSpot(page, fromNode, side, shape)
  const box: Box = { x: pos.x, y: pos.y, w: defaults.w, h: defaults.h }
  const lane = shape === 'lane' ? undefined : (laneAtBox(page.nodes, box)?.id ?? undefined)
  const node: PlacedNode = {
    id: nextNodeId(page, 'n', reserved),
    shape,
    text,
    ...(defaults.color !== undefined && { color: defaults.color }),
    ...(lane !== undefined && { lane }),
    ...box,
  }
  const edge: DiagramEdge = {
    from: fromId,
    to: node.id,
    fromSide: side,
    toSide: OPPOSITE_SIDE[side],
  }
  const edges = [...page.edges, edge]
  const keys = edgeKeys(edges)
  const nodes = expandLanesToFit([...page.nodes, node])
  return {
    page: { ...page, nodes, edges },
    node,
    edgeKey: keys[keys.length - 1]!,
  }
}

/** Connects two existing nodes, avoiding duplicate identical direction edges if already connected. */
export function connectNodes(
  page: DiagramPage,
  fromId: string,
  toId: string,
  fromSide?: Side,
  toSide?: Side,
): { page: DiagramPage; edgeKey: string } | null {
  if (fromId === toId) return null
  if (!page.nodes.some((n) => n.id === fromId) || !page.nodes.some((n) => n.id === toId)) {
    return null
  }
  if (page.edges.some((e) => e.from === fromId && e.to === toId)) return null
  const edge: DiagramEdge = {
    from: fromId,
    to: toId,
    ...(fromSide !== undefined && { fromSide }),
    ...(toSide !== undefined && { toSide }),
  }
  const edges = [...page.edges, edge]
  const keys = edgeKeys(edges)
  return { page: { ...page, edges }, edgeKey: keys[keys.length - 1]! }
}

/** Collects node ids that move together when dragging `selectedIds` (lanes carry their contents). */
export function expandMoveIds(page: DiagramPage, selectedIds: readonly string[]): Set<string> {
  const ids = new Set(selectedIds)
  for (const id of selectedIds) {
    const lane = page.nodes.find((n) => n.id === id && n.shape === 'lane')
    if (!lane || !isPlaced(lane)) continue
    for (const node of page.nodes) {
      if (node.shape === 'lane') continue
      if (node.lane === lane.id || (isPlaced(node) && boxesTouch(node, lane))) {
        ids.add(node.id)
      }
    }
  }
  return ids
}

/** Moves `nodeIds` by `(dx, dy)`, updating lane containment and clearing stale fixed edge sides. */
export function moveNodes(
  page: DiagramPage,
  nodeIds: readonly string[],
  dx: number,
  dy: number,
  carryLanes = true,
): DiagramPage {
  const rx = Math.round(dx)
  const ry = Math.round(dy)
  if (rx === 0 && ry === 0) return page
  const ids = carryLanes ? expandMoveIds(page, nodeIds) : new Set(nodeIds)
  const movedNodes = page.nodes.map((node) => {
    if (!ids.has(node.id) || !isPlaced(node)) return node
    return { ...node, x: Math.round(node.x + rx), y: Math.round(node.y + ry) }
  })
  const movedLaneIds = new Set(
    movedNodes.filter((n) => n.shape === 'lane' && ids.has(n.id)).map((n) => n.id),
  )
  const relaned = movedNodes.map((node) => {
    if (node.shape === 'lane' || !ids.has(node.id) || !isPlaced(node)) return node
    if (node.lane && movedLaneIds.has(node.lane)) return node
    const lane = laneAtBox(movedNodes, node)?.id
    if (lane === node.lane) return node
    const next = { ...node }
    if (lane === undefined) delete next.lane
    else next.lane = lane
    return next
  })
  // Clear fixed sides on edges crossing between moved and stationary nodes when moving a small group.
  const edges =
    ids.size < 40
      ? page.edges.map((edge) => {
          if (ids.has(edge.from) === ids.has(edge.to)) return edge
          if (edge.fromSide === undefined && edge.toSide === undefined) return edge
          const next = { ...edge }
          delete next.fromSide
          delete next.toSide
          return next
        })
      : page.edges
  return { ...page, nodes: relaned, edges }
}

/** Resizes a node to `box`, snapped to 4px increments and bounded by minimum dimensions. */
export function resizeNode(page: DiagramPage, nodeId: string, box: Box): DiagramPage {
  const nodes = page.nodes.map((node) => {
    if (node.id !== nodeId) return node
    const minW = node.shape === 'lane' ? 200 : 48
    const minH = node.shape === 'lane' ? 80 : node.shape === 'text' ? 24 : 36
    const w = Math.max(minW, Math.round(box.w / 4) * 4)
    const h = Math.max(minH, Math.round(box.h / 4) * 4)
    return { ...node, x: Math.round(box.x), y: Math.round(box.y), w, h }
  })
  return { ...page, nodes }
}

/** Updates a node's text and grows its height (and width for loose text) to fit without overflow. */
export function updateNodeText(
  page: DiagramPage,
  nodeId: string,
  rawText: string,
  fallbackText?: string,
): { page: DiagramPage; removed: boolean } {
  const existing = page.nodes.find((n) => n.id === nodeId)
  if (!existing) return { page, removed: false }
  const max = existing.shape === 'note' ? DIAGRAM_LIMITS.note : DIAGRAM_LIMITS.text
  const cleaned = [...cleanText(rawText).trim()].slice(0, max).join('')
  if (cleaned === '') {
    if (existing.shape === 'text') {
      const removed = deleteSelection(page, [nodeId], [])
      return { page: removed.page, removed: true }
    }
    const text = fallbackText
      ? [...cleanText(fallbackText).trim()].slice(0, max).join('')
      : existing.text
    if (!text) return { page, removed: false }
    return updateNodeText(page, nodeId, text)
  }
  const nodes = page.nodes.map((node) => {
    if (node.id !== nodeId) return node
    if (node.shape === 'lane') return { ...node, text: cleaned }
    const currentW = node.w ?? SHAPE_DEFAULTS[node.shape].w
    const currentH = node.h ?? SHAPE_DEFAULTS[node.shape].h
    const measured =
      node.shape === 'text'
        ? nodeSize({ ...node, text: cleaned, w: undefined, h: undefined })
        : nodeSize({ ...node, text: cleaned, w: currentW, h: undefined })
    const nextW = node.shape === 'text' ? Math.max(48, measured.w) : currentW
    const nextH = Math.max(SHAPE_DEFAULTS[node.shape].h, measured.h)
    const dy = node.y !== undefined && nextH > currentH ? -Math.round((nextH - currentH) / 2) : 0
    return {
      ...node,
      text: cleaned,
      ...(node.y !== undefined && { y: node.y + dy }),
      w: nextW,
      h: nextH,
    }
  })
  return { page: { ...page, nodes: expandLanesToFit(nodes) }, removed: false }
}

/** Changes one node's shape, adjusting its size around its center so it fits its text cleanly. */
export function changeNodeShape(
  page: DiagramPage,
  nodeId: string,
  nextShape: Exclude<NodeShape, 'lane'>,
): DiagramPage {
  const nodes = page.nodes.map((node) => {
    if (node.id !== nodeId || node.shape === 'lane' || node.shape === nextShape) return node
    const defaults = SHAPE_DEFAULTS[nextShape]
    const w0 = node.w ?? SHAPE_DEFAULTS[node.shape].w
    const h0 = node.h ?? SHAPE_DEFAULTS[node.shape].h
    const targetW = nextShape === 'text' ? undefined : Math.max(defaults.w, Math.round(w0 * 0.9))
    const size = nodeSize({ ...node, shape: nextShape, w: targetW, h: undefined })
    const cx = (node.x ?? 0) + w0 / 2
    const cy = (node.y ?? 0) + h0 / 2
    return {
      ...node,
      shape: nextShape,
      ...(node.x !== undefined && { x: Math.round(cx - size.w / 2) }),
      ...(node.y !== undefined && { y: Math.round(cy - size.h / 2) }),
      w: size.w,
      h: size.h,
    }
  })
  return { ...page, nodes }
}

/** Sets or clears the color on `nodeIds`. */
export function recolorNodes(
  page: DiagramPage,
  nodeIds: readonly string[],
  color: DiagramColor | undefined,
): DiagramPage {
  const ids = new Set(nodeIds)
  const nodes = page.nodes.map((node) => {
    if (!ids.has(node.id)) return node
    const next = { ...node }
    if (color === undefined) delete next.color
    else next.color = color
    return next
  })
  return { ...page, nodes }
}

/**
 * Deletes the given nodes and/or edge keys. Removing a single non-lane node with one incoming and
 * one outgoing edge bridges them together so removing a middle step keeps the flow connected.
 */
export function deleteSelection(
  page: DiagramPage,
  nodeIds: readonly string[],
  edgeKeysToRemove: readonly string[],
): { page: DiagramPage; removedNodes: number; removedEdges: number } {
  if (edgeKeysToRemove.length > 0 && nodeIds.length === 0) {
    const removeSet = new Set(edgeKeysToRemove)
    const keys = edgeKeys(page.edges)
    const edges = page.edges.filter((_, i) => !removeSet.has(keys[i]!))
    return {
      page: { ...page, edges },
      removedNodes: 0,
      removedEdges: page.edges.length - edges.length,
    }
  }
  const removeNodes = new Set(nodeIds)
  const keptNodes = page.nodes
    .filter((n) => !removeNodes.has(n.id))
    .map((n) => {
      if (n.lane && removeNodes.has(n.lane)) {
        const next = { ...n }
        delete next.lane
        return next
      }
      return n
    })
  const keptIds = new Set(keptNodes.map((n) => n.id))
  const removeEdgeSet = new Set(edgeKeysToRemove)
  const keys = edgeKeys(page.edges)
  const keptEdges = page.edges.filter(
    (edge, i) => !removeEdgeSet.has(keys[i]!) && keptIds.has(edge.from) && keptIds.has(edge.to),
  )

  if (nodeIds.length === 1) {
    const gone = page.nodes.find((n) => n.id === nodeIds[0])
    if (gone && gone.shape !== 'lane') {
      const incoming = page.edges.filter((e) => e.to === gone.id && keptIds.has(e.from))
      const outgoing = page.edges.filter((e) => e.from === gone.id && keptIds.has(e.to))
      if (
        incoming.length === 1 &&
        outgoing.length === 1 &&
        incoming[0]!.from !== outgoing[0]!.to &&
        !keptEdges.some((e) => e.from === incoming[0]!.from && e.to === outgoing[0]!.to)
      ) {
        const bridged: DiagramEdge = {
          ...incoming[0]!,
          to: outgoing[0]!.to,
          ...(outgoing[0]!.toSide !== undefined ? { toSide: outgoing[0]!.toSide } : {}),
        }
        delete bridged.id
        keptEdges.push(bridged)
      }
    }
  }

  return {
    page: { ...page, nodes: keptNodes, edges: keptEdges },
    removedNodes: page.nodes.length - keptNodes.length,
    removedEdges: page.edges.length - keptEdges.length,
  }
}

/** Duplicates `nodeIds` offset by (+24, +24), along with edges between the duplicated nodes. */
export function duplicateNodes(
  page: DiagramPage,
  nodeIds: readonly string[],
  reserved?: ReadonlySet<string>,
): { page: DiagramPage; createdIds: string[] } {
  const idMap = new Map<string, string>()
  const created: DiagramNode[] = []
  let working: DiagramPage = page
  for (const id of nodeIds) {
    const node = page.nodes.find((n) => n.id === id)
    if (!node) continue
    const nextId = nextNodeId(
      { nodes: [...working.nodes, ...created] },
      node.shape === 'lane' ? 'lane' : 'n',
      reserved,
    )
    idMap.set(id, nextId)
    created.push({
      ...node,
      id: nextId,
      ...(node.x !== undefined && { x: Math.round(node.x + 24) }),
      ...(node.y !== undefined && { y: Math.round(node.y + 24) }),
    })
  }
  if (created.length === 0) return { page, createdIds: [] }
  const remapped = created.map((node) =>
    node.lane && idMap.has(node.lane) ? { ...node, lane: idMap.get(node.lane)! } : node,
  )
  const newEdges: DiagramEdge[] = []
  for (const edge of page.edges) {
    if (!idMap.has(edge.from) || !idMap.has(edge.to)) continue
    const copy: DiagramEdge = { ...edge, from: idMap.get(edge.from)!, to: idMap.get(edge.to)! }
    if (copy.id !== undefined) copy.id = nextEdgeId([...page.edges, ...newEdges])
    newEdges.push(copy)
  }
  working = { ...page, nodes: [...page.nodes, ...remapped], edges: [...page.edges, ...newEdges] }
  return { page: working, createdIds: remapped.map((n) => n.id) }
}

export type AlignMode =
  'left' | 'center-x' | 'right' | 'top' | 'center-y' | 'bottom' | 'distribute-x' | 'distribute-y'

/** Aligns or evenly distributes `nodeIds` along an axis. */
export function alignNodes(
  page: DiagramPage,
  nodeIds: readonly string[],
  mode: AlignMode,
): DiagramPage {
  const idSet = new Set(nodeIds)
  const targets = page.nodes.filter((n): n is PlacedNode => idSet.has(n.id) && isPlaced(n))
  if (targets.length < 2) return page

  const minX = Math.min(...targets.map((n) => n.x))
  const maxX = Math.max(...targets.map((n) => n.x + n.w))
  const minY = Math.min(...targets.map((n) => n.y))
  const maxY = Math.max(...targets.map((n) => n.y + n.h))

  const nextPos = new Map<string, { x: number; y: number }>()
  if (mode === 'distribute-x' || mode === 'distribute-y') {
    if (targets.length < 3) return page
    const horizontal = mode === 'distribute-x'
    const sorted = [...targets].sort((a, b) => (horizontal ? a.x - b.x : a.y - b.y))
    const totalSpan = horizontal ? maxX - minX : maxY - minY
    const totalSize = sorted.reduce((sum, n) => sum + (horizontal ? n.w : n.h), 0)
    const gap = (totalSpan - totalSize) / (sorted.length - 1)
    let cursor = horizontal ? minX : minY
    for (const node of sorted) {
      nextPos.set(
        node.id,
        horizontal ? { x: Math.round(cursor), y: node.y } : { x: node.x, y: Math.round(cursor) },
      )
      cursor += (horizontal ? node.w : node.h) + gap
    }
  } else {
    for (const node of targets) {
      let x = node.x
      let y = node.y
      if (mode === 'left') x = minX
      else if (mode === 'center-x') x = Math.round(minX + (maxX - minX - node.w) / 2)
      else if (mode === 'right') x = Math.round(maxX - node.w)
      else if (mode === 'top') y = minY
      else if (mode === 'center-y') y = Math.round(minY + (maxY - minY - node.h) / 2)
      else if (mode === 'bottom') y = Math.round(maxY - node.h)
      nextPos.set(node.id, { x, y })
    }
  }

  return {
    ...page,
    nodes: page.nodes.map((node) => {
      const pos = nextPos.get(node.id)
      return pos ? { ...node, x: pos.x, y: pos.y } : node
    }),
  }
}

export interface EdgePatch {
  text?: string
  route?: EdgeRoute
  dashed?: boolean
  arrow?: EdgeArrow
  color?: DiagramColor | undefined
}

/** Updates one edge identified by its `edgeKey`. */
export function updateEdge(page: DiagramPage, targetKey: string, patch: EdgePatch): DiagramPage {
  const keys = edgeKeys(page.edges)
  const edges = page.edges.map((edge, i) => {
    if (keys[i] !== targetKey) return edge
    const next: DiagramEdge = { ...edge }
    if ('text' in patch) {
      const cleaned = [...cleanText(patch.text ?? '').trim()]
        .slice(0, DIAGRAM_LIMITS.label)
        .join('')
      if (cleaned) next.text = cleaned
      else delete next.text
    }
    if ('route' in patch) {
      if (patch.route === 'elbow' || patch.route === undefined) delete next.route
      else next.route = patch.route
    }
    if ('dashed' in patch) {
      if (patch.dashed) next.dashed = true
      else delete next.dashed
    }
    if ('arrow' in patch) {
      if (patch.arrow === 'end' || patch.arrow === undefined) delete next.arrow
      else next.arrow = patch.arrow
    }
    if ('color' in patch) {
      if (patch.color === undefined) delete next.color
      else next.color = patch.color
    }
    return next
  })
  return { ...page, edges }
}

/** Reverses an edge's direction (swapping endpoints and attached sides). */
export function reverseEdge(
  page: DiagramPage,
  targetKey: string,
): { page: DiagramPage; edgeKey: string } {
  const keys = edgeKeys(page.edges)
  const index = keys.indexOf(targetKey)
  if (index < 0) return { page, edgeKey: targetKey }
  const edges = page.edges.map((edge, i) => {
    if (i !== index) return edge
    const next: DiagramEdge = { ...edge, from: edge.to, to: edge.from }
    if (edge.toSide !== undefined) next.fromSide = edge.toSide
    else delete next.fromSide
    if (edge.fromSide !== undefined) next.toSide = edge.fromSide
    else delete next.toSide
    return next
  })
  const nextKeys = edgeKeys(edges)
  return { page: { ...page, edges }, edgeKey: nextKeys[index]! }
}

/** Rewires one end of an edge to a new node and side, returning null for self-loops or duplicates. */
export function rewireEdge(
  page: DiagramPage,
  targetKey: string,
  end: 'from' | 'to',
  nodeId: string,
  side: Side,
): { page: DiagramPage; edgeKey: string } | null {
  const keys = edgeKeys(page.edges)
  const index = keys.indexOf(targetKey)
  if (index < 0 || !page.nodes.some((n) => n.id === nodeId)) return null
  const current = page.edges[index]!
  const nextFrom = end === 'from' ? nodeId : current.from
  const nextTo = end === 'to' ? nodeId : current.to
  if (nextFrom === nextTo) return null
  if (page.edges.some((edge, i) => i !== index && edge.from === nextFrom && edge.to === nextTo)) {
    return null
  }
  const edges = page.edges.map((edge, i) => {
    if (i !== index) return edge
    const next: DiagramEdge =
      end === 'from'
        ? { ...edge, from: nodeId, fromSide: side }
        : { ...edge, to: nodeId, toSide: side }
    return next
  })
  const nextKeys = edgeKeys(edges)
  return { page: { ...page, edges }, edgeKey: nextKeys[index]! }
}

/**
 * Tidies the page along `direction` (defaulting to the page's current reading direction) while
 * keeping every node inside its swimlane. Clears manual edge side overrides so edges re-route cleanly.
 */
export function tidyPage(page: DiagramPage, direction?: Direction): PlacedPage {
  const nextDir = direction ?? page.direction ?? (pageRunsHorizontal(page) ? 'right' : 'down')
  const lanes = page.nodes.filter((n) => n.shape === 'lane')
  // Sync visual lane containment before stripping coordinates so dragged nodes stay in their lane.
  const syncedNodes = page.nodes.map((node) => {
    if (node.shape === 'lane') {
      const bare: DiagramNode = {
        id: node.id,
        shape: 'lane',
        text: node.text,
        ...(node.color !== undefined && { color: node.color }),
      }
      return bare
    }
    const visualLane =
      node.lane ??
      (lanes.length > 0 && isPlaced(node) ? laneAtBox(page.nodes, node)?.id : undefined)
    const bare: DiagramNode = {
      id: node.id,
      shape: node.shape,
      text: node.text,
      ...(node.color !== undefined && { color: node.color }),
      ...(visualLane !== undefined && { lane: visualLane }),
    }
    return bare
  })
  const cleanedEdges = page.edges.map((edge) => {
    if (edge.fromSide === undefined && edge.toSide === undefined) return edge
    const next = { ...edge }
    delete next.fromSide
    delete next.toSide
    return next
  })
  return placeNodes({
    ...page,
    direction: nextDir,
    nodes: syncedNodes,
    edges: cleanedEdges,
  })
}

/** Picks the closest port side on `node` to `point`. */
export function closestSide(node: PlacedNode, point: Point): Side {
  const sides: Side[] = ['top', 'right', 'bottom', 'left']
  let best: Side = 'top'
  let min = Infinity
  for (const side of sides) {
    const p = port(node, side, 0)
    const dist = Math.hypot(p.x - point.x, p.y - point.y)
    if (dist < min) {
      min = dist
      best = side
    }
  }
  return best
}

/** Picks sensible default sides between two placed boxes during fast live drag updates. */
function fastSides(a: PlacedNode, b: PlacedNode): [Side, Side] {
  const gx = b.x > a.x + a.w ? b.x - a.x - a.w : a.x > b.x + b.w ? b.x + b.w - a.x : 0
  const gy = b.y > a.y + a.h ? b.y - a.y - a.h : a.y > b.y + b.h ? b.y + b.h - a.y : 0
  const dx = b.x + b.w / 2 - (a.x + a.w / 2)
  const dy = b.y + b.h / 2 - (a.y + a.h / 2)
  if (gy > 0 && (Math.abs(dx) < (a.w + b.w) / 4 || gx === 0)) return ['bottom', 'top']
  if (gy < 0 && (Math.abs(dx) < (a.w + b.w) / 4 || gx === 0)) return ['top', 'bottom']
  if (gx > 0 && (Math.abs(dy) < (a.h + b.h) / 4 || gy === 0)) return ['right', 'left']
  if (gx < 0 && (Math.abs(dy) < (a.h + b.h) / 4 || gy === 0)) return ['left', 'right']
  if (gx > 0 && gy !== 0)
    return Math.abs(gx) >= 60 ? ['right', 'left'] : [gy > 0 ? 'bottom' : 'top', 'left']
  if (gy > 0) return ['bottom', 'top']
  if (gx < 0 && gy === 0) return ['bottom', 'bottom']
  if (gx < 0) return [gy > 0 ? 'bottom' : 'top', 'right']
  return ['right', 'left']
}

/** Builds a fast O(1) orthogonal elbow polyline between two ports without full obstacle search. */
export function fastOrthogonalPoints(p: Point, fromSide: Side, q: Point, toSide: Side): Point[] {
  const stub = 20
  const a = OUT[fromSide]
  const b = OUT[toSide]
  const p1 = { x: p.x + a.x * stub, y: p.y + a.y * stub }
  const q1 = { x: q.x + b.x * stub, y: q.y + b.y * stub }
  const va = a.y !== 0
  const vb = b.y !== 0
  let pts: Point[]
  if (va && vb) {
    const midY =
      fromSide !== toSide && (q1.y - p1.y) * a.y >= 0
        ? (p1.y + q1.y) / 2
        : (a.y > 0 ? Math.max(p1.y, q1.y) : Math.min(p1.y, q1.y)) + a.y * 16
    pts = [p, p1, { x: p.x, y: midY }, { x: q.x, y: midY }, q1, q]
  } else if (!va && !vb) {
    const midX =
      fromSide !== toSide && (q1.x - p1.x) * a.x >= 0
        ? (p1.x + q1.x) / 2
        : (a.x > 0 ? Math.max(p1.x, q1.x) : Math.min(p1.x, q1.x)) + a.x * 16
    pts = [p, p1, { x: midX, y: p.y }, { x: midX, y: q.y }, q1, q]
  } else if (va) {
    pts =
      (q.y - p1.y) * a.y >= 0 && (p.x - q1.x) * b.x >= 0
        ? [p, { x: p.x, y: q.y }, q]
        : [p, p1, { x: q1.x, y: p1.y }, q1, q]
  } else {
    pts =
      (q.x - p1.x) * a.x >= 0 && (p.y - q1.y) * b.y >= 0
        ? [p, { x: q.x, y: p.y }, q]
        : [p, p1, { x: p1.x, y: q1.y }, q1, q]
  }
  const clean: Point[] = []
  for (const pt of pts) {
    const last = clean.at(-1)
    if (last && Math.abs(last.x - pt.x) < 0.5 && Math.abs(last.y - pt.y) < 0.5) continue
    const prev = clean.at(-2)
    if (
      last &&
      prev &&
      ((Math.abs(prev.x - last.x) < 0.5 && Math.abs(last.x - pt.x) < 0.5) ||
        (Math.abs(prev.y - last.y) < 0.5 && Math.abs(last.y - pt.y) < 0.5))
    ) {
      clean.pop()
    }
    clean.push(pt)
  }
  return clean
}

/**
 * Fast O(1) edge drawing for 60 fps node dragging and live port-connection preview.
 * Full obstacle-avoiding `routeEdges` runs once on release.
 */
export function fastDrawEdge(
  key: string,
  edge: DiagramEdge,
  fromNode: PlacedNode,
  toNode: PlacedNode,
  existingLabel: DrawnEdge['label'] = null,
): DrawnEdge {
  const [autoFrom, autoTo] = fastSides(fromNode, toNode)
  const fromSide = edge.fromSide ?? autoFrom
  const toSide = edge.toSide ?? autoTo
  const p = port(fromNode, fromSide, 0)
  const q = port(toNode, toSide, 0)

  let path: EdgePath
  if (edge.route === 'line') {
    path = { key, edge, points: [p, q], curved: false, label: null }
  } else if (edge.route === 'curve') {
    const pull = Math.max(30, Math.hypot(q.x - p.x, q.y - p.y) * 0.4)
    path = {
      key,
      edge,
      points: [
        p,
        { x: p.x + OUT[fromSide].x * pull, y: p.y + OUT[fromSide].y * pull },
        { x: q.x + OUT[toSide].x * pull, y: q.y + OUT[toSide].y * pull },
        q,
      ],
      curved: true,
      label: null,
    }
  } else {
    path = {
      key,
      edge,
      points: fastOrthogonalPoints(p, fromSide, q, toSide),
      curved: false,
      label: null,
    }
  }
  if (existingLabel) {
    const mid =
      path.curved || edge.route === 'line'
        ? { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 }
        : longestMidpoint(path.points)
    path.label = {
      ...existingLabel,
      x: mid.x - existingLabel.w / 2,
      y: mid.y - existingLabel.h / 2,
    }
  }
  return drawEdge(path)
}

function longestMidpoint(pts: readonly Point[]): Point {
  let best = { x: pts[0]!.x, y: pts[0]!.y }
  let maxLen = -1
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!
    const b = pts[i]!
    const len = Math.hypot(b.x - a.x, b.y - a.y)
    if (len > maxLen) {
      maxLen = len
      best = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
    }
  }
  return best
}

/** Fast live preview path while dragging out from a port dot or rewiring an edge endpoint. */
export function drawPreviewConnection(
  from: Point,
  fromSide: Side,
  to: Point,
  toSide: Side,
  route: EdgeRoute = 'elbow',
): { line: string; heads: string } {
  const edge: DiagramEdge = { from: '_a', to: '_b', route }
  const points =
    route === 'line'
      ? [from, to]
      : route === 'curve'
        ? (() => {
            const pull = Math.max(30, Math.hypot(to.x - from.x, to.y - from.y) * 0.4)
            return [
              from,
              { x: from.x + OUT[fromSide].x * pull, y: from.y + OUT[fromSide].y * pull },
              { x: to.x + OUT[toSide].x * pull, y: to.y + OUT[toSide].y * pull },
              to,
            ]
          })()
        : fastOrthogonalPoints(from, fromSide, to, toSide)
  const drawn = drawEdge({ key: '_pv', edge, points, curved: route === 'curve', label: null })
  return { line: drawn.line, heads: drawn.heads }
}

function segmentTouchesBox(a: Point, b: Point, box: Box, pad: number): boolean {
  const minX = Math.min(a.x, b.x)
  const maxX = Math.max(a.x, b.x)
  const minY = Math.min(a.y, b.y)
  const maxY = Math.max(a.y, b.y)
  return (
    minX <= box.x + box.w + pad &&
    maxX >= box.x - pad &&
    minY <= box.y + box.h + pad &&
    maxY >= box.y - pad
  )
}

/**
 * Returns the subset of edges touched by moving `movingIds` (connected to them, or whose current
 * polyline segments cross any moved box), so 100-node pages only re-route a handful of edges per drag frame.
 */
export function affectedEdgesForDrag(
  drawing: PageDrawing,
  movingIds: ReadonlySet<string>,
  movedBoxes: readonly Box[],
): DrawnEdge[] {
  const out: DrawnEdge[] = []
  for (const edge of drawing.edges) {
    if (movingIds.has(edge.edge.from) || movingIds.has(edge.edge.to)) {
      out.push(edge)
      continue
    }
    let crossed = false
    for (let i = 1; i < edge.points.length && !crossed; i++) {
      const a = edge.points[i - 1]!
      const b = edge.points[i]!
      if (movedBoxes.some((box) => segmentTouchesBox(a, b, box, 10))) crossed = true
    }
    if (crossed) out.push(edge)
  }
  return out
}
