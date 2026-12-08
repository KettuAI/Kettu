import { describe, expect, it } from 'vitest'
import {
  clampSidebarWidth,
  computeToolbarFold,
  reorderToolbarLists,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  TOOLBAR_DRAG_GAP,
  TOOLBAR_FOLD_HYSTERESIS,
  type ToolbarFoldItem,
} from './toolbar-fold'

/**
 * Helper matching the default 110% zoom macOS geometry:
 * corner tools start at 20 + 60/1.1 + 14 = 88.545 px, sidebar right padding = 8 px,
 * fixed left = toggle (28 + 2) + back (24) + forward (24) = 78 px,
 * optional left = pin (2 + 24 = 26 px), optional right = search (28) + activity (28), gap = 2,
 * More = 28 px.
 */
function defaultMacAvailable(sidebarWidth: number, zoom = 1.1): number {
  const toolsLeft = 20 + 60 / zoom + 14
  const sidePadRight = 8
  return sidebarWidth - sidePadRight - toolsLeft
}

const DEFAULT_LEFT: ToolbarFoldItem[] = [{ id: 'pin', width: 26 }]
const DEFAULT_RIGHT: ToolbarFoldItem[] = [
  { id: 'search', width: 28 },
  { id: 'activity', width: 28 },
]

describe('clampSidebarWidth', () => {
  it('clamps values below the minimum to 220 px', () => {
    expect(clampSidebarWidth(200)).toBe(SIDEBAR_WIDTH_MIN)
    expect(clampSidebarWidth(180)).toBe(SIDEBAR_WIDTH_MIN)
  })

  it('clamps values above the maximum to 400 px and rounds valid widths', () => {
    expect(clampSidebarWidth(480)).toBe(SIDEBAR_WIDTH_MAX)
    expect(clampSidebarWidth(272)).toBe(272)
    expect(clampSidebarWidth(245.6)).toBe(246)
  })

  it('returns undefined for non-positive or invalid values', () => {
    expect(clampSidebarWidth(0)).toBeUndefined()
    expect(clampSidebarWidth(-10)).toBeUndefined()
    expect(clampSidebarWidth(Number.NaN)).toBeUndefined()
    expect(clampSidebarWidth('240')).toBeUndefined()
    expect(clampSidebarWidth(null)).toBeUndefined()
  })
})

describe('computeToolbarFold', () => {
  it('never folds while inactive (collapsed sidebar) or with zero optional items', () => {
    const collapsed = computeToolbarFold({
      availableWidth: 100,
      fixedLeftWidth: 78,
      leftItems: DEFAULT_LEFT,
      rightItems: DEFAULT_RIGHT,
      moreWidth: 28,
      rightGap: 2,
      active: false,
    })
    expect(collapsed).toEqual({
      foldedCount: 0,
      folded: [],
      visibleLeft: ['pin'],
      visibleRight: ['search', 'activity'],
      showMore: false,
    })

    const empty = computeToolbarFold({
      availableWidth: 60,
      fixedLeftWidth: 78,
      leftItems: [],
      rightItems: [],
      moreWidth: 28,
      rightGap: 2,
      active: true,
    })
    expect(empty.showMore).toBe(false)
    expect(empty.folded).toEqual([])
  })

  it('matches default 110% zoom widths: all six at 272/265, Activity + More mid-range, only More narrow, restores at 272', () => {
    const run = (width: number, previousFolded?: number | null) =>
      computeToolbarFold({
        availableWidth: defaultMacAvailable(width),
        fixedLeftWidth: 78,
        leftItems: DEFAULT_LEFT,
        rightItems: DEFAULT_RIGHT,
        moreWidth: 28,
        rightGap: 2,
        previousFolded,
        active: true,
      })

    // 272 px and 265 px fit all six buttons with >= 6 px drag gap.
    expect(run(272)).toMatchObject({
      foldedCount: 0,
      folded: [],
      visibleLeft: ['pin'],
      visibleRight: ['search', 'activity'],
      showMore: false,
    })
    expect(run(265).foldedCount).toBe(0)

    // 264 px crosses below the 6 px gap: folding only pin (26 px) while adding More (28 + 2 = 30 px)
    // is wider than k=0, so it folds pin and search together, leaving Activity + More.
    const at264 = run(264, 0)
    expect(at264).toEqual({
      foldedCount: 2,
      folded: ['pin', 'search'],
      visibleLeft: [],
      visibleRight: ['activity'],
      showMore: true,
    })

    // Still Activity + More at 239 px, then folds Activity too at <= 236 px leaving only More.
    expect(run(239, at264.foldedCount).folded).toEqual(['pin', 'search'])
    const at236 = run(236, at264.foldedCount)
    expect(at236).toEqual({
      foldedCount: 3,
      folded: ['pin', 'search', 'activity'],
      visibleLeft: [],
      visibleRight: [],
      showMore: true,
    })
    expect(run(220, at236.foldedCount).folded).toEqual(['pin', 'search', 'activity'])

    // Dragging back to the default 272 px clears the 4 px hysteresis and restores every button.
    const restored = run(272, at236.foldedCount)
    expect(restored).toEqual({
      foldedCount: 0,
      folded: [],
      visibleLeft: ['pin'],
      visibleRight: ['search', 'activity'],
      showMore: false,
    })
  })

  it('folds immediately when shrinking and requires 4 px extra room before unfolding', () => {
    const base = {
      fixedLeftWidth: 78,
      leftItems: [{ id: 'pin' as const, width: 26 }],
      rightItems: [
        { id: 'search' as const, width: 28 },
        { id: 'activity' as const, width: 28 },
      ],
      moreWidth: 28,
      rightGap: 2,
      dragGap: TOOLBAR_DRAG_GAP,
      hysteresis: TOOLBAR_FOLD_HYSTERESIS,
      active: true,
    }
    // Exact fit for k=0 needs 78 + 26 + (28 + 2 + 28) + 6 = 168 px.
    expect(
      computeToolbarFold({ ...base, availableWidth: 168, previousFolded: 0 }).foldedCount,
    ).toBe(0)
    // 1 px narrower folds immediately to k=2 (leaving Activity + More).
    expect(
      computeToolbarFold({ ...base, availableWidth: 167, previousFolded: 0 }).foldedCount,
    ).toBe(2)
    // Widening back to 168..171 (< 168 + 4) holds k=2 without jitter.
    expect(
      computeToolbarFold({ ...base, availableWidth: 168, previousFolded: 2 }).foldedCount,
    ).toBe(2)
    expect(
      computeToolbarFold({ ...base, availableWidth: 171.9, previousFolded: 2 }).foldedCount,
    ).toBe(2)
    // At 172 (4 px to spare for k=0), skips k=1 (whose slack is 0) and unfolds cleanly to k=0.
    expect(
      computeToolbarFold({ ...base, availableWidth: 172, previousFolded: 2 }).foldedCount,
    ).toBe(0)
  })

  it('folds optional buttons left group left-to-right, then right group left-to-right', () => {
    const result = computeToolbarFold({
      availableWidth: 185,
      fixedLeftWidth: 78,
      leftItems: [
        { id: 'pin', width: 26 },
        { id: 'new-session', width: 30 },
      ],
      rightItems: [
        { id: 'search', width: 28 },
        { id: 'activity', width: 28 },
        { id: 'settings', width: 28 },
      ],
      moreWidth: 28,
      rightGap: 2,
      active: true,
    })
    // k=0 needs 78 + 56 + 88 + 6 = 228
    // k=1 (pin) needs 78 + 30 + (28 + 2 + 88) + 6 = 232
    // k=2 (pin, new-session) needs 78 + (28 + 2 + 88) + 6 = 202
    // k=3 (pin, new-session, search) needs 78 + (28 + 2 + 58) + 6 = 172 <= 185
    expect(result.folded).toEqual(['pin', 'new-session', 'search'])
    expect(result.visibleLeft).toEqual([])
    expect(result.visibleRight).toEqual(['activity', 'settings'])
    expect(result.showMore).toBe(true)
  })

  it('places More at the right edge even when the right group starts empty', () => {
    const result = computeToolbarFold({
      availableWidth: 150,
      fixedLeftWidth: 78,
      leftItems: [
        { id: 'pin', width: 26 },
        { id: 'search', width: 30 },
        { id: 'activity', width: 30 },
      ],
      rightItems: [],
      moreWidth: 28,
      rightGap: 2,
      active: true,
    })
    // k=0 needs 78 + 86 + 6 = 170 > 150
    // k=1 needs 78 + 60 + 28 + 6 = 172 > 150
    // k=2 needs 78 + 30 + 28 + 6 = 142 <= 150
    expect(result).toEqual({
      foldedCount: 2,
      folded: ['pin', 'search'],
      visibleLeft: ['activity'],
      visibleRight: [],
      showMore: true,
    })
  })

  it('never folds fixed left controls even when they alone exceed available width', () => {
    const result = computeToolbarFold({
      availableWidth: 80,
      fixedLeftWidth: 104,
      leftItems: DEFAULT_LEFT,
      rightItems: DEFAULT_RIGHT,
      moreWidth: 28,
      rightGap: 2,
      active: true,
    })
    expect(result.folded).toEqual(['pin', 'search', 'activity'])
    expect(result.visibleLeft).toEqual([])
    expect(result.visibleRight).toEqual([])
    expect(result.showMore).toBe(true)
  })
})

describe('reorderToolbarLists', () => {
  const fullLeft = ['pin'] as const
  const fullRight = [
    'search',
    'activity',
    'new-session',
    'overview',
    'all-history',
    'terminal',
    'settings',
  ] as const

  it('moves a right item across the divider into the left group', () => {
    // Entries: [pin(0), DIVIDER(1), search(2), activity(3), ...]
    const next = reorderToolbarLists(fullLeft, fullRight, 2, 1)
    expect(next.toolbarLeft).toEqual(['pin', 'search'])
    expect(next.toolbarRight).toEqual([
      'activity',
      'new-session',
      'overview',
      'all-history',
      'terminal',
      'settings',
    ])
  })

  it('moves a left item across the divider into the right group, leaving left empty', () => {
    // Entries: [pin(0), DIVIDER(1), search(2), ...] -> move 0 to 1 puts pin after DIVIDER
    const next = reorderToolbarLists(fullLeft, fullRight, 0, 1)
    expect(next.toolbarLeft).toEqual([])
    expect(next.toolbarRight[0]).toBe('pin')
    expect(next.toolbarRight[1]).toBe('search')
  })

  it('moves an item into an empty left group by crossing the divider at index 0', () => {
    // Entries: [DIVIDER(0), pin(1), search(2), ...]
    const next = reorderToolbarLists([], ['pin', ...fullRight], 1, 0)
    expect(next.toolbarLeft).toEqual(['pin'])
    expect(next.toolbarRight).toEqual([...fullRight])
  })

  it('preserves hidden pin in its original side on platforms without toolbar pin', () => {
    // Visible entries without pin: [DIVIDER(0), search(1), activity(2), ...]
    const next = reorderToolbarLists(fullLeft, fullRight, 1, 0, { includePin: false })
    expect(next.toolbarLeft).toEqual(['pin', 'search'])
    expect(next.toolbarRight[0]).toBe('activity')
  })

  it('ignores attempts to drag the divider itself', () => {
    const next = reorderToolbarLists(fullLeft, fullRight, 1, 3)
    expect(next.toolbarLeft).toEqual([...fullLeft])
    expect(next.toolbarRight).toEqual([...fullRight])
  })
})
