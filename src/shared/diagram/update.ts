// A diagram written over another: its nodes are matched by id, the ones that had a place keep it,
// and only the new ones are placed. A renamed node has the same id and stays where it was.

import {
  type Diagram,
  type DiagramEdge,
  type DiagramNode,
  type DiagramPage,
  type PlacedPage,
  diagramText,
  isPlaced,
} from './format'
import { placeNodes } from './layout'
import { nodeLines, nodeSize } from './measure'
import { alignEdges, mergeDiagrams } from './merge'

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

/** Assigns stable ids to parallel edges (and carries base edge ids forward) so merges stay exact. */
function stabilizeParallelEdges(
  edges: readonly DiagramEdge[],
  baseEdges: readonly DiagramEdge[] | undefined,
): DiagramEdge[] {
  const taken = new Set(edges.flatMap((edge) => (edge.id !== undefined ? [edge.id] : [])))
  const baseAlign = baseEdges ? alignEdges(baseEdges, edges) : null
  const inherited = edges.map((edge, i): DiagramEdge => {
    if (edge.id !== undefined) return edge
    const bi = baseAlign?.sideToBase.get(i)
    const baseId = bi !== undefined ? baseEdges?.[bi]?.id : undefined
    if (baseId !== undefined && !taken.has(baseId)) {
      taken.add(baseId)
      return { id: baseId, ...edge }
    }
    return edge
  })
  const counts = new Map<string, number>()
  for (const edge of inherited) {
    const ends = `${edge.from}>${edge.to}`
    counts.set(ends, (counts.get(ends) ?? 0) + 1)
  }
  let next = 1
  return inherited.map((edge) => {
    if (edge.id !== undefined) return edge
    if ((counts.get(`${edge.from}>${edge.to}`) ?? 0) < 2) return edge
    while (taken.has(`e${next}`)) next++
    const id = `e${next++}`
    taken.add(id)
    return { id, ...edge }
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
      const basePage = pages.get(page.id)
      const before = new Map(basePage?.nodes.map((node) => [node.id, node]))
      const kept = page.nodes.map((node) => keepPlace(node, before.get(node.id)))
      const edges = stabilizeParallelEdges(page.edges, basePage?.edges)
      return placeNodes({ ...page, nodes: growToFit(kept, before), edges })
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
 * Matches parsed Mermaid nodes back to previous nodes: first by id (which survives label edits and
 * line reordering), then 1-to-1 by unique (shape, text) or unique text among unmatched nodes so
 * renaming a node's Mermaid id still keeps its position, size, and color.
 */
function matchPreviousNodes(
  before: readonly DiagramNode[],
  incoming: MermaidPage['nodes'],
): {
  matched: Map<string, DiagramNode>
  renamedFrom: Map<string, string>
} {
  const byId = new Map(before.map((node) => [node.id, node]))
  const matched = new Map<string, DiagramNode>()
  const usedOld = new Set<string>()
  const unmatchedNew: MermaidPage['nodes'][number][] = []

  for (const node of incoming) {
    const direct = byId.get(node.id)
    if (direct) {
      matched.set(node.id, direct)
      usedOld.add(direct.id)
    } else {
      unmatchedNew.push(node)
    }
  }

  const unusedOld = before.filter((node) => !usedOld.has(node.id))
  if (unmatchedNew.length > 0 && unusedOld.length > 0) {
    const matchByKey = (
      keyOfOld: (n: DiagramNode) => string | null,
      keyOfNew: (n: MermaidPage['nodes'][number]) => string | null,
    ): void => {
      const oldGroups = new Map<string, DiagramNode[]>()
      for (const old of unusedOld) {
        if (usedOld.has(old.id)) continue
        const key = keyOfOld(old)
        if (!key) continue
        oldGroups.set(key, [...(oldGroups.get(key) ?? []), old])
      }
      const newGroups = new Map<string, MermaidPage['nodes'][number][]>()
      for (const node of unmatchedNew) {
        if (matched.has(node.id)) continue
        const key = keyOfNew(node)
        if (!key) continue
        newGroups.set(key, [...(newGroups.get(key) ?? []), node])
      }
      for (const [key, list] of newGroups) {
        const candidates = oldGroups.get(key)
        if (list.length === 1 && candidates?.length === 1) {
          matched.set(list[0]!.id, candidates[0]!)
          usedOld.add(candidates[0]!.id)
        }
      }
    }
    // Prefer exact (shape, text) match first, then unique text match among remaining nodes.
    matchByKey(
      (n) => `${n.shape}\0${n.text}`,
      (n) => (n.text !== undefined && n.shape !== undefined ? `${n.shape}\0${n.text}` : null),
    )
    matchByKey(
      (n) => (n.shape === 'lane' ? `lane\0${n.text}` : `node\0${n.text}`),
      (n) => (n.text !== undefined ? `${n.shape === 'lane' ? 'lane' : 'node'}\0${n.text}` : null),
    )
  }

  const renamedFrom = new Map<string, string>()
  for (const [newId, old] of matched) renamedFrom.set(old.id, newId)
  return { matched, renamedFrom }
}

function cleanEdge(edge: DiagramEdge): DiagramEdge {
  const out: DiagramEdge = { from: edge.from, to: edge.to }
  if (edge.id !== undefined) out.id = edge.id
  if (edge.text !== undefined) out.text = edge.text
  if (edge.route !== undefined) out.route = edge.route
  if (edge.dashed) out.dashed = true
  if (edge.arrow !== undefined) out.arrow = edge.arrow
  if (edge.color !== undefined) out.color = edge.color
  if (edge.fromSide !== undefined) out.fromSide = edge.fromSide
  if (edge.toSide !== undefined) out.toSide = edge.toSide
  return out
}

/**
 * The page with what the Mermaid text says, keeping what Mermaid has no words for: places, sizes,
 * how edges run, and the colors, notes and loose texts the text says nothing about.
 */
export function mergeMermaid(page: DiagramPage, text: MermaidPage): DiagramPage {
  const { matched, renamedFrom } = matchPreviousNodes(page.nodes, text.nodes)
  const matchedOldIds = new Set([...matched.values()].map((node) => node.id))

  const nodes = text.nodes.map((node): DiagramNode => {
    const old = matched.get(node.id)
    const shape = node.shape ?? old?.shape ?? 'step'
    const nextText = node.text ?? old?.text ?? node.id
    const color = node.color ?? old?.color
    const lane = node.lane
    const merged: DiagramNode = {
      id: node.id,
      shape,
      text: nextText,
      ...(color !== undefined && { color }),
      ...(lane !== undefined && { lane }),
    }
    if (old && isPlaced(old)) {
      const oldMappedLane =
        old.lane !== undefined ? (renamedFrom.get(old.lane) ?? old.lane) : undefined
      const laneChanged = lane !== oldMappedLane
      if (!laneChanged) {
        if (shape === old.shape) {
          merged.x = old.x
          merged.y = old.y
          merged.w = old.w
          merged.h = old.h
        } else {
          // Shape changed: compute the new shape's size while keeping the node centered where it stood.
          const size = nodeSize({ id: node.id, shape, text: nextText })
          merged.x = Math.round(old.x + (old.w - size.w) / 2)
          merged.y = Math.round(old.y + (old.h - size.h) / 2)
          merged.w = size.w
          merged.h = size.h
        }
      }
    }
    return merged
  })

  const lanes = new Set(nodes.filter((node) => node.shape === 'lane').map((node) => node.id))
  const kept = page.nodes
    .filter(
      (node) => (node.shape === 'note' || node.shape === 'text') && !matchedOldIds.has(node.id),
    )
    .map((node) => {
      if (node.lane === undefined) return node
      const mappedLane = renamedFrom.get(node.lane) ?? node.lane
      if (lanes.has(mappedLane))
        return mappedLane === node.lane ? node : { ...node, lane: mappedLane }
      const loose = { ...node }
      delete loose.lane
      return loose
    })

  const ids = new Set([...nodes, ...kept].map((node) => node.id))
  const remappedOldEdges = page.edges.map((edge) => ({
    ...edge,
    from: renamedFrom.get(edge.from) ?? edge.from,
    to: renamedFrom.get(edge.to) ?? edge.to,
  }))
  const aligned = alignEdges(remappedOldEdges, text.edges)
  const edges = text.edges.map((edge, i): DiagramEdge => {
    const bi = aligned.sideToBase.get(i)
    const was = bi !== undefined ? remappedOldEdges[bi] : undefined
    if (!was) return cleanEdge(edge)
    return cleanEdge({
      ...(was.id !== undefined && { id: was.id }),
      ...(was.route !== undefined && { route: was.route }),
      ...(was.color !== undefined && { color: was.color }),
      ...(was.fromSide !== undefined && { fromSide: was.fromSide }),
      ...(was.toSide !== undefined && { toSide: was.toSide }),
      ...edge,
    })
  })

  // The edges of a note or loose text that the Mermaid source left out stay with it.
  remappedOldEdges.forEach((edge) => {
    const own = kept.some((node) => node.id === edge.from || node.id === edge.to)
    if (own && ids.has(edge.from) && ids.has(edge.to)) edges.push(cleanEdge(edge))
  })

  return {
    ...page,
    name: text.name ?? page.name,
    ...(text.direction !== undefined
      ? { direction: text.direction }
      : page.direction !== undefined
        ? { direction: page.direction }
        : {}),
    nodes: [...nodes, ...kept],
    edges,
  }
}

/**
 * Applies a Mermaid edit as a three-way delta from the page last synced with the Mermaid editor
 * (`syncedPage`) onto the live `currentPage`, so concurrent visual or agent edits made while the
 * Mermaid text had a syntax error or was waiting to apply are never overwritten by stale source.
 */
export function applyMermaidDiff(
  syncedPage: DiagramPage,
  currentPage: DiagramPage,
  parsed: MermaidPage,
): DiagramPage {
  const fromSynced = mergeMermaid(syncedPage, parsed)
  if (diagramText({ pages: [syncedPage] }) === diagramText({ pages: [currentPage] })) {
    return fromSynced
  }
  return mergeDiagrams(
    { pages: [syncedPage] },
    { pages: [currentPage] },
    { pages: [fromSynced] },
    'incoming',
  ).pages[0]!
}
