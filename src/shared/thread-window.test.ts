import { describe, expect, it } from 'vitest'
import {
  DESKTOP_GRID_WINDOW_CONFIG,
  DESKTOP_SPLIT_WINDOW_CONFIG,
  DESKTOP_WINDOW_CONFIG,
  computeIdleWindow,
  estimateVisibleIndexRange,
  expandWindowForScroll,
  WEB_WINDOW_CONFIG,
  windowConfigForPanes,
} from './thread-window'

describe('estimateVisibleIndexRange', () => {
  it('locates the actual visible range in mixed short and tall items instead of drifting linearly', () => {
    // 160 short tool rows (30px each = 4,800px) followed by 40 tall prose/code blocks (500px each = 20,000px).
    const heights = Array.from({ length: 200 }, (_, i) => (i < 160 ? 30 : 500))
    const scrollHeight = heights.reduce((sum, h) => sum + h, 0) // 24,800px
    const clientHeight = 800

    // Right at the boundary (scrollTop = 4,800px) where item 160 begins.
    // Linear scrollTop / maxScroll would estimate index ~40, off by 120 items.
    const atBoundary = estimateVisibleIndexRange({
      scrollTop: 4800,
      clientHeight,
      scrollHeight,
      shownFrom: 0,
      totalItems: heights.length,
      heightAt: (i) => heights[i]!,
    })
    expect(atBoundary).toEqual({ start: 160, end: 161 })

    // Inside the short-item region (scrollTop = 3,000px -> items 100..126).
    const inShortRegion = estimateVisibleIndexRange({
      scrollTop: 3000,
      clientHeight,
      scrollHeight,
      shownFrom: 0,
      totalItems: heights.length,
      heightAt: (i) => heights[i]!,
    })
    expect(inShortRegion).toEqual({ start: 100, end: 126 })

    // Reversed skew: tall blocks first, dense short rows at the end.
    const reversed = Array.from({ length: 300 }, (_, i) => (i < 40 ? 500 : 30))
    const revScrollHeight = reversed.reduce((sum, h) => sum + h, 0) // 27,800px
    const atReversedBoundary = estimateVisibleIndexRange({
      scrollTop: 20000,
      clientHeight,
      scrollHeight: revScrollHeight,
      shownFrom: 0,
      totalItems: reversed.length,
      heightAt: (i) => reversed[i]!,
    })
    expect(atReversedBoundary).toEqual({ start: 40, end: 66 })
  })

  it('respects shownFrom offset and scales cleanly when scrollHeight includes padding or drift', () => {
    const heights = Array.from({ length: 120 }, (_, i) => (i < 100 ? 40 : 400))
    // Only items [20, 119] are rendered: 80 * 40 + 20 * 400 = 11,200px; add 88px column padding.
    const totalEstimated = 80 * 40 + 20 * 400
    const scrollHeight = totalEstimated + 88

    const top = estimateVisibleIndexRange({
      scrollTop: 0,
      clientHeight: 600,
      scrollHeight,
      shownFrom: 20,
      totalItems: heights.length,
      heightAt: (i) => heights[i]!,
    })
    expect(top?.start).toBe(20)
    expect(top?.end).toBeGreaterThanOrEqual(34)
    expect(top?.end).toBeLessThanOrEqual(36)

    const bottom = estimateVisibleIndexRange({
      scrollTop: scrollHeight - 600,
      clientHeight: 600,
      scrollHeight,
      shownFrom: 20,
      totalItems: heights.length,
      heightAt: (i) => heights[i]!,
    })
    expect(bottom).toEqual({ start: 118, end: 119 })
  })

  it('handles edge cases: single tall item, rubber-band overscroll, non-scrollable, and invalid heights', () => {
    const withGiant = [100, 3000, 100]
    expect(
      estimateVisibleIndexRange({
        scrollTop: 1000,
        clientHeight: 600,
        scrollHeight: 3200,
        shownFrom: 0,
        totalItems: 3,
        heightAt: (i) => withGiant[i]!,
      }),
    ).toEqual({ start: 1, end: 1 })

    // Rubber-band overscroll above 0 and past maxScroll.
    expect(
      estimateVisibleIndexRange({
        scrollTop: -120,
        clientHeight: 200,
        scrollHeight: 1000,
        shownFrom: 0,
        totalItems: 10,
        heightAt: () => 100,
      }),
    ).toEqual({ start: 0, end: 1 })
    expect(
      estimateVisibleIndexRange({
        scrollTop: 5000,
        clientHeight: 200,
        scrollHeight: 1000,
        shownFrom: 0,
        totalItems: 10,
        heightAt: () => 100,
      }),
    ).toEqual({ start: 8, end: 9 })

    // Content fits completely in viewport.
    expect(
      estimateVisibleIndexRange({
        scrollTop: 0,
        clientHeight: 1000,
        scrollHeight: 400,
        shownFrom: 5,
        totalItems: 15,
        heightAt: () => 40,
      }),
    ).toEqual({ start: 5, end: 14 })

    // Empty and single-item ranges, plus defensive clamping of non-positive/NaN heights.
    expect(
      estimateVisibleIndexRange({
        scrollTop: 0,
        clientHeight: 500,
        scrollHeight: 0,
        shownFrom: 10,
        totalItems: 10,
      }),
    ).toBeNull()
    expect(
      estimateVisibleIndexRange({
        scrollTop: 0,
        clientHeight: 500,
        scrollHeight: 100,
        shownFrom: 4,
        totalItems: 5,
        heightAt: () => Number.NaN,
      }),
    ).toEqual({ start: 4, end: 4 })
  })

  it('falls back to proportional scroll estimation when no heightAt is given', () => {
    expect(
      estimateVisibleIndexRange({
        scrollTop: 500,
        clientHeight: 200,
        scrollHeight: 1200,
        shownFrom: 0,
        totalItems: 101,
      }),
    ).toEqual({ start: 46, end: 54 })
  })
})

describe('expandWindowForScroll', () => {
  it('caps what an unbroken scroll mounts before a window exists', () => {
    const { hardCapMounted } = DESKTOP_WINDOW_CONFIG
    const visible = { start: 5, end: 9 }
    const scroll = (total: number) =>
      expandWindowForScroll(null, visible, 0, total, DESKTOP_WINDOW_CONFIG)
    expect(scroll(hardCapMounted * 2)).toBeNull()
    const window = scroll(hardCapMounted * 2 + 1)!
    expect(window.start).toBeLessThanOrEqual(visible.start)
    expect(window.end).toBeGreaterThanOrEqual(visible.end)
    expect(window.end - window.start + 1).toBeLessThanOrEqual(hardCapMounted)
  })

  it('jumps directly to the needed band on a disjoint fast scroll without mounting skipped items', () => {
    const next = expandWindowForScroll(
      { start: 260, end: 299 },
      { start: 40, end: 48 },
      0,
      300,
      WEB_WINDOW_CONFIG,
    )
    expect(next).toEqual({
      start: 40 - WEB_WINDOW_CONFIG.expandBufferItems,
      end: 48 + WEB_WINDOW_CONFIG.expandBufferItems,
    })
  })

  it('trims only the far side opposite the visible band when contiguous expansion exceeds hardCapMounted', () => {
    // Scrolling upward past hardCapMounted (140) trims the tail end, never expanding past needStart.
    const up = expandWindowForScroll(
      { start: 170, end: 299 },
      { start: 160, end: 168 },
      0,
      300,
      WEB_WINDOW_CONFIG,
    )
    expect(up).toEqual({
      start: 160 - WEB_WINDOW_CONFIG.expandBufferItems,
      end: 160 - WEB_WINDOW_CONFIG.expandBufferItems + WEB_WINDOW_CONFIG.hardCapMounted - 1,
    })

    // Scrolling downward past hardCapMounted trims the leading start, never expanding past needEnd.
    const down = expandWindowForScroll(
      { start: 0, end: 130 },
      { start: 132, end: 140 },
      0,
      300,
      WEB_WINDOW_CONFIG,
    )
    expect(down).toEqual({
      start: 140 + WEB_WINDOW_CONFIG.expandBufferItems - WEB_WINDOW_CONFIG.hardCapMounted + 1,
      end: 140 + WEB_WINDOW_CONFIG.expandBufferItems,
    })
  })

  it('always keeps every visible item mounted even when the visible band exceeds hardCapMounted', () => {
    const next = expandWindowForScroll(
      { start: 200, end: 250 },
      { start: 20, end: 110 },
      0,
      300,
      DESKTOP_GRID_WINDOW_CONFIG,
    )
    expect(next).toEqual({ start: 20, end: 110 })
  })
})

describe('computeIdleWindow', () => {
  it('never skips updating via hysteresis when a visible item is outside the current window', () => {
    // Current starts at 100 while visible starts at 98 (difference 2 < hysteresis 4).
    const next = computeIdleWindow(
      { start: 100, end: 130 },
      { start: 98, end: 105 },
      98,
      200,
      WEB_WINDOW_CONFIG,
    )
    expect(next).toEqual({ start: 98, end: 133 })

    // When all visible items are already mounted inside current, hysteresis still avoids churn.
    const skipped = computeIdleWindow(
      { start: 98, end: 130 },
      { start: 100, end: 105 },
      98,
      200,
      WEB_WINDOW_CONFIG,
    )
    expect(skipped).toBeNull()
  })

  it('activates virtualization on mid-length 96-item desktop threads while preserving visible band and tail', () => {
    expect(DESKTOP_WINDOW_CONFIG.windowThreshold).toBeGreaterThanOrEqual(36)
    expect(DESKTOP_WINDOW_CONFIG.windowThreshold).toBeLessThanOrEqual(40)
    expect(DESKTOP_WINDOW_CONFIG.overscanItems).toBeGreaterThanOrEqual(16)
    expect(DESKTOP_WINDOW_CONFIG.overscanItems).toBeLessThanOrEqual(20)
    expect(DESKTOP_WINDOW_CONFIG.hardCapMounted).toBeGreaterThan(
      DESKTOP_SPLIT_WINDOW_CONFIG.hardCapMounted,
    )
    expect(DESKTOP_SPLIT_WINDOW_CONFIG.hardCapMounted).toBeGreaterThan(
      DESKTOP_GRID_WINDOW_CONFIG.hardCapMounted,
    )
    expect(windowConfigForPanes(1, false)).toBe(DESKTOP_WINDOW_CONFIG)
    expect(windowConfigForPanes(2, false)).toBe(DESKTOP_SPLIT_WINDOW_CONFIG)
    expect(windowConfigForPanes(4, false)).toBe(DESKTOP_GRID_WINDOW_CONFIG)

    const total = 96
    // Below threshold: no virtualization.
    expect(computeIdleWindow(null, { start: 30, end: 37 }, 0, 38, DESKTOP_WINDOW_CONFIG)).toBeNull()

    // At 96 items resting near the bottom, idle eviction keeps only the visible band + overscan.
    const atBottom = computeIdleWindow(
      null,
      { start: 90, end: 95 },
      0,
      total,
      DESKTOP_WINDOW_CONFIG,
    )
    expect(atBottom).toEqual({
      start: 90 - DESKTOP_WINDOW_CONFIG.overscanItems,
      end: 95,
    })

    // Scrolling upward expands seamlessly ahead of the viewport without unmounting visible items.
    const scrolledUp = expandWindowForScroll(
      atBottom,
      { start: 65, end: 71 },
      0,
      total,
      DESKTOP_WINDOW_CONFIG,
    )
    expect(scrolledUp).not.toBeNull()
    expect(scrolledUp!.start).toBe(65 - DESKTOP_WINDOW_CONFIG.expandBufferItems)
    expect(scrolledUp!.end).toBe(95)

    // Settling mid-thread trims far tail and head items symmetrically around visible range.
    const settledMid = computeIdleWindow(
      scrolledUp,
      { start: 42, end: 47 },
      0,
      total,
      DESKTOP_WINDOW_CONFIG,
    )
    expect(settledMid).toEqual({
      start: 42 - DESKTOP_WINDOW_CONFIG.overscanItems,
      end: 47 + DESKTOP_WINDOW_CONFIG.overscanItems,
    })
  })
})
