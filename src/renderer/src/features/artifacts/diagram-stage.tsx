// Unified interactive stage for a diagram page across View, Comment, and Edit modes.
// Keeps the same root element mounted when switching modes so the camera never resets.
// In Edit mode: 60 fps direct-DOM node dragging with snap guides and fast O(1) edge updates
// (only on edges touched by the drag), 4 port dots with click-to-chain / drag-to-connect /
// drop-on-empty menus, 4 corner resize handles, 2 edge rewire handles, shape draw tools,
// marquee selection, Space/Hand panning, double-click inline editing, and right-click menus.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowUp01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PageDrawing } from '@shared/diagram/drawing'
import {
  type Box,
  type DiagramPage,
  type NodeShape,
  type PlacedNode,
  type Side,
} from '@shared/diagram/format'
import {
  affectedEdgesForDrag,
  closestSide,
  drawPreviewConnection,
  expandMoveIds,
  fastDrawEdge,
  isFlowShape,
  OPPOSITE_SIDE,
  SHAPE_DEFAULTS,
} from '@shared/diagram/ops'
import { port, type Point } from '@shared/diagram/ports'
import {
  constrainAxis,
  dominantAxis,
  marqueeRect,
  selectInMarquee,
  snapBox,
  unionBoxes,
  type SnapAxis,
  type SpaceBox,
} from '@shared/space-geometry'
import { Icon } from '@renderer/components/affect/app-shell'
import type { ViewerMode } from '@renderer/stores/artifact-viewer'
import {
  PageShapes,
  type EdgePreview,
  type NodeHandlers,
  type Stream,
} from '@renderer/viewers/diagram/page-drawing'
import type { AreaDrag } from '@renderer/viewers/diagram/page-stage'
import { nodeTowards } from '@renderer/viewers/diagram/towards'
import type { DiagramCamera } from '@renderer/viewers/diagram/use-camera'
import type { Camera } from './camera'
import { renderGuides, SNAP_SCREEN_PX } from './canvas-arrange'
import type { DiagramTool } from './diagram-tools'

const DRAG_SLOP = 3
const DRAW_DRAG_SLOP = 8
const PORT_OFFSET_PX = 16
const HOVER_GRACE_PX = 34

type ResizeCorner = 'nw' | 'ne' | 'sw' | 'se'

const PORT_SIDES: readonly { side: Side; icon: typeof ArrowUp01Icon; dx: number; dy: number }[] = [
  { side: 'top', icon: ArrowUp01Icon, dx: 0, dy: -1 },
  { side: 'right', icon: ArrowRight01Icon, dx: 1, dy: 0 },
  { side: 'bottom', icon: ArrowDown01Icon, dx: 0, dy: 1 },
  { side: 'left', icon: ArrowLeft01Icon, dx: -1, dy: 0 },
]

const RESIZE_CORNERS: readonly {
  corner: ResizeCorner
  cx: 0 | 1
  cy: 0 | 1
  cursor: string
}[] = [
  { corner: 'nw', cx: 0, cy: 0, cursor: 'nwse-resize' },
  { corner: 'ne', cx: 1, cy: 0, cursor: 'nesw-resize' },
  { corner: 'sw', cx: 0, cy: 1, cursor: 'nesw-resize' },
  { corner: 'se', cx: 1, cy: 1, cursor: 'nwse-resize' },
]

function dots({ x, y, z }: Camera): CSSProperties {
  let gap = 20 * z
  while (gap < 14) gap *= 2
  while (gap > 40) gap /= 2
  return { backgroundSize: `${gap}px ${gap}px`, backgroundPosition: `${x}px ${y}px` }
}

function toRect(box: Box): SpaceBox {
  return { x: box.x, y: box.y, width: box.w, height: box.h }
}

function toScreen(box: Box, c: Camera) {
  return {
    left: box.x * c.z + c.x,
    top: box.y * c.z + c.y,
    width: box.w * c.z,
    height: box.h * c.z,
  }
}

function setSvgTransforms(elements: readonly SVGElement[], transform: string | null): void {
  for (const el of elements) {
    if (transform === null) el.removeAttribute('transform')
    else el.setAttribute('transform', transform)
  }
}

export type StageContextHit =
  { kind: 'node'; id: string } | { kind: 'edge'; key: string } | { kind: 'ground' }

interface EdgeDomCache {
  key: string
  lineEl: SVGPathElement | null
  hitEl: SVGPathElement | null
  headEl: SVGPathElement | null
  labelEl: SVGGElement | null
  origLine: string
  origHeads: string
}

type Gesture =
  | {
      kind: 'pan'
      pointerId: number
      sx: number
      sy: number
      px: number
      py: number
      moved: boolean
      marks: boolean
    }
  | {
      kind: 'move'
      pointerId: number
      sx: number
      sy: number
      moved: boolean
      duplicate: boolean
      dragIds: string[]
      movingIds: Set<string>
      origins: Map<string, PlacedNode>
      allPlaced: Map<string, PlacedNode>
      startBounds: SpaceBox
      staticBoxes: SpaceBox[]
      nodeEls: SVGElement[]
      edgeDom: Map<string, EdgeDomCache>
      touchedEdges: Set<string>
      dx: number
      dy: number
      collapseTo?: string
      toggleOff?: string
    }
  | {
      kind: 'marquee'
      pointerId: number
      sx: number
      sy: number
      startPage: Point
      prior: string[]
      moved: boolean
    }
  | {
      kind: 'resize'
      pointerId: number
      node: PlacedNode
      corner: ResizeCorner
      sx: number
      sy: number
      moved: boolean
      box: Box
    }
  | {
      kind: 'port'
      pointerId: number
      fromNode: PlacedNode
      side: Side
      sx: number
      sy: number
      moved: boolean
      targetId: string | null
      targetSide: Side | null
      lastPage: Point
      preview: EdgePreview | null
    }
  | {
      kind: 'rewire'
      pointerId: number
      edgeKey: string
      end: 'from' | 'to'
      fixedNode: PlacedNode
      fixedSide: Side
      otherNodeId: string
      route: 'elbow' | 'curve' | 'line'
      sx: number
      sy: number
      moved: boolean
      targetId: string | null
      targetSide: Side | null
      preview: EdgePreview | null
    }
  | {
      kind: 'draw'
      pointerId: number
      shape: NodeShape
      sx: number
      sy: number
      startPage: Point
      moved: boolean
      box: Box
    }

export function DiagramStage({
  stageRef,
  drawing,
  page,
  view,
  label,
  mode,
  latest,
  tool,
  spacePan,
  stream,
  selectedIds,
  selectedEdge,
  heldNodeIds,
  hiddenTextId,
  hiddenEdgeLabel,
  pinnedPreview,
  area,
  onViewNode,
  onSelectNodes,
  onSelectEdge,
  onClearSelection,
  onEnterEdit,
  onStartInlineNode,
  onStartInlineEdge,
  onAddNodeAt,
  onMoveNodes,
  onResizeNode,
  onClickPort,
  onConnectNodes,
  onDropPortEmpty,
  onRewireEdge,
  onHeldBlocked,
  onContextMenu,
  onBusyChange,
  children,
}: {
  stageRef: (el: HTMLDivElement | null) => void
  drawing: PageDrawing
  page: DiagramPage
  view: DiagramCamera
  label: string
  mode: ViewerMode
  latest: boolean
  tool: DiagramTool
  spacePan: boolean
  stream?: Stream | null
  selectedIds: ReadonlySet<string>
  selectedEdge: string | null
  heldNodeIds: ReadonlySet<string>
  hiddenTextId: string | null
  hiddenEdgeLabel: string | null
  pinnedPreview: EdgePreview | null
  area?: { onMove: (area: AreaDrag | null) => void; onEnd: (area: AreaDrag) => void } | null
  onViewNode: (id: string) => void
  onSelectNodes: (ids: string[]) => void
  onSelectEdge: (key: string | null) => void
  onClearSelection: () => void
  onEnterEdit: (target: { kind: 'node'; id: string } | { kind: 'edge'; key: string }) => void
  onStartInlineNode: (id: string) => void
  onStartInlineEdge: (key: string) => void
  onAddNodeAt: (shape: NodeShape, placement: { center: Point } | { box: Box }) => void
  onMoveNodes: (ids: string[], dx: number, dy: number, duplicate: boolean) => void
  onResizeNode: (id: string, box: Box) => void
  onClickPort: (fromId: string, side: Side) => void
  onConnectNodes: (fromId: string, toId: string, fromSide: Side, toSide: Side) => void
  onDropPortEmpty: (
    fromId: string,
    side: Side,
    pagePoint: Point,
    screenPoint: { x: number; y: number },
    preview: EdgePreview,
  ) => void
  onRewireEdge: (edgeKey: string, end: 'from' | 'to', nodeId: string, side: Side) => void
  onHeldBlocked: () => void
  onContextMenu: (
    screenPoint: { x: number; y: number },
    pagePoint: Point,
    hit: StageContextHit,
  ) => void
  onBusyChange: (busy: boolean) => void
  children?: ReactNode
}) {
  const { t } = useTranslation('artifacts')
  const { camera, pan, show, zoomStep, zoomBy, fit } = view
  const editMode = mode === 'edit' && latest
  const inlineActive = hiddenTextId !== null || hiddenEdgeLabel !== null
  const rootRef = useRef<HTMLDivElement | null>(null)
  const svgRef = useRef<SVGSVGElement | null>(null)
  const guidesRef = useRef<HTMLDivElement | null>(null)

  const [focus, setFocus] = useState<{ page: string; id: string } | null>(null)
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null)
  const [hoveredEdgeKey, setHoveredEdgeKey] = useState<string | null>(null)
  const [livePreview, setLivePreview] = useState<EdgePreview | null>(null)
  const [targetNodeId, setTargetNodeId] = useState<string | null>(null)
  const [marqueeBox, setMarqueeBox] = useState<SpaceBox | null>(null)
  const [resizeBox, setResizeBox] = useState<Box | null>(null)
  const [drawBox, setDrawBox] = useState<Box | null>(null)
  const [ghostAt, setGhostAt] = useState<Point | null>(null)
  const [busy, setBusy] = useState(false)

  const setGestureBusy = useCallback(
    (next: boolean) => {
      setBusy(next)
      onBusyChange(next)
    },
    [onBusyChange],
  )

  const placedById = useMemo(() => {
    const map = new Map<string, PlacedNode>()
    for (const n of drawing.lanes) map.set(n.node.id, n.node)
    for (const n of drawing.nodes) map.set(n.node.id, n.node)
    return map
  }, [drawing])

  const flowNodes = useMemo(
    () => drawing.nodes.map((d) => d.node).filter((n) => isFlowShape(n.shape)),
    [drawing],
  )

  const first = drawing.nodes[0]?.node.id ?? drawing.lanes[0]?.node.id ?? null
  const known = focus?.page === page.id && placedById.has(focus.id)
  const tabbable = known ? focus.id : first

  const gestureRef = useRef<Gesture | null>(null)
  const fingersRef = useRef(new Map<number, { x: number; y: number }>())
  const draggedRef = useRef(false)
  const lastTabAtRef = useRef(0)
  const dragRafRef = useRef(0)
  const pendingDragRef = useRef<{
    clientX: number
    clientY: number
    shiftKey: boolean
    noSnap: boolean
  } | null>(null)

  const clientToPage = useCallback(
    (clientX: number, clientY: number): Point => {
      const el = rootRef.current
      if (!el || !camera) return { x: 0, y: 0 }
      const rect = el.getBoundingClientRect()
      return {
        x: (clientX - rect.left - camera.x) / camera.z,
        y: (clientY - rect.top - camera.y) / camera.z,
      }
    },
    [camera],
  )

  const areaAt = (clientX: number, clientY: number, sx: number, sy: number): AreaDrag => {
    const box = rootRef.current!.getBoundingClientRect()
    return {
      x: Math.min(sx, clientX) - box.left,
      y: Math.min(sy, clientY) - box.top,
      width: Math.abs(clientX - sx),
      height: Math.abs(clientY - sy),
    }
  }

  /** Restores direct-DOM transforms & edge paths mutated during a live drag. */
  const restoreMoveDom = useCallback((g: Extract<Gesture, { kind: 'move' }>) => {
    if (dragRafRef.current) {
      cancelAnimationFrame(dragRafRef.current)
      dragRafRef.current = 0
    }
    pendingDragRef.current = null
    delete rootRef.current?.dataset.dragging
    setSvgTransforms(g.nodeEls, null)
    renderGuides(guidesRef.current, [])
    for (const key of g.touchedEdges) {
      const cache = g.edgeDom.get(key)
      if (!cache) continue
      cache.lineEl?.setAttribute('d', cache.origLine)
      cache.hitEl?.setAttribute('d', cache.origLine)
      if (cache.headEl) cache.headEl.setAttribute('d', cache.origHeads)
      if (cache.labelEl) cache.labelEl.removeAttribute('transform')
    }
    g.touchedEdges.clear()
  }, [])

  /** Cancels any active pointer gesture cleanly (e.g. Escape key or pointercancel). */
  const cancelGesture = useCallback(() => {
    const g = gestureRef.current
    if (!g) return
    gestureRef.current = null
    delete rootRef.current?.dataset.panning
    if (g.kind === 'move') restoreMoveDom(g)
    if (g.kind === 'marquee') onSelectNodes(g.prior)
    if (g.kind === 'pan' && g.marks) area?.onMove(null)
    setMarqueeBox(null)
    setResizeBox(null)
    setDrawBox(null)
    setLivePreview(null)
    setTargetNodeId(null)
    setGestureBusy(false)
  }, [area, onSelectNodes, restoreMoveDom, setGestureBusy])

  // Track keyboard Tab navigation vs pointer presses so the stage focus ring only shows when
  // reached via keyboard Tab and disappears the moment the pointer presses anything.
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Tab') lastTabAtRef.current = Date.now()
      if (event.key !== 'Escape') return
      if (!gestureRef.current) return
      event.preventDefault()
      event.stopPropagation()
      cancelGesture()
    }
    const onPointerDown = () => {
      lastTabAtRef.current = 0
      delete rootRef.current?.dataset.kbdFocus
    }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [cancelGesture])

  const isShapeTool = editMode && tool !== 'select' && tool !== 'hand'

  const latestRef = useRef({ onViewNode, drawing, show, pageId: page.id })
  useLayoutEffect(() => {
    latestRef.current = { onViewNode, drawing, show, pageId: page.id }
  })
  const [handlers] = useState<NodeHandlers>(() => ({
    onPress: (id) => {
      if (!draggedRef.current) latestRef.current.onViewNode(id)
    },
    onFocus: (id) => setFocus({ page: latestRef.current.pageId, id }),
    onMove: (id, key) => {
      const now = latestRef.current
      const next = nodeTowards(
        now.drawing.nodes.map((n) => n.node),
        id,
        key,
      )
      if (!next) return
      rootRef.current
        ?.querySelector<SVGGElement>(`.kdg-node[data-node="${CSS.escape(next.id)}"]`)
        ?.focus({ preventScroll: true })
      now.show(next)
    },
  }))

  const attach = useCallback(
    (el: HTMLDivElement | null) => {
      rootRef.current = el
      stageRef(el)
    },
    [stageRef],
  )

  const onStageKeyDown = (event: KeyboardEvent) => {
    if (event.target !== rootRef.current || event.metaKey || event.ctrlKey || event.altKey) return
    if (editMode && selectedIds.size > 0 && event.key.startsWith('Arrow')) return
    const step = {
      ArrowLeft: [60, 0],
      ArrowRight: [-60, 0],
      ArrowUp: [0, 60],
      ArrowDown: [0, -60],
    }[event.key]
    if (step) pan(step[0]!, step[1]!)
    else if (event.key === '+' || event.key === '=') zoomStep(1)
    else if (event.key === '-') zoomStep(-1)
    else if (event.key === '0') fit()
    else return
    event.preventDefault()
  }

  /** Finds a flow node under `pagePt`, excluding `excludeId`, for port/rewire drop targets. */
  const findFlowNodeAt = useCallback(
    (pagePt: Point, excludeId: string): PlacedNode | null => {
      for (let i = flowNodes.length - 1; i >= 0; i--) {
        const n = flowNodes[i]!
        if (n.id === excludeId) continue
        if (
          pagePt.x >= n.x - 8 &&
          pagePt.x <= n.x + n.w + 8 &&
          pagePt.y >= n.y - 8 &&
          pagePt.y <= n.y + n.h + 8
        ) {
          return n
        }
      }
      return null
    },
    [flowNodes],
  )

  /** Begins dragging out from one of a node's 4 port dots. */
  const startPortPull = (event: React.PointerEvent, node: PlacedNode, side: Side) => {
    if (event.button !== 0 || !camera) return
    event.stopPropagation()
    event.preventDefault()
    if (heldNodeIds.has(node.id)) {
      onHeldBlocked()
      return
    }
    if (selectedEdge !== null) onSelectEdge(null)
    rootRef.current?.setPointerCapture(event.pointerId)
    gestureRef.current = {
      kind: 'port',
      pointerId: event.pointerId,
      fromNode: node,
      side,
      sx: event.clientX,
      sy: event.clientY,
      moved: false,
      targetId: null,
      targetSide: null,
      lastPage: clientToPage(event.clientX, event.clientY),
      preview: null,
    }
  }

  /** Begins resizing a selected node from one of its 4 corners. */
  const startResize = (event: React.PointerEvent, node: PlacedNode, corner: ResizeCorner) => {
    if (event.button !== 0 || !camera) return
    event.stopPropagation()
    event.preventDefault()
    if (heldNodeIds.has(node.id)) {
      onHeldBlocked()
      return
    }
    rootRef.current?.setPointerCapture(event.pointerId)
    setGestureBusy(true)
    const box: Box = { x: node.x, y: node.y, w: node.w, h: node.h }
    setResizeBox(box)
    gestureRef.current = {
      kind: 'resize',
      pointerId: event.pointerId,
      node,
      corner,
      sx: event.clientX,
      sy: event.clientY,
      moved: false,
      box,
    }
  }

  /** Begins rewiring either end of the selected edge. */
  const startRewire = (event: React.PointerEvent, end: 'from' | 'to') => {
    if (event.button !== 0 || !camera || !selectedEdge) return
    const drawnEdge = drawing.edges.find((e) => e.key === selectedEdge)
    if (!drawnEdge) return
    const otherId = end === 'from' ? drawnEdge.edge.to : drawnEdge.edge.from
    const fixedNode = placedById.get(otherId)
    if (!fixedNode) return
    event.stopPropagation()
    event.preventDefault()
    const fixedPt = end === 'from' ? drawnEdge.points.at(-1)! : drawnEdge.points[0]!
    const fixedSide =
      (end === 'from' ? drawnEdge.edge.toSide : drawnEdge.edge.fromSide) ??
      closestSide(fixedNode, fixedPt)
    rootRef.current?.setPointerCapture(event.pointerId)
    setGestureBusy(true)
    gestureRef.current = {
      kind: 'rewire',
      pointerId: event.pointerId,
      edgeKey: selectedEdge,
      end,
      fixedNode,
      fixedSide,
      otherNodeId: otherId,
      route: drawnEdge.edge.route ?? 'elbow',
      sx: event.clientX,
      sy: event.clientY,
      moved: false,
      targetId: null,
      targetSide: null,
      preview: null,
    }
  }

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    draggedRef.current = false
    const target = event.target as Element
    if (target.closest('[data-over]')) return
    if (event.button !== 0 && event.button !== 1) return

    // Focus stage so keyboard shortcuts are scoped to the viewer.
    if (!inlineActive) rootRef.current?.focus({ preventScroll: true })

    if (event.pointerType === 'touch') {
      fingersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
    }

    // Middle click, Space+drag, Hand tool, or non-edit mode -> pan (or Comment area drag).
    const wantPan = event.button === 1 || !editMode || tool === 'hand' || spacePan
    if (wantPan) {
      gestureRef.current = {
        kind: 'pan',
        pointerId: event.pointerId,
        sx: event.clientX,
        sy: event.clientY,
        px: event.clientX,
        py: event.clientY,
        moved: false,
        marks: !!area && event.button === 0 && !spacePan,
      }
      return
    }

    if (!camera) return
    const pagePt = clientToPage(event.clientX, event.clientY)

    // Active shape creation tool -> click or drag to draw box.
    if (tool !== 'select') {
      rootRef.current?.setPointerCapture(event.pointerId)
      gestureRef.current = {
        kind: 'draw',
        pointerId: event.pointerId,
        shape: tool,
        sx: event.clientX,
        sy: event.clientY,
        startPage: pagePt,
        moved: false,
        box: { x: pagePt.x, y: pagePt.y, w: 0, h: 0 },
      }
      return
    }

    // Hit test node or lane header.
    const nodeEl = target.closest<SVGElement>('.kdg-node, .kdg-lane__head')
    if (nodeEl) {
      const group = nodeEl.classList.contains('kdg-lane__head')
        ? nodeEl.closest<SVGElement>('.kdg-lane')
        : nodeEl
      const nodeId = group?.dataset.node
      if (nodeId && placedById.has(nodeId)) {
        const isHeld = heldNodeIds.has(nodeId)
        let dragIds: string[]
        let collapseTo: string | undefined
        let toggleOff: string | undefined
        if (event.shiftKey) {
          if (selectedIds.has(nodeId)) {
            toggleOff = nodeId
            dragIds = [...selectedIds]
          } else {
            dragIds = [...selectedIds, nodeId]
            onSelectNodes(dragIds)
          }
        } else if (selectedIds.has(nodeId) && selectedIds.size > 1) {
          dragIds = [...selectedIds]
          collapseTo = nodeId
        } else {
          dragIds = [nodeId]
          onSelectNodes(dragIds)
        }

        if (isHeld) {
          if (dragIds.length === 1) return
          dragIds = dragIds.filter((id) => !heldNodeIds.has(id))
          if (dragIds.length === 0) return
        } else {
          dragIds = dragIds.filter((id) => !heldNodeIds.has(id))
        }

        const movingIds = expandMoveIds(page, dragIds)
        for (const heldId of heldNodeIds) movingIds.delete(heldId)

        const origins = new Map<string, PlacedNode>()
        const moveRects: SpaceBox[] = []
        const staticBoxes: SpaceBox[] = []
        for (const [id, node] of placedById) {
          if (movingIds.has(id)) {
            origins.set(id, node)
            if (node.shape !== 'lane') moveRects.push(toRect(node))
          } else if (node.shape !== 'lane') {
            staticBoxes.push(toRect(node))
          }
        }
        if (moveRects.length === 0) {
          for (const node of origins.values()) moveRects.push(toRect(node))
        }
        const startBounds = unionBoxes(moveRects) ?? { x: 0, y: 0, width: 0, height: 0 }

        const svg = svgRef.current
        const nodeEls: SVGElement[] = []
        const edgeDom = new Map<string, EdgeDomCache>()
        if (svg) {
          for (const id of movingIds) {
            const el = svg.querySelector<SVGElement>(
              `.kdg-node[data-node="${CSS.escape(id)}"], .kdg-lane[data-node="${CSS.escape(id)}"]`,
            )
            if (el) nodeEls.push(el)
          }
          for (const edge of drawing.edges) {
            const groupEl = svg.querySelector<SVGGElement>(
              `.kdg-edge[data-edge="${CSS.escape(edge.key)}"]`,
            )
            const labelEl = svg.querySelector<SVGGElement>(
              `.kdg-label[data-edge="${CSS.escape(edge.key)}"]`,
            )
            edgeDom.set(edge.key, {
              key: edge.key,
              lineEl: groupEl?.querySelector<SVGPathElement>('.kdg-edge__line') ?? null,
              hitEl: groupEl?.querySelector<SVGPathElement>('.kdg-edge__hit') ?? null,
              headEl: groupEl?.querySelector<SVGPathElement>('.kdg-edge__head') ?? null,
              labelEl,
              origLine: edge.line,
              origHeads: edge.heads,
            })
          }
        }

        gestureRef.current = {
          kind: 'move',
          pointerId: event.pointerId,
          sx: event.clientX,
          sy: event.clientY,
          moved: false,
          duplicate: event.altKey,
          dragIds,
          movingIds,
          origins,
          allPlaced: placedById,
          startBounds,
          staticBoxes,
          nodeEls,
          edgeDom,
          touchedEdges: new Set(),
          dx: 0,
          dy: 0,
          collapseTo,
          toggleOff,
        }
        return
      }
    }

    // Hit test edge or edge label.
    const edgeEl = target.closest<SVGElement>('.kdg-edge, .kdg-label')
    const edgeKey = edgeEl?.dataset.edge
    if (edgeKey) {
      onSelectEdge(edgeKey)
      return
    }

    // Empty ground in Edit + Select -> marquee drag (or click clears selection).
    gestureRef.current = {
      kind: 'marquee',
      pointerId: event.pointerId,
      sx: event.clientX,
      sy: event.clientY,
      startPage: pagePt,
      prior: event.shiftKey ? [...selectedIds] : [],
      moved: false,
    }
  }

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const finger = fingersRef.current.get(event.pointerId)
    if (finger && fingersRef.current.size === 2) {
      draggedRef.current = true
      cancelGesture()
      const other = [...fingersRef.current].find(([id]) => id !== event.pointerId)![1]
      const box = rootRef.current!.getBoundingClientRect()
      const was = Math.hypot(finger.x - other.x, finger.y - other.y)
      const now = Math.hypot(event.clientX - other.x, event.clientY - other.y)
      pan((event.clientX - finger.x) / 2, (event.clientY - finger.y) / 2)
      if (was > 0) {
        zoomBy(
          now / was,
          (event.clientX + other.x) / 2 - box.left,
          (event.clientY + other.y) / 2 - box.top,
        )
      }
      finger.x = event.clientX
      finger.y = event.clientY
      return
    }

    const g = gestureRef.current
    if (!g) {
      if (!editMode || !camera) return
      if (isShapeTool) {
        setGhostAt(clientToPage(event.clientX, event.clientY))
        return
      }
      if (tool !== 'select' || inlineActive) return

      const target = event.target as Element
      const edgeEl = target.closest<SVGElement>('.kdg-edge, .kdg-label')
      const nextEdge = edgeEl?.dataset.edge ?? null
      if (nextEdge !== hoveredEdgeKey) setHoveredEdgeKey(nextEdge)

      const directNode = target.closest<SVGElement>('.kdg-node')?.dataset.node ?? null
      if (directNode) {
        const node = placedById.get(directNode)
        if (node && isFlowShape(node.shape)) {
          if (hoveredNodeId !== directNode) setHoveredNodeId(directNode)
          return
        }
      }
      // Keep hovered node alive within a 34px screen-space grace band so reaching port dots never flickers.
      if (hoveredNodeId) {
        const cur = placedById.get(hoveredNodeId)
        if (cur) {
          const p = clientToPage(event.clientX, event.clientY)
          const margin = HOVER_GRACE_PX / camera.z
          if (
            p.x >= cur.x - margin &&
            p.x <= cur.x + cur.w + margin &&
            p.y >= cur.y - margin &&
            p.y <= cur.y + cur.h + margin
          ) {
            return
          }
        }
        setHoveredNodeId(null)
      }
      return
    }

    if (g.pointerId !== event.pointerId || !camera) return
    const dist = Math.hypot(event.clientX - g.sx, event.clientY - g.sy)

    if (g.kind === 'pan') {
      if (!g.moved) {
        if (dist < DRAG_SLOP) return
        g.moved = true
        draggedRef.current = true
        rootRef.current?.setPointerCapture(event.pointerId)
      }
      if (g.marks) {
        area?.onMove(areaAt(event.clientX, event.clientY, g.sx, g.sy))
        return
      }
      rootRef.current!.dataset.panning = ''
      pan(event.clientX - g.px, event.clientY - g.py)
      g.px = event.clientX
      g.py = event.clientY
      return
    }

    if (g.kind === 'move') {
      if (!g.moved) {
        if (dist < DRAG_SLOP) return
        g.moved = true
        draggedRef.current = true
        rootRef.current?.setPointerCapture(event.pointerId)
        if (rootRef.current) rootRef.current.dataset.dragging = ''
      }
      pendingDragRef.current = {
        clientX: event.clientX,
        clientY: event.clientY,
        shiftKey: event.shiftKey,
        noSnap: event.metaKey || event.ctrlKey,
      }
      if (dragRafRef.current) return
      const activeCamera = camera
      const activeDrawing = drawing
      dragRafRef.current = requestAnimationFrame(() => {
        dragRafRef.current = 0
        const cur = gestureRef.current
        const pt = pendingDragRef.current
        if (!cur || cur.kind !== 'move' || !pt) return
        let dx = (pt.clientX - cur.sx) / activeCamera.z
        let dy = (pt.clientY - cur.sy) / activeCamera.z
        let snapAxis: SnapAxis = 'both'
        if (pt.shiftKey) {
          snapAxis = dominantAxis(dx, dy)
          const locked = constrainAxis(dx, dy)
          dx = locked.x
          dy = locked.y
        }
        if (!pt.noSnap && cur.staticBoxes.length > 0) {
          const snap = snapBox(
            {
              ...cur.startBounds,
              x: cur.startBounds.x + dx,
              y: cur.startBounds.y + dy,
            },
            cur.staticBoxes,
            SNAP_SCREEN_PX / activeCamera.z,
            { axis: snapAxis },
          )
          dx += snap.dx
          dy += snap.dy
          renderGuides(guidesRef.current, snap.guides)
        } else {
          renderGuides(guidesRef.current, [])
        }
        cur.dx = dx
        cur.dy = dy

        // Native SVG transform mutation (zero React re-renders during drag).
        setSvgTransforms(cur.nodeEls, `translate(${dx} ${dy})`)

        // Fast O(1) edge updates ONLY for edges connected to or crossed by moved boxes.
        const movedBoxes: Box[] = []
        for (const orig of cur.origins.values()) {
          movedBoxes.push({ x: orig.x + dx, y: orig.y + dy, w: orig.w, h: orig.h })
        }
        const affected = affectedEdgesForDrag(activeDrawing, cur.movingIds, movedBoxes)
        const affectedKeys = new Set(affected.map((e) => e.key))
        for (const prevKey of cur.touchedEdges) {
          if (affectedKeys.has(prevKey)) continue
          const cache = cur.edgeDom.get(prevKey)
          if (!cache) continue
          cache.lineEl?.setAttribute('d', cache.origLine)
          cache.hitEl?.setAttribute('d', cache.origLine)
          if (cache.headEl) cache.headEl.setAttribute('d', cache.origHeads)
          if (cache.labelEl) cache.labelEl.removeAttribute('transform')
          cur.touchedEdges.delete(prevKey)
        }
        for (const edge of affected) {
          const fromOrig = cur.allPlaced.get(edge.edge.from)
          const toOrig = cur.allPlaced.get(edge.edge.to)
          if (!fromOrig || !toOrig) continue
          const fromNode: PlacedNode = cur.movingIds.has(fromOrig.id)
            ? { ...fromOrig, x: fromOrig.x + dx, y: fromOrig.y + dy }
            : fromOrig
          const toNode: PlacedNode = cur.movingIds.has(toOrig.id)
            ? { ...toOrig, x: toOrig.x + dx, y: toOrig.y + dy }
            : toOrig
          const fast = fastDrawEdge(edge.key, edge.edge, fromNode, toNode, edge.label)
          const cache = cur.edgeDom.get(edge.key)
          if (!cache) continue
          cache.lineEl?.setAttribute('d', fast.line)
          cache.hitEl?.setAttribute('d', fast.line)
          if (cache.headEl) cache.headEl.setAttribute('d', fast.heads)
          if (cache.labelEl && fast.label && edge.label) {
            cache.labelEl.setAttribute(
              'transform',
              `translate(${fast.label.x - edge.label.x} ${fast.label.y - edge.label.y})`,
            )
          }
          cur.touchedEdges.add(edge.key)
        }
      })
      return
    }

    if (g.kind === 'marquee') {
      if (!g.moved) {
        if (dist < DRAG_SLOP) return
        g.moved = true
        draggedRef.current = true
        rootRef.current?.setPointerCapture(event.pointerId)
        setGestureBusy(true)
      }
      const cur = clientToPage(event.clientX, event.clientY)
      const rect = marqueeRect(g.startPage, cur)
      setMarqueeBox(rect)
      const hits = selectInMarquee(
        drawing.nodes.map((d) => ({ id: d.node.id, ...toRect(d.node) })),
        g.startPage,
        cur,
      )
      const next = [...new Set([...g.prior, ...hits])]
      onSelectNodes(next)
      return
    }

    if (g.kind === 'resize') {
      if (!g.moved && dist >= DRAG_SLOP) g.moved = true
      const dx = (event.clientX - g.sx) / camera.z
      const dy = (event.clientY - g.sy) / camera.z
      const minW = g.node.shape === 'lane' ? 200 : 48
      const minH = g.node.shape === 'lane' ? 80 : g.node.shape === 'text' ? 24 : 36
      let x = g.node.x
      let y = g.node.y
      let w: number
      let h: number
      if (g.corner === 'se' || g.corner === 'ne') {
        w = Math.max(minW, Math.round((g.node.w + dx) / 4) * 4)
      } else {
        const nextW = Math.max(minW, Math.round((g.node.w - dx) / 4) * 4)
        x = g.node.x + (g.node.w - nextW)
        w = nextW
      }
      if (g.corner === 'se' || g.corner === 'sw') {
        h = Math.max(minH, Math.round((g.node.h + dy) / 4) * 4)
      } else {
        const nextH = Math.max(minH, Math.round((g.node.h - dy) / 4) * 4)
        y = g.node.y + (g.node.h - nextH)
        h = nextH
      }
      g.box = { x, y, w, h }
      setResizeBox(g.box)
      return
    }

    if (g.kind === 'port') {
      if (!g.moved) {
        if (dist < DRAG_SLOP) return
        g.moved = true
        draggedRef.current = true
        setGestureBusy(true)
      }
      const p = clientToPage(event.clientX, event.clientY)
      g.lastPage = p
      const hit = findFlowNodeAt(p, g.fromNode.id)
      const fromPt = port(g.fromNode, g.side, 0)
      if (hit) {
        const side = closestSide(hit, p)
        g.targetId = hit.id
        g.targetSide = side
        const pv = drawPreviewConnection(fromPt, g.side, port(hit, side, 0), side, 'elbow')
        g.preview = pv
        setTargetNodeId(hit.id)
        setLivePreview(pv)
      } else {
        g.targetId = null
        g.targetSide = null
        const pv = drawPreviewConnection(fromPt, g.side, p, OPPOSITE_SIDE[g.side], 'elbow')
        g.preview = pv
        setTargetNodeId(null)
        setLivePreview(pv)
      }
      return
    }

    if (g.kind === 'rewire') {
      if (!g.moved && dist >= DRAG_SLOP) g.moved = true
      const p = clientToPage(event.clientX, event.clientY)
      const hit = findFlowNodeAt(p, g.otherNodeId)
      const fixedPt = port(g.fixedNode, g.fixedSide, 0)
      const targetPt = hit ? port(hit, closestSide(hit, p), 0) : p
      const targetSide = hit ? closestSide(hit, p) : OPPOSITE_SIDE[g.fixedSide]
      g.targetId = hit?.id ?? null
      g.targetSide = hit ? targetSide : null
      const pv =
        g.end === 'to'
          ? drawPreviewConnection(fixedPt, g.fixedSide, targetPt, targetSide, g.route)
          : drawPreviewConnection(targetPt, targetSide, fixedPt, g.fixedSide, g.route)
      g.preview = pv
      setTargetNodeId(hit?.id ?? null)
      setLivePreview(pv)
      return
    }

    if (g.kind === 'draw') {
      if (!g.moved) {
        if (dist < DRAW_DRAG_SLOP) return
        g.moved = true
        draggedRef.current = true
        setGestureBusy(true)
      }
      const cur = clientToPage(event.clientX, event.clientY)
      const rect = marqueeRect(g.startPage, cur)
      g.box = { x: rect.x, y: rect.y, w: rect.width, h: rect.height }
      setDrawBox(g.box)
    }
  }

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    fingersRef.current.delete(event.pointerId)
    const g = gestureRef.current
    if (!g || g.pointerId !== event.pointerId) return
    gestureRef.current = null
    delete rootRef.current?.dataset.panning

    if (g.kind === 'pan') {
      if (g.marks && g.moved) area?.onEnd(areaAt(event.clientX, event.clientY, g.sx, g.sy))
      return
    }

    if (g.kind === 'move') {
      if (g.moved) {
        // Flush any final pending pointer delta before releasing.
        const pt = pendingDragRef.current
        if (pt && camera) {
          let dx = (pt.clientX - g.sx) / camera.z
          let dy = (pt.clientY - g.sy) / camera.z
          let snapAxis: SnapAxis = 'both'
          if (pt.shiftKey) {
            snapAxis = dominantAxis(dx, dy)
            const locked = constrainAxis(dx, dy)
            dx = locked.x
            dy = locked.y
          }
          if (!pt.noSnap && g.staticBoxes.length > 0) {
            const snap = snapBox(
              { ...g.startBounds, x: g.startBounds.x + dx, y: g.startBounds.y + dy },
              g.staticBoxes,
              SNAP_SCREEN_PX / camera.z,
              { axis: snapAxis },
            )
            dx += snap.dx
            dy += snap.dy
          }
          g.dx = dx
          g.dy = dy
        }
        restoreMoveDom(g)
        if (Math.round(g.dx) !== 0 || Math.round(g.dy) !== 0) {
          onMoveNodes(g.dragIds, g.dx, g.dy, g.duplicate)
        }
      } else {
        if (g.toggleOff) {
          onSelectNodes([...selectedIds].filter((id) => id !== g.toggleOff))
        } else if (g.collapseTo) {
          onSelectNodes([g.collapseTo])
        }
      }
      return
    }

    if (g.kind === 'marquee') {
      setMarqueeBox(null)
      setGestureBusy(false)
      if (!g.moved && !event.shiftKey) onClearSelection()
      return
    }

    if (g.kind === 'resize') {
      setResizeBox(null)
      setGestureBusy(false)
      if (g.moved) onResizeNode(g.node.id, g.box)
      return
    }

    if (g.kind === 'port') {
      setLivePreview(null)
      setTargetNodeId(null)
      setGestureBusy(false)
      if (!g.moved) {
        onClickPort(g.fromNode.id, g.side)
      } else if (g.targetId && g.targetSide) {
        onConnectNodes(g.fromNode.id, g.targetId, g.side, g.targetSide)
      } else if (g.preview) {
        onDropPortEmpty(
          g.fromNode.id,
          g.side,
          g.lastPage,
          { x: event.clientX, y: event.clientY },
          g.preview,
        )
      }
      return
    }

    if (g.kind === 'rewire') {
      setLivePreview(null)
      setTargetNodeId(null)
      setGestureBusy(false)
      if (g.moved && g.targetId && g.targetSide) {
        onRewireEdge(g.edgeKey, g.end, g.targetId, g.targetSide)
      }
      return
    }

    if (g.kind === 'draw') {
      setDrawBox(null)
      setGestureBusy(false)
      if (g.moved && g.box.w >= 24 && g.box.h >= 20) {
        onAddNodeAt(g.shape, { box: g.box })
      } else {
        onAddNodeAt(g.shape, { center: g.startPage })
      }
    }
  }

  const handleDoubleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target as Element
    if (target.closest('[data-over]') || !camera) return

    const nodeEl = target.closest<SVGElement>('.kdg-node, .kdg-lane__head')
    if (nodeEl) {
      const group = nodeEl.classList.contains('kdg-lane__head')
        ? nodeEl.closest<SVGElement>('.kdg-lane')
        : nodeEl
      const nodeId = group?.dataset.node
      if (!nodeId) return
      if (!editMode) {
        if (latest && mode === 'view') onEnterEdit({ kind: 'node', id: nodeId })
        return
      }
      if (heldNodeIds.has(nodeId)) {
        onHeldBlocked()
        return
      }
      onStartInlineNode(nodeId)
      return
    }

    const edgeEl = target.closest<SVGElement>('.kdg-edge, .kdg-label')
    const edgeKey = edgeEl?.dataset.edge
    if (edgeKey) {
      if (!editMode) {
        if (latest && mode === 'view') onEnterEdit({ kind: 'edge', key: edgeKey })
        return
      }
      onStartInlineEdge(edgeKey)
      return
    }

    // Double-click empty stage in Edit + Select -> create Step node & start typing!
    if (editMode && tool === 'select') {
      onAddNodeAt('step', { center: clientToPage(event.clientX, event.clientY) })
    }
  }

  const handleContextMenu = (event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target as Element
    if (target.closest('[data-over]') || !camera) return
    event.preventDefault()
    const pagePt = clientToPage(event.clientX, event.clientY)
    const screenPt = { x: event.clientX, y: event.clientY }

    const nodeEl = target.closest<SVGElement>('.kdg-node, .kdg-lane__head')
    if (nodeEl) {
      const group = nodeEl.classList.contains('kdg-lane__head')
        ? nodeEl.closest<SVGElement>('.kdg-lane')
        : nodeEl
      const nodeId = group?.dataset.node
      if (nodeId) {
        if (editMode && !selectedIds.has(nodeId)) onSelectNodes([nodeId])
        onContextMenu(screenPt, pagePt, { kind: 'node', id: nodeId })
        return
      }
    }

    const edgeEl = target.closest<SVGElement>('.kdg-edge, .kdg-label')
    const edgeKey = edgeEl?.dataset.edge
    if (edgeKey) {
      if (editMode) onSelectEdge(edgeKey)
      onContextMenu(screenPt, pagePt, { kind: 'edge', key: edgeKey })
      return
    }

    onContextMenu(screenPt, pagePt, { kind: 'ground' })
  }

  // Port dots show on hovered flow node, or on the single selected flow node.
  const singleSelectedNode =
    selectedIds.size === 1 ? (placedById.get([...selectedIds][0]!) ?? null) : null
  const portHost = useMemo(() => {
    if (!editMode || tool !== 'select' || busy || inlineActive || !camera || camera.z <= 0.3) {
      return null
    }
    const hov = hoveredNodeId ? placedById.get(hoveredNodeId) : null
    if (hov && isFlowShape(hov.shape) && !heldNodeIds.has(hov.id)) return hov
    if (
      singleSelectedNode &&
      isFlowShape(singleSelectedNode.shape) &&
      !heldNodeIds.has(singleSelectedNode.id)
    ) {
      return singleSelectedNode
    }
    return null
  }, [
    editMode,
    tool,
    busy,
    inlineActive,
    camera,
    hoveredNodeId,
    placedById,
    heldNodeIds,
    singleSelectedNode,
  ])

  const resizeHost =
    editMode &&
    tool === 'select' &&
    !busy &&
    !inlineActive &&
    singleSelectedNode &&
    !heldNodeIds.has(singleSelectedNode.id)
      ? singleSelectedNode
      : null

  const rewireEdge =
    editMode && tool === 'select' && !busy && !inlineActive && selectedEdge
      ? (drawing.edges.find((e) => e.key === selectedEdge) ?? null)
      : null

  const activePreview = livePreview ?? pinnedPreview
  const ghostBox =
    isShapeTool && ghostAt && !drawBox && camera
      ? {
          x: ghostAt.x - SHAPE_DEFAULTS[tool].w / 2,
          y: ghostAt.y - SHAPE_DEFAULTS[tool].h / 2,
          w: SHAPE_DEFAULTS[tool].w,
          h: SHAPE_DEFAULTS[tool].h,
        }
      : null

  return (
    <div
      ref={attach}
      className="kdg-stage"
      role="group"
      aria-label={label}
      tabIndex={0}
      data-edit={editMode ? '' : undefined}
      data-hand={editMode && (tool === 'hand' || spacePan) ? '' : undefined}
      data-draw={isShapeTool ? '' : undefined}
      data-area={area ? '' : undefined}
      style={camera ? dots(camera) : undefined}
      onFocus={(event) => {
        if (event.target === event.currentTarget && Date.now() - lastTabAtRef.current < 250) {
          event.currentTarget.dataset.kbdFocus = ''
        } else {
          delete event.currentTarget.dataset.kbdFocus
        }
      }}
      onBlur={(event) => {
        if (event.target === event.currentTarget) {
          delete event.currentTarget.dataset.kbdFocus
        }
      }}
      onPointerDownCapture={(event) => {
        lastTabAtRef.current = 0
        delete event.currentTarget.dataset.kbdFocus
      }}
      onKeyDown={onStageKeyDown}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={(event) => {
        fingersRef.current.delete(event.pointerId)
        cancelGesture()
      }}
      onPointerLeave={() => {
        setHoveredNodeId(null)
        setHoveredEdgeKey(null)
        setGhostAt(null)
      }}
      onDoubleClick={handleDoubleClick}
      onContextMenu={handleContextMenu}
      onClick={(event) => {
        if (editMode || draggedRef.current) return
        if (!(event.target as Element).closest('.kdg-node, .kdg-lane__head, [data-over]')) {
          onClearSelection()
        }
      }}
    >
      {camera && (
        <svg ref={svgRef} className="kdg-stage__svg">
          <g transform={`translate(${camera.x} ${camera.y}) scale(${camera.z})`}>
            <PageShapes
              drawing={drawing}
              stream={stream}
              selected={selectedIds}
              tabbable={tabbable}
              handlers={handlers}
              interactiveEdges={editMode || (mode === 'view' && latest)}
              selectedEdge={editMode ? selectedEdge : null}
              hoveredEdge={editMode && !busy ? hoveredEdgeKey : null}
              targetNode={targetNodeId}
              hiddenTextId={hiddenTextId}
              hiddenEdgeLabel={hiddenEdgeLabel}
              preview={activePreview}
              editMode={editMode}
            />
          </g>
        </svg>
      )}
      {camera && (
        <div
          ref={guidesRef}
          className="k-ce-guides"
          style={
            {
              transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.z})`,
              transformOrigin: '0 0',
              '--unscale': 1 / camera.z,
            } as CSSProperties
          }
        />
      )}
      {camera && marqueeBox && (
        <div
          className="k-dgm-marquee"
          style={toScreen(
            { x: marqueeBox.x, y: marqueeBox.y, w: marqueeBox.width, h: marqueeBox.height },
            camera,
          )}
        />
      )}
      {camera && resizeBox && (
        <div className="k-dgm-resize-box" style={toScreen(resizeBox, camera)} />
      )}
      {camera && (drawBox || ghostBox) && (
        <div
          className="k-dgm-ghost"
          data-shape={isShapeTool ? tool : undefined}
          style={toScreen((drawBox ?? ghostBox)!, camera)}
        />
      )}
      {camera &&
        portHost &&
        PORT_SIDES.map(({ side, icon, dx, dy }) => {
          const p = port(portHost, side, 0)
          const left = p.x * camera.z + camera.x + dx * PORT_OFFSET_PX
          const top = p.y * camera.z + camera.y + dy * PORT_OFFSET_PX
          return (
            <button
              key={side}
              type="button"
              data-over=""
              data-port={side}
              data-node={portHost.id}
              className="k-dgm-port"
              aria-label={t('diagram.edit.portHint')}
              title={t('diagram.edit.portHint')}
              style={{ left, top }}
              onPointerDown={(e) => startPortPull(e, portHost, side)}
            >
              <span aria-hidden className="k-dgm-port__dot">
                <Icon icon={icon} size={12} stroke={2.1} />
              </span>
            </button>
          )
        })}
      {camera &&
        resizeHost &&
        RESIZE_CORNERS.map(({ corner, cx, cy, cursor }) => {
          const x = resizeHost.x + cx * resizeHost.w
          const y = resizeHost.y + cy * resizeHost.h
          return (
            <div
              key={corner}
              data-over=""
              data-resize={corner}
              className="k-dgm-rz"
              style={{
                left: x * camera.z + camera.x,
                top: y * camera.z + camera.y,
                cursor,
              }}
              onPointerDown={(e) => startResize(e, resizeHost, corner)}
            />
          )
        })}
      {camera && rewireEdge && rewireEdge.points.length >= 2 && (
        <>
          {(
            [
              ['from', rewireEdge.points[0]!],
              ['to', rewireEdge.points.at(-1)!],
            ] as const
          ).map(([end, pt]) => (
            <div
              key={end}
              data-over=""
              data-rewire={end}
              className="k-dgm-eh"
              title={t('diagram.edit.edge.rewireHint')}
              style={{
                left: pt.x * camera.z + camera.x,
                top: pt.y * camera.z + camera.y,
              }}
              onPointerDown={(e) => startRewire(e, end)}
            />
          ))}
        </>
      )}
      {children}
    </div>
  )
}
