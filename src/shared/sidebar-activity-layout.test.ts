import { describe, expect, it } from 'vitest'
import { SIDEBAR_PAGES } from './settings'
import {
  ACTIVITY_VIEW_HEADER_HEIGHT,
  clampActivityViewHeight,
  computeActivitySashDrag,
  isActivityViewId,
  MAX_ACTIVITY_VIEW_HEIGHT,
  MIN_ACTIVITY_VIEW_HEIGHT,
  readActivityViewCollapsed,
  readActivityViewHeights,
  reorderVisibleSidebarPages,
  resetActivityViewHeights,
} from './sidebar-activity-layout'

describe('sidebar-activity-layout', () => {
  it('validates and reads persisted view fold states', () => {
    expect(isActivityViewId('bots')).toBe(true)
    expect(isActivityViewId('projects')).toBe(true)
    expect(isActivityViewId('other')).toBe(false)

    expect(readActivityViewCollapsed(null)).toEqual({})
    expect(readActivityViewCollapsed(['bots'])).toEqual({})
    expect(
      readActivityViewCollapsed({
        needsYou: true,
        bots: false,
        projects: 'yes',
        unknown: true,
      }),
    ).toEqual({ needsYou: true, bots: false })
  })

  it('reads persisted view heights within valid bounds and rounds them', () => {
    expect(readActivityViewHeights(null)).toEqual({})
    expect(
      readActivityViewHeights({
        bots: 164.6,
        needsYou: MIN_ACTIVITY_VIEW_HEIGHT - 1,
        pinned: MAX_ACTIVITY_VIEW_HEIGHT + 1,
        projects: Number.NaN,
        other: 120,
      }),
    ).toEqual({ bots: 165 })
  })

  it('clamps individual view height against container space and sibling minimums', () => {
    const containerHeight = 400
    // 1 other open view (78) + 1 folded view (30) = 108 reserved -> max 292
    expect(
      clampActivityViewHeight({
        desiredHeight: 350,
        containerHeight,
        otherOpenViews: 1,
        foldedViews: 1,
      }),
    ).toBe(292)

    expect(
      clampActivityViewHeight({
        desiredHeight: 20,
        containerHeight,
        otherOpenViews: 1,
        foldedViews: 1,
      }),
    ).toBe(MIN_ACTIVITY_VIEW_HEIGHT)
  })

  it('drags a sash between two open views and leaves the last open view flexible', () => {
    const views = [
      { id: 'bots' as const, open: true },
      { id: 'projects' as const, open: true },
    ]
    const down = computeActivitySashDrag({
      views,
      sashIndex: 1,
      startHeights: { bots: 180, projects: 320 },
      containerHeight: 500,
      deltaY: 40,
      currentCustomHeights: {},
    })
    expect(down.upperId).toBe('bots')
    expect(down.lowerId).toBe('projects')
    expect(down.heights).toEqual({ bots: 220 })

    // Dragging too far down stops at Projects' minimum height.
    const maxDown = computeActivitySashDrag({
      views,
      sashIndex: 1,
      startHeights: { bots: 180, projects: 320 },
      containerHeight: 500,
      deltaY: 500,
      currentCustomHeights: {},
    })
    expect(maxDown.heights).toEqual({ bots: 500 - MIN_ACTIVITY_VIEW_HEIGHT })

    // Dragging too far up stops at Bots' minimum height.
    const maxUp = computeActivitySashDrag({
      views,
      sashIndex: 1,
      startHeights: { bots: 180, projects: 320 },
      containerHeight: 500,
      deltaY: -500,
      currentCustomHeights: {},
    })
    expect(maxUp.heights).toEqual({ bots: MIN_ACTIVITY_VIEW_HEIGHT })
  })

  it('skips folded intermediate views and fixes both views when resizing two non-last views', () => {
    const views = [
      { id: 'needsYou' as const, open: true },
      { id: 'bots' as const, open: false },
      { id: 'pinned' as const, open: true },
      { id: 'projects' as const, open: true },
    ]
    const result = computeActivitySashDrag({
      views,
      sashIndex: 2,
      startHeights: { needsYou: 120, pinned: 150, projects: 200 },
      containerHeight: 120 + ACTIVITY_VIEW_HEADER_HEIGHT + 150 + 200,
      deltaY: 30,
      currentCustomHeights: {},
    })
    expect(result.upperId).toBe('needsYou')
    expect(result.lowerId).toBe('pinned')
    expect(result.heights).toEqual({ needsYou: 150, pinned: 120 })
  })

  it('returns no-op heights when no open view exists on either side of the sash', () => {
    const views = [
      { id: 'bots' as const, open: false },
      { id: 'projects' as const, open: true },
    ]
    const result = computeActivitySashDrag({
      views,
      sashIndex: 1,
      startHeights: { projects: 300 },
      containerHeight: 330,
      deltaY: 20,
      currentCustomHeights: { bots: 160 },
    })
    expect(result.upperId).toBeNull()
    expect(result.lowerId).toBeNull()
    expect(result.heights).toEqual({ bots: 160 })
  })

  it('resets specific view heights or clears all on double-click', () => {
    expect(resetActivityViewHeights({ needsYou: 120, bots: 180 }, ['bots'])).toEqual({
      needsYou: 120,
    })
    expect(resetActivityViewHeights({ needsYou: 120, bots: 180 })).toEqual({})
  })

  it('reorders visible Activity bar pages while preserving hidden page positions in shared sidebarOrder', () => {
    const full = [...SIDEBAR_PAGES] // overview, artifacts, routines, marketplace, usage, remoteDesktop
    const visible = ['overview', 'routines', 'marketplace', 'remoteDesktop'] as const

    // Move marketplace (visible idx 2) before artifacts/routines (visible idx 1 -> routines).
    const movedUp = reorderVisibleSidebarPages(full, visible, 2, 1)
    expect(movedUp).toEqual([
      'overview',
      'artifacts',
      'marketplace',
      'routines',
      'usage',
      'remoteDesktop',
    ])

    // Move overview (visible idx 0) after routines (visible idx 1).
    const movedDown = reorderVisibleSidebarPages(full, visible, 0, 1)
    expect(movedDown).toEqual([
      'artifacts',
      'routines',
      'overview',
      'marketplace',
      'usage',
      'remoteDesktop',
    ])

    // Out-of-bounds or same-index moves return null.
    expect(reorderVisibleSidebarPages(full, visible, 1, 1)).toBeNull()
    expect(reorderVisibleSidebarPages(full, visible, -1, 2)).toBeNull()
    expect(reorderVisibleSidebarPages(full, visible, 0, 99)).toBeNull()
  })
})
