import { useId, useMemo } from 'react'
import { useDraggable } from '@dnd-kit/react'
import { create } from 'zustand'
import { computeLiftedRowTop, SIDEBAR_ROW_SHIFT_PX } from '@shared/sidebar-reorder-shift'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useOverlayStore } from '@renderer/stores/overlays'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { useViewStore } from '@renderer/stores/view'
import {
  allPanes,
  dropBase,
  dropPlace,
  edgeShare,
  findPane,
  paneWithSession,
  type Box,
  type Layout,
  type PaneView,
  type Place,
} from './layout'

import {
  cancelSidebarSettle,
  captureSidebarLiftedRow,
  clearSidebarReorderState,
  commitSidebarReorder,
  isPointOverSidebar,
  isPointOverSidebarElement,
  readSidebarDragPointerY,
  reorderTargetUnderPointer,
  reportSidebarDragPointerY,
  setSidebarReorderState,
  startSidebarSettle,
  useSidebarReorderStore,
  type SidebarLiftedRowSnapshot,
} from './sidebar-reorder'

// Dragging a session into the split or reordering a row within its sidebar group:
// sidebar rows carry both a session (for split view) and a group/row identity (for in-group
// reordering), switching seamlessly by pointer region.

export interface SessionDragData {
  /** Session ID when the dragged row represents a session that can open in a split pane. */
  sessionId?: string
  /** Row ID inside a sortable sidebar group (session ID or task ID). */
  rowId?: string
  /** Sidebar group key identifying the registered sortable list, when reorderable. */
  groupKey?: string
  /** Unique draggable ID of the mounted row instance, separating duplicate rows across groups. */
  draggableId?: string
  /** The pane the drag starts in, for a pane's title; none for a sidebar row. */
  paneId?: string
}

// While a drag runs it counts as an overlay, so the browser pane shows the still of its page.
export const DRAG_LAYER = 'split-drag'

const paneElements = new Map<string, HTMLElement>()
let splitElement: HTMLElement | null = null
let activeSidebarSnapshot: SidebarLiftedRowSnapshot | null = null

export function registerPaneBox(paneId: string, element: HTMLElement | null): void {
  if (element) paneElements.set(paneId, element)
  else paneElements.delete(paneId)
}

export function registerSplitBox(element: HTMLElement | null): void {
  splitElement = element
}

/** The split's box as it is now, for what a side of it can take. */
export function splitSize(): { width: number; height: number } | null {
  if (!splitElement) return null
  const { width, height } = splitElement.getBoundingClientRect()
  return { width, height }
}

interface SessionDragStore {
  dragging: SessionDragData | null
  /** Where the drop would go, and the room the hint covers, in the window's coordinates. */
  drop: { place: Place; box: Box } | null
  /** True while a sidebar-sortable drag stays inside the sidebar (hides the floating split chip). */
  overSidebar: boolean
}

export const useSessionDragStore = create<SessionDragStore>()(() => ({
  dragging: null,
  drop: null,
  overSidebar: false,
}))

const rectOf = (element: Element): Box => {
  const { left, top, right, bottom } = element.getBoundingClientRect()
  return { left, top, right, bottom }
}

/** The pane the dragged session shows in: the pane whose title it is, or its row's session's. */
function fromPane(layout: Layout, data: SessionDragData): string | null {
  if (data.paneId) return findPane(layout, data.paneId) ? data.paneId : null
  return data.sessionId ? (paneWithSession(layout, data.sessionId)?.id ?? null) : null
}

/**
 * The room the hint covers: half the pane on that side, or the pane; at the split's edge, the
 * strip of its whole side that the new pane takes.
 */
function hintBox(
  base: Layout,
  place: Place,
  area: Box,
  measured: readonly (Box & { paneId: string })[],
): Box | null {
  if (place.paneId === null) {
    const share = edgeShare(base, place.side)
    const width = (area.right - area.left) * share
    const height = (area.bottom - area.top) * share
    if (place.side === 'left') return { ...area, right: area.left + width }
    if (place.side === 'right') return { ...area, left: area.right - width }
    if (place.side === 'top') return { ...area, bottom: area.top + height }
    return { ...area, top: area.bottom - height }
  }
  const match = measured.find((entry) => entry.paneId === place.paneId)
  const own = match ? null : paneElements.get(place.paneId)
  if (!match && !own) return null
  const box: Box = match
    ? { left: match.left, top: match.top, right: match.right, bottom: match.bottom }
    : rectOf(own!)
  const middleX = (box.left + box.right) / 2
  const middleY = (box.top + box.bottom) / 2
  if (place.side === 'left') return { ...box, right: middleX }
  if (place.side === 'right') return { ...box, left: middleX }
  if (place.side === 'top') return { ...box, bottom: middleY }
  if (place.side === 'bottom') return { ...box, top: middleY }
  return box
}

/** The place under the pointer, and the room the hint covers; null outside or over its own pane. */
export function placeUnderPointer(
  data: SessionDragData,
  point: { x: number; y: number },
): { place: Place; box: Box } | null {
  if (!data.sessionId) return null
  if (!splitElement) return null
  const area = rectOf(splitElement)
  if (
    point.x < area.left ||
    point.x >= area.right ||
    point.y < area.top ||
    point.y >= area.bottom
  ) {
    return null
  }
  const { layout, visiblePanes } = useViewStore.getState()
  const from = fromPane(layout, data)
  const shown = visiblePanes.length ? visiblePanes : allPanes(layout).map((pane) => pane.id)
  const measured = shown.flatMap((paneId) => {
    const element = paneElements.get(paneId)
    return element && findPane(layout, paneId) ? [{ paneId, ...rectOf(element) }] : []
  })
  const place = dropPlace(point, measured, layout, from, area)
  if (!place) return null
  const box = hintBox(dropBase(layout, from), place, area, measured)
  return box ? { place, box } : null
}

/** The view a dragged session opens, for its drop. */
export function viewOf(data: SessionDragData): PaneView | null {
  if (!data.sessionId) return null
  const summary = useSessionsStore.getState().byId[data.sessionId]
  return summary
    ? { kind: 'session', sessionId: summary.id, projectPath: summary.projectPath }
    : null
}

/** A sidebar session row as a drag source, supporting both in-group reorder and split-view drop. */
export function useSessionDragSource(sessionId: string, disabled = false, sortGroupKey?: string) {
  // A session can appear in more than one sidebar group at once (such as Needs you and its
  // project), so each mounted row needs its own draggable id in SplitDragProvider.
  const instanceId = useId()
  const draggableId = `session:${sessionId}:${instanceId}`
  const data = useMemo<SessionDragData>(
    () =>
      sortGroupKey
        ? { sessionId, rowId: sessionId, groupKey: sortGroupKey, draggableId }
        : { sessionId, draggableId },
    [sessionId, sortGroupKey, draggableId],
  )
  const draggable = useDraggable({ id: draggableId, data, disabled })
  return { ...draggable, draggableId }
}

/** A sidebar workflow task row as a drag source for in-group reordering. */
export function useTaskDragSource(
  taskId: string,
  sortGroupKey: string | undefined,
  disabled = false,
) {
  const instanceId = useId()
  const draggableId = `task:${taskId}:${instanceId}`
  const data = useMemo<SessionDragData>(
    () => (sortGroupKey ? { rowId: taskId, groupKey: sortGroupKey, draggableId } : { draggableId }),
    [taskId, sortGroupKey, draggableId],
  )
  const draggable = useDraggable({
    id: draggableId,
    data,
    disabled: disabled || !sortGroupKey,
  })
  return { ...draggable, draggableId }
}

/** A session pane's title as a drag source, for moving the pane. */
export function usePaneDragSource(paneId: string, sessionId: string, disabled = false) {
  const data = useMemo<SessionDragData>(() => ({ sessionId, paneId }), [paneId, sessionId])
  return useDraggable({ id: `pane:${paneId}`, data, disabled })
}

function sameDrop(
  a: { place: Place; box: Box } | null,
  b: { place: Place; box: Box } | null,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.place.paneId === b.place.paneId &&
    a.place.side === b.place.side &&
    a.box.left === b.box.left &&
    a.box.top === b.box.top &&
    a.box.right === b.box.right &&
    a.box.bottom === b.box.bottom
  )
}

function setSessionDragState(
  dragging: SessionDragData | null,
  nextDrop: { place: Place; box: Box } | null,
  overSidebar: boolean,
): void {
  const prev = useSessionDragStore.getState()
  const drop = sameDrop(prev.drop, nextDrop) ? prev.drop : nextDrop
  if (prev.dragging === dragging && prev.drop === drop && prev.overSidebar === overSidebar) {
    return
  }
  useSessionDragStore.setState({ dragging, drop, overSidebar })
}

function updateDragPointer(data: SessionDragData, point: { x: number; y: number }): void {
  reportSidebarDragPointerY(point.y)
  const draggableId = data.draggableId ?? ''
  const drop = placeUnderPointer(data, point)
  if (drop) {
    setSidebarReorderState(
      data.groupKey && data.rowId
        ? { groupKey: data.groupKey, rowId: data.rowId, draggableId }
        : null,
      null,
      undefined,
      null,
    )
    setSessionDragState(data, drop, false)
    return
  }
  if ((data.groupKey && data.rowId) || activeSidebarSnapshot) {
    const overSidebar = data.groupKey
      ? isPointOverSidebar(data.groupKey, point)
      : isPointOverSidebarElement(activeSidebarSnapshot?.sidebarElement ?? null, point)
    if (overSidebar) {
      if (data.groupKey && data.rowId) {
        const { target, shifts } = reorderTargetUnderPointer(
          data.groupKey,
          data.rowId,
          point,
          activeSidebarSnapshot?.shiftStepPx ?? SIDEBAR_ROW_SHIFT_PX,
        )
        setSidebarReorderState(
          { groupKey: data.groupKey, rowId: data.rowId, draggableId },
          target,
          shifts,
          activeSidebarSnapshot,
        )
      } else {
        setSidebarReorderState(null, null, undefined, activeSidebarSnapshot)
      }
      setSessionDragState(data, null, true)
      return
    }
    setSidebarReorderState(
      data.groupKey && data.rowId
        ? { groupKey: data.groupKey, rowId: data.rowId, draggableId }
        : null,
      null,
      undefined,
      null,
    )
    setSessionDragState(data, null, false)
    return
  }
  setSidebarReorderState(null, null, undefined, null)
  setSessionDragState(data, null, false)
}

/** Opens the drag: tracks sidebar reordering while inside the sidebar, or split drop over panes. */
export function dragStarted(
  data: SessionDragData,
  point: { x: number; y: number },
  initialPoint?: { x: number; y: number },
  sourceElement?: HTMLElement | null,
): void {
  cancelSidebarSettle()
  activeSidebarSnapshot =
    !data.paneId && data.draggableId
      ? captureSidebarLiftedRow({
          draggableId: data.draggableId,
          groupKey: data.groupKey,
          rowId: data.rowId,
          sourceElement: sourceElement ?? null,
          initialPoint: initialPoint ?? point,
        })
      : null
  updateDragPointer(data, point)
  useOverlayStore.getState().set(DRAG_LAYER, true)
  if (typeof document !== 'undefined' && (data.groupKey || activeSidebarSnapshot)) {
    document.body.dataset.sidebarSorting = ''
  }
}

export function dragMoved(point: { x: number; y: number }): void {
  const { dragging } = useSessionDragStore.getState()
  if (!dragging) return
  updateDragPointer(dragging, point)
}

/** Ends the drag, committing a sidebar reorder if active, or returning a split drop to apply. */
export function dragEnded(canceled: boolean): { data: SessionDragData; place: Place } | null {
  const { dragging, drop, overSidebar } = useSessionDragStore.getState()
  const { target: reorderTarget, lifted } = useSidebarReorderStore.getState()
  const snapshot = lifted ?? (overSidebar ? activeSidebarSnapshot : null)
  const fromTop = snapshot
    ? computeLiftedRowTop(readSidebarDragPointerY(), snapshot.grabOffsetY)
    : 0
  activeSidebarSnapshot = null
  useSessionDragStore.setState({ dragging: null, drop: null, overSidebar: false })
  useOverlayStore.getState().set(DRAG_LAYER, false)
  if (typeof document !== 'undefined') {
    delete document.body.dataset.sidebarSorting
  }
  if (!canceled && dragging && reorderTarget) {
    commitSidebarReorder(reorderTarget)
    startSidebarSettle({
      snapshot,
      fromTop,
      groupKey: reorderTarget.groupKey,
      rowId: reorderTarget.rowId,
      reducedMotion: prefersReducedMotion(),
    })
    return null
  }
  if (overSidebar && snapshot) {
    startSidebarSettle({
      snapshot,
      fromTop,
      groupKey: snapshot.groupKey,
      rowId: snapshot.rowId,
      reducedMotion: prefersReducedMotion(),
    })
    return null
  }
  clearSidebarReorderState()
  if (canceled || !dragging) return null
  return drop ? { data: dragging, place: drop.place } : null
}
