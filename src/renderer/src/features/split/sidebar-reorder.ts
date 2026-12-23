import { create } from 'zustand'
import {
  computeGrabOffsetY,
  computeSidebarRowShifts,
  parseCssTranslateY,
  resolveMidpointReorderTarget,
  SIDEBAR_ROW_GAP_PX,
  SIDEBAR_ROW_HEIGHT_PX,
  SIDEBAR_ROW_SHIFT_PX,
  SIDEBAR_SORT_SETTLE_DURATION_MS,
  type SidebarReorderRowMeasurement,
} from '@shared/sidebar-reorder-shift'

export interface SidebarReorderTarget {
  groupKey: string
  rowId: string
  targetId: string
  position: 'before' | 'after'
}

export interface SidebarSortGroup {
  element: HTMLElement
  onReorder: (rowId: string, targetId: string, position: 'before' | 'after') => void
}

export interface SidebarLiftedRowSnapshot {
  /** Monotonic token keeping active-drag and drop-settle on one lifted card DOM node. */
  token: number
  /** Unique draggable ID of the specific mounted row instance being dragged. */
  draggableId: string
  /** Sortable sidebar group key when the row belongs to a reorderable list. */
  groupKey: string | null
  /** Row ID inside `groupKey` (session ID or task ID), when reorderable. */
  rowId: string | null
  /** Source `<button>` element cloned to render the 30 px lifted copy. */
  sourceElement: HTMLElement
  /** Enclosing `.ui-as-side` element for checking whether the pointer stays over the sidebar. */
  sidebarElement: HTMLElement
  /** Viewport geometry of the source row header at drag pickup. */
  left: number
  top: number
  width: number
  height: number
  /** Preserved left indent (`padding-left`) of the source row (top-level or nested sub-session). */
  paddingLeft: string
  /** Whether a theme draws the row, whose own height and style the copy keeps. */
  drawn: boolean
  /** Pointer grab offset from the top of the source row header. */
  grabOffsetY: number
  /** Vertical displacement step for sibling rows (`liHeight + gap`, 32 px for standard rows). */
  shiftStepPx: number
}

export interface SidebarSettlingRow {
  id: number
  snapshot: SidebarLiftedRowSnapshot
  /** Viewport Y where the lifted copy was released. */
  fromTop: number
  groupKey: string | null
  rowId: string | null
  fallbackTop: number
}

interface SidebarReorderStore {
  dragging: { groupKey: string; rowId: string; draggableId: string } | null
  target: SidebarReorderTarget | null
  shifts: ReadonlyMap<string, number>
  /** Group currently in its 250 ms post-drop `motion.li layout` settle window. */
  settlingGroupKey: string | null
  /** Specific mounted row instance rendered as an empty slot while lifted or settling. */
  hiddenDraggableId: string | null
  /** Active lifted row snapshot while the pointer stays over the sidebar. */
  lifted: SidebarLiftedRowSnapshot | null
  /** Post-drop lifted row settle animation into the target slot. */
  settling: SidebarSettlingRow | null
}

const sortGroups = new Map<string, SidebarSortGroup>()
const EMPTY_SHIFTS: ReadonlyMap<string, number> = new Map()

// Vertical padding beyond a list's first/last row that still resolves to a top/bottom drop.
const LIST_EDGE_SLOP_PX = 16
// Horizontal margin inside the sidebar's right edge before a drag transitions into split view.
const SIDEBAR_EDGE_SLOP_PX = 4
// Buffer beyond the 250 ms `motion.li layout` settle so sibling projections always finish cleanly.
const SETTLE_GROUP_BUFFER_MS = 40

let nextLiftedToken = 0
let nextSettleId = 0
let settlingGroupTimer: ReturnType<typeof setTimeout> | null = null
let livePointerY = 0
const pointerYListeners = new Set<(y: number) => void>()

export const useSidebarReorderStore = create<SidebarReorderStore>()(() => ({
  dragging: null,
  target: null,
  shifts: EMPTY_SHIFTS,
  settlingGroupKey: null,
  hiddenDraggableId: null,
  lifted: null,
  settling: null,
}))

/** Registers a sidebar list container so drags originating inside it can reorder its top-level rows. */
export function registerSidebarSortGroup(groupKey: string, group: SidebarSortGroup | null): void {
  if (group) sortGroups.set(groupKey, group)
  else sortGroups.delete(groupKey)
}

/** Updates the live drag pointer Y without triggering React store re-renders. */
export function reportSidebarDragPointerY(y: number): void {
  livePointerY = y
  for (const listener of pointerYListeners) listener(y)
}

export function readSidebarDragPointerY(): number {
  return livePointerY
}

export function subscribeSidebarDragPointerY(listener: (y: number) => void): () => void {
  pointerYListeners.add(listener)
  return () => {
    pointerYListeners.delete(listener)
  }
}

function sidebarBoundsOf(list: HTMLElement): DOMRect {
  const sidebar = list.closest('.ui-as-side')
  return sidebar ? sidebar.getBoundingClientRect() : list.getBoundingClientRect()
}

/** Whether `point` is still within `sidebarElement`. */
export function isPointOverSidebarElement(
  sidebarElement: HTMLElement | null,
  point: { x: number; y: number },
): boolean {
  if (!sidebarElement || !sidebarElement.isConnected) return false
  const box = sidebarElement.getBoundingClientRect()
  return point.x >= box.left - 8 && point.x <= box.right + SIDEBAR_EDGE_SLOP_PX
}

/** Whether `point` is still within the sidebar containing `groupKey`. */
export function isPointOverSidebar(groupKey: string, point: { x: number; y: number }): boolean {
  const group = sortGroups.get(groupKey)
  if (!group) return false
  const box = sidebarBoundsOf(group.element)
  return point.x >= box.left - 8 && point.x <= box.right + SIDEBAR_EDGE_SLOP_PX
}

/**
 * Captures the source sidebar row's geometry and indent so a 30 px lifted copy can track the
 * pointer vertically while the pointer remains over the sidebar.
 */
export function captureSidebarLiftedRow(params: {
  draggableId: string
  groupKey?: string
  rowId?: string
  sourceElement: HTMLElement | null
  initialPoint: { x: number; y: number }
}): SidebarLiftedRowSnapshot | null {
  const { draggableId, groupKey, rowId, sourceElement, initialPoint } = params
  if (!draggableId || !sourceElement || !sourceElement.isConnected) return null
  // Two-line 44 px activity rows stay on the floating chip instead of the 30 px sidebar row copy.
  if (sourceElement.classList.contains('kettu-activity-row__link')) return null
  const sidebarElement = sourceElement.closest<HTMLElement>('.ui-as-side')
  if (!sidebarElement || sidebarElement.hasAttribute('data-rail')) return null

  const rect = sourceElement.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return null

  const computed = getComputedStyle(sourceElement)
  const paddingLeft = sourceElement.style.paddingLeft || computed.paddingLeft || '6px'
  const grabOffsetY = computeGrabOffsetY({
    initialPointerY: initialPoint.y,
    sourceTop: rect.top,
    sourceHeight: rect.height,
  })

  const liElement = sourceElement.closest<HTMLElement>('li.kettu-sort-row')
  const liHeight = liElement ? liElement.getBoundingClientRect().height : rect.height
  const group = groupKey ? sortGroups.get(groupKey) : undefined
  const parsedGap = group ? Number.parseFloat(getComputedStyle(group.element).rowGap) : Number.NaN
  const gap = Number.isFinite(parsedGap) && parsedGap >= 0 ? parsedGap : SIDEBAR_ROW_GAP_PX
  const shiftStepPx = Math.round((liHeight > 0 ? liHeight : SIDEBAR_ROW_HEIGHT_PX) + gap)

  return {
    token: ++nextLiftedToken,
    draggableId,
    groupKey: groupKey ?? null,
    rowId: rowId ?? null,
    sourceElement,
    sidebarElement,
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    paddingLeft,
    drawn: sourceElement.hasAttribute('data-kc'),
    grabOffsetY,
    shiftStepPx: shiftStepPx > 0 ? shiftStepPx : SIDEBAR_ROW_SHIFT_PX,
  }
}

function unshiftedTopOf(item: HTMLElement, rowEl: Element): number {
  const rect = rowEl.getBoundingClientRect()
  const cs = getComputedStyle(item)
  return rect.top - parseCssTranslateY(cs.translate, cs.transform)
}

/**
 * Resolves the midpoint drop target and sibling shift map inside `groupKey` for `point`, measuring
 * unshifted row geometry so ongoing CSS shift transitions never oscillate the target.
 */
export function reorderTargetUnderPointer(
  groupKey: string,
  rowId: string,
  point: { x: number; y: number },
  stepPx: number = SIDEBAR_ROW_SHIFT_PX,
): { target: SidebarReorderTarget | null; shifts: ReadonlyMap<string, number> } {
  const group = sortGroups.get(groupKey)
  if (!group) return { target: null, shifts: EMPTY_SHIFTS }
  if (!isPointOverSidebar(groupKey, point)) return { target: null, shifts: EMPTY_SHIFTS }
  const listBox = group.element.getBoundingClientRect()
  if (point.y < listBox.top - LIST_EDGE_SLOP_PX || point.y > listBox.bottom + LIST_EDGE_SLOP_PX) {
    return { target: null, shifts: EMPTY_SHIFTS }
  }

  const allItems = Array.from(group.element.children).filter(
    (child): child is HTMLElement =>
      typeof (child as Partial<HTMLElement>)?.dataset?.sortRowId === 'string',
  )
  const measurements: SidebarReorderRowMeasurement[] = allItems.map((item) => {
    const rowEl = item.querySelector(':scope > .ui-as-chat-row') ?? item
    const rect = rowEl.getBoundingClientRect()
    const top = unshiftedTopOf(item, rowEl)
    return {
      id: item.dataset.sortRowId!,
      section: item.dataset.sortSection ?? '',
      midY: top + rect.height / 2,
      pastLimit: 'sortPastLimit' in item.dataset,
    }
  })

  const resolved = resolveMidpointReorderTarget(measurements, rowId, point.y)
  if (!resolved) return { target: null, shifts: EMPTY_SHIFTS }

  const target: SidebarReorderTarget = {
    groupKey,
    rowId,
    targetId: resolved.targetId,
    position: resolved.position,
  }
  const shifts = computeSidebarRowShifts(measurements, rowId, resolved, stepPx)
  return { target, shifts }
}

function sameShifts(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): boolean {
  if (a === b) return true
  if (a.size !== b.size) return false
  for (const [id, shift] of a) {
    if (b.get(id) !== shift) return false
  }
  return true
}

export function setSidebarReorderState(
  dragging: { groupKey: string; rowId: string; draggableId: string } | null,
  target: SidebarReorderTarget | null,
  shifts: ReadonlyMap<string, number> = EMPTY_SHIFTS,
  lifted: SidebarLiftedRowSnapshot | null = null,
): void {
  const prev = useSidebarReorderStore.getState()
  const hiddenDraggableId = lifted ? lifted.draggableId : null
  const sameDrag =
    prev.dragging?.groupKey === dragging?.groupKey &&
    prev.dragging?.rowId === dragging?.rowId &&
    prev.dragging?.draggableId === dragging?.draggableId
  const sameTarget =
    prev.target?.groupKey === target?.groupKey &&
    prev.target?.rowId === target?.rowId &&
    prev.target?.targetId === target?.targetId &&
    prev.target?.position === target?.position
  const nextShifts = sameShifts(prev.shifts, shifts) ? prev.shifts : shifts
  if (
    sameDrag &&
    sameTarget &&
    prev.shifts === nextShifts &&
    prev.lifted === lifted &&
    prev.hiddenDraggableId === hiddenDraggableId
  ) {
    return
  }
  useSidebarReorderStore.setState({
    dragging,
    target,
    shifts: nextShifts,
    lifted,
    hiddenDraggableId,
  })
}

function clearSettlingGroupTimer(): void {
  if (settlingGroupTimer !== null) {
    clearTimeout(settlingGroupTimer)
    settlingGroupTimer = null
  }
}

/** Clears all active drag, shift, lifted-row, and settling state immediately. */
export function clearSidebarReorderState(): void {
  clearSettlingGroupTimer()
  useSidebarReorderStore.setState({
    dragging: null,
    target: null,
    shifts: EMPTY_SHIFTS,
    settlingGroupKey: null,
    hiddenDraggableId: null,
    lifted: null,
    settling: null,
  })
}

/** Cancels any in-flight settle transition before starting a new drag. */
export function cancelSidebarSettle(): void {
  clearSettlingGroupTimer()
  const state = useSidebarReorderStore.getState()
  if (state.settling || state.settlingGroupKey || state.hiddenDraggableId) {
    useSidebarReorderStore.setState({
      settling: null,
      settlingGroupKey: null,
      hiddenDraggableId: null,
    })
  }
}

/**
 * Transitions an active sidebar drag into its post-drop settle state (or settles instantly when
 * reduced motion is enabled).
 */
export function startSidebarSettle(params: {
  snapshot: SidebarLiftedRowSnapshot | null
  fromTop: number
  groupKey: string | null
  rowId: string | null
  reducedMotion: boolean
}): void {
  clearSettlingGroupTimer()
  if (params.reducedMotion || !params.snapshot) {
    clearSidebarReorderState()
    return
  }
  const id = ++nextSettleId
  const settling: SidebarSettlingRow = {
    id,
    snapshot: params.snapshot,
    fromTop: params.fromTop,
    groupKey: params.groupKey,
    rowId: params.rowId,
    fallbackTop: params.snapshot.top,
  }
  useSidebarReorderStore.setState({
    dragging: null,
    target: null,
    shifts: EMPTY_SHIFTS,
    lifted: null,
    settlingGroupKey: params.groupKey,
    hiddenDraggableId: params.snapshot.draggableId,
    settling,
  })
  if (params.groupKey) {
    const settlingGroup = params.groupKey
    settlingGroupTimer = setTimeout(() => {
      settlingGroupTimer = null
      const current = useSidebarReorderStore.getState()
      if (current.settlingGroupKey === settlingGroup) {
        useSidebarReorderStore.setState({ settlingGroupKey: null })
      }
    }, SIDEBAR_SORT_SETTLE_DURATION_MS + SETTLE_GROUP_BUFFER_MS)
  }
}

/** Completes the lifted copy's landing transition and reveals the resting source row. */
export function finishSidebarLiftedSettle(settleId: number): void {
  const current = useSidebarReorderStore.getState()
  if (current.settling?.id !== settleId) return
  useSidebarReorderStore.setState({
    settling: null,
    hiddenDraggableId: null,
  })
}

/** Resolves the resting viewport Y of the destination slot for a settling lifted row copy. */
export function resolveSettlingSlotTop(settling: SidebarSettlingRow): {
  top: number
  found: boolean
} {
  if (settling.groupKey && settling.rowId) {
    const group = sortGroups.get(settling.groupKey)
    if (group) {
      const targetItem = Array.from(group.element.children).find(
        (child): child is HTMLElement =>
          (child as Partial<HTMLElement>)?.dataset?.sortRowId === settling.rowId,
      )
      if (targetItem) {
        const rowEl = targetItem.querySelector(':scope > .ui-as-chat-row') ?? targetItem
        return { top: unshiftedTopOf(targetItem, rowEl), found: true }
      }
      return { top: settling.fallbackTop, found: false }
    }
  }
  if (settling.snapshot.sourceElement.isConnected) {
    return {
      top: settling.snapshot.sourceElement.getBoundingClientRect().top,
      found: true,
    }
  }
  return { top: settling.fallbackTop, found: false }
}

export function commitSidebarReorder(target: SidebarReorderTarget): boolean {
  const group = sortGroups.get(target.groupKey)
  if (!group) return false
  group.onReorder(target.rowId, target.targetId, target.position)
  return true
}

/** Motion `layout` transition for sidebar rows settling into their committed order (250 ms ease). */
export const SIDEBAR_SORT_LAYOUT_TRANSITION = {
  layout: { duration: SIDEBAR_SORT_SETTLE_DURATION_MS / 1000, ease: [0.25, 0.1, 0.25, 1] as const },
}

/** Instant `layout` transition when reduced motion is enabled. */
export const SIDEBAR_SORT_LAYOUT_TRANSITION_INSTANT = {
  layout: { duration: 0 },
}

/** Fine-grained selector hook so only rows whose drag, shift, or layout state changes re-render. */
export function useSidebarRowSortState(
  groupKey: string | undefined,
  rowId: string,
  draggableId: string,
): {
  dragging: boolean
  slotHidden: boolean
  shift: number
  groupSorting: boolean
  groupSettling: boolean
  settlingSelf: boolean
} {
  const slotHidden = useSidebarReorderStore((s) => s.hiddenDraggableId === draggableId)
  const dragging = useSidebarReorderStore(
    (s) =>
      s.hiddenDraggableId === draggableId ||
      (Boolean(groupKey) && s.dragging?.groupKey === groupKey && s.dragging?.rowId === rowId),
  )
  const shift = useSidebarReorderStore((s) =>
    groupKey && s.dragging?.groupKey === groupKey ? (s.shifts.get(rowId) ?? 0) : 0,
  )
  const groupSorting = useSidebarReorderStore(
    (s) => Boolean(groupKey) && s.dragging?.groupKey === groupKey,
  )
  const groupSettling = useSidebarReorderStore(
    (s) => Boolean(groupKey) && s.settlingGroupKey === groupKey,
  )
  const settlingSelf = useSidebarReorderStore(
    (s) => s.settling?.snapshot.draggableId === draggableId,
  )
  return { dragging, slotHidden, shift, groupSorting, groupSettling, settlingSelf }
}
