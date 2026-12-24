// A diagram in the viewer: interactive editing, drawing, connecting, snapping, resizing,
// inline text editing, floating context bar, Properties right card, agent-held node locks,
// comment pins, and keyboard-first workflows in the shared artifact shell.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ArrowDataTransferHorizontalIcon,
  Comment02Icon,
  Copy01Icon,
  Delete02Icon,
  FlowConnectionIcon,
  LayoutGridIcon,
  SlidersHorizontalIcon,
  SourceCodeIcon,
  SparklesIcon,
  TextIcon,
} from '@hugeicons/core-free-icons'
import { cubicBezier } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { nodeKey } from '@shared/artifact-change-walk'
import { NODES_PER_ANCHOR, type CommentAnchor } from '@shared/artifact-comments'
import { isFocusWithinArtifactViewer } from '@shared/artifact-left-card-focus'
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
  SHAPE_DEFAULTS,
  tidyPage,
  updateEdge,
  updateNodeText,
  type AlignMode,
  type EdgePatch,
} from '@shared/diagram/ops'
import type { Point } from '@shared/diagram/ports'
import { readingOrder } from '@shared/space-geometry'
import type { MenuItem } from '@renderer/components/affect/app-shell'
import type { ToastId } from '@renderer/components/affect/toaster'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { dismissToast, toast, undoToast } from '@renderer/components/ui/toast'
import { viewerCard } from '@renderer/lib/motion'
import { formatShortcut } from '@renderer/lib/platform'
import { setViewerState, type RightCard, type ViewerMode } from '@renderer/stores/artifact-viewer'
import type { EdgePreview } from '@renderer/viewers/diagram/page-drawing'
import type { AreaDrag } from '@renderer/viewers/diagram/page-stage'
import { nodeTowards } from '@renderer/viewers/diagram/towards'
import { useDiagramCamera, type Insets } from '@renderer/viewers/diagram/use-camera'
import { useFollowScroll, type AgentFollow } from './agent-follow-model'
import type { Camera } from './camera'
import { slideClear } from './card-room'
import type { PlaceAsk, SheetWalk } from './change-walk'
import { matchingOpenThread, threadNumbers } from './comment-threads'
import { DiagramCard } from './diagram-card'
import { DiagramContextBar, DiagramPointMenu, type ScreenAnchor } from './diagram-ctx-bar'
import { DiagramDock } from './diagram-dock'
import { SHAPE_ICONS, type DiagramTool } from './diagram-tools'
import { DiagramInlineEditor, type InlineTarget } from './diagram-inline-editor'
import { DiagramPropsCard, type DiagramHeldAgent } from './diagram-props-card'
import { DiagramStage, type StageContextHit } from './diagram-stage'
import { drawingOf, nodesAnchor, pageIndexOf, type ReadDiagram } from './use-diagram'
import type { DiagramEditorState } from './use-diagram-editor'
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
const NUDGE_PX = 4
const NUDGE_SHIFT_PX = 40
const cardEase = cubicBezier(...viewerCard.ease)

const DROP_SHAPES: readonly Exclude<NodeShape, 'lane' | 'text'>[] = [
  'step',
  'start-end',
  'decision',
  'data',
  'note',
]

const MENU_ADD_SHAPES: readonly NodeShape[] = [
  'step',
  'decision',
  'start-end',
  'data',
  'note',
  'text',
  'lane',
]

const SPACE_CONTROL_SELECTOR =
  'button, a[href], summary, [role="button"], [role="link"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], [role="radio"], [role="checkbox"], [role="switch"], [role="tab"], [role="treeitem"]'

const ARROW_WIDGET_SELECTOR =
  '[role="tree"], [role="radiogroup"], [role="tablist"], [role="separator"]'

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return Boolean(
    target.closest(
      'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="dialog"], [role="menu"], [role="listbox"]',
    ),
  )
}

function isUiButtonTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (target.closest('.kdg-node, .kdg-lane__head')) return false
  return Boolean(target.closest(SPACE_CONTROL_SELECTOR))
}

function isArrowWidgetTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(ARROW_WIDGET_SELECTOR))
}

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
  follow?: AgentFollow | null
}) {
  const { t } = useTranslation('artifacts')
  const shell = useShell()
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
  const followScroll = useFollowScroll(follow)
  const view = useDiagramCamera(
    stage,
    page.id,
    drawing.bounds,
    insets,
    followScroll.moved,
    shell.open,
  )
  const { camera, size, show } = view
  const setPage = useCallback((next: string) => setViewerState(id, { page: next }), [id])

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
  const inlineStartDiagramRef = useRef<Diagram | null>(null)
  const [pointMenu, setPointMenu] = useState<PointMenuState | null>(null)
  const [draft, setDraft] = useState<{ page: string; ids: string[] } | null>(null)
  const [openThread, setOpenThread] = useState<string | null>(null)
  const [area, setArea] = useState<AreaDrag | null>(null)
  const [landing, setLanding] = useState<Landing | null>(null)
  const [landed, setLanded] = useState(0)
  const lastChainSideRef = useRef<Side | null>(null)
  const deleteToastsRef = useRef(new Map<number, ToastId>())

  const spot = landing?.flash && landing.box && landing.seq !== landed ? landing : null

  // Resolve active selection scoped to the current page and still-existing ids/keys.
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

  // Active inline editor target, keeping latest node box while typing.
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

  // Reset transient overlays on mode change; keep selection and double-click inline edit when entering Edit.
  const [modeWas, setModeWas] = useState(mode)
  if (modeWas !== mode) {
    setModeWas(mode)
    setDraft(null)
    setArea(null)
    setTool('select')
    setPointMenu(null)
    if (mode !== 'edit') setInline(null)
    if (mode === 'comment') {
      setSelection({ page: page.id, ids: [] })
      setSelectedEdgeState(null)
    }
  }

  // Dismiss any delete toast automatically when its step is undone via Mod+Z.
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

  // All nodes held or actively written by an agent during its running turn.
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
    for (const [key, entry] of heldByNodeKey) out.set(key, entry.mark)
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
      const sourceDiagram = diagramOverride ?? diagram
      const sourcePage = sourceDiagram.pages[pageIndexOf(sourceDiagram, page.id)]
      const node = sourcePage?.nodes.find((n): n is PlacedNode => n.id === nodeId && isPlaced(n))
      if (!node) return
      inlineStartDiagramRef.current = sourceDiagram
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
    [diagram, heldNodeIdsOnPage, laneStripById, page.id, warnHeld],
  )

  const openInlineEdge = useCallback(
    (edgeKey: string) => {
      const drawn = drawing.edges.find((e) => e.key === edgeKey)
      if (!drawn) return
      inlineStartDiagramRef.current = diagram
      setPointMenu(null)
      setSelection({ page: page.id, ids: [] })
      setSelectedEdgeState({ page: page.id, key: edgeKey })
      setInline({ page: page.id, target: { kind: 'edge', edge: drawn } })
    },
    [diagram, drawing.edges, page.id],
  )

  // ---------- Diagram edit actions ----------

  const commitPage = useCallback(
    (nextPage: typeof page, kind: 'edit' | 'delete' = 'edit', before?: Diagram): number | null => {
      if (!editor) return null
      return editor.commit(replacePage(diagram, nextPage), { pageId: page.id, kind, before })
    },
    [diagram, editor, page.id],
  )

  const handleAddNodeAt = useCallback(
    (shape: NodeShape, placement: { center: Point } | { box: Box }) => {
      if (!editMode || !editor) return
      const res = addNodeAt(page, shape, defaultShapeText(shape), placement)
      const nextDiagram = replacePage(diagram, res.page)
      editor.commit(nextDiagram, { pageId: page.id })
      setTool('select')
      setNodesSelected([res.node.id])
      show(res.node)
      openInlineNode(res.node.id, true, nextDiagram)
    },
    [defaultShapeText, diagram, editMode, editor, openInlineNode, page, setNodesSelected, show],
  )

  const handleMoveNodes = useCallback(
    (ids: string[], dx: number, dy: number, duplicate: boolean) => {
      if (!editMode || !editor) return
      const editableIds = ids.filter((nodeId) => !heldNodeIdsOnPage.has(nodeId))
      if (editableIds.length === 0) return
      if (duplicate) {
        const dup = duplicateNodes(page, editableIds)
        const moved = moveNodes(dup.page, dup.createdIds, dx - 24, dy - 24)
        commitPage(moved)
        setNodesSelected(dup.createdIds)
        return
      }
      commitPage(moveNodes(page, editableIds, dx, dy))
    },
    [commitPage, editMode, editor, heldNodeIdsOnPage, page, setNodesSelected],
  )

  const handleResizeNode = useCallback(
    (nodeId: string, box: Box) => {
      if (!editMode || heldNodeIdsOnPage.has(nodeId)) return
      commitPage(resizeNode(page, nodeId, box))
    },
    [commitPage, editMode, heldNodeIdsOnPage, page],
  )

  const handleClickPort = useCallback(
    (fromId: string, side: Side, shape: NodeShape = 'step', dropPoint?: Point) => {
      if (!editMode || !editor) return
      const res = addConnectedNode(page, fromId, side, shape, defaultShapeText(shape), dropPoint)
      if (!res) return
      lastChainSideRef.current = side
      const nextDiagram = replacePage(diagram, res.page)
      editor.commit(nextDiagram, { pageId: page.id })
      setNodesSelected([res.node.id])
      show(res.node)
      openInlineNode(res.node.id, true, nextDiagram)
    },
    [defaultShapeText, diagram, editMode, editor, openInlineNode, page, setNodesSelected, show],
  )

  const handleConnectNodes = useCallback(
    (fromId: string, toId: string, fromSide: Side, toSide: Side) => {
      if (!editMode) return
      const res = connectNodes(page, fromId, toId, fromSide, toSide)
      if (!res) {
        toast(t('diagram.edit.edge.alreadyConnected'), undefined, { tone: 'info' })
        return
      }
      commitPage(res.page)
      setEdgeSelected(res.edgeKey)
    },
    [commitPage, editMode, page, setEdgeSelected, t],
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
      if (!editMode) return
      const res = rewireEdge(page, edgeKey, end, nodeId, side)
      commitPage(res.page)
      setEdgeSelected(res.edgeKey)
    },
    [commitPage, editMode, page, setEdgeSelected],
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
    const res = duplicateNodes(page, selectedIdsList)
    if (res.createdIds.length === 0) return
    commitPage(res.page)
    setNodesSelected(res.createdIds)
  }, [commitPage, editMode, page, selectedIdsList, setNodesSelected])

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
            if (editor.undoStep(stepId)) setNodesSelected(deletable)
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
    },
    [commitPage, editMode, heldNodeIdsOnPage.size, page, warnHeld],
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

  // Inline editor live height growth & commit.
  const handleInlineLiveHeight = useCallback(
    (nodeId: string, w: number, h: number) => {
      if (!editor) return
      const nextNodes = page.nodes.map((n) => (n.id === nodeId ? { ...n, w, h } : n))
      editor.setTransient(replacePage(diagram, { ...page, nodes: nextNodes }))
    },
    [diagram, editor, page],
  )

  const handleInlineCommit = useCallback(
    (value: string, action: 'stay' | 'chain' | 'escape') => {
      if (!inline || !editor) {
        setInline(null)
        return
      }
      const beforeDiagram = inlineStartDiagramRef.current ?? diagram
      inlineStartDiagramRef.current = null
      setInline(null)

      if (inline.target.kind === 'edge') {
        const edgeKey = inline.target.edge.key
        if (action === 'escape') {
          editor.setTransient(beforeDiagram)
          return
        }
        const beforePage = beforeDiagram.pages[pageIndexOf(beforeDiagram, page.id)] ?? page
        const nextPage = updateEdge(beforePage, edgeKey, { text: value })
        editor.commit(replacePage(beforeDiagram, nextPage), {
          pageId: page.id,
          before: beforeDiagram,
        })
        return
      }

      const nodeId = inline.target.node.id
      const isNew = inline.target.isNew
      const beforePage = beforeDiagram.pages[pageIndexOf(beforeDiagram, page.id)] ?? page
      const fallback = isNew ? defaultShapeText(inline.target.node.shape) : undefined
      const updated = updateNodeText(beforePage, nodeId, value, fallback)
      const afterTextDiagram = replacePage(beforeDiagram, updated.page)
      editor.commit(afterTextDiagram, { pageId: page.id, before: beforeDiagram })

      if (updated.removed) {
        setNodesSelected([])
        return
      }

      if (action === 'chain' && isFlowShape(inline.target.node.shape)) {
        const side = defaultChainSide(updated.page, lastChainSideRef.current)
        const chained = addConnectedNode(
          updated.page,
          nodeId,
          side,
          'step',
          defaultShapeText('step'),
        )
        if (chained) {
          lastChainSideRef.current = side
          const afterChainDiagram = replacePage(afterTextDiagram, chained.page)
          editor.commit(afterChainDiagram, { pageId: page.id, before: afterTextDiagram })
          setNodesSelected([chained.node.id])
          show(chained.node)
          openInlineNode(chained.node.id, true, afterChainDiagram)
        }
      }
    },
    [defaultShapeText, diagram, editor, inline, openInlineNode, page, setNodesSelected, show],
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

  const threads = useMemo(() => {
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
  const open = pins.find(({ thread }) => thread.id === openThread) ?? null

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

  // Comment on currently selected nodes: switches to Comment mode and opens draft directly.
  const commentSelected = useCallback(() => {
    if (selectedIdsList.length === 0) return
    const ids = [...selectedIdsList]
    onMode('comment')
    pin(ids)
  }, [onMode, pin, selectedIdsList])

  const askSelected = useCallback(() => {
    onAsk(selectedIdsList.length > 0 ? nodesAnchor(liveRead, at, selectedIdsList) : null)
  }, [at, liveRead, onAsk, selectedIdsList])

  // ---------- Context menu builder ----------

  const handleStageContextMenu = useCallback(
    (screenPoint: { x: number; y: number }, pagePoint: Point, hit: StageContextHit) => {
      if (hit.kind === 'node') {
        const node = page.nodes.find((n) => n.id === hit.id)
        if (!node) return
        const isHeld = heldNodeIdsOnPage.has(hit.id)
        if (!editMode) {
          setPointMenu({
            at: screenPoint,
            items: [
              ...(latest
                ? [
                    {
                      label: t('viewer.modes.edit'),
                      icon: TextIcon,
                      onSelect: () => {
                        openInlineNode(hit.id, false)
                        onMode('edit')
                      },
                    },
                  ]
                : []),
              {
                label: t('viewer.modes.comment'),
                icon: Comment02Icon,
                onSelect: () => {
                  onMode('comment')
                  pin([hit.id])
                },
              },
              ...(ask
                ? [
                    {
                      label: ask.agent ? t('sheet.ask', { agent: ask.agent }) : t('ask.label'),
                      icon: SparklesIcon,
                      onSelect: () => onAsk(nodesAnchor(liveRead, at, [hit.id])),
                    },
                  ]
                : []),
            ],
          })
          return
        }
        setPointMenu({
          at: screenPoint,
          items: [
            {
              label: t('diagram.edit.editText'),
              icon: TextIcon,
              shortcut: '↵',
              disabled: isHeld,
              onSelect: () => openInlineNode(hit.id),
            },
            {
              label: t('diagram.edit.duplicate'),
              icon: Copy01Icon,
              shortcut: formatShortcut('Mod+D'),
              onSelect: handleDuplicate,
            },
            ...(node.shape !== 'lane'
              ? [
                  {
                    label: t('diagram.edit.selectConnected'),
                    icon: FlowConnectionIcon,
                    onSelect: handleSelectConnected,
                  },
                ]
              : []),
            {
              label: t('diagram.edit.props.title'),
              icon: SlidersHorizontalIcon,
              onSelect: openProps,
            },
            {
              label: t('viewer.modes.comment'),
              icon: Comment02Icon,
              divider: true,
              onSelect: commentSelected,
            },
            ...(ask
              ? [
                  {
                    label: ask.agent ? t('sheet.ask', { agent: ask.agent }) : t('ask.label'),
                    icon: SparklesIcon,
                    onSelect: askSelected,
                  },
                ]
              : []),
            {
              label: t('diagram.edit.delete'),
              icon: Delete02Icon,
              shortcut: '⌫',
              danger: true,
              divider: true,
              disabled: isHeld,
              onSelect: handleDelete,
            },
          ],
        })
        return
      }

      if (hit.kind === 'edge') {
        const edge = drawing.edges.find((e) => e.key === hit.key)?.edge
        if (!edge || !editMode) return
        setPointMenu({
          at: screenPoint,
          items: [
            {
              label: edge.text ? t('diagram.edit.edge.editLabel') : t('diagram.edit.edge.addLabel'),
              icon: TextIcon,
              shortcut: '↵',
              onSelect: () => openInlineEdge(hit.key),
            },
            {
              label: t('diagram.edit.edge.reverse'),
              icon: ArrowDataTransferHorizontalIcon,
              onSelect: handleReverseEdge,
            },
            {
              label: t('diagram.edit.props.title'),
              icon: SlidersHorizontalIcon,
              onSelect: openProps,
            },
            {
              label: t('diagram.edit.delete'),
              icon: Delete02Icon,
              shortcut: '⌫',
              danger: true,
              divider: true,
              onSelect: handleDelete,
            },
          ],
        })
        return
      }

      // Ground menu.
      if (!editMode) {
        setPointMenu({
          at: screenPoint,
          items: [
            {
              label: t('canvas.fitAll'),
              onSelect: view.fit,
            },
            {
              label: t('diagram.edit.mermaid'),
              icon: SourceCodeIcon,
              checked: right === 'mermaid',
              onSelect: toggleMermaid,
            },
          ],
        })
        return
      }
      setPointMenu({
        at: screenPoint,
        heading: t('diagram.edit.addHere'),
        items: [
          ...MENU_ADD_SHAPES.map((shape) => ({
            label: t(`diagram.edit.shapes.${shape}`),
            icon: SHAPE_ICONS[shape],
            onSelect: () => handleAddNodeAt(shape, { center: pagePoint }),
          })),
          {
            label: t('diagram.edit.tidy'),
            icon: LayoutGridIcon,
            divider: true,
            disabled: page.nodes.length === 0,
            onSelect: () => handleTidy(),
          },
          {
            label: t('diagram.edit.mermaid'),
            icon: SourceCodeIcon,
            checked: right === 'mermaid',
            onSelect: toggleMermaid,
          },
          {
            label: t('canvas.fitAll'),
            divider: true,
            onSelect: view.fit,
          },
        ],
      })
    },
    [
      ask,
      askSelected,
      at,
      commentSelected,
      drawing.edges,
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
      page.nodes,
      pin,
      right,
      t,
      toggleMermaid,
      view.fit,
    ],
  )

  // ---------- Keyboard shortcuts & layered Escape ----------

  const keyStateRef = useRef({
    editMode,
    tool,
    page,
    drawing,
    camera,
    size,
    selectedIdsList,
    selectedEdgeKey,
    activeInline,
    pointMenu,
    draft,
    openThread,
    spot,
    heldNodeIdsOnPage,
  })
  useEffect(() => {
    keyStateRef.current = {
      editMode,
      tool,
      page,
      drawing,
      camera,
      size,
      selectedIdsList,
      selectedEdgeKey,
      activeInline,
      pointMenu,
      draft,
      openThread,
      spot,
      heldNodeIdsOnPage,
    }
  })

  const keyActionsRef = useRef({
    handleUndo,
    handleRedo,
    handleDelete,
    handleDuplicate,
    handleAddNodeAt,
    handleClickPort,
    openInlineNode,
    openInlineEdge,
    setNodesSelected,
    setEdgeSelected,
    letGo,
    commitPage,
    warnHeld,
    view,
    boundsOfIds,
  })
  useEffect(() => {
    keyActionsRef.current = {
      handleUndo,
      handleRedo,
      handleDelete,
      handleDuplicate,
      handleAddNodeAt,
      handleClickPort,
      openInlineNode,
      openInlineEdge,
      setNodesSelected,
      setEdgeSelected,
      letGo,
      commitPage,
      warnHeld,
      view,
      boundsOfIds,
    }
  })

  useEffect(() => {
    const isFocusedHere = (): boolean => {
      const root = stage?.closest<HTMLElement>('.avs-main, .avs-pane') ?? stage
      if (!root) return false
      const active = document.activeElement
      return isFocusWithinArtifactViewer({
        where: root.classList.contains('avs-main') ? 'main' : 'panel',
        hasActive: active !== null,
        activeIsBody: active === document.body,
        activeInsideViewer: active !== null && root.contains(active),
      })
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (event.isComposing || event.keyCode === 229) return

      const s = keyStateRef.current
      const act = keyActionsRef.current

      // Space holds temporary Hand pan in Edit mode (never hijacking focused buttons or inputs).
      if (
        event.code === 'Space' &&
        s.editMode &&
        !s.activeInline &&
        !isEditableTarget(event.target) &&
        !isUiButtonTarget(event.target) &&
        isFocusedHere()
      ) {
        event.preventDefault()
        setSpacePan(true)
        return
      }

      // Layered Escape (bubble phase, after capture-phase gesture cancel and inline/menu Escape):
      // typing -> menu -> comment draft/thread -> selection -> non-select tool -> right card (viewer).
      if (event.key === 'Escape') {
        if (!isFocusedHere() && !s.draft && !s.openThread) return
        if (s.activeInline || s.pointMenu) return
        if (s.draft) {
          event.preventDefault()
          setDraft(null)
          return
        }
        if (s.openThread) {
          event.preventDefault()
          setOpenThread(null)
          return
        }
        if (s.spot) {
          event.preventDefault()
          setLanded(s.spot.seq)
          return
        }
        if (s.selectedIdsList.length > 0 || s.selectedEdgeKey !== null) {
          event.preventDefault()
          act.setNodesSelected([])
          return
        }
        if (s.editMode && s.tool !== 'select') {
          event.preventDefault()
          setTool('select')
          return
        }
        return
      }

      if (s.activeInline || s.pointMenu || isEditableTarget(event.target)) return
      if (!isFocusedHere()) return

      const mod = event.metaKey || event.ctrlKey
      const lower = event.key.toLowerCase()

      // Zoom shortcuts: Shift+1 (fit all), Shift+2 (fit selection).
      if (event.shiftKey && !mod && !event.altKey) {
        if (event.code === 'Digit1' || event.key === '!') {
          event.preventDefault()
          act.view.fit()
          return
        }
        if (event.code === 'Digit2' || event.key === '@') {
          const box = act.boundsOfIds(s.selectedIdsList)
          if (box) {
            event.preventDefault()
            act.view.show(box)
            return
          }
        }
      }

      if (!s.editMode) return

      // Undo / Redo.
      if (mod && !event.altKey && lower === 'z') {
        event.preventDefault()
        if (event.shiftKey) act.handleRedo()
        else act.handleUndo()
        return
      }
      if (event.ctrlKey && !event.metaKey && !event.altKey && lower === 'y') {
        event.preventDefault()
        act.handleRedo()
        return
      }
      // Select all non-lane nodes.
      if (mod && !event.altKey && !event.shiftKey && lower === 'a') {
        event.preventDefault()
        act.setNodesSelected(s.drawing.nodes.map((d) => d.node.id))
        return
      }
      // Duplicate.
      if (mod && !event.altKey && !event.shiftKey && lower === 'd') {
        if (s.selectedIdsList.length > 0) {
          event.preventDefault()
          act.handleDuplicate()
        }
        return
      }

      // Delete / Backspace.
      if (
        (event.key === 'Backspace' || event.key === 'Delete') &&
        !mod &&
        !event.altKey &&
        (s.selectedIdsList.length > 0 || s.selectedEdgeKey !== null)
      ) {
        event.preventDefault()
        act.handleDelete()
        return
      }

      // Single-letter tool shortcuts in Edit mode (V is Select, not View mode!).
      if (!mod && !event.altKey && !event.shiftKey) {
        const toolMap: Record<string, DiagramTool> = {
          v: 'select',
          h: 'hand',
          r: 'step',
          d: 'decision',
          o: 'start-end',
          b: 'data',
          t: 'text',
          n: 'note',
          l: 'lane',
        }
        const nextTool = toolMap[lower]
        if (nextTool) {
          event.preventDefault()
          setTool(nextTool)
          if (nextTool !== 'select' && nextTool !== 'hand') {
            act.setNodesSelected([])
          }
          return
        }
      }

      // Enter: never hijack a focused UI button!
      if (event.key === 'Enter' && !mod && !event.altKey && !event.shiftKey) {
        if (isUiButtonTarget(event.target)) return
        if (s.tool !== 'select' && s.tool !== 'hand' && s.camera && s.size) {
          event.preventDefault()
          // Place at viewport center, nudging slightly if overlapping an existing node.
          let cx = (s.size.width / 2 - s.camera.x) / s.camera.z
          let cy = (s.size.height / 2 - s.camera.y) / s.camera.z
          const { w, h } = SHAPE_DEFAULTS[s.tool]
          const solids = s.drawing.nodes.map((d) => d.node)
          for (let tries = 0; tries < 12; tries++) {
            const box: Box = { x: cx - w / 2, y: cy - h / 2, w, h }
            if (!solids.some((other) => touch(box, other))) break
            cx += 36
            cy += 36
          }
          act.handleAddNodeAt(s.tool, { center: { x: cx, y: cy } })
          return
        }
        if (s.selectedIdsList.length === 1) {
          event.preventDefault()
          act.openInlineNode(s.selectedIdsList[0]!)
          return
        }
        if (s.selectedEdgeKey) {
          event.preventDefault()
          act.openInlineEdge(s.selectedEdgeKey)
          return
        }
      }

      // Tab / Shift+Tab for keyboard-only chaining and branch backtracking.
      if (event.key === 'Tab' && !mod && !event.altKey && !isUiButtonTarget(event.target)) {
        if (!event.shiftKey) {
          if (s.selectedIdsList.length === 1) {
            const node = s.page.nodes.find((n) => n.id === s.selectedIdsList[0])
            if (node && isFlowShape(node.shape)) {
              event.preventDefault()
              const side = defaultChainSide(s.page, lastChainSideRef.current)
              act.handleClickPort(node.id, side, 'step')
              return
            }
          } else if (s.selectedIdsList.length === 0 && s.selectedEdgeKey === null) {
            const flow = s.drawing.nodes.map((d) => d.node).filter((n) => isFlowShape(n.shape))
            event.preventDefault()
            if (flow.length > 0) {
              const ordered = readingOrder(
                flow.map((n) => ({ id: n.id, x: n.x, y: n.y, width: n.w, height: n.h })),
              )
              const firstId = ordered[0]!.id
              act.setNodesSelected([firstId])
              const firstNode = flow.find((n) => n.id === firstId)
              if (firstNode) act.view.show(firstNode)
            } else if (s.camera && s.size) {
              act.handleAddNodeAt('step', {
                center: {
                  x: (s.size.width / 2 - s.camera.x) / s.camera.z,
                  y: (s.size.height / 2 - s.camera.y) / s.camera.z,
                },
              })
            }
            return
          }
        } else if (s.selectedIdsList.length === 1) {
          // Shift+Tab steps back to the upstream parent (or previous node in reading order) to branch cleanly.
          const currentId = s.selectedIdsList[0]!
          const incoming = s.page.edges.find((e) => e.to === currentId)
          let targetId: string | null = incoming?.from ?? null
          if (!targetId) {
            const ordered = readingOrder(
              s.drawing.nodes.map((d) => ({
                id: d.node.id,
                x: d.node.x,
                y: d.node.y,
                width: d.node.w,
                height: d.node.h,
              })),
            )
            const idx = ordered.findIndex((item) => item.id === currentId)
            if (idx > 0) targetId = ordered[idx - 1]!.id
          }
          if (targetId) {
            event.preventDefault()
            act.setNodesSelected([targetId])
            const targetNode = s.drawing.nodes.find((d) => d.node.id === targetId)?.node
            if (targetNode) act.view.show(targetNode)
            return
          }
        }
      }

      // Alt+Arrow jumps spatially to the nearest node in that direction.
      if (event.altKey && !mod && event.key.startsWith('Arrow') && s.selectedIdsList.length === 1) {
        const next = nodeTowards(
          s.drawing.nodes.map((d) => d.node),
          s.selectedIdsList[0]!,
          event.key,
        )
        if (next) {
          event.preventDefault()
          act.setNodesSelected([next.id])
          act.view.show(next)
        }
        return
      }

      // Arrow / Shift+Arrow nudges selected nodes (4px / 40px).
      if (
        !mod &&
        !event.altKey &&
        event.key.startsWith('Arrow') &&
        s.selectedIdsList.length > 0 &&
        !isArrowWidgetTarget(event.target)
      ) {
        const step = event.shiftKey ? NUDGE_SHIFT_PX : NUDGE_PX
        const delta = {
          ArrowLeft: [-step, 0],
          ArrowRight: [step, 0],
          ArrowUp: [0, -step],
          ArrowDown: [0, step],
        }[event.key]
        if (delta) {
          event.preventDefault()
          const editableIds = s.selectedIdsList.filter((nodeId) => !s.heldNodeIdsOnPage.has(nodeId))
          if (editableIds.length === 0) {
            act.warnHeld()
            return
          }
          act.commitPage(moveNodes(s.page, editableIds, delta[0]!, delta[1]!))
        }
      }
    }

    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space') setSpacePan(false)
    }
    const onBlur = () => setSpacePan(false)

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [stage])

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
    for (const each of threads) {
      for (const node of each.ids) {
        const key = nodeKey(each.page, node)
        out.set(key, (out.get(key) ?? 0) + 1)
      }
      out.set(each.page, (out.get(each.page) ?? 0) + 1)
    }
    return out
  }, [threads])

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

  const popAt = (box: Box) => {
    if (!camera || !size) return {}
    const { left, top, height } = onScreen(box, camera)
    const width = Math.min(POP_WIDTH, size.width - 32)
    const x = Math.max(insets.left + 8, Math.min(left, size.width - insets.right - width - 8))
    const below = top + height + 8
    return below < size.height * 0.62 || top < size.height * 0.4
      ? { left: x, top: Math.max(8, Math.min(below, size.height - 180)) }
      : { left: x, bottom: Math.max(56, size.height - top + 8) }
  }
  const draftBox = draftHere ? boundsOfIds(draftHere.ids) : null

  // Slide page gently sideways if the right card covers the selected element.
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

  // Floating context bar anchor when nodes or an edge are selected.
  const ctxAnchor = useMemo<ScreenAnchor | null>(() => {
    if (commenting || gestureBusy || activeInline || pointMenu || !camera || !size) return null
    if (selectedDrawnEdge) {
      const mid = selectedDrawnEdge.label
        ? {
            x: selectedDrawnEdge.label.x + selectedDrawnEdge.label.w / 2,
            y: selectedDrawnEdge.label.y + selectedDrawnEdge.label.h / 2,
          }
        : selectedDrawnEdge.points[Math.floor(selectedDrawnEdge.points.length / 2)]!
      return {
        left: mid.x * camera.z + camera.x,
        top: mid.y * camera.z + camera.y,
        width: 0,
        height: 0,
        pad: 16,
      }
    }
    if (selectedIdsList.length === 0) return null
    // Hide context bar if single selected node is held by an agent (Properties card / flag explains it).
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
    editMode,
    gestureBusy,
    heldNodeIdsOnPage,
    pointMenu,
    selectedDrawnEdge,
    selectedIdsList,
    size,
  ])

  // Agent holding the currently selected node (if any), for Properties card.
  const selectedHeldAgent: DiagramHeldAgent | null =
    selectedIdsList.length === 1 ? (heldOnPage.get(selectedIdsList[0]!) ?? null) : null

  // Held / writing boxes on the current page (deduplicated with follow).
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
            {pins.map(({ thread, n, box }, i) => {
              const { left, top, width } = onScreen(box, camera)
              const before = pins
                .slice(0, i)
                .filter((p) => p.box.x + p.box.w === box.x + box.w && p.box.y === box.y).length
              const active = openThread === thread.id
              return (
                <button
                  key={thread.id}
                  type="button"
                  data-over=""
                  className="ads-pin"
                  data-active={active || undefined}
                  style={{ left: left + width - PIN / 2 - before * (PIN + 2), top: top - PIN / 2 }}
                  aria-label={t('doc.pin', { number: n })}
                  aria-expanded={active}
                  onClick={() => {
                    setDraft(null)
                    setOpenThread(active ? null : thread.id)
                  }}
                >
                  {n}
                </button>
              )
            })}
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
