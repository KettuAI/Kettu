import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  dragEnded,
  dragMoved,
  dragStarted,
  registerPaneBox,
  registerSplitBox,
  useSessionDragStore,
} from './session-drag-model'
import { registerSidebarSortGroup, useSidebarReorderStore } from './sidebar-reorder'
import { useViewStore } from '@renderer/stores/view'
import { allPanes, createLayout } from './layout'

function rect(left: number, top: number, right: number, bottom: number): DOMRect {
  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect
}

function makeBoxElement(box: DOMRect): HTMLElement {
  return { getBoundingClientRect: () => box } as unknown as HTMLElement
}

function makeFakeList(rowIds: string[], sidebarRight = 260, topOffset = 100, rowHeight = 30) {
  const sidebar = makeBoxElement(rect(0, 0, sidebarRight, 800))
  const children = rowIds.map((id, index) => {
    const rowTop = topOffset + index * rowHeight
    const rowBox = rect(8, rowTop, sidebarRight - 8, rowTop + rowHeight)
    const rowEl = makeBoxElement(rowBox)
    return {
      dataset: { sortRowId: id },
      getBoundingClientRect: () => rowBox,
      querySelector: (selector: string) => (selector === ':scope > .ui-as-chat-row' ? rowEl : null),
    } as unknown as HTMLElement
  })
  const ul = {
    children,
    closest: (selector: string) => (selector === '.ui-as-side' ? sidebar : null),
    getBoundingClientRect: () =>
      rect(8, topOffset, sidebarRight - 8, topOffset + rowIds.length * rowHeight),
  } as unknown as HTMLElement
  return { ul }
}

describe('same-gesture sidebar reorder and split-view drag handoff', () => {
  let paneId = ''

  beforeEach(() => {
    const layout = createLayout({ kind: 'session', sessionId: 'other-session', projectPath: '/p' })
    paneId = allPanes(layout)[0]!.id
    useViewStore.setState({ layout, visiblePanes: [paneId] })

    registerSplitBox(makeBoxElement(rect(260, 0, 1260, 800)))
    registerPaneBox(paneId, makeBoxElement(rect(260, 0, 1260, 800)))
  })

  afterEach(() => {
    dragEnded(true)
    registerSidebarSortGroup('/proj/a', null)
    registerPaneBox(paneId, null)
    registerSplitBox(null)
  })

  it('reorders inside the sidebar, transitions seamlessly to split view over the main area, and transitions back', () => {
    const onReorder = vi.fn()
    const { ul } = makeFakeList(['s1', 's2', 's3'])
    registerSidebarSortGroup('/proj/a', { element: ul, onReorder })

    // Start dragging s3 inside /proj/a (rows at y: 100..130, 130..160, 160..190).
    dragStarted({ sessionId: 's3', rowId: 's3', groupKey: '/proj/a' }, { x: 120, y: 175 })
    expect(useSessionDragStore.getState().overSidebar).toBe(true)
    expect(useSessionDragStore.getState().drop).toBeNull()
    expect(useSidebarReorderStore.getState().target).toBeNull()

    // Move up over the top half of s1 -> insertion line appears before s1, chip stays hidden.
    dragMoved({ x: 120, y: 108 })
    expect(useSessionDragStore.getState().overSidebar).toBe(true)
    expect(useSessionDragStore.getState().drop).toBeNull()
    expect(useSidebarReorderStore.getState().target).toEqual({
      groupKey: '/proj/a',
      rowId: 's3',
      targetId: 's1',
      position: 'before',
    })

    // Move right across the sidebar boundary into the main split area -> split drop takes over.
    dragMoved({ x: 900, y: 300 })
    expect(useSessionDragStore.getState().overSidebar).toBe(false)
    expect(useSessionDragStore.getState().drop).not.toBeNull()
    expect(useSidebarReorderStore.getState().target).toBeNull()

    // Move back into the sidebar -> split hint clears and insertion line returns.
    dragMoved({ x: 120, y: 110 })
    expect(useSessionDragStore.getState().overSidebar).toBe(true)
    expect(useSessionDragStore.getState().drop).toBeNull()
    expect(useSidebarReorderStore.getState().target).toEqual({
      groupKey: '/proj/a',
      rowId: 's3',
      targetId: 's1',
      position: 'before',
    })

    // Releasing inside the sidebar commits the reorder and does not return a split drop.
    const splitDrop = dragEnded(false)
    expect(splitDrop).toBeNull()
    expect(onReorder).toHaveBeenCalledWith('s3', 's1', 'before')
  })

  it('drops into split view without reordering when released over the main area', () => {
    const onReorder = vi.fn()
    const { ul } = makeFakeList(['s1', 's2', 's3'])
    registerSidebarSortGroup('/proj/a', { element: ul, onReorder })

    dragStarted({ sessionId: 's3', rowId: 's3', groupKey: '/proj/a' }, { x: 120, y: 175 })
    dragMoved({ x: 960, y: 350 })
    const splitDrop = dragEnded(false)
    expect(splitDrop).not.toBeNull()
    expect(splitDrop?.data.sessionId).toBe('s3')
    expect(onReorder).not.toHaveBeenCalled()
  })

  it('supports reordering task rows without activating split drops', () => {
    const onReorder = vi.fn()
    const { ul } = makeFakeList(['t1', 's1', 's2'])
    registerSidebarSortGroup('/proj/a', { element: ul, onReorder })

    dragStarted({ rowId: 't1', groupKey: '/proj/a' }, { x: 120, y: 115 })
    // Moving over the main split area does not trigger a split drop for tasks.
    dragMoved({ x: 960, y: 350 })
    expect(useSessionDragStore.getState().drop).toBeNull()
    expect(useSidebarReorderStore.getState().target).toBeNull()

    // Moving back below s2 drops t1 after s2.
    dragMoved({ x: 120, y: 185 })
    expect(useSidebarReorderStore.getState().target).toEqual({
      groupKey: '/proj/a',
      rowId: 't1',
      targetId: 's2',
      position: 'after',
    })
    const result = dragEnded(false)
    expect(result).toBeNull()
    expect(onReorder).toHaveBeenCalledWith('t1', 's2', 'after')
  })

  it('cancels cleanly when aborted via Escape or dropped outside its own group', () => {
    const onReorder = vi.fn()
    const { ul } = makeFakeList(['s1', 's2', 's3'])
    registerSidebarSortGroup('/proj/a', { element: ul, onReorder })

    dragStarted({ sessionId: 's3', rowId: 's3', groupKey: '/proj/a' }, { x: 120, y: 175 })
    // Pointer dropped far below the group (over another project).
    dragMoved({ x: 120, y: 420 })
    expect(useSidebarReorderStore.getState().target).toBeNull()
    expect(dragEnded(false)).toBeNull()
    expect(onReorder).not.toHaveBeenCalled()

    // Canceled while hovering a valid insertion slot.
    dragStarted({ sessionId: 's3', rowId: 's3', groupKey: '/proj/a' }, { x: 120, y: 175 })
    dragMoved({ x: 120, y: 108 })
    expect(useSidebarReorderStore.getState().target).not.toBeNull()
    expect(dragEnded(true)).toBeNull()
    expect(onReorder).not.toHaveBeenCalled()
  })
})
