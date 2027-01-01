import { useId, useMemo } from 'react'
import { useDraggable } from '@dnd-kit/react'
import { create } from 'zustand'
import type { SessionSummary } from '@shared/agent-host'
import { computeLiftedRowTop, SIDEBAR_ROW_SHIFT_PX } from '@shared/sidebar-reorder-shift'
import { emitAppEvent } from '@renderer/app/events'
import {
  evaluateSessionsForComposer,
  findMountedComposers,
  type MountedComposerTarget,
} from '@renderer/features/session/composer/composer-targets'
import type { AddSessionMentionInput } from '@renderer/features/session/composer/session-mentions'
import { i18n } from '@renderer/lib/i18n'
import { clearSelection, useSessionSelection } from '@renderer/stores/session-selection'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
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
import {
  clearPinDragHover,
  finishPinDrag,
  startSessionOrTaskPinDrag,
  updatePinDragPointer,
} from '@renderer/features/sidebar/pin-drag-drop'
import {
  finishMoveDrag,
  startSessionMoveDrag,
  updateMoveDragPointer,
  useMoveDragStore,
} from '@renderer/features/sidebar/move-drag-drop'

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

export interface EligibleComposerRing {
  draft: string
  paneId: string | null
  rect: Box
}

export interface SessionComposerDrop {
  draft: string
  paneId: string | null
  rect: Box
  refs: AddSessionMentionInput[]
}

export interface SessionComposerBlocked {
  reason: string
  x: number
  y: number
}

export interface SessionComposerSettling {
  id: number
  draft: string
  paneId: string | null
  title: string
  count: number
  fromX: number
  fromY: number
  beforeChips: Set<Element>
}

interface SessionDragStore {
  dragging: SessionDragData | null
  /** Where the drop would go, and the room the hint covers, in the window's coordinates. */
  drop: { place: Place; box: Box } | null
  /** True while a sidebar-sortable drag stays inside the sidebar (hides the floating split chip). */
  overSidebar: boolean
  /** Dragged session ids (supports multi-select sidebar drags). */
  dragSessionIds: string[]
  /** Display title of the primary dragged session (used in composer ring badge & chip). */
  dragTitle: string
  /** All mounted composers that can accept the dragged session(s). */
  eligibleComposers: EligibleComposerRing[]
  /** Eligible composer currently hovered by the pointer (wins over split-view drop zones). */
  composerDrop: SessionComposerDrop | null
  /** Ineligible composer currently hovered by the pointer (shows cursor reason tooltip). */
  composerBlocked: SessionComposerBlocked | null
  /** Post-drop settle glide into the newly inserted session chip. */
  composerSettling: SessionComposerSettling | null
}

export const useSessionDragStore = create<SessionDragStore>()(() => ({
  dragging: null,
  drop: null,
  overSidebar: false,
  dragSessionIds: [],
  dragTitle: '',
  eligibleComposers: [],
  composerDrop: null,
  composerBlocked: null,
  composerSettling: null,
}))

const COMPOSER_HIT_PAD = 8
let sessionSettlingSeq = 0
let lastPointer = { x: 0, y: 0 }

export function clearSessionComposerSettling(id: number): void {
  useSessionDragStore.setState((s) =>
    s.composerSettling?.id === id ? { composerSettling: null } : s,
  )
}

function pointInBox(point: { x: number; y: number }, box: Box, pad = 0): boolean {
  return (
    point.x >= box.left - pad &&
    point.x <= box.right + pad &&
    point.y >= box.top - pad &&
    point.y <= box.bottom + pad
  )
}

function toBox(rect: DOMRect): Box {
  return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
}

function translateKey(key: string, options?: Record<string, unknown>): string {
  return String(i18n.t(key as never, options as never))
}

function resolveDraggedSessions(data: SessionDragData): {
  ids: string[]
  summaries: SessionSummary[]
  title: string
} {
  if (data.paneId || !data.sessionId) return { ids: [], summaries: [], title: '' }
  const selected = useSessionSelection.getState().ids
  const ids =
    selected.length > 1 && selected.includes(data.sessionId) ? [...selected] : [data.sessionId]
  const byId = useSessionsStore.getState().byId
  const summaries = ids
    .map((id) => byId[id])
    .filter((summary): summary is SessionSummary => Boolean(summary))
  const primary = byId[data.sessionId] ?? summaries[0]
  const title = primary ? sessionTitle(primary) : ''
  return { ids, summaries, title }
}

interface EvaluatedComposers {
  eligible: (EligibleComposerRing & { element: HTMLElement; refs: AddSessionMentionInput[] })[]
  blocked: { rect: Box; reason: string }[]
}

function evaluateMountedComposersForDrag(summaries: readonly SessionSummary[]): EvaluatedComposers {
  if (summaries.length === 0) return { eligible: [], blocked: [] }
  const mounted: MountedComposerTarget[] = findMountedComposers()
  const eligible: EvaluatedComposers['eligible'] = []
  const blocked: EvaluatedComposers['blocked'] = []
  for (const target of mounted) {
    const res = evaluateSessionsForComposer(summaries, target, translateKey)
    const box = toBox(target.rect)
    if (res.ok) {
      eligible.push({
        draft: target.draft,
        paneId: target.paneId,
        rect: box,
        element: target.element,
        refs: res.refs,
      })
    } else {
      blocked.push({ rect: box, reason: res.message })
    }
  }
  return { eligible, blocked }
}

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

/** A sidebar workflow task row as a drag source for in-group reordering and pinning. */
export function useTaskDragSource(
  taskId: string,
  sortGroupKey: string | undefined,
  disabled = false,
) {
  const instanceId = useId()
  const draggableId = `task:${taskId}:${instanceId}`
  const data = useMemo<SessionDragData>(
    () =>
      sortGroupKey
        ? { rowId: taskId, groupKey: sortGroupKey, draggableId }
        : { rowId: taskId, draggableId },
    [taskId, sortGroupKey, draggableId],
  )
  const draggable = useDraggable({
    id: draggableId,
    data,
    disabled,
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

function sameRings(
  a: readonly EligibleComposerRing[],
  b: readonly EligibleComposerRing[],
): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!
    const y = b[i]!
    if (
      x.draft !== y.draft ||
      x.paneId !== y.paneId ||
      Math.abs(x.rect.left - y.rect.left) > 0.5 ||
      Math.abs(x.rect.top - y.rect.top) > 0.5 ||
      Math.abs(x.rect.right - y.rect.right) > 0.5 ||
      Math.abs(x.rect.bottom - y.rect.bottom) > 0.5
    ) {
      return false
    }
  }
  return true
}

function setSessionDragState(
  dragging: SessionDragData | null,
  nextDrop: { place: Place; box: Box } | null,
  overSidebar: boolean,
  composerState?: {
    dragSessionIds: string[]
    dragTitle: string
    eligibleComposers: EligibleComposerRing[]
    composerDrop: SessionComposerDrop | null
    composerBlocked: SessionComposerBlocked | null
  },
): void {
  const prev = useSessionDragStore.getState()
  const drop = sameDrop(prev.drop, nextDrop) ? prev.drop : nextDrop
  const eligibleComposers = composerState
    ? sameRings(prev.eligibleComposers, composerState.eligibleComposers)
      ? prev.eligibleComposers
      : composerState.eligibleComposers
    : prev.eligibleComposers
  const composerDrop = composerState ? composerState.composerDrop : null
  const composerBlocked = composerState ? composerState.composerBlocked : null
  const dragSessionIds = composerState ? composerState.dragSessionIds : prev.dragSessionIds
  const dragTitle = composerState ? composerState.dragTitle : prev.dragTitle
  if (
    prev.dragging === dragging &&
    prev.drop === drop &&
    prev.overSidebar === overSidebar &&
    prev.eligibleComposers === eligibleComposers &&
    prev.composerDrop === composerDrop &&
    prev.composerBlocked === composerBlocked &&
    prev.dragTitle === dragTitle
  ) {
    return
  }
  useSessionDragStore.setState({
    dragging,
    drop,
    overSidebar,
    dragSessionIds,
    dragTitle,
    eligibleComposers,
    composerDrop,
    composerBlocked,
  })
}

let activeComposerElement: HTMLElement | null = null

function updateDragPointer(data: SessionDragData, point: { x: number; y: number }): void {
  lastPointer = point
  reportSidebarDragPointerY(point.y)
  if (!data.paneId) {
    updatePinDragPointer(point)
    // A project row in Pinned is a place to move to, not the zone that pins.
    if (updateMoveDragPointer(point)) clearPinDragHover()
  }
  const draggableId = data.draggableId ?? ''

  // Sidebar session drags check mounted composers first: over a composer, the composer always
  // wins over split-view drop zones.
  const dragged = resolveDraggedSessions(data)
  const evaluated = evaluateMountedComposersForDrag(dragged.summaries)
  const rings: EligibleComposerRing[] = evaluated.eligible.map(({ draft, paneId, rect }) => ({
    draft,
    paneId,
    rect,
  }))
  const hitEligible = evaluated.eligible.find((item) =>
    pointInBox(point, item.rect, COMPOSER_HIT_PAD),
  )
  if (hitEligible) {
    activeComposerElement = hitEligible.element
    setSidebarReorderState(
      data.groupKey && data.rowId
        ? { groupKey: data.groupKey, rowId: data.rowId, draggableId }
        : null,
      null,
      undefined,
      null,
    )
    setSessionDragState(data, null, false, {
      dragSessionIds: dragged.ids,
      dragTitle: dragged.title,
      eligibleComposers: rings,
      composerDrop: {
        draft: hitEligible.draft,
        paneId: hitEligible.paneId,
        rect: hitEligible.rect,
        refs: hitEligible.refs,
      },
      composerBlocked: null,
    })
    return
  }

  activeComposerElement = null
  const hitBlocked = evaluated.blocked.find((item) =>
    pointInBox(point, item.rect, COMPOSER_HIT_PAD),
  )
  if (hitBlocked) {
    setSidebarReorderState(
      data.groupKey && data.rowId
        ? { groupKey: data.groupKey, rowId: data.rowId, draggableId }
        : null,
      null,
      undefined,
      null,
    )
    setSessionDragState(data, null, false, {
      dragSessionIds: dragged.ids,
      dragTitle: dragged.title,
      eligibleComposers: rings,
      composerDrop: null,
      composerBlocked: { reason: hitBlocked.reason, x: point.x, y: point.y },
    })
    return
  }

  const composerIdle = {
    dragSessionIds: dragged.ids,
    dragTitle: dragged.title,
    eligibleComposers: rings,
    composerDrop: null,
    composerBlocked: null,
  }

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
    setSessionDragState(data, drop, false, composerIdle)
    return
  }
  if ((data.groupKey && data.rowId) || activeSidebarSnapshot) {
    const overSidebar = data.groupKey
      ? isPointOverSidebar(data.groupKey, point)
      : isPointOverSidebarElement(activeSidebarSnapshot?.sidebarElement ?? null, point)
    if (overSidebar) {
      if (data.groupKey && data.rowId) {
        // Over a project the session can move to, its own list holds still.
        const { target, shifts } =
          useMoveDragStore.getState().overKey !== null
            ? { target: null, shifts: undefined }
            : reorderTargetUnderPointer(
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
      setSessionDragState(data, null, true, composerIdle)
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
    setSessionDragState(data, null, false, composerIdle)
    return
  }
  setSidebarReorderState(null, null, undefined, null)
  setSessionDragState(data, null, false, composerIdle)
}

/** Opens the drag: tracks sidebar reordering while inside the sidebar, or split drop over panes. */
export function dragStarted(
  data: SessionDragData,
  point: { x: number; y: number },
  initialPoint?: { x: number; y: number },
  sourceElement?: HTMLElement | null,
): void {
  cancelSidebarSettle()
  if (!data.paneId) {
    startSessionOrTaskPinDrag(data.sessionId, data.rowId)
    startSessionMoveDrag(data.sessionId, resolveDraggedSessions(data).ids.length)
  }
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

/** Ends the drag, committing a composer reference drop, sidebar reorder, or split drop. */
export function dragEnded(canceled: boolean): { data: SessionDragData; place: Place } | null {
  const { dragging, drop, overSidebar, composerDrop, composerBlocked, dragTitle, dragSessionIds } =
    useSessionDragStore.getState()
  const { target: reorderTarget, lifted } = useSidebarReorderStore.getState()
  const snapshot = lifted ?? (overSidebar ? activeSidebarSnapshot : null)
  const fromTop = snapshot
    ? computeLiftedRowTop(readSidebarDragPointerY(), snapshot.grabOffsetY)
    : 0
  const composerEl = activeComposerElement
  activeComposerElement = null
  // Read before the composer's drop, which wins over a project row it covers.
  const movedOnProject = finishMoveDrag(
    canceled || !dragging || !!composerDrop || !!composerBlocked,
  )
  // Let go on a project to move to, the session is not pinned as well.
  if (movedOnProject) finishPinDrag(true)
  activeSidebarSnapshot = null
  useOverlayStore.getState().set(DRAG_LAYER, false)
  if (typeof document !== 'undefined') {
    delete document.body.dataset.sidebarSorting
  }

  if (!canceled && dragging && composerDrop) {
    const beforeChips = new Set<Element>(
      composerEl ? composerEl.querySelectorAll('[data-chip]') : [],
    )
    if (dragSessionIds.length > 1) clearSelection()
    emitAppEvent({
      kind: 'session-into-composer',
      draft: composerDrop.draft,
      paneId: composerDrop.paneId,
      sessions: composerDrop.refs,
    })
    clearSidebarReorderState()
    const settling: SessionComposerSettling | null = prefersReducedMotion()
      ? null
      : {
          id: ++sessionSettlingSeq,
          draft: composerDrop.draft,
          paneId: composerDrop.paneId,
          title: dragTitle,
          count: composerDrop.refs.length,
          fromX: lastPointer.x,
          fromY: lastPointer.y,
          beforeChips,
        }
    useSessionDragStore.setState({
      dragging: null,
      drop: null,
      overSidebar: false,
      dragSessionIds: [],
      dragTitle: '',
      eligibleComposers: [],
      composerDrop: null,
      composerBlocked: null,
      composerSettling: settling,
    })
    return null
  }

  useSessionDragStore.setState({
    dragging: null,
    drop: null,
    overSidebar: false,
    dragSessionIds: [],
    dragTitle: '',
    eligibleComposers: [],
    composerDrop: null,
    composerBlocked: null,
  })

  if (!canceled && dragging && composerBlocked) {
    finishPinDrag(true)
    clearSidebarReorderState()
    return null
  }

  if (dragging && !dragging.paneId && finishPinDrag(canceled)) {
    clearSidebarReorderState()
    return null
  }

  if (movedOnProject) {
    clearSidebarReorderState()
    return null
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
