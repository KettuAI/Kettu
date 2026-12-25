// A diagram in the viewer: interactive editing, drawing, connecting, snapping, resizing,
// inline text editing, floating context bar, Properties & Mermaid right cards, empty-page
// starter templates, agent-held node locks, comment pins, and keyboard-first workflows.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { cubicBezier } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { nodeKey } from '@shared/artifact-change-walk'
import { gatherPins, type PlacedPin } from '@shared/artifact-comment-work'
import { NODES_PER_ANCHOR, type CommentAnchor, type CommentThread } from '@shared/artifact-comments'
import { boundsOf, nodeName, streamOf } from '@shared/diagram/drawing'
import {
  isPlaced,
  type Box,
  type Diagram,
  type DiagramColor,
  type DiagramNode,
  type Direction,
  type NodeShape,
  type PlacedNode,
  type Side,
} from '@shared/diagram/format'
import {
  addConnectedNode,
  addNodeAt,
  alignNodes,
  changeNodeShape,
  connectNodes,
  defaultChainSide,
  deleteSelection,
  duplicateNodes,
  isFlowShape,
  moveNodes,
  recolorNodes,
  replacePage,
  resizeNode,
  reverseEdge,
  rewireEdge,
  tidyPage,
  updateEdge,
  updateNodeText,
  type AlignMode,
  type EdgePatch,
} from '@shared/diagram/ops'
import type { Point } from '@shared/diagram/ports'
import type { MenuItem } from '@renderer/components/affect/app-shell'
import type { ToastId } from '@renderer/components/affect/toaster'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { dismissToast, toast, undoToast } from '@renderer/components/ui/toast'
import { viewerCard } from '@renderer/lib/motion'
import { setViewerState, type RightCard, type ViewerMode } from '@renderer/stores/artifact-viewer'
import type { EdgePreview } from '@renderer/viewers/diagram/page-drawing'
import type { AreaDrag } from '@renderer/viewers/diagram/page-stage'
import { useDiagramCamera, type Insets } from '@renderer/viewers/diagram/use-camera'
import { useFollowControl, useFollowScroll, type AgentFollow } from './agent-follow-model'
import { WriterBadge } from './row-marks'
import type { Camera } from './camera'
import { slideClear } from './card-room'
import type { PlaceAsk, SheetWalk } from './change-walk'
import { ClusterPin, CommentPin } from './comment-pin'
import { useCommentSurface } from './comment-surface-context'
import { commentPinState, matchingOpenThread, threadNumbers } from './comment-threads'
import { DiagramCard } from './diagram-card'
import { DiagramContextBar, DiagramPointMenu, type ScreenAnchor } from './diagram-ctx-bar'
import { DiagramDock } from './diagram-dock'
import { DiagramEmpty } from './diagram-empty'
import { DiagramInlineEditor, type InlineTarget } from './diagram-inline-editor'
import { buildDiagramContextMenu } from './diagram-menus'
import { DiagramMermaidCard } from './diagram-mermaid-card'
import { DiagramPropsCard, type DiagramHeldAgent } from './diagram-props-card'
import { DiagramStage, type StageContextHit } from './diagram-stage'
import { SHAPE_ICONS, type DiagramTool } from './diagram-tools'
import { drawingOf, nodesAnchor, pageIndexOf, type ReadDiagram } from './use-diagram'
import type { DiagramEditorState } from './use-diagram-editor'
import { useDiagramKeys } from './use-diagram-keys'
import type { Writer } from './use-present-agents'
import { ViewerZoom, type DockAsk } from './viewer-dock'
import { ViewerSlot } from './viewer-shell'
import { useBarSave, useShell } from './viewer-shell-context'
import type { BookComments } from './workbook-sheet'
import './document-sheet.css'
import './diagram-sheet.css'

const PIN = 22
const POP_WIDTH = 320
/** The dock lies over the page's foot. */
const DOCK_ROOM = 24
const FLASH_MS = 1_000
const cardEase = cubicBezier(...viewerCard.ease)

const DROP_SHAPES: readonly Exclude<NodeShape, 'lane' | 'text'>[] = [
  'step',
  'start-end',
  'decision',
  'data',
  'note',
]

function onScreen(box: Box, { x, y, z }: Camera) {
  return { left: box.x * z + x, top: box.y * z + y, width: box.w * z, height: box.h * z }
}

/** Whether two boxes share any of their ground. */
function touch(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

/** Where the view goes: a page, and a box on it brought into sight. */
interface Landing {
  page: string
  box: Box | null
  /** The words of a node that is gone, drawn where it stood. */
  gone: string | null
  flash: boolean
  seq: number
}

interface HeldNodeEntry extends DiagramHeldAgent {
  mark: ReactNode
  live: boolean
}

interface PointMenuState {
  at: { x: number; y: number }
  heading?: string
  items: MenuItem[]
  pinnedPreview?: EdgePreview | null
}

export function DiagramSheet({
  id,
  read,
  editor,
  pageId,
  latest,
  mode,
  right,
  onMode,
  onAddPage,
  onOpenSession,
  walk,
  comments,
  ask,
  onAsk,
  asked,
  onAsked,
  focusThread,
  writer = null,
  followThread = null,
  follow = null,
}: {
  id: string
  read: ReadDiagram
  editor: DiagramEditorState | null
  /** The page asked for, by its id; the first when there is none such. */
  pageId: string | null
  latest: boolean
  mode: ViewerMode
  right: RightCard | null
  onMode: (next: ViewerMode) => void
  onAddPage: (() => void) | null
  onOpenSession: (sessionId: string) => void
  walk: SheetWalk | null
  comments: BookComments
  ask: DockAsk | null
  /** Asks an agent about nodes, or the whole diagram for null. */
  onAsk: (anchor: CommentAnchor | null) => void
  /** A page or a node asked for by a link, a card or the pill, until it is shown. */
  asked: Pick<PlaceAsk, 'seq' | 'page' | 'node' | 'start' | 'flash'> | null
  onAsked: (seq: number) => void
  focusThread: { thread: string; seq: number } | null
  writer?: Writer | null
  followThread?: { page: string; ids: readonly string[]; key: string } | null
  follow?: AgentFollow | null
}) {
  const { t } = useTranslation('artifacts')
  const shell = useShell()
  const surface = useCommentSurface()
  const cards = shell.insets
  const editMode = mode === 'edit' && latest && editor !== null
  const diagram = editor?.diagram ?? read.diagram
  const liveRead = useMemo<ReadDiagram>(
    () => ({ version: editor?.version ?? read.version, diagram }),
    [editor?.version, read.version, diagram],
  )
  const at = pageIndexOf(diagram, pageId)
  const page = diagram.pages[at]!
  const drawing = drawingOf(page)

  // Publish live diagram save state to the top bar's version slot (zero dock/layout shift).
  useBarSave(editMode ? (editor?.saveState ?? null) : null, () => void editor?.saveNow())

  const boxes = useMemo(
    () =>
      new Map(
        [...drawing.lanes, ...drawing.nodes].map(({ node }): [string, Box] => [node.id, node]),
      ),
    [drawing],
  )
  const placedById = useMemo(
    () =>
      new Map(
        [...drawing.lanes, ...drawing.nodes].map(({ node }): [string, PlacedNode] => [
          node.id,
          node,
        ]),
      ),
    [drawing],
  )
  const laneStripById = useMemo(
    () => new Map(drawing.lanes.map(({ node, strip }): [string, Box] => [node.id, strip])),
    [drawing],
  )

  const [stage, setStage] = useState<HTMLElement | null>(null)
  const insets: Insets = { top: 0, bottom: DOCK_ROOM, left: cards.left, right: cards.right }
  const followControl = useFollowControl()
  const followScroll = useFollowScroll(follow)
  const cancelWalkHome = surface.cancelWalkHome
  const onUserMove = useCallback(() => {
    cancelWalkHome()
    followScroll.moved()
    if (followControl.following) followControl.stop()
  }, [cancelWalkHome, followScroll, followControl])
  const view = useDiagramCamera(stage, page.id, drawing.bounds, insets, onUserMove, shell.open)
  const { camera, size, show } = view
  const setPage = useCallback((next: string) => setViewerState(id, { page: next }), [id])
  const walkHomeRef = useRef({ pageId: page.id, camera })
  useEffect(() => {
    walkHomeRef.current = { pageId: page.id, camera }
  })
  const registerWalkHome = surface.registerWalkHome
  useEffect(() => {
    registerWalkHome({
      capture: () => ({ pageId: walkHomeRef.current.pageId }),
      restore: (snap) => {
        const saved = snap as { pageId: string } | null
        if (!saved) return
        setPage(saved.pageId)
        view.fit()
      },
    })
    return () => registerWalkHome(null)
  }, [registerWalkHome, setPage, view])

  const commenting = mode === 'comment' && latest
  const [tool, setTool] = useState<DiagramTool>('select')
  const [spacePan, setSpacePan] = useState(false)
  const [gestureBusy, setGestureBusy] = useState(false)
  const [selection, setSelection] = useState<{ page: string; ids: string[] }>({
    page: page.id,
    ids: [],
  })
  const [selectedEdgeState, setSelectedEdgeState] = useState<{ page: string; key: string } | null>(
    null,
  )
  const [inline, setInline] = useState<{
    page: string
    target: InlineTarget
  } | null>(null)
  const inlineOriginRef = useRef<
    | { kind: 'node'; pageId: string; nodeId: string; orig: DiagramNode }
    | { kind: 'edge'; pageId: string; edgeKey: string }
    | null
  >(null)
  const [pointMenu, setPointMenu] = useState<PointMenuState | null>(null)
  const [draft, setDraft] = useState<{ page: string; ids: string[] } | null>(null)
  const [openThread, setOpenThread] = useState<string | null>(null)
  const [area, setArea] = useState<AreaDrag | null>(null)
  const [landing, setLanding] = useState<Landing | null>(null)
  const [landed, setLanded] = useState(0)
  const [lastChainSide, setLastChainSide] = useState<Side | null>(null)
  const deleteToastsRef = useRef(new Map<number, ToastId>())

  const spot = landing?.flash && landing.box && landing.seq !== landed ? landing : null

  const selectedIdsList = useMemo(
    () => (selection.page === page.id ? selection.ids.filter((nodeId) => boxes.has(nodeId)) : []),
    [selection, page.id, boxes],
  )
  const selectedEdgeKey = useMemo(
    () =>
      selectedEdgeState?.page === page.id &&
      drawing.edges.some((e) => e.key === selectedEdgeState.key)
        ? selectedEdgeState.key
        : null,
    [selectedEdgeState, page.id, drawing.edges],
  )
  const selectedNodes = useMemo(
    () =>
      selectedIdsList
        .map((nodeId) => page.nodes.find((n) => n.id === nodeId))
        .filter((n): n is DiagramNode => n !== undefined),
    [selectedIdsList, page.nodes],
  )
  const selectedDrawnEdge = useMemo(
    () => (selectedEdgeKey ? (drawing.edges.find((e) => e.key === selectedEdgeKey) ?? null) : null),
    [selectedEdgeKey, drawing.edges],
  )
  const chosenHere = selectedIdsList.length === 1 ? selectedIdsList[0]! : null
  const draftHere = draft?.page === page.id ? draft : null

  const activeInline = useMemo<InlineTarget | null>(() => {
    if (!editMode || !inline || inline.page !== page.id) return null
    const target = inline.target
    if (target.kind === 'node') {
      const placed = placedById.get(target.node.id)
      if (!placed) return null
      return {
        kind: 'node',
        node: placed,
        isNew: target.isNew,
        strip: laneStripById.get(placed.id),
      }
    }
    const edge = drawing.edges.find((e) => e.key === target.edge.key)
    return edge ? { kind: 'edge', edge } : null
  }, [editMode, inline, page.id, placedById, laneStripById, drawing.edges])

  const setNodesSelected = useCallback(
    (ids: string[]) => {
      setSelectedEdgeState(null)
      setSelection({ page: page.id, ids })
    },
    [page.id],
  )
  const setEdgeSelected = useCallback(
    (key: string | null) => {
      setSelection({ page: page.id, ids: [] })
      setSelectedEdgeState(key ? { page: page.id, key } : null)
    },
    [page.id],
  )

  const letGo = useCallback(() => {
    setSelection({ page: page.id, ids: [] })
    setSelectedEdgeState(null)
    setDraft(null)
    setOpenThread(null)
    setInline(null)
    setPointMenu(null)
    setLanded(landing?.seq ?? 0)
  }, [landing, page.id])

  const [modeWas, setModeWas] = useState(mode)
  if (modeWas !== mode) {
    setModeWas(mode)
    setDraft(null)
    setArea(null)
    setPointMenu(null)
    if (mode !== 'edit') {
      setTool('select')
      setInline(null)
    }
    if (mode === 'comment') {
      setSelection({ page: page.id, ids: [] })
      setSelectedEdgeState(null)
    }
  }

  useEffect(() => {
    if (!editor) return
    return editor.onStepUndone((stepId) => {
      const toastId = deleteToastsRef.current.get(stepId)
      if (toastId !== undefined) {
        deleteToastsRef.current.delete(stepId)
        dismissToast(toastId)
      }
    })
  }, [editor])

  const heldByNodeKey = useMemo(() => {
    const map = new Map<string, HeldNodeEntry>()
    if (!writer || !latest) return map
    const mark = (
      <AgentMark agent={writer.agentId} size={13} hostId={writer.hostId} mono dot={null} />
    )
    const base = {
      sessionId: writer.sessionId,
      name: writer.name,
      agentId: writer.agentId,
      hostId: writer.hostId,
      mark,
    }
    for (const piece of writer.pieces ?? []) {
      if (piece.kind === 'node') {
        map.set(nodeKey(piece.page, piece.id), { ...base, live: false })
      }
    }
    if (writer.writing?.place?.kind === 'node') {
      map.set(nodeKey(writer.writing.place.page, writer.writing.place.id), {
        ...base,
        live: writer.writing.live,
      })
    }
    return map
  }, [writer, latest])

  const heldOnPage = useMemo(() => {
    const out = new Map<string, HeldNodeEntry>()
    const prefix = `${page.id}/`
    for (const [key, entry] of heldByNodeKey) {
      if (key.startsWith(prefix)) out.set(key.slice(prefix.length), entry)
    }
    return out
  }, [heldByNodeKey, page.id])

  const heldNodeIdsOnPage = useMemo(() => new Set(heldOnPage.keys()), [heldOnPage])

  const writingMarks = useMemo(() => {
    const out = new Map<string, ReactNode>()
    for (const [key, entry] of heldByNodeKey) {
      out.set(key, <WriterBadge agentId={entry.agentId} hostId={entry.hostId} name={entry.name} />)
    }
    return out.size > 0 ? out : null
  }, [heldByNodeKey])

  const warnHeld = useCallback(() => {
    toast(t('diagram.edit.heldMove'), undefined, { tone: 'warning' })
  }, [t])

  const defaultShapeText = useCallback(
    (shape: NodeShape): string => t(`diagram.edit.defaults.${shape}`),
    [t],
  )

  const openInlineNode = useCallback(
    (nodeId: string, isNew = false, diagramOverride?: Diagram) => {
      if (heldNodeIdsOnPage.has(nodeId)) {
        warnHeld()
        return
      }
      const sourceDiagram = diagramOverride ?? editor?.getLatest() ?? diagram
      const sourcePage = sourceDiagram.pages[pageIndexOf(sourceDiagram, page.id)]
      const node = sourcePage?.nodes.find((n): n is PlacedNode => n.id === nodeId && isPlaced(n))
      if (!node) return
      inlineOriginRef.current = { kind: 'node', pageId: page.id, nodeId, orig: { ...node } }
      setPointMenu(null)
      setSelection({ page: page.id, ids: [nodeId] })
      setSelectedEdgeState(null)
      setInline({
        page: page.id,
        target: {
          kind: 'node',
          node,
          isNew,
          strip: laneStripById.get(nodeId),
        },
      })
    },
    [diagram, editor, heldNodeIdsOnPage, laneStripById, page.id, warnHeld],
  )

  const openInlineEdge = useCallback(
    (edgeKey: string) => {
      const drawn = drawing.edges.find((e) => e.key === edgeKey)
      if (!drawn) return
      inlineOriginRef.current = { kind: 'edge', pageId: page.id, edgeKey }
      setPointMenu(null)
      setSelection({ page: page.id, ids: [] })
      setSelectedEdgeState({ page: page.id, key: edgeKey })
      setInline({ page: page.id, target: { kind: 'edge', edge: drawn } })
    },
    [drawing.edges, page.id],
  )

  // ---------- Diagram edit actions ----------

  const commitPage = useCallback(
    (nextPage: typeof page, kind: 'edit' | 'delete' = 'edit', before?: Diagram): number | null => {
      if (!editor) return null
      const base = before ?? diagram
      return editor.commit(replacePage(base, nextPage), { pageId: page.id, kind, before: base })
    },
    [diagram, editor, page.id],
  )

  const handleAddNodeAt = useCallback(
    (shape: NodeShape, placement: { center: Point } | { box: Box }) => {
      if (!editMode || !editor) return
      const current = editor.getLatest()
      const curPage = current.pages[pageIndexOf(current, page.id)] ?? page
      const res = addNodeAt(
        curPage,
        shape,
        defaultShapeText(shape),
        placement,
        editor.reservedNodeIds(curPage.id),
      )
      const nextDiagram = replacePage(current, res.page)
      editor.commit(nextDiagram, { pageId: curPage.id, before: current })
      setTool('select')
      setNodesSelected([res.node.id])
      show(res.node)
      openInlineNode(res.node.id, true, editor.getLatest())
    },
    [defaultShapeText, editMode, editor, openInlineNode, page, setNodesSelected, show],
  )

  const handleMoveNodes = useCallback(
    (ids: string[], dx: number, dy: number, duplicate: boolean) => {
      if (!editMode || !editor) return
      const editableIds = ids.filter((nodeId) => !heldNodeIdsOnPage.has(nodeId))
      if (editableIds.length === 0) return
      if (duplicate) {
        let createdIds: string[] = []
        editor.mutatePage(page.id, (curPage) => {
          const dup = duplicateNodes(curPage, editableIds, editor.reservedNodeIds(curPage.id))
          createdIds = dup.createdIds
          return moveNodes(dup.page, dup.createdIds, dx - 24, dy - 24)
        })
        if (createdIds.length > 0) setNodesSelected(createdIds)
        return
      }
      editor.mutatePage(page.id, (curPage) => moveNodes(curPage, editableIds, dx, dy))
    },
    [editMode, editor, heldNodeIdsOnPage, page.id, setNodesSelected],
  )

  const handleResizeNode = useCallback(
    (nodeId: string, box: Box) => {
      if (!editMode || !editor || heldNodeIdsOnPage.has(nodeId)) return
      editor.mutatePage(page.id, (curPage) => resizeNode(curPage, nodeId, box))
    },
    [editMode, editor, heldNodeIdsOnPage, page.id],
  )

  const handleClickPort = useCallback(
    (fromId: string, side: Side, shape: NodeShape = 'step', dropPoint?: Point) => {
      if (!editMode || !editor) return
      const current = editor.getLatest()
      const curPage = current.pages[pageIndexOf(current, page.id)] ?? page
      const res = addConnectedNode(
        curPage,
        fromId,
        side,
        shape,
        defaultShapeText(shape),
        dropPoint,
        editor.reservedNodeIds(curPage.id),
      )
      if (!res) return
      setLastChainSide(side)
      const nextDiagram = replacePage(current, res.page)
      editor.commit(nextDiagram, { pageId: curPage.id, before: current })
      setNodesSelected([res.node.id])
      show(res.node)
      openInlineNode(res.node.id, true, editor.getLatest())
    },
    [defaultShapeText, editMode, editor, openInlineNode, page, setNodesSelected, show],
  )

  const handleConnectNodes = useCallback(
    (fromId: string, toId: string, fromSide: Side, toSide: Side) => {
      if (!editMode || !editor) return
      const current = editor.getLatest()
      const curPage = current.pages[pageIndexOf(current, page.id)] ?? page
      const res = connectNodes(curPage, fromId, toId, fromSide, toSide)
      if (!res) {
        toast(t('diagram.edit.edge.alreadyConnected'), undefined, { tone: 'info' })
        return
      }
      editor.commit(replacePage(current, res.page), { pageId: curPage.id, before: current })
      setEdgeSelected(res.edgeKey)
    },
    [editMode, editor, page, setEdgeSelected, t],
  )

  const handleDropPortEmpty = useCallback(
    (
      fromId: string,
      side: Side,
      pagePoint: Point,
      screenPoint: { x: number; y: number },
      preview: EdgePreview,
    ) => {
      setPointMenu({
        at: screenPoint,
        heading: t('diagram.edit.addHere'),
        pinnedPreview: preview,
        items: DROP_SHAPES.map((shape) => ({
          label: t(`diagram.edit.shapes.${shape}`),
          icon: SHAPE_ICONS[shape],
          onSelect: () => handleClickPort(fromId, side, shape, pagePoint),
        })),
      })
    },
    [handleClickPort, t],
  )

  const handleRewireEdge = useCallback(
    (edgeKey: string, end: 'from' | 'to', nodeId: string, side: Side) => {
      if (!editMode || !editor) return
      const current = editor.getLatest()
      const curPage = current.pages[pageIndexOf(current, page.id)] ?? page
      const res = rewireEdge(curPage, edgeKey, end, nodeId, side)
      if (!res) {
        toast(t('diagram.edit.edge.alreadyConnected'), undefined, { tone: 'info' })
        return
      }
      editor.commit(replacePage(current, res.page), { pageId: curPage.id, before: current })
      setEdgeSelected(res.edgeKey)
    },
    [editMode, editor, page, setEdgeSelected, t],
  )

  const handleChangeShape = useCallback(
    (shape: Exclude<NodeShape, 'lane'>) => {
      if (!editMode || selectedIdsList.length !== 1) return
      const targetId = selectedIdsList[0]!
      if (heldNodeIdsOnPage.has(targetId)) {
        warnHeld()
        return
      }
      commitPage(changeNodeShape(page, targetId, shape))
    },
    [commitPage, editMode, heldNodeIdsOnPage, page, selectedIdsList, warnHeld],
  )

  const handleRecolor = useCallback(
    (color: DiagramColor | undefined) => {
      if (!editMode) return
      const editableIds = selectedIdsList.filter((nodeId) => !heldNodeIdsOnPage.has(nodeId))
      if (editableIds.length === 0) {
        if (selectedIdsList.length > 0) warnHeld()
        return
      }
      commitPage(recolorNodes(page, editableIds, color))
    },
    [commitPage, editMode, heldNodeIdsOnPage, page, selectedIdsList, warnHeld],
  )

  const handleAlign = useCallback(
    (alignMode: AlignMode) => {
      if (!editMode) return
      const editableIds = selectedIdsList.filter((nodeId) => !heldNodeIdsOnPage.has(nodeId))
      if (editableIds.length < 2) return
      commitPage(alignNodes(page, editableIds, alignMode))
    },
    [commitPage, editMode, heldNodeIdsOnPage, page, selectedIdsList],
  )

  const handleDuplicate = useCallback(() => {
    if (!editMode || selectedIdsList.length === 0) return
    const res = duplicateNodes(page, selectedIdsList, editor?.reservedNodeIds(page.id))
    if (res.createdIds.length === 0) return
    commitPage(res.page)
    setNodesSelected(res.createdIds)
  }, [commitPage, editMode, editor, page, selectedIdsList, setNodesSelected])

  const handleSelectConnected = useCallback(() => {
    if (selectedIdsList.length !== 1) return
    const targetId = selectedIdsList[0]!
    const st = streamOf(
      page,
      targetId,
      drawing.edges.map((e) => e.key),
    )
    setNodesSelected([...st.nodes])
  }, [drawing.edges, page, selectedIdsList, setNodesSelected])

  const handleUpdateEdge = useCallback(
    (patch: EdgePatch) => {
      if (!editMode || !selectedEdgeKey) return
      commitPage(updateEdge(page, selectedEdgeKey, patch))
    },
    [commitPage, editMode, page, selectedEdgeKey],
  )

  const handleReverseEdge = useCallback(() => {
    if (!editMode || !selectedEdgeKey) return
    const res = reverseEdge(page, selectedEdgeKey)
    commitPage(res.page)
    setEdgeSelected(res.edgeKey)
  }, [commitPage, editMode, page, selectedEdgeKey, setEdgeSelected])

  const handleUpdateNodeText = useCallback(
    (nodeId: string, text: string) => {
      if (!editMode || heldNodeIdsOnPage.has(nodeId)) return
      const res = updateNodeText(page, nodeId, text)
      commitPage(res.page)
      if (res.removed) setNodesSelected([])
    },
    [commitPage, editMode, heldNodeIdsOnPage, page, setNodesSelected],
  )

  const handleUpdateNodeBox = useCallback(
    (nodeId: string, patch: { x?: number; y?: number; w?: number; h?: number }) => {
      if (!editMode || heldNodeIdsOnPage.has(nodeId)) return
      const placed = placedById.get(nodeId)
      if (!placed) return
      const dx = (patch.x ?? placed.x) - placed.x
      const dy = (patch.y ?? placed.y) - placed.y
      let nextPage = page
      if (dx !== 0 || dy !== 0) nextPage = moveNodes(nextPage, [nodeId], dx, dy, false)
      if (patch.w !== undefined || patch.h !== undefined) {
        nextPage = resizeNode(nextPage, nodeId, {
          x: patch.x ?? placed.x,
          y: patch.y ?? placed.y,
          w: patch.w ?? placed.w,
          h: patch.h ?? placed.h,
        })
      }
      commitPage(nextPage)
    },
    [commitPage, editMode, heldNodeIdsOnPage, page, placedById],
  )

  const handleDelete = useCallback(() => {
    if (!editMode || !editor) return
    if (selectedEdgeKey) {
      const res = deleteSelection(page, [], [selectedEdgeKey])
      if (res.removedEdges === 0) return
      const stepId = commitPage(res.page, 'delete')
      setEdgeSelected(null)
      if (stepId !== null) {
        const toastId = undoToast(
          { title: t('diagram.edit.deletedEdge') },
          {
            label: t('board.undo'),
            onClick: () => {
              deleteToastsRef.current.delete(stepId)
              if (editor.undoStep(stepId)) setEdgeSelected(selectedEdgeKey)
            },
          },
        )
        deleteToastsRef.current.set(stepId, toastId)
      }
      return
    }

    if (selectedIdsList.length === 0) return
    const blocked = selectedIdsList.filter((nodeId) => heldNodeIdsOnPage.has(nodeId))
    const deletable = selectedIdsList.filter((nodeId) => !heldNodeIdsOnPage.has(nodeId))
    if (blocked.length > 0) {
      toast(t('diagram.edit.heldDelete'), undefined, { tone: 'warning' })
    }
    if (deletable.length === 0) return

    const firstNode = page.nodes.find((n) => n.id === deletable[0])
    const res = deleteSelection(page, deletable, [])
    if (res.removedNodes === 0) return
    const stepId = commitPage(res.page, 'delete')
    setNodesSelected(blocked)
    if (stepId !== null) {
      const toastId = undoToast(
        {
          title:
            deletable.length === 1 && firstNode
              ? t('diagram.edit.deletedOne', { name: nodeName(firstNode, 28) })
              : t('diagram.edit.deletedMany', { count: deletable.length }),
        },
        {
          label: t('board.undo'),
          onClick: () => {
            deleteToastsRef.current.delete(stepId)
            const remapped = editor.undoStep(stepId)
            if (remapped) {
              setNodesSelected(deletable.map((nodeId) => remapped.get(nodeId) ?? nodeId))
            }
          },
        },
      )
      deleteToastsRef.current.set(stepId, toastId)
    }
  }, [
    commitPage,
    editMode,
    editor,
    heldNodeIdsOnPage,
    page,
    selectedEdgeKey,
    selectedIdsList,
    setEdgeSelected,
    setNodesSelected,
    t,
  ])

  const handleTidy = useCallback(
    (direction?: Direction) => {
      if (!editMode || page.nodes.length === 0) return
      if (heldNodeIdsOnPage.size > 0) {
        warnHeld()
        return
      }
      commitPage(tidyPage(page, direction))
      requestAnimationFrame(() => view.fit())
    },
    [commitPage, editMode, heldNodeIdsOnPage.size, page, view, warnHeld],
  )

  const handleUndo = useCallback(() => {
    if (!editMode || !editor) return
    const undone = editor.undo()
    if (undone && undone.pageId !== page.id) setPage(undone.pageId)
  }, [editMode, editor, page.id, setPage])

  const handleRedo = useCallback(() => {
    if (!editMode || !editor) return
    const redone = editor.redo()
    if (redone && redone.pageId !== page.id) setPage(redone.pageId)
  }, [editMode, editor, page.id, setPage])

  const toggleMermaid = useCallback(() => {
    setViewerState(id, (s) => ({ right: s.right === 'mermaid' ? null : 'mermaid' }))
  }, [id])

  const openProps = useCallback(() => {
    setViewerState(id, { right: 'props' })
  }, [id])

  const handleInlineLiveHeight = useCallback(
    (nodeId: string, w: number, h: number, y?: number) => {
      if (!editor) return
      editor.patchTransient((current) => {
        const index = pageIndexOf(current, page.id)
        const curPage = current.pages[index]
        if (!curPage) return current
        const nextNodes = curPage.nodes.map((n) =>
          n.id === nodeId ? { ...n, w, h, ...(y !== undefined && { y }) } : n,
        )
        return replacePage(current, { ...curPage, nodes: nextNodes })
      })
    },
    [editor, page.id],
  )

  const handleInlineCommit = useCallback(
    (value: string, action: 'stay' | 'chain' | 'escape') => {
      if (!inline || !editor) {
        inlineOriginRef.current = null
        setInline(null)
        return
      }
      const origin = inlineOriginRef.current
      inlineOriginRef.current = null
      setInline(null)

      if (inline.target.kind === 'edge') {
        const edgeKey = inline.target.edge.key
        if (action === 'escape') return
        editor.mutatePage(page.id, (curPage) => updateEdge(curPage, edgeKey, { text: value }))
        return
      }

      const nodeId = inline.target.node.id
      const isNew = inline.target.isNew
      const targetPageId = origin?.kind === 'node' ? origin.pageId : inline.page

      // Restore ONLY this node's transient live-typing geometry on top of the latest diagram so any
      // concurrent agent edits on other nodes stay intact and the undo step covers only this node.
      if (origin?.kind === 'node') {
        editor.patchTransient((current) => {
          const idx = pageIndexOf(current, targetPageId)
          const curPage = current.pages[idx]
          if (!curPage) return current
          const nextNodes = curPage.nodes.map((n) =>
            n.id === nodeId
              ? {
                  ...n,
                  text: origin.orig.text,
                  ...(origin.orig.x !== undefined && { x: origin.orig.x }),
                  ...(origin.orig.y !== undefined && { y: origin.orig.y }),
                  ...(origin.orig.w !== undefined && { w: origin.orig.w }),
                  ...(origin.orig.h !== undefined && { h: origin.orig.h }),
                }
              : n,
          )
          return replacePage(current, { ...curPage, nodes: nextNodes })
        })
      }

      if (action === 'escape') return

      const stepBefore = editor.getLatest()
      const stepBeforePage = stepBefore.pages[pageIndexOf(stepBefore, targetPageId)]
      if (!stepBeforePage) return
      const fallback = isNew ? defaultShapeText(inline.target.node.shape) : undefined
      const updated = updateNodeText(stepBeforePage, nodeId, value, fallback)
      const afterTextDiagram = replacePage(stepBefore, updated.page)
      editor.commit(afterTextDiagram, { pageId: targetPageId, before: stepBefore })

      if (updated.removed) {
        setNodesSelected([])
        return
      }

      if (action === 'chain' && isFlowShape(inline.target.node.shape)) {
        const afterCommit = editor.getLatest()
        const afterPage = afterCommit.pages[pageIndexOf(afterCommit, targetPageId)] ?? updated.page
        const side = defaultChainSide(afterPage, lastChainSide)
        const chained = addConnectedNode(
          afterPage,
          nodeId,
          side,
          'step',
          defaultShapeText('step'),
          undefined,
          editor.reservedNodeIds(targetPageId),
        )
        if (chained) {
          setLastChainSide(side)
          const afterChainDiagram = replacePage(afterCommit, chained.page)
          editor.commit(afterChainDiagram, { pageId: targetPageId, before: afterCommit })
          setNodesSelected([chained.node.id])
          show(chained.node)
          openInlineNode(chained.node.id, true, editor.getLatest())
        }
      }
    },
    [
      defaultShapeText,
      editor,
      inline,
      lastChainSide,
      openInlineNode,
      page.id,
      setNodesSelected,
      show,
    ],
  )

  // ---------- Navigation, walk landings, comment pins ----------

  const goTo = (to: string, box: Box | null, gone: string | null, flash: boolean) =>
    setLanding((was) => ({ page: to, box, gone, flash, seq: (was?.seq ?? 0) + 1 }))
  const turned = useRef(0)
  const revealed = useRef(0)
  const ready = camera !== null
  useEffect(() => {
    if (!landing) return
    if (turned.current !== landing.seq) {
      turned.current = landing.seq
      setPage(landing.page)
    }
    if (landing.page !== page.id || !ready || revealed.current === landing.seq) return
    revealed.current = landing.seq
    if (landing.box) show(landing.box)
  }, [landing, page.id, ready, show, setPage])

  useEffect(() => {
    if (!spot || spot.gone !== null) return
    const timer = setTimeout(() => setLanded(spot.seq), FLASH_MS)
    return () => clearTimeout(timer)
  }, [spot])

  const boxOf = useCallback(
    (onPage: string, node: string): Box | null => {
      const found = diagram.pages.find((each) => each.id === onPage)
      const placed = found?.nodes.find((each) => each.id === node)
      return placed && isPlaced(placed) ? placed : null
    },
    [diagram],
  )

  const [askedSeen, setAskedSeen] = useState(0)
  if (asked && askedSeen !== asked.seq) {
    setAskedSeen(asked.seq)
    const to = asked.start ? diagram.pages[0]!.id : asked.page
    if (to !== undefined && diagram.pages.some((each) => each.id === to)) {
      const box = asked.node === undefined ? null : boxOf(to, asked.node)
      const was =
        !box && asked.node !== undefined && walk?.changes.kind === 'nodes'
          ? walk.changes.nodes.find((n) => n.page === to && n.id === asked.node)
          : undefined
      setDraft(null)
      setOpenThread(null)
      goTo(to, box ?? was?.box ?? null, was?.box ? was.name : null, asked.flash || !!was)
    }
  }
  useEffect(() => {
    if (askedSeen !== 0) onAsked(askedSeen)
  }, [askedSeen, onAsked])

  // Pins: the threads matching the active tab (open or resolved) on the page shown.
  const openThreads = useMemo(() => {
    const all = comments.threads ?? []
    const numbers = threadNumbers(all)
    return all
      .filter((thread) => thread.resolvedAt === null && thread.anchor.nodes)
      .map((thread) => ({
        thread,
        n: numbers.get(thread.id) ?? 0,
        page: thread.anchor.nodes!.page,
        ids: thread.anchor.nodes!.ids,
      }))
  }, [comments.threads])
  const threads = useMemo(() => {
    const all = comments.threads ?? []
    const numbers = threadNumbers(all)
    return all
      .filter(
        (thread) =>
          (surface.showResolved ? thread.resolvedAt !== null : thread.resolvedAt === null) &&
          thread.anchor.nodes,
      )
      .map((thread) => ({
        thread,
        n: numbers.get(thread.id) ?? 0,
        page: thread.anchor.nodes!.page,
        ids: thread.anchor.nodes!.ids,
      }))
  }, [comments.threads, surface.showResolved])
  const boundsOfIds = useCallback(
    (ids: readonly string[]): Box | null => {
      const found = ids.flatMap((each) => boxes.get(each) ?? [])
      return found.length > 0 ? boundsOf(found) : null
    },
    [boxes],
  )
  const pins =
    comments.shown && latest
      ? threads.flatMap((each) => {
          const box = each.page === page.id ? boundsOfIds(each.ids) : null
          return box ? [{ ...each, box }] : []
        })
      : []
  const openPin = pins.find(({ thread }) => thread.id === openThread) ?? null
  const [keptOpenBox, setKeptOpenBox] = useState<{ id: string; box: Box } | null>(null)
  if (
    openPin &&
    (!keptOpenBox ||
      keptOpenBox.id !== openPin.thread.id ||
      keptOpenBox.box.x !== openPin.box.x ||
      keptOpenBox.box.y !== openPin.box.y ||
      keptOpenBox.box.w !== openPin.box.w ||
      keptOpenBox.box.h !== openPin.box.h)
  ) {
    setKeptOpenBox({ id: openPin.thread.id, box: openPin.box })
  }
  // Keep an open thread popover anchored while toggling Before/After even if its node moved/vanished.
  const open =
    openPin ??
    (openThread
      ? (() => {
          const entry = threads.find(({ thread }) => thread.id === openThread)
          if (!entry) return null
          const fallbackBox =
            keptOpenBox?.id === entry.thread.id
              ? keptOpenBox.box
              : {
                  x: drawing.bounds.x + drawing.bounds.w / 2 - 40,
                  y: drawing.bounds.y + drawing.bounds.h / 2 - 20,
                  w: 80,
                  h: 40,
                }
          return { ...entry, box: fallbackBox }
        })()
      : null)

  const [focusSeen, setFocusSeen] = useState(focusThread?.seq ?? 0)
  if (focusThread && focusSeen !== focusThread.seq) {
    setFocusSeen(focusThread.seq)
    const found = threads.find(({ thread }) => thread.id === focusThread.thread)
    const all = found?.ids.flatMap((each) => boxOf(found.page, each) ?? []) ?? []
    if (found) {
      setDraft(null)
      setOpenThread(found.thread.id)
      if (all.length > 0) goTo(found.page, boundsOf(all), null, false)
    }
  }

  const pin = useCallback(
    (ids: readonly string[]) => {
      if (ids.length === 0) return
      const kept = ids.slice(0, NODES_PER_ANCHOR)
      const existing = matchingOpenThread(
        comments.threads ?? [],
        nodesAnchor(liveRead, at, kept),
        openThread,
      )
      setLanded(landing?.seq ?? 0)
      setOpenThread(existing?.id ?? null)
      setDraft(existing ? null : { page: page.id, ids: kept })
    },
    [at, comments.threads, landing?.seq, liveRead, openThread, page.id],
  )

  const pinArea = (drag: AreaDrag) => {
    setArea(null)
    if (!camera) return
    const marked: Box = {
      x: (drag.x - camera.x) / camera.z,
      y: (drag.y - camera.y) / camera.z,
      w: drag.width / camera.z,
      h: drag.height / camera.z,
    }
    pin(drawing.nodes.filter(({ node }) => touch(node, marked)).map(({ node }) => node.id))
  }

  const commentSelected = useCallback(() => {
    if (selectedIdsList.length === 0) return
    const ids = [...selectedIdsList]
    onMode('comment')
    pin(ids)
  }, [onMode, pin, selectedIdsList])

  const askSelected = useCallback(() => {
    onAsk(selectedIdsList.length > 0 ? nodesAnchor(liveRead, at, selectedIdsList) : null)
  }, [at, liveRead, onAsk, selectedIdsList])

  const handleStageContextMenu = useCallback(
    (screenPoint: { x: number; y: number }, pagePoint: Point, hit: StageContextHit) => {
      const built = buildDiagramContextMenu({
        t,
        hit,
        pagePoint,
        page,
        drawing,
        editMode,
        latest,
        right,
        heldNodeIds: heldNodeIdsOnPage,
        ask,
        onEditNodeFromView: (nodeId) => {
          openInlineNode(nodeId, false)
          onMode('edit')
        },
        onCommentNode: (nodeId) => {
          onMode('comment')
          pin([nodeId])
        },
        onAskNode: (nodeId) => onAsk(nodesAnchor(liveRead, at, [nodeId])),
        onOpenInlineNode: (nodeId) => openInlineNode(nodeId),
        onOpenInlineEdge: openInlineEdge,
        onDuplicate: handleDuplicate,
        onSelectConnected: handleSelectConnected,
        onOpenProps: openProps,
        onCommentSelected: commentSelected,
        onAskSelected: askSelected,
        onDelete: handleDelete,
        onReverseEdge: handleReverseEdge,
        onAddNodeAt: (shape, center) => handleAddNodeAt(shape, { center }),
        onTidy: () => handleTidy(),
        onToggleMermaid: toggleMermaid,
        onFit: view.fit,
      })
      if (built) setPointMenu({ at: screenPoint, ...built })
    },
    [
      ask,
      askSelected,
      at,
      commentSelected,
      drawing,
      editMode,
      handleAddNodeAt,
      handleDelete,
      handleDuplicate,
      handleReverseEdge,
      handleSelectConnected,
      handleTidy,
      heldNodeIdsOnPage,
      latest,
      liveRead,
      onAsk,
      onMode,
      openInlineEdge,
      openInlineNode,
      openProps,
      page,
      pin,
      right,
      t,
      toggleMermaid,
      view.fit,
    ],
  )

  useDiagramKeys({
    stage,
    editMode,
    tool,
    page,
    drawing,
    camera,
    size,
    selectedIds: selectedIdsList,
    selectedEdge: selectedEdgeKey,
    inlineOpen: activeInline !== null,
    menuOpen: pointMenu !== null,
    hasDraft: draft !== null,
    hasOpenThread: openThread !== null,
    spotSeq: spot?.seq ?? null,
    heldNodeIds: heldNodeIdsOnPage,
    lastChainSide,
    setTool,
    setSpacePan,
    clearDraft: () => setDraft(null),
    clearOpenThread: () => setOpenThread(null),
    clearSpot: setLanded,
    onUndo: handleUndo,
    onRedo: handleRedo,
    onDelete: handleDelete,
    onDuplicate: handleDuplicate,
    onAddNodeAt: handleAddNodeAt,
    onChainNode: (fromId, side) => handleClickPort(fromId, side, 'step'),
    onOpenInlineNode: (nodeId) => openInlineNode(nodeId),
    onOpenInlineEdge: openInlineEdge,
    onSelectNodes: setNodesSelected,
    onCommitPage: (nextPage) => void commitPage(nextPage),
    onWarnHeld: warnHeld,
    view,
    boundsOfIds,
  })

  // Esc stops active follow before clearing diagram selection when no draft/thread/inline editor is open.
  useEffect(() => {
    if (!followControl.following || draft || openThread || activeInline || pointMenu) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      event.stopPropagation()
      followControl.stop()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [followControl, draft, openThread, activeInline, pointMenu])

  // ---------- Follow agent writing ----------

  const place = follow?.writing.place
  const writes = place?.kind === 'node' ? place : null
  const writesPage = writes?.page ?? null
  const writesNode = writes?.id ?? null
  const agentBox = writesPage === page.id && writesNode ? (boxes.get(writesNode) ?? null) : null
  const agentNode = writes
    ? diagram.pages.find((p) => p.id === writes.page)?.nodes.find((n) => n.id === writes.id)
    : undefined
  const agentLabel = agentNode ? nodeName(agentNode, 40) : null
  const onSight = follow?.onSight
  const sight = (() => {
    if (!writesPage || !writesNode || !agentLabel) return null
    if (writesPage !== page.id) return 'away'
    if (!agentBox || !camera || !size) return null
    const { left, top, width, height } = onScreen(agentBox, camera)
    if (top + height < 0) return 'above'
    if (top > size.height || left + width < 0 || left > size.width) return 'below'
    return 'in'
  })()
  useEffect(() => onSight?.(sight, agentLabel), [onSight, sight, agentLabel])
  const revealSeq = follow?.reveal ?? ''
  const markRevealed = followScroll.revealed
  const revealNow = useRef(() => {})
  useEffect(() => {
    revealNow.current = () => {
      const box = writesPage && writesNode ? boxOf(writesPage, writesNode) : null
      if (!box || !writesPage) return
      markRevealed()
      goTo(writesPage, box, null, false)
    }
  })
  useEffect(() => {
    if (revealSeq) revealNow.current()
  }, [revealSeq])
  const followThreadSeen = useRef('')
  useEffect(() => {
    if (!followThread || followThread.key === followThreadSeen.current) return
    followThreadSeen.current = followThread.key
    const all = followThread.ids.flatMap((each) => boxOf(followThread.page, each) ?? [])
    markRevealed()
    goTo(followThread.page, all.length > 0 ? boundsOf(all) : null, null, false)
  }, [followThread, boxOf, markRevealed])

  // ---------- Contents card metadata & View stream ----------

  const changed = useMemo(
    () =>
      new Map(
        walk?.changes.kind === 'nodes'
          ? walk.changes.nodes
              .filter((n) => n.change !== 'removed')
              .map((n): [string, number] => {
                const key = nodeKey(n.page, n.id)
                return [key, walk.marks.get(key) ?? walk.to]
              })
          : [],
      ),
    [walk],
  )
  const commented = useMemo(() => {
    const out = new Map<string, number>()
    for (const each of openThreads) {
      for (const node of each.ids) {
        const key = nodeKey(each.page, node)
        out.set(key, (out.get(key) ?? 0) + 1)
      }
      out.set(each.page, (out.get(each.page) ?? 0) + 1)
    }
    return out
  }, [openThreads])

  const lane = chosenHere !== null && drawing.lanes.some(({ node }) => node.id === chosenHere)
  const stream = useMemo(
    () =>
      !editMode && !commenting && chosenHere !== null && !lane
        ? streamOf(
            page,
            chosenHere,
            drawing.edges.map((edge) => edge.key),
          )
        : null,
    [editMode, commenting, chosenHere, lane, page, drawing],
  )

  const pickedKey = (open?.ids ?? draftHere?.ids ?? selectedIdsList).join('/')
  const selectedSet = useMemo(() => new Set(pickedKey ? pickedKey.split('/') : []), [pickedKey])

  /** Beside the pin (right -> left -> below -> above), avoiding covering the node or cards. */
  const popAt = (box: Box) => {
    if (!camera || !size) return {}
    const { left, top, width: bw, height: bh } = onScreen(box, camera)
    const width = Math.min(POP_WIDTH, size.width - 32)
    const minL = insets.left + 8
    const maxL = Math.max(minL, size.width - insets.right - width - 8)
    const pinRight = left + bw + 26
    if (pinRight <= maxL) {
      return {
        left: Math.round(pinRight),
        top: Math.round(Math.max(8, Math.min(top - 6, size.height - 220))),
      }
    }
    const leftSide = left - width - 10
    if (leftSide >= minL) {
      return {
        left: Math.round(leftSide),
        top: Math.round(Math.max(8, Math.min(top - 6, size.height - 220))),
      }
    }
    const x = Math.round(Math.max(minL, Math.min(left, maxL)))
    const below = top + bh + 8
    return below < size.height * 0.62 || top < size.height * 0.4
      ? { left: x, top: Math.round(Math.max(8, Math.min(below, size.height - 180))) }
      : { left: x, bottom: Math.round(Math.max(56, size.height - top + 8)) }
  }
  const draftBox = draftHere ? boundsOfIds(draftHere.ids) : null

  const pickedBox = useRef<Box | null>(null)
  useEffect(() => {
    pickedBox.current = pickedKey ? boundsOfIds(pickedKey.split('/')) : null
  })
  const over = useRef({ camera, size, insets })
  useEffect(() => {
    over.current = { camera, size, insets }
  })
  const card = shell.cards.right
  const { slide } = view
  useEffect(() => {
    const box = pickedBox.current
    const { camera: from, size: room, insets: taken } = over.current
    if (!card || !box || !from || !room || taken.right === 0) return
    const by = slideClear(
      { x: box.x, y: box.y, width: box.w, height: box.h },
      from,
      {
        x: room.width - taken.right,
        y: 0,
        width: taken.right,
        height: card.offsetTop + card.offsetHeight,
      },
      taken.left,
    )
    if (by > 0) slide(-by, viewerCard.duration * 1000, cardEase)
  }, [card, pickedKey, slide])

  const ctxAnchor = useMemo<ScreenAnchor | null>(() => {
    if (commenting || gestureBusy || activeInline || pointMenu || !camera || !size) return null
    if (selectedDrawnEdge) {
      const pts = selectedDrawnEdge.points
      const scrPts = pts.map((p) => ({
        x: p.x * camera.z + camera.x,
        y: p.y * camera.z + camera.y,
      }))
      const midPt = selectedDrawnEdge.label
        ? {
            x: (selectedDrawnEdge.label.x + selectedDrawnEdge.label.w / 2) * camera.z + camera.x,
            y: (selectedDrawnEdge.label.y + selectedDrawnEdge.label.h / 2) * camera.z + camera.y,
          }
        : scrPts.length >= 2
          ? {
              x: (scrPts[0]!.x + scrPts.at(-1)!.x) / 2,
              y: (scrPts[0]!.y + scrPts.at(-1)!.y) / 2,
            }
          : (scrPts[0] ?? { x: 0, y: 0 })

      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      for (const p of scrPts) {
        minX = Math.min(minX, p.x)
        minY = Math.min(minY, p.y)
        maxX = Math.max(maxX, p.x)
        maxY = Math.max(maxY, p.y)
      }
      if (selectedDrawnEdge.label) {
        const lbl = onScreen(selectedDrawnEdge.label, camera)
        minX = Math.min(minX, lbl.left)
        minY = Math.min(minY, lbl.top)
        maxX = Math.max(maxX, lbl.left + lbl.width)
        maxY = Math.max(maxY, lbl.top + lbl.height)
      }
      if (!Number.isFinite(minX)) {
        minX = maxX = midPt.x
        minY = maxY = midPt.y
      }

      const endpoints =
        scrPts.length >= 2
          ? [scrPts[0]!, scrPts.at(-1)!].map((p) => ({
              left: p.x - 8,
              top: p.y - 8,
              width: 16,
              height: 16,
            }))
          : []
      const segments =
        scrPts.length >= 2
          ? scrPts.slice(1).map((q, i) => ({
              x1: scrPts[i]!.x,
              y1: scrPts[i]!.y,
              x2: q.x,
              y2: q.y,
            }))
          : []
      const endNodeIds = new Set([selectedDrawnEdge.edge.from, selectedDrawnEdge.edge.to])
      const endNodes = drawing.nodes
        .filter(({ node }) => endNodeIds.has(node.id))
        .map(({ node }) => onScreen(node, camera))
      const otherNodes = drawing.nodes
        .filter(({ node }) => !endNodeIds.has(node.id))
        .map(({ node }) => onScreen(node, camera))

      return {
        left: minX,
        top: minY,
        width: maxX - minX,
        height: maxY - minY,
        pad: 16,
        edgeAvoid: {
          midX: midPt.x,
          midY: midPt.y,
          endpoints,
          segments,
          endNodes,
          otherNodes,
        },
      }
    }
    if (selectedIdsList.length === 0) return null
    if (selectedIdsList.length === 1 && heldNodeIdsOnPage.has(selectedIdsList[0]!)) return null
    const b = boundsOfIds(selectedIdsList)
    if (!b) return null
    const scr = onScreen(b, camera)
    return { ...scr, pad: editMode && selectedIdsList.length === 1 ? 30 : 12 }
  }, [
    activeInline,
    boundsOfIds,
    camera,
    commenting,
    drawing.nodes,
    editMode,
    gestureBusy,
    heldNodeIdsOnPage,
    pointMenu,
    selectedDrawnEdge,
    selectedIdsList,
    size,
  ])

  const selectedHeldAgent: DiagramHeldAgent | null =
    selectedIdsList.length === 1 ? (heldOnPage.get(selectedIdsList[0]!) ?? null) : null

  const heldOverlays = useMemo(() => {
    const entries: { id: string; box: Box; name: string; mark: ReactNode; live: boolean }[] = []
    for (const [nodeId, info] of heldOnPage) {
      const box = boxes.get(nodeId)
      if (box) entries.push({ id: nodeId, box, name: info.name, mark: info.mark, live: info.live })
    }
    if (agentBox && writesNode && follow && !heldOnPage.has(writesNode)) {
      entries.push({
        id: writesNode,
        box: agentBox,
        name: follow.name,
        mark: follow.mark,
        live: follow.writing.live,
      })
    }
    return entries
  }, [agentBox, boxes, follow, heldOnPage, writesNode])

  const hasLanes = page.nodes.some((n) => n.shape === 'lane')
  const showEmptyStarter =
    page.nodes.length === 0 && latest && !commenting && tool === 'select' && !activeInline
  const zoom = camera?.z ?? 1
  const askLabel = ask?.agent ? t('sheet.ask', { agent: ask.agent }) : t('ask.label')

  return (
    <>
      <DiagramStage
        stageRef={setStage}
        drawing={drawing}
        page={page}
        view={view}
        label={page.name}
        mode={mode}
        latest={latest}
        tool={tool}
        spacePan={spacePan}
        stream={stream}
        selectedIds={selectedSet}
        selectedEdge={selectedEdgeKey}
        heldNodeIds={heldNodeIdsOnPage}
        hiddenTextId={activeInline?.kind === 'node' ? activeInline.node.id : null}
        hiddenEdgeLabel={activeInline?.kind === 'edge' ? activeInline.edge.key : null}
        pinnedPreview={pointMenu?.pinnedPreview ?? null}
        area={commenting ? { onMove: setArea, onEnd: pinArea } : null}
        onViewNode={(node) => {
          if (commenting) return pin([node])
          setLanded(landing?.seq ?? 0)
          setOpenThread(null)
          setNodesSelected(chosenHere === node ? [] : [node])
        }}
        onSelectNodes={setNodesSelected}
        onSelectEdge={setEdgeSelected}
        onClearSelection={letGo}
        onEnterEdit={(target) => {
          if (target.kind === 'node') openInlineNode(target.id, false)
          else openInlineEdge(target.key)
          onMode('edit')
        }}
        onStartInlineNode={(nodeId) => openInlineNode(nodeId, false)}
        onStartInlineEdge={openInlineEdge}
        onAddNodeAt={handleAddNodeAt}
        onMoveNodes={handleMoveNodes}
        onResizeNode={handleResizeNode}
        onClickPort={(fromId, side) => handleClickPort(fromId, side)}
        onConnectNodes={handleConnectNodes}
        onDropPortEmpty={handleDropPortEmpty}
        onRewireEdge={handleRewireEdge}
        onHeldBlocked={warnHeld}
        onContextMenu={handleStageContextMenu}
        onBusyChange={setGestureBusy}
      >
        {camera && (
          <>
            {spot?.box && spot.page === page.id && (
              <span
                key={spot.seq}
                className={spot.gone === null ? 'k-dgm-flash' : 'k-dgm-gone'}
                style={onScreen(spot.box, camera)}
              >
                {spot.gone}
              </span>
            )}
            {heldOverlays.map((entry) => {
              const scr = onScreen(entry.box, camera)
              return (
                <div key={entry.id}>
                  <span className="k-agf-box" data-idle={!entry.live || undefined} style={scr} />
                  <span
                    className="k-agf-flag"
                    data-idle={!entry.live || undefined}
                    style={{ left: scr.left - 1, top: scr.top - 22 }}
                  >
                    <span aria-hidden className="k-agf-mark">
                      {entry.mark}
                    </span>
                    {entry.name}
                  </span>
                </div>
              )
            })}
            {area && (
              <span
                className="k-dgm-area"
                style={{ left: area.x, top: area.y, width: area.width, height: area.height }}
              />
            )}
            {(() => {
              const placed: PlacedPin<{
                thread: CommentThread
                n: number
                box: Box
                worldX: number
                worldY: number
              }>[] = pins.map((entry, i) => {
                const { thread, n, box } = entry
                // Threads on the same nodes stand beside each other in world units so zooming out gathers them.
                const before = pins
                  .slice(0, i)
                  .filter((p) => p.box.x + p.box.w === box.x + box.w && p.box.y === box.y).length
                const worldX = box.x + box.w - before * 26
                const worldY = box.y
                return {
                  id: thread.id,
                  x: worldX * camera.z + camera.x,
                  y: worldY * camera.z + camera.y,
                  pinned: openThread === thread.id,
                  data: { thread, n, box, worldX, worldY },
                }
              })
              const gathered = gatherPins(placed, 19)
              const dropOnNode = async (
                thread: CommentThread,
                clientX: number,
                clientY: number,
              ): Promise<boolean> => {
                const rect = stage?.getBoundingClientRect()
                if (!rect) return false
                const wx = (clientX - rect.left - camera.x) / camera.z
                const wy = (clientY - rect.top - camera.y) / camera.z
                const hit =
                  drawing.nodes.find(
                    ({ node }) =>
                      wx >= node.x &&
                      wx <= node.x + node.w &&
                      wy >= node.y &&
                      wy <= node.y + node.h,
                  ) ??
                  drawing.lanes.find(
                    ({ node }) =>
                      wx >= node.x &&
                      wx <= node.x + node.w &&
                      wy >= node.y &&
                      wy <= node.y + node.h,
                  )
                if (!hit) {
                  surface.warnNowhereToPin()
                  return false
                }
                return surface.repin(thread.id, nodesAnchor(liveRead, at, [hit.node.id]))
              }
              return gathered.map((item) => {
                if (item.kind === 'group') {
                  return (
                    <ClusterPin
                      key={item.id}
                      count={item.pins.length}
                      style={{ left: item.x - 3, top: item.y - PIN + 2 }}
                      onClick={() => {
                        const xs = item.pins.map((p) => p.data.worldX)
                        const ys = item.pins.map((p) => p.data.worldY)
                        const bw = Math.max(...xs) - Math.min(...xs)
                        const bh = Math.max(...ys) - Math.min(...ys)
                        const targetZ = Math.min(1.5, Math.max(camera.z * 1.8, 0.9))
                        if (Math.max(bw, bh) * targetZ < 24 && camera.z >= 1.25) {
                          setDraft(null)
                          setOpenThread(item.pins[0]!.data.thread.id)
                          return
                        }
                        const clusterBox = boundsOf(item.pins.map((p) => p.data.box))
                        if (camera.z < 1.5) view.zoomTo(targetZ)
                        show(clusterBox)
                      }}
                    />
                  )
                }
                const { thread, n } = item.pin.data
                const active = openThread === thread.id
                return (
                  <CommentPin
                    key={thread.id}
                    thread={thread}
                    n={n}
                    state={commentPinState(thread, surface.activeThreadIds)}
                    held={surface.heldIds.has(thread.id)}
                    active={active}
                    hovered={surface.hoveredThreadId === thread.id}
                    draggable={surface.canRepin && latest}
                    style={{ left: item.pin.x - 3, top: item.pin.y - PIN + 2 }}
                    onOpen={() => {
                      setDraft(null)
                      setOpenThread(active ? null : thread.id)
                    }}
                    onHover={(on) => surface.onHoverThread(on ? thread.id : null)}
                    onDragDrop={(cx, cy) => dropOnNode(thread, cx, cy)}
                  />
                )
              })
            })()}
            {activeInline && (
              <DiagramInlineEditor
                key={
                  activeInline.kind === 'node'
                    ? `n:${activeInline.node.id}`
                    : `e:${activeInline.edge.key}`
                }
                target={activeInline}
                camera={camera}
                onLiveHeight={handleInlineLiveHeight}
                onCommit={handleInlineCommit}
              />
            )}
            {ctxAnchor && size && (
              <DiagramContextBar
                anchor={ctxAnchor}
                stageBounds={size}
                editMode={editMode}
                selectedNodes={selectedNodes}
                selectedEdge={selectedDrawnEdge?.edge ?? null}
                askLabel={askLabel}
                onChangeShape={handleChangeShape}
                onRecolor={handleRecolor}
                onEditText={() => {
                  if (selectedIdsList.length === 1) openInlineNode(selectedIdsList[0]!)
                }}
                onAlign={handleAlign}
                onDuplicate={handleDuplicate}
                onSelectConnected={handleSelectConnected}
                onOpenProps={openProps}
                onComment={commentSelected}
                onAsk={askSelected}
                onDelete={handleDelete}
                onEditEdgeLabel={() => {
                  if (selectedEdgeKey) openInlineEdge(selectedEdgeKey)
                }}
                onUpdateEdge={handleUpdateEdge}
                onReverseEdge={handleReverseEdge}
              />
            )}
            {showEmptyStarter && (
              <DiagramEmpty
                pageId={page.id}
                pageName={page.name}
                agentName={ask?.agent ?? null}
                canAsk={Boolean(ask && !ask.off)}
                onPickTemplate={(tplPage) => {
                  if (!editor) return
                  if (!editMode) onMode('edit')
                  const current = editor.getLatest()
                  editor.commit(replacePage(current, tplPage), {
                    pageId: page.id,
                    before: current,
                  })
                  requestAnimationFrame(() => view.fit())
                }}
                onAsk={() => onAsk(null)}
                onPasteMermaid={() => setViewerState(id, { mode: 'edit', right: 'mermaid' })}
                onDrawBlank={() => {
                  if (!editMode) onMode('edit')
                  setTool('step')
                }}
              />
            )}
          </>
        )}
      </DiagramStage>
      {pointMenu && (
        <DiagramPointMenu
          at={pointMenu.at}
          heading={pointMenu.heading}
          items={pointMenu.items}
          onClose={() => setPointMenu(null)}
        />
      )}
      {open && (
        <div className="ads-pop k-dgm-pop" style={popAt(open.box)}>
          {comments.thread(
            open.thread,
            open.n,
            () => setOpenThread(null),
            () => {
              setOpenThread(null)
              setDraft({ page: page.id, ids: open.ids.filter((each) => boxes.has(each)) })
            },
          )}
        </div>
      )}
      {draftHere && draftBox && (
        <div key={draftHere.ids.join('/')} className="ads-pop k-dgm-pop" style={popAt(draftBox)}>
          {comments.draft(nodesAnchor(liveRead, at, draftHere.ids), () => setDraft(null))}
        </div>
      )}
      <ViewerSlot slot="left">
        <DiagramCard
          artifactId={id}
          diagram={diagram}
          page={page.id}
          node={chosenHere}
          changed={changed}
          marking={walk?.marking ?? false}
          comments={commented}
          writing={writingMarks}
          onAddPage={editMode ? onAddPage : null}
          onPage={(next) => {
            letGo()
            setPage(next)
          }}
          onNode={(on, node) => {
            letGo()
            if (!commenting) setSelection({ page: on, ids: [node] })
            goTo(on, boxOf(on, node), null, true)
          }}
        />
      </ViewerSlot>
      {right === 'mermaid' && (
        <ViewerSlot slot="right">
          <DiagramMermaidCard
            diagram={diagram}
            page={page}
            pageIndex={at}
            editMode={editMode}
            heldNodeIds={heldNodeIdsOnPage}
            canUndo={editor?.canUndo ?? false}
            onUndo={handleUndo}
            getLatestDiagram={() => editor?.getLatest() ?? diagram}
            registerFlush={editor?.registerFlush}
            onApplyDiagram={(next, targetPageId, base) => {
              if (!editor) return
              editor.commit(next, { pageId: targetPageId ?? page.id, before: base })
            }}
            onHeldBlocked={warnHeld}
          />
        </ViewerSlot>
      )}
      {right === 'props' && (
        <ViewerSlot slot="right">
          <DiagramPropsCard
            editMode={editMode}
            selectedNodes={selectedNodes}
            selectedEdge={selectedDrawnEdge?.edge ?? null}
            heldAgent={selectedHeldAgent}
            canUndo={editor?.canUndo ?? false}
            onUndo={handleUndo}
            onChangeShape={handleChangeShape}
            onRecolor={handleRecolor}
            onUpdateNodeText={handleUpdateNodeText}
            onUpdateNodeBox={handleUpdateNodeBox}
            onAlign={handleAlign}
            onDuplicate={handleDuplicate}
            onDelete={handleDelete}
            onUpdateEdge={handleUpdateEdge}
            onReverseEdge={handleReverseEdge}
            onComment={commentSelected}
            onAsk={askSelected}
            onOpenSession={onOpenSession}
          />
        </ViewerSlot>
      )}
      <DiagramDock
        mode={mode}
        latest={latest}
        tool={tool}
        onTool={(next) => {
          setTool(next)
          if (next !== 'select' && next !== 'hand') setNodesSelected([])
        }}
        canUndo={editor?.canUndo ?? false}
        canRedo={editor?.canRedo ?? false}
        onUndo={handleUndo}
        onRedo={handleRedo}
        hasLanes={hasLanes}
        canTidy={page.nodes.length > 0 && heldNodeIdsOnPage.size === 0}
        onTidy={handleTidy}
        mermaidOpen={right === 'mermaid'}
        onToggleMermaid={toggleMermaid}
        ask={
          ask && {
            ...ask,
            onAsk: askSelected,
          }
        }
      />
      <ViewerZoom
        label={t('canvas.zoom', { percent: Math.round(zoom * 100) })}
        name={t('tools.zoom')}
        onStep={view.zoomStep}
        items={[
          { label: t('canvas.fitAll'), onSelect: view.fit },
          ...[0.5, 1, 2].map((z, i) => ({
            label: t('canvas.zoom', { percent: z * 100 }),
            divider: i === 0,
            checked: Math.round(zoom * 100) === z * 100,
            onSelect: () => view.zoomTo(z),
          })),
        ]}
      />
    </>
  )
}
