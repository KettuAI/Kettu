import { create } from 'zustand'
import { reorderRowIds } from '@renderer/stores/sessions'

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

interface SidebarReorderStore {
  dragging: { groupKey: string; rowId: string } | null
  target: SidebarReorderTarget | null
}

const sortGroups = new Map<string, SidebarSortGroup>()

// Vertical padding beyond a list's first/last row that still resolves to a top/bottom drop.
const LIST_EDGE_SLOP_PX = 16
// Horizontal margin inside the sidebar's right edge before a drag transitions into split view.
const SIDEBAR_EDGE_SLOP_PX = 4

export const useSidebarReorderStore = create<SidebarReorderStore>()(() => ({
  dragging: null,
  target: null,
}))

/** Registers a sidebar list container so drags originating inside it can reorder its top-level rows. */
export function registerSidebarSortGroup(groupKey: string, group: SidebarSortGroup | null): void {
  if (group) sortGroups.set(groupKey, group)
  else sortGroups.delete(groupKey)
}

function sidebarBoundsOf(list: HTMLElement): DOMRect {
  const sidebar = list.closest('.ui-as-side')
  return sidebar ? sidebar.getBoundingClientRect() : list.getBoundingClientRect()
}

/** Whether `point` is still within the sidebar containing `groupKey`. */
export function isPointOverSidebar(groupKey: string, point: { x: number; y: number }): boolean {
  const group = sortGroups.get(groupKey)
  if (!group) return false
  const box = sidebarBoundsOf(group.element)
  return point.x >= box.left - 8 && point.x <= box.right + SIDEBAR_EDGE_SLOP_PX
}

/**
 * Resolves the insertion line target inside `groupKey` for `point`, or null when the pointer left
 * the group or hovers a no-op drop position next to the dragged row itself.
 */
export function reorderTargetUnderPointer(
  groupKey: string,
  rowId: string,
  point: { x: number; y: number },
): SidebarReorderTarget | null {
  const group = sortGroups.get(groupKey)
  if (!group) return null
  if (!isPointOverSidebar(groupKey, point)) return null
  const listBox = group.element.getBoundingClientRect()
  if (point.y < listBox.top - LIST_EDGE_SLOP_PX || point.y > listBox.bottom + LIST_EDGE_SLOP_PX) {
    return null
  }
  const allItems = Array.from(group.element.children).filter(
    (child): child is HTMLElement =>
      typeof (child as Partial<HTMLElement>)?.dataset?.sortRowId === 'string',
  )
  const draggedItem = allItems.find((item) => item.dataset.sortRowId === rowId)
  const section = draggedItem?.dataset.sortSection ?? ''
  const items = allItems.filter((item) => (item.dataset.sortSection ?? '') === section)
  if (items.length < 2) return null

  const ids: string[] = []
  let targetId: string | null = null
  let position: 'before' | 'after' = 'after'

  for (const item of items) {
    const id = item.dataset.sortRowId!
    ids.push(id)
  }

  for (const item of items) {
    const id = item.dataset.sortRowId!
    // Measure the row header box rather than any expanded sub-session tree beneath it.
    const rowEl = item.querySelector(':scope > .ui-as-chat-row') ?? item
    const rect = rowEl.getBoundingClientRect()
    const midY = rect.top + rect.height / 2
    if (point.y < midY) {
      targetId = id
      position = 'before'
      break
    }
    targetId = id
    position = 'after'
  }

  if (!targetId) return null
  // Suppress indicators for drops that would leave the list order unchanged.
  if (!reorderRowIds(ids, rowId, targetId, position)) return null

  return { groupKey, rowId, targetId, position }
}

export function setSidebarReorderState(
  dragging: { groupKey: string; rowId: string } | null,
  target: SidebarReorderTarget | null,
): void {
  const prev = useSidebarReorderStore.getState()
  const sameDrag =
    prev.dragging?.groupKey === dragging?.groupKey && prev.dragging?.rowId === dragging?.rowId
  const sameTarget =
    prev.target?.groupKey === target?.groupKey &&
    prev.target?.rowId === target?.rowId &&
    prev.target?.targetId === target?.targetId &&
    prev.target?.position === target?.position
  if (sameDrag && sameTarget) return
  useSidebarReorderStore.setState({ dragging, target })
}

export function commitSidebarReorder(target: SidebarReorderTarget): boolean {
  const group = sortGroups.get(target.groupKey)
  if (!group) return false
  group.onReorder(target.rowId, target.targetId, target.position)
  return true
}

/** Fine-grained selector hook so only rows whose drag/drop visual state changes re-render. */
export function useSidebarRowSortState(
  groupKey: string | undefined,
  rowId: string,
): { dragging: boolean; drop: 'before' | 'after' | null } {
  const dragging = useSidebarReorderStore(
    (s) => Boolean(groupKey) && s.dragging?.groupKey === groupKey && s.dragging?.rowId === rowId,
  )
  const drop = useSidebarReorderStore((s) =>
    groupKey && s.target?.groupKey === groupKey && s.target?.targetId === rowId
      ? s.target.position
      : null,
  )
  return { dragging, drop }
}
