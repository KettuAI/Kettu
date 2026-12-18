import { describe, expect, it } from 'vitest'
import {
  computeManualProjectMove,
  isPointWithinSortableDropBounds,
  isSortableGroupLifted,
  resolveVerticalSortableCollision,
  SORTABLE_DROP_SLOP_X_PX,
  SORTABLE_DROP_SLOP_Y_PX,
  SORTABLE_HEADER_TRIGGER_PX,
  SORTABLE_SIDEBAR_SLOP_X_PX,
  type SortableRect,
} from './sidebar-sortable'

function rect(top: number, height: number, left = 8, width = 240): SortableRect {
  return { top, bottom: top + height, left, right: left + width, height, width }
}

describe('resolveVerticalSortableCollision', () => {
  it('swaps collapsed project onto an expanded project header without oscillating after swap', () => {
    // Before swap: Alpha (30px) at index 0, Gamma (200px expanded) at index 1.
    const alphaHeight = 30
    const gammaHeight = 200
    const pointerY = alphaHeight + SORTABLE_HEADER_TRIGGER_PX + 2 // 48px, right on Gamma's folder header

    const beforeSwap = resolveVerticalSortableCollision({
      sourceId: '/work/alpha',
      sourceIndex: 0,
      targetId: '/work/gamma',
      targetIndex: 1,
      pointerY,
      targetRect: rect(alphaHeight, gammaHeight),
    })
    expect(beforeSwap).not.toBeNull()

    // After optimistic swap: Gamma moves to top=0 (index 0), Alpha moves to top=200 (index 1).
    // Re-evaluating at the exact same pointerY must NOT collide back with Gamma.
    const afterSwap = resolveVerticalSortableCollision({
      sourceId: '/work/alpha',
      sourceIndex: 1,
      targetId: '/work/gamma',
      targetIndex: 0,
      pointerY,
      targetRect: rect(0, gammaHeight),
    })
    expect(afterSwap).toBeNull()

    // Moving the pointer back up onto Gamma's new folder header (top=0..30) cleanly swaps back.
    const moveBackUp = resolveVerticalSortableCollision({
      sourceId: '/work/alpha',
      sourceIndex: 1,
      targetId: '/work/gamma',
      targetIndex: 0,
      pointerY: 12,
      targetRect: rect(0, gammaHeight),
    })
    expect(moveBackUp).not.toBeNull()
  })

  it('swaps an expanded project up onto a collapsed project without oscillating after swap', () => {
    const alphaHeight = 30
    const gammaHeight = 200
    const pointerY = 12 // inside Alpha's header (top=0..30, trigger=15)

    const beforeSwap = resolveVerticalSortableCollision({
      sourceId: '/work/gamma',
      sourceIndex: 1,
      targetId: '/work/alpha',
      targetIndex: 0,
      pointerY,
      targetRect: rect(0, alphaHeight),
    })
    expect(beforeSwap).not.toBeNull()

    // After swap: Gamma is at top=0 (index 0), Alpha is at top=200 (index 1).
    const afterSwap = resolveVerticalSortableCollision({
      sourceId: '/work/gamma',
      sourceIndex: 0,
      targetId: '/work/alpha',
      targetIndex: 1,
      pointerY,
      targetRect: rect(gammaHeight, alphaHeight),
    })
    expect(afterSwap).toBeNull()
  })

  it('swaps an expanded project down onto a collapsed project without oscillating after swap', () => {
    const gammaHeight = 200
    const deltaHeight = 30
    const pointerY = gammaHeight + 18 // on Delta's header (top=200, trigger=215)

    const beforeSwap = resolveVerticalSortableCollision({
      sourceId: '/work/gamma',
      sourceIndex: 0,
      targetId: '/work/delta',
      targetIndex: 1,
      pointerY,
      targetRect: rect(gammaHeight, deltaHeight),
    })
    expect(beforeSwap).not.toBeNull()

    // After swap: Delta is at top=0 (index 0, trigger=15), Gamma is at top=30 (index 1).
    const afterSwap = resolveVerticalSortableCollision({
      sourceId: '/work/gamma',
      sourceIndex: 1,
      targetId: '/work/delta',
      targetIndex: 0,
      pointerY,
      targetRect: rect(0, deltaHeight),
    })
    expect(afterSwap).toBeNull()
  })

  it('prefers the furthest crossed sibling when dragging quickly across multiple rows', () => {
    const pointerY = 110 // past row 1 (top=30), row 2 (top=60), and row 3 (top=90)
    const hitB = resolveVerticalSortableCollision({
      sourceId: 'a',
      sourceIndex: 0,
      targetId: 'b',
      targetIndex: 1,
      pointerY,
      targetRect: rect(30, 30),
    })
    const hitC = resolveVerticalSortableCollision({
      sourceId: 'a',
      sourceIndex: 0,
      targetId: 'c',
      targetIndex: 2,
      pointerY,
      targetRect: rect(60, 30),
    })
    const hitD = resolveVerticalSortableCollision({
      sourceId: 'a',
      sourceIndex: 0,
      targetId: 'd',
      targetIndex: 3,
      pointerY,
      targetRect: rect(90, 30),
    })
    expect(hitB).not.toBeNull()
    expect(hitC).not.toBeNull()
    expect(hitD).not.toBeNull()
    expect(hitD!.score).toBeGreaterThan(hitC!.score)
    expect(hitC!.score).toBeGreaterThan(hitB!.score)
  })

  it('ignores self, equal index, and degenerate zero-height rects', () => {
    expect(
      resolveVerticalSortableCollision({
        sourceId: 'a',
        sourceIndex: 0,
        targetId: 'a',
        targetIndex: 1,
        pointerY: 50,
        targetRect: rect(30, 30),
      }),
    ).toBeNull()
    expect(
      resolveVerticalSortableCollision({
        sourceId: 'a',
        sourceIndex: 1,
        targetId: 'b',
        targetIndex: 1,
        pointerY: 50,
        targetRect: rect(30, 30),
      }),
    ).toBeNull()
    expect(
      resolveVerticalSortableCollision({
        sourceId: 'a',
        sourceIndex: 0,
        targetId: 'b',
        targetIndex: 1,
        pointerY: 50,
        targetRect: rect(30, 0),
      }),
    ).toBeNull()
  })
})

describe('isPointWithinSortableDropBounds', () => {
  const listRect = rect(100, 120, 8, 240) // x: 8..248, y: 100..220
  const sidebarRect = rect(0, 800, 0, 256) // x: 0..256

  it('always commits keyboard drags regardless of pointer coordinates or list rect', () => {
    expect(
      isPointWithinSortableDropBounds({
        point: { x: 9999, y: 9999 },
        listRect: null,
        containerRect: null,
        isPointerEvent: false,
      }),
    ).toBe(true)
  })

  it('accepts pointer drops inside list, within vertical overshoot, and in sidebar padding', () => {
    // Inside list
    expect(
      isPointWithinSortableDropBounds({
        point: { x: 100, y: 150 },
        listRect,
        containerRect: sidebarRect,
        isPointerEvent: true,
      }),
    ).toBe(true)
    // Slightly above top item / slightly below bottom item
    expect(
      isPointWithinSortableDropBounds({
        point: { x: 100, y: listRect.top - SORTABLE_DROP_SLOP_Y_PX },
        listRect,
        containerRect: sidebarRect,
        isPointerEvent: true,
      }),
    ).toBe(true)
    expect(
      isPointWithinSortableDropBounds({
        point: { x: 100, y: listRect.bottom + SORTABLE_DROP_SLOP_Y_PX },
        listRect,
        containerRect: sidebarRect,
        isPointerEvent: true,
      }),
    ).toBe(true)
    // In sidebar left/right padding
    expect(
      isPointWithinSortableDropBounds({
        point: { x: sidebarRect.left - SORTABLE_SIDEBAR_SLOP_X_PX, y: 150 },
        listRect,
        containerRect: sidebarRect,
        isPointerEvent: true,
      }),
    ).toBe(true)
    // Standalone list without sidebar container uses SORTABLE_DROP_SLOP_X_PX
    expect(
      isPointWithinSortableDropBounds({
        point: { x: listRect.right + SORTABLE_DROP_SLOP_X_PX, y: 150 },
        listRect,
        containerRect: null,
        isPointerEvent: true,
      }),
    ).toBe(true)
  })

  it('cancels pointer drops released far outside the sidebar or list', () => {
    expect(
      isPointWithinSortableDropBounds({
        point: { x: sidebarRect.right + SORTABLE_SIDEBAR_SLOP_X_PX + 1, y: 150 },
        listRect,
        containerRect: sidebarRect,
        isPointerEvent: true,
      }),
    ).toBe(false)
    expect(
      isPointWithinSortableDropBounds({
        point: { x: 100, y: listRect.top - SORTABLE_DROP_SLOP_Y_PX - 1 },
        listRect,
        containerRect: sidebarRect,
        isPointerEvent: true,
      }),
    ).toBe(false)
    expect(
      isPointWithinSortableDropBounds({
        point: { x: 100, y: listRect.bottom + SORTABLE_DROP_SLOP_Y_PX + 1 },
        listRect,
        containerRect: sidebarRect,
        isPointerEvent: true,
      }),
    ).toBe(false)
    expect(
      isPointWithinSortableDropBounds({
        point: { x: 100, y: 150 },
        listRect: null,
        containerRect: sidebarRect,
        isPointerEvent: true,
      }),
    ).toBe(false)
  })
})

describe('computeManualProjectMove', () => {
  const paths = ['/work/alpha', '/work/beta', '/work/gamma']

  it('computes the moved path and next-sibling anchor for forward and backward moves', () => {
    expect(computeManualProjectMove(paths, 0, 1)).toEqual({
      path: '/work/alpha',
      before: '/work/gamma',
    })
    expect(computeManualProjectMove(paths, 0, 2)).toEqual({
      path: '/work/alpha',
      before: null,
    })
    expect(computeManualProjectMove(paths, 2, 0)).toEqual({
      path: '/work/gamma',
      before: '/work/alpha',
    })
    expect(computeManualProjectMove(paths, 2, 1)).toEqual({
      path: '/work/gamma',
      before: '/work/beta',
    })
  })

  it('returns null for no-op or out-of-range indices', () => {
    expect(computeManualProjectMove(paths, 1, 1)).toBeNull()
    expect(computeManualProjectMove(paths, -1, 1)).toBeNull()
    expect(computeManualProjectMove(paths, 0, 3)).toBeNull()
    expect(computeManualProjectMove(paths, 0.5, 1)).toBeNull()
  })
})

describe('isSortableGroupLifted', () => {
  it('stays lifted while dragging and throughout the drop animation, and clears once idle', () => {
    expect(isSortableGroupLifted({ isDragging: false, isDropping: false })).toBe(false)
    expect(isSortableGroupLifted({ isDragging: true, isDropping: false })).toBe(true)
    expect(isSortableGroupLifted({ isDragging: false, isDropping: true })).toBe(true)
    expect(isSortableGroupLifted({ isDragging: true, isDropping: true })).toBe(true)
  })
})
