// Three-way merge of diagrams at page, node and edge granularity so concurrent edits by the user
// and an agent both land without overwriting each other. Nodes that an agent leaves unplaced keep
// their existing placed coordinates; only brand-new unplaced nodes get laid out by `placeDiagram`.

import {
  type Diagram,
  type DiagramEdge,
  type DiagramNode,
  type DiagramPage,
  isPlaced,
} from './format'

type MergePriority = 'head' | 'incoming'

function scalar<T>(base: T, head: T, incoming: T, priority: MergePriority): T {
  const headChanged = head !== base
  const incomingChanged = incoming !== base
  if (!incomingChanged) return head
  if (!headChanged) return incoming
  return priority === 'incoming' ? incoming : head
}

function sameNode(a: DiagramNode, b: DiagramNode): boolean {
  return (
    a.shape === b.shape &&
    a.text === b.text &&
    a.color === b.color &&
    a.lane === b.lane &&
    a.x === b.x &&
    a.y === b.y &&
    a.w === b.w &&
    a.h === b.h
  )
}

function sameEdge(a: DiagramEdge, b: DiagramEdge): boolean {
  return (
    a.from === b.from &&
    a.to === b.to &&
    (a.text ?? '') === (b.text ?? '') &&
    (a.route ?? 'elbow') === (b.route ?? 'elbow') &&
    Boolean(a.dashed) === Boolean(b.dashed) &&
    (a.arrow ?? 'end') === (b.arrow ?? 'end') &&
    a.color === b.color &&
    a.fromSide === b.fromSide &&
    a.toSide === b.toSide
  )
}

function cleanNode(node: DiagramNode): DiagramNode {
  const out: DiagramNode = { id: node.id, shape: node.shape, text: node.text }
  if (node.color !== undefined) out.color = node.color
  if (node.lane !== undefined) out.lane = node.lane
  if (node.x !== undefined && node.y !== undefined) {
    out.x = node.x
    out.y = node.y
  }
  if (node.w !== undefined) out.w = node.w
  if (node.h !== undefined) out.h = node.h
  return out
}

function cleanEdge(edge: DiagramEdge): DiagramEdge {
  const out: DiagramEdge = { from: edge.from, to: edge.to }
  if (edge.id !== undefined) out.id = edge.id
  if (edge.text !== undefined && edge.text !== '') out.text = edge.text
  if (edge.route !== undefined) out.route = edge.route
  if (edge.dashed) out.dashed = true
  if (edge.arrow !== undefined) out.arrow = edge.arrow
  if (edge.color !== undefined) out.color = edge.color
  if (edge.fromSide !== undefined) out.fromSide = edge.fromSide
  if (edge.toSide !== undefined) out.toSide = edge.toSide
  return out
}

export interface EdgeAlignment {
  baseToSide: Map<number, number>
  sideToBase: Map<number, number>
  added: number[]
}

function edgeSimilarity(a: DiagramEdge, b: DiagramEdge): number {
  let score = 0
  if ((a.text ?? '') === (b.text ?? '')) score += (a.text ?? '') !== '' ? 8 : 1
  if ((a.route ?? 'elbow') === (b.route ?? 'elbow')) score += 2
  if (Boolean(a.dashed) === Boolean(b.dashed)) score += 2
  if ((a.arrow ?? 'end') === (b.arrow ?? 'end')) score += 2
  if (a.color === b.color) score += 2
  if (a.fromSide === b.fromSide) score += 1
  if (a.toSide === b.toSide) score += 1
  return score
}

function canMatchByContent(base: DiagramEdge, side: DiagramEdge): boolean {
  return (
    base.from === side.from &&
    base.to === side.to &&
    (base.id === undefined || side.id === undefined)
  )
}

/**
 * Aligns edges from `side` back to `base` by explicit `id` first, then by exact content, shared
 * non-empty label, and highest attribute similarity among remaining parallel edges.
 */
export function alignEdges(
  base: readonly DiagramEdge[],
  side: readonly DiagramEdge[],
): EdgeAlignment {
  const baseToSide = new Map<number, number>()
  const sideToBase = new Map<number, number>()
  const pair = (bi: number, si: number): void => {
    baseToSide.set(bi, si)
    sideToBase.set(si, bi)
  }

  // 1. Authoritative id match across reorders, attribute edits, and endpoint rewires.
  const baseById = new Map<string, number>()
  base.forEach((edge, bi) => {
    if (edge.id !== undefined && !baseById.has(edge.id)) baseById.set(edge.id, bi)
  })
  side.forEach((edge, si) => {
    if (edge.id === undefined) return
    const bi = baseById.get(edge.id)
    if (bi !== undefined && !baseToSide.has(bi)) pair(bi, si)
  })

  // 2. Exact content match within the same endpoints.
  side.forEach((sEdge, si) => {
    if (sideToBase.has(si)) return
    for (let bi = 0; bi < base.length; bi++) {
      if (baseToSide.has(bi)) continue
      if (canMatchByContent(base[bi]!, sEdge) && sameEdge(base[bi]!, sEdge)) {
        pair(bi, si)
        break
      }
    }
  })

  // 3. Same non-empty label within the same endpoints (for style/route edits on parallel edges).
  side.forEach((sEdge, si) => {
    if (sideToBase.has(si) || (sEdge.text ?? '') === '') return
    let bestBi = -1
    let bestScore = -1
    for (let bi = 0; bi < base.length; bi++) {
      if (baseToSide.has(bi)) continue
      const bEdge = base[bi]!
      if (!canMatchByContent(bEdge, sEdge) || (bEdge.text ?? '') !== (sEdge.text ?? '')) continue
      const score = edgeSimilarity(bEdge, sEdge)
      if (score > bestScore) {
        bestScore = score
        bestBi = bi
      }
    }
    if (bestBi >= 0) pair(bestBi, si)
  })

  // 4. Remaining unmatched edges between the same endpoints paired by highest similarity.
  const candidates: { bi: number; si: number; score: number }[] = []
  for (let si = 0; si < side.length; si++) {
    if (sideToBase.has(si)) continue
    for (let bi = 0; bi < base.length; bi++) {
      if (baseToSide.has(bi)) continue
      if (!canMatchByContent(base[bi]!, side[si]!)) continue
      candidates.push({ bi, si, score: edgeSimilarity(base[bi]!, side[si]!) })
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.bi - b.bi || a.si - b.si)
  for (const { bi, si } of candidates) {
    if (baseToSide.has(bi) || sideToBase.has(si)) continue
    pair(bi, si)
  }

  const added: number[] = []
  for (let si = 0; si < side.length; si++) {
    if (!sideToBase.has(si)) added.push(si)
  }
  return { baseToSide, sideToBase, added }
}

function nextUniqueEdgeId(taken: ReadonlySet<string>): string {
  let n = taken.size + 1
  while (taken.has(`e${n}`)) n++
  return `e${n}`
}

/**
 * Merges one existing node present in ancestor, head and incoming at the field level.
 * When `incoming` leaves out x/y (as an agent writing Mermaid or bare JSON does), `head`'s
 * coordinates are always preserved unless the node moved to a different lane.
 */
function mergeNode(
  base: DiagramNode,
  head: DiagramNode,
  incoming: DiagramNode,
  priority: MergePriority,
): DiagramNode {
  const shape = scalar(base.shape, head.shape, incoming.shape, priority)
  const text = scalar(base.text, head.text, incoming.text, priority)
  const color = scalar(base.color, head.color, incoming.color, priority)
  const lane = scalar(base.lane, head.lane, incoming.lane, priority)

  const incomingHasPos = incoming.x !== undefined && incoming.y !== undefined
  const headHasPos = head.x !== undefined && head.y !== undefined
  const laneMovedByIncoming = incoming.lane !== base.lane && lane === incoming.lane

  let x: number | undefined
  let y: number | undefined
  let w: number | undefined
  let h: number | undefined

  if (laneMovedByIncoming && !incomingHasPos) {
    // Let placeDiagram position the node inside its new lane.
    x = undefined
    y = undefined
  } else if (!incomingHasPos) {
    x = head.x
    y = head.y
  } else if (!headHasPos) {
    x = incoming.x
    y = incoming.y
  } else {
    x = scalar(base.x, head.x, incoming.x, priority)
    y = scalar(base.y, head.y, incoming.y, priority)
  }

  const shapeChangedByIncoming = incoming.shape !== base.shape && shape === incoming.shape
  if (shapeChangedByIncoming && incoming.w === undefined && incoming.h === undefined) {
    w = undefined
    h = undefined
  } else {
    w = incoming.w === undefined ? head.w : scalar(base.w, head.w, incoming.w, priority)
    h = incoming.h === undefined ? head.h : scalar(base.h, head.h, incoming.h, priority)
  }

  return cleanNode({ id: base.id, shape, text, color, lane, x, y, w, h })
}

function mergeEdge(
  base: DiagramEdge,
  head: DiagramEdge,
  incoming: DiagramEdge,
  priority: MergePriority,
): DiagramEdge {
  const id = base.id ?? head.id ?? incoming.id
  return cleanEdge({
    ...(id !== undefined && { id }),
    from: scalar(base.from, head.from, incoming.from, priority),
    to: scalar(base.to, head.to, incoming.to, priority),
    text: scalar(base.text, head.text, incoming.text, priority),
    route: scalar(base.route, head.route, incoming.route, priority),
    dashed: scalar(Boolean(base.dashed), Boolean(head.dashed), Boolean(incoming.dashed), priority),
    arrow: scalar(base.arrow, head.arrow, incoming.arrow, priority),
    color: scalar(base.color, head.color, incoming.color, priority),
    fromSide: scalar(base.fromSide, head.fromSide, incoming.fromSide, priority),
    toSide: scalar(base.toSide, head.toSide, incoming.toSide, priority),
  })
}

/** Whether `incoming` materially modified `node` relative to `base` (ignoring omitted x/y/w/h). */
function nodeChangedFromBase(base: DiagramNode, incoming: DiagramNode): boolean {
  if (
    base.shape !== incoming.shape ||
    base.text !== incoming.text ||
    base.color !== incoming.color ||
    base.lane !== incoming.lane
  ) {
    return true
  }
  if (incoming.x !== undefined && incoming.x !== base.x) return true
  if (incoming.y !== undefined && incoming.y !== base.y) return true
  if (incoming.w !== undefined && incoming.w !== base.w) return true
  if (incoming.h !== undefined && incoming.h !== base.h) return true
  return false
}

function mergePage(
  base: DiagramPage,
  head: DiagramPage,
  incoming: DiagramPage,
  priority: MergePriority,
): DiagramPage {
  const baseNodes = new Map(base.nodes.map((n) => [n.id, n]))
  const headNodes = new Map(head.nodes.map((n) => [n.id, n]))
  const incomingNodes = new Map(incoming.nodes.map((n) => [n.id, n]))

  const mergedNodes: DiagramNode[] = []
  const seenNodes = new Set<string>()

  // Walk head's order first so existing node order stays stable.
  for (const hNode of head.nodes) {
    const bNode = baseNodes.get(hNode.id)
    const iNode = incomingNodes.get(hNode.id)
    if (!bNode) {
      // Added in head (and possibly also added with same id in incoming).
      mergedNodes.push(cleanNode(iNode && priority === 'incoming' ? { ...hNode, ...iNode } : hNode))
      seenNodes.add(hNode.id)
      continue
    }
    if (!iNode) {
      // Deleted in incoming: drop unless head modified it (avoid losing concurrent edits).
      if (!sameNode(bNode, hNode)) {
        mergedNodes.push(cleanNode(hNode))
        seenNodes.add(hNode.id)
      }
      continue
    }
    if (!nodeChangedFromBase(bNode, iNode)) {
      mergedNodes.push(cleanNode(hNode))
    } else if (sameNode(bNode, hNode)) {
      mergedNodes.push(mergeNode(bNode, hNode, iNode, priority))
    } else {
      mergedNodes.push(mergeNode(bNode, hNode, iNode, priority))
    }
    seenNodes.add(hNode.id)
  }

  // Add nodes newly created in incoming, plus nodes deleted in head that incoming modified.
  for (const iNode of incoming.nodes) {
    if (seenNodes.has(iNode.id)) continue
    const bNode = baseNodes.get(iNode.id)
    if (!bNode) {
      mergedNodes.push(cleanNode(iNode))
      seenNodes.add(iNode.id)
    } else if (!headNodes.has(iNode.id) && nodeChangedFromBase(bNode, iNode)) {
      mergedNodes.push(cleanNode(isPlaced(iNode) ? iNode : { ...bNode, ...iNode }))
      seenNodes.add(iNode.id)
    }
  }

  // Ensure every node's lane references a surviving lane on this page.
  const validLanes = new Set(mergedNodes.filter((n) => n.shape === 'lane').map((n) => n.id))
  const finalNodes = mergedNodes.map((n) => {
    if (n.shape === 'lane' || n.lane === undefined || validLanes.has(n.lane)) return n
    const next = { ...n }
    delete next.lane
    return next
  })
  const finalNodeIds = new Set(finalNodes.map((n) => n.id))

  // Merge edges by identity (explicit id, then parallel-safe content alignment).
  const headAlign = alignEdges(base.edges, head.edges)
  const incomingAlign = alignEdges(base.edges, incoming.edges)

  const mergedEdges: DiagramEdge[] = []
  const usedMergedIds = new Set<string>()
  const reservedMergedIds = new Set<string>([
    ...base.edges.flatMap((e) => (e.id !== undefined ? [e.id] : [])),
    ...head.edges.flatMap((e) => (e.id !== undefined ? [e.id] : [])),
    ...incoming.edges.flatMap((e) => (e.id !== undefined ? [e.id] : [])),
  ])
  const handledBase = new Set<number>()
  const consumedIncoming = new Set<number>()
  const pushEdge = (edge: DiagramEdge): void => {
    if (!finalNodeIds.has(edge.from) || !finalNodeIds.has(edge.to)) return
    const cleaned = cleanEdge(edge)
    if (cleaned.id !== undefined) {
      if (usedMergedIds.has(cleaned.id)) {
        cleaned.id = nextUniqueEdgeId(reservedMergedIds)
        reservedMergedIds.add(cleaned.id)
      }
      usedMergedIds.add(cleaned.id)
    }
    mergedEdges.push(cleaned)
  }

  for (let hi = 0; hi < head.edges.length; hi++) {
    const hEdge = head.edges[hi]!
    const bi = headAlign.sideToBase.get(hi)
    if (bi === undefined) {
      // Added in head; deduplicate only if incoming added an identical edge.
      const dupIi = incomingAlign.added.find(
        (ii) => !consumedIncoming.has(ii) && sameEdge(hEdge, incoming.edges[ii]!),
      )
      if (dupIi !== undefined) {
        const iEdge = incoming.edges[dupIi]!
        consumedIncoming.add(dupIi)
        const chosen = priority === 'incoming' ? iEdge : hEdge
        const id = chosen.id ?? hEdge.id ?? iEdge.id
        pushEdge(id !== undefined ? { ...chosen, id } : chosen)
      } else {
        pushEdge(hEdge)
      }
      continue
    }

    handledBase.add(bi)
    const bEdge = base.edges[bi]!
    const ii = incomingAlign.baseToSide.get(bi)
    if (ii === undefined) {
      // Deleted in incoming: drop unless head modified it.
      if (!sameEdge(bEdge, hEdge)) {
        const id = bEdge.id ?? hEdge.id
        pushEdge(id !== undefined ? { ...hEdge, id } : hEdge)
      }
      continue
    }

    consumedIncoming.add(ii)
    const iEdge = incoming.edges[ii]!
    const id = bEdge.id ?? hEdge.id ?? iEdge.id
    if (sameEdge(bEdge, iEdge)) {
      pushEdge(id !== undefined ? { ...hEdge, id } : hEdge)
    } else if (sameEdge(bEdge, hEdge)) {
      pushEdge(id !== undefined ? { ...iEdge, id } : iEdge)
    } else {
      pushEdge(mergeEdge(bEdge, hEdge, iEdge, priority))
    }
  }

  for (let ii = 0; ii < incoming.edges.length; ii++) {
    if (consumedIncoming.has(ii)) continue
    const iEdge = incoming.edges[ii]!
    const bi = incomingAlign.sideToBase.get(ii)
    if (bi === undefined) {
      pushEdge(iEdge)
    } else if (!handledBase.has(bi)) {
      // Deleted in head: keep only if incoming modified it.
      const bEdge = base.edges[bi]!
      if (!sameEdge(bEdge, iEdge)) {
        const id = bEdge.id ?? iEdge.id
        pushEdge(id !== undefined ? { ...iEdge, id } : iEdge)
      }
    }
  }

  const name = scalar(base.name, head.name, incoming.name, priority)
  const direction = scalar(base.direction, head.direction, incoming.direction, priority)
  return {
    id: base.id,
    name,
    ...(direction !== undefined && { direction }),
    nodes: finalNodes,
    edges: mergedEdges,
  }
}

function samePage(a: DiagramPage, b: DiagramPage): boolean {
  if (a.name !== b.name || a.direction !== b.direction) return false
  if (a.nodes.length !== b.nodes.length || a.edges.length !== b.edges.length) return false
  for (let i = 0; i < a.nodes.length; i++) {
    if (a.nodes[i]!.id !== b.nodes[i]!.id || !sameNode(a.nodes[i]!, b.nodes[i]!)) return false
  }
  for (let i = 0; i < a.edges.length; i++) {
    if (!sameEdge(a.edges[i]!, b.edges[i]!)) return false
  }
  return true
}

/**
 * Three-way merges `head` and `incoming` relative to `ancestor`, preserving disjoint edits on both
 * sides at page, node, and edge granularity. Caller should run `placeDiagram(merged, head)`
 * afterwards so any brand-new unplaced nodes receive positions without moving placed nodes.
 */
export function mergeDiagrams(
  ancestor: Diagram,
  head: Diagram,
  incoming: Diagram,
  priority: MergePriority = 'incoming',
): Diagram {
  const title = scalar(ancestor.title, head.title, incoming.title, priority)
  const basePages = new Map(ancestor.pages.map((p) => [p.id, p]))
  const headPages = new Map(head.pages.map((p) => [p.id, p]))
  const incomingPages = new Map(incoming.pages.map((p) => [p.id, p]))

  const pages: DiagramPage[] = []
  const seen = new Set<string>()

  for (const hPage of head.pages) {
    const bPage = basePages.get(hPage.id)
    const iPage = incomingPages.get(hPage.id)
    if (!bPage) {
      pages.push(iPage && priority === 'incoming' ? iPage : hPage)
      seen.add(hPage.id)
      continue
    }
    if (!iPage) {
      if (!samePage(bPage, hPage)) pages.push(hPage)
      seen.add(hPage.id)
      continue
    }
    pages.push(mergePage(bPage, hPage, iPage, priority))
    seen.add(hPage.id)
  }

  for (const iPage of incoming.pages) {
    if (seen.has(iPage.id)) continue
    const bPage = basePages.get(iPage.id)
    if (!bPage) {
      pages.push(iPage)
      seen.add(iPage.id)
    } else if (!headPages.has(iPage.id) && !samePage(bPage, iPage)) {
      pages.push(iPage)
      seen.add(iPage.id)
    }
  }

  // A diagram always needs at least one page.
  if (pages.length === 0) pages.push(head.pages[0] ?? incoming.pages[0]!)
  return {
    ...(title !== undefined && { title }),
    pages,
  }
}

export interface HeldNodeRef {
  page: string
  id: string
}

/**
 * Reverts ONLY the specified held nodes in `local` back to their state in `base`, preserving all
 * other user edits on other nodes, edges, and pages. Any edges touching a reverted node that were
 * deleted or altered relative to `base` are restored alongside it.
 */
export function revertHeldNodes(
  base: Diagram,
  local: Diagram,
  held: readonly HeldNodeRef[],
): Diagram {
  if (held.length === 0) return local
  const heldByPage = new Map<string, Set<string>>()
  for (const ref of held) {
    let set = heldByPage.get(ref.page)
    if (!set) {
      set = new Set()
      heldByPage.set(ref.page, set)
    }
    set.add(ref.id)
  }
  const basePages = new Map(base.pages.map((p) => [p.id, p]))

  const pages = local.pages.map((page): DiagramPage => {
    const heldIds = heldByPage.get(page.id)
    if (!heldIds || heldIds.size === 0) return page
    const basePage = basePages.get(page.id)
    const baseNodes = new Map((basePage?.nodes ?? []).map((n) => [n.id, n]))

    // Replace existing held nodes with their base version (or drop if newly created as a held id).
    const nextNodes: DiagramNode[] = []
    const seen = new Set<string>()
    for (const node of page.nodes) {
      if (heldIds.has(node.id)) {
        const orig = baseNodes.get(node.id)
        if (orig) {
          nextNodes.push(cleanNode(orig))
          seen.add(orig.id)
        }
      } else {
        nextNodes.push(node)
        seen.add(node.id)
      }
    }
    // Restore any held node that was deleted in `local`.
    for (const orig of basePage?.nodes ?? []) {
      if (heldIds.has(orig.id) && !seen.has(orig.id)) {
        nextNodes.push(cleanNode(orig))
        seen.add(orig.id)
      }
    }

    // Restore base edges incident to a held node if they were dropped when deleting/changing it,
    // while keeping every user edge that does not conflict with a deleted held node.
    const nextNodeIds = new Set(nextNodes.map((n) => n.id))
    const nextEdges = page.edges.filter((e) => nextNodeIds.has(e.from) && nextNodeIds.has(e.to))
    if (basePage) {
      const aligned = alignEdges(basePage.edges, nextEdges)
      const takenIds = new Set(nextEdges.flatMap((e) => (e.id !== undefined ? [e.id] : [])))
      basePage.edges.forEach((edge, i) => {
        const touchesHeld = heldIds.has(edge.from) || heldIds.has(edge.to)
        if (
          touchesHeld &&
          nextNodeIds.has(edge.from) &&
          nextNodeIds.has(edge.to) &&
          !aligned.baseToSide.has(i)
        ) {
          const restored = cleanEdge(edge)
          if (restored.id !== undefined) {
            if (takenIds.has(restored.id)) restored.id = nextUniqueEdgeId(takenIds)
            takenIds.add(restored.id)
          }
          nextEdges.push(restored)
        }
      })
    }

    return { ...page, nodes: nextNodes, edges: nextEdges }
  })

  return { ...local, pages }
}
