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
  resolveActivityViewLayouts,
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

    // Headers grown by the interface text size raise the minimum with them.
    const largeText = computeActivitySashDrag({
      views,
      sashIndex: 1,
      startHeights: { bots: 180, projects: 320 },
      containerHeight: 500,
      deltaY: 500,
      currentCustomHeights: {},
      headerHeight: 37,
    })
    expect(largeText.heights).toEqual({ bots: 500 - MIN_ACTIVITY_VIEW_HEIGHT - 7 })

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

  it('resolves flex sizing modes across open and collapsed view combinations', () => {
    // Empty list
    expect(resolveActivityViewLayouts([])).toEqual([])

    // All collapsed: folded headers stack cleanly and ignore stored custom heights.
    expect(
      resolveActivityViewLayouts(
        [
          { id: 'bots', open: false },
          { id: 'projects', open: false },
        ],
        { bots: 200, projects: 300 },
      ),
    ).toEqual([
      { id: 'bots', open: false, mode: 'collapsed', height: undefined },
      { id: 'projects', open: false, mode: 'collapsed', height: undefined },
    ])

    // Only Bots open + Projects collapsed: Bots sizes naturally without growing into empty space.
    expect(
      resolveActivityViewLayouts([
        { id: 'bots', open: true },
        { id: 'projects', open: false },
      ]),
    ).toEqual([
      { id: 'bots', open: true, mode: 'natural', height: undefined },
      { id: 'projects', open: false, mode: 'collapsed', height: undefined },
    ])

    // Stale custom height on Bots is ignored while Bots is the last open view.
    expect(
      resolveActivityViewLayouts(
        [
          { id: 'bots', open: true },
          { id: 'projects', open: false },
        ],
        { bots: 320 },
      ),
    ).toEqual([
      { id: 'bots', open: true, mode: 'natural', height: undefined },
      { id: 'projects', open: false, mode: 'collapsed', height: undefined },
    ])

    // Needs you + Bots open + Projects collapsed: Needs you fits, Bots sizes naturally.
    expect(
      resolveActivityViewLayouts([
        { id: 'needsYou', open: true },
        { id: 'bots', open: true },
        { id: 'projects', open: false },
      ]),
    ).toEqual([
      { id: 'needsYou', open: true, mode: 'fit', height: undefined },
      { id: 'bots', open: true, mode: 'natural', height: undefined },
      { id: 'projects', open: false, mode: 'collapsed', height: undefined },
    ])

    // Needs you + Bots open + Projects collapsed with explicit sash override on Needs you.
    expect(
      resolveActivityViewLayouts(
        [
          { id: 'needsYou', open: true },
          { id: 'bots', open: true },
          { id: 'projects', open: false },
        ],
        { needsYou: 164.4, bots: 240 },
      ),
    ).toEqual([
      { id: 'needsYou', open: true, mode: 'fixed', height: 164 },
      { id: 'bots', open: true, mode: 'natural', height: undefined },
      { id: 'projects', open: false, mode: 'collapsed', height: undefined },
    ])

    // Bots + Projects both open: existing fit + grow (and fixed + grow) behavior is preserved.
    expect(
      resolveActivityViewLayouts([
        { id: 'bots', open: true },
        { id: 'projects', open: true },
      ]),
    ).toEqual([
      { id: 'bots', open: true, mode: 'fit', height: undefined },
      { id: 'projects', open: true, mode: 'grow', height: undefined },
    ])
    expect(
      resolveActivityViewLayouts(
        [
          { id: 'bots', open: true },
          { id: 'projects', open: true },
        ],
        { bots: 190, projects: 400 },
      ),
    ).toEqual([
      { id: 'bots', open: true, mode: 'fixed', height: 190 },
      { id: 'projects', open: true, mode: 'grow', height: undefined },
    ])

    // Only Projects open at the bottom grows to fill remaining panel space.
    expect(
      resolveActivityViewLayouts(
        [
          { id: 'bots', open: false },
          { id: 'projects', open: true },
        ],
        { bots: 210, projects: 250 },
      ),
    ).toEqual([
      { id: 'bots', open: false, mode: 'collapsed', height: undefined },
      { id: 'projects', open: true, mode: 'grow', height: undefined },
    ])

    // Top Pinned open + rest collapsed (including both preceding and following collapsed views).
    expect(
      resolveActivityViewLayouts([
        { id: 'needsYou', open: false },
        { id: 'bots', open: false },
        { id: 'pinned', open: true },
        { id: 'projects', open: false },
      ]),
    ).toEqual([
      { id: 'needsYou', open: false, mode: 'collapsed', height: undefined },
      { id: 'bots', open: false, mode: 'collapsed', height: undefined },
      { id: 'pinned', open: true, mode: 'natural', height: undefined },
      { id: 'projects', open: false, mode: 'collapsed', height: undefined },
    ])

    // Non-contiguous open views followed by collapsed Projects (Bots folded in between).
    expect(
      resolveActivityViewLayouts(
        [
          { id: 'needsYou', open: true },
          { id: 'bots', open: false },
          { id: 'pinned', open: true },
          { id: 'projects', open: false },
        ],
        { needsYou: 140, bots: 180, pinned: 220 },
      ),
    ).toEqual([
      { id: 'needsYou', open: true, mode: 'fixed', height: 140 },
      { id: 'bots', open: false, mode: 'collapsed', height: undefined },
      { id: 'pinned', open: true, mode: 'natural', height: undefined },
      { id: 'projects', open: false, mode: 'collapsed', height: undefined },
    ])

    // Global-bots ordering (Bots above Needs you) with only Bots open keeps folded views adjacent.
    expect(
      resolveActivityViewLayouts([
        { id: 'bots', open: true },
        { id: 'needsYou', open: false },
        { id: 'pinned', open: false },
        { id: 'projects', open: false },
      ]),
    ).toEqual([
      { id: 'bots', open: true, mode: 'natural', height: undefined },
      { id: 'needsYou', open: false, mode: 'collapsed', height: undefined },
      { id: 'pinned', open: false, mode: 'collapsed', height: undefined },
      { id: 'projects', open: false, mode: 'collapsed', height: undefined },
    ])

    // Invalid or sub-minimum custom heights fall back to fit rather than fixed.
    expect(
      resolveActivityViewLayouts(
        [
          { id: 'needsYou', open: true },
          { id: 'bots', open: true },
          { id: 'pinned', open: true },
          { id: 'projects', open: true },
        ],
        {
          needsYou: MIN_ACTIVITY_VIEW_HEIGHT - 1,
          bots: Number.NaN,
          pinned: -20,
        },
      ),
    ).toEqual([
      { id: 'needsYou', open: true, mode: 'fit', height: undefined },
      { id: 'bots', open: true, mode: 'fit', height: undefined },
      { id: 'pinned', open: true, mode: 'fit', height: undefined },
      { id: 'projects', open: true, mode: 'grow', height: undefined },
    ])
  })

  it('allows smooth sash dragging when multiple open views precede collapsed trailing views', () => {
    const views = [
      { id: 'needsYou' as const, open: true },
      { id: 'bots' as const, open: true },
      { id: 'projects' as const, open: false },
    ]
    const containerHeight = 600
    // Bots is naturally short (110 px) while Projects is folded (30 px), leaving free space below.
    const expanded = computeActivitySashDrag({
      views,
      sashIndex: 1,
      startHeights: { needsYou: 200, bots: 110 },
      containerHeight,
      deltaY: 100,
      currentCustomHeights: { bots: 250 },
    })
    expect(expanded.upperId).toBe('needsYou')
    expect(expanded.lowerId).toBe('bots')
    // Needs you expands freely into remaining container height and Bots stays unfixed/natural.
    expect(expanded.heights).toEqual({ needsYou: 300 })

    // Dragging all the way down still reserves minimum height for Bots plus Projects' 30 px header.
    const maxDown = computeActivitySashDrag({
      views,
      sashIndex: 1,
      startHeights: { needsYou: 200, bots: 110 },
      containerHeight,
      deltaY: 500,
      currentCustomHeights: {},
    })
    expect(maxDown.heights).toEqual({
      needsYou: containerHeight - ACTIVITY_VIEW_HEADER_HEIGHT - MIN_ACTIVITY_VIEW_HEIGHT,
    })

    // When the natural lower view is shorter than MIN_ACTIVITY_VIEW_HEIGHT (e.g., 1 compact row),
    // dragging slightly down grows the upper view smoothly instead of snapping it smaller.
    const compactLower = computeActivitySashDrag({
      views,
      sashIndex: 1,
      startHeights: { needsYou: 200, bots: 66 },
      containerHeight,
      deltaY: 10,
      currentCustomHeights: {},
    })
    expect(compactLower.heights).toEqual({ needsYou: 210 })

    // With three open views followed by folded Projects, dragging the upper sash trades height
    // between the two intermediate views while dragging the lower sash leaves Pinned natural.
    const threeOpen = [
      { id: 'needsYou' as const, open: true },
      { id: 'bots' as const, open: true },
      { id: 'pinned' as const, open: true },
      { id: 'projects' as const, open: false },
    ]
    const upperSash = computeActivitySashDrag({
      views: threeOpen,
      sashIndex: 1,
      startHeights: { needsYou: 120, bots: 130, pinned: 90 },
      containerHeight: 600,
      deltaY: 20,
      currentCustomHeights: {},
    })
    expect(upperSash.heights).toEqual({ needsYou: 140, bots: 110 })

    const lowerSash = computeActivitySashDrag({
      views: threeOpen,
      sashIndex: 2,
      startHeights: { needsYou: 120, bots: 130, pinned: 90 },
      containerHeight: 600,
      deltaY: 120,
      currentCustomHeights: { needsYou: 120, pinned: 180 },
    })
    expect(lowerSash.heights).toEqual({ needsYou: 120, bots: 250 })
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
