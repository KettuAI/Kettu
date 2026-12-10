import { describe, expect, it } from 'vitest'
import {
  CARD_STICKY_MIN_CONTENT_PX,
  CARD_STICKY_MIN_VIEWPORT_FLOOR_PX,
  GROUP_STICKY_MIN_CONTENT_PX,
  computeCollapseAnchorScrollTop,
  computeCollapseDriftCorrection,
  isStickyHeaderStuck,
  resolveCardStickyThreshold,
  resolveNestedStickyOffset,
  shouldEnableCollapsibleSticky,
} from './collapsible-sticky'

describe('collapsible sticky header and collapse anchor math (#4234)', () => {
  it('adapts card sticky threshold cleanly across desktop and short split viewports', () => {
    expect(resolveCardStickyThreshold()).toBe(CARD_STICKY_MIN_CONTENT_PX)
    expect(resolveCardStickyThreshold(900)).toBe(CARD_STICKY_MIN_CONTENT_PX)
    expect(resolveCardStickyThreshold(700)).toBe(CARD_STICKY_MIN_CONTENT_PX)
    expect(resolveCardStickyThreshold(550)).toBe(220)
    expect(resolveCardStickyThreshold(300)).toBe(CARD_STICKY_MIN_VIEWPORT_FLOOR_PX)
    expect(resolveCardStickyThreshold(0)).toBe(CARD_STICKY_MIN_CONTENT_PX)
    expect(resolveCardStickyThreshold(Number.NaN)).toBe(CARD_STICKY_MIN_CONTENT_PX)
  })

  it('gates sticky enablement by open state, block kind, and hysteresis', () => {
    // Closed blocks never enable sticky chrome.
    expect(shouldEnableCollapsibleSticky({ kind: 'group', open: false, contentHeight: 600 })).toBe(
      false,
    )
    expect(shouldEnableCollapsibleSticky({ kind: 'card', open: false, contentHeight: 600 })).toBe(
      false,
    )

    // ToolCallGroup activates at >= 84px and uses hysteresis down to 64px.
    expect(
      shouldEnableCollapsibleSticky({
        kind: 'group',
        open: true,
        contentHeight: GROUP_STICKY_MIN_CONTENT_PX - 1,
      }),
    ).toBe(false)
    expect(
      shouldEnableCollapsibleSticky({
        kind: 'group',
        open: true,
        contentHeight: GROUP_STICKY_MIN_CONTENT_PX,
      }),
    ).toBe(true)
    expect(
      shouldEnableCollapsibleSticky({
        kind: 'group',
        open: true,
        contentHeight: 70,
        previouslyEnabled: true,
      }),
    ).toBe(true)
    expect(
      shouldEnableCollapsibleSticky({
        kind: 'group',
        open: true,
        contentHeight: 60,
        previouslyEnabled: true,
      }),
    ).toBe(false)

    // ToolCallCard ignores short cards and clamped previews (~228px) on normal windows,
    // enables for longer expanded cards (>= 280px), and keeps hysteresis between 240px and 280px.
    expect(
      shouldEnableCollapsibleSticky({
        kind: 'card',
        open: true,
        contentHeight: 228,
        viewportHeight: 900,
      }),
    ).toBe(false)
    expect(
      shouldEnableCollapsibleSticky({
        kind: 'card',
        open: true,
        contentHeight: 280,
        viewportHeight: 900,
      }),
    ).toBe(true)
    expect(
      shouldEnableCollapsibleSticky({
        kind: 'card',
        open: true,
        contentHeight: 250,
        viewportHeight: 900,
        previouslyEnabled: true,
      }),
    ).toBe(true)
    expect(
      shouldEnableCollapsibleSticky({
        kind: 'card',
        open: true,
        contentHeight: 230,
        viewportHeight: 900,
        previouslyEnabled: true,
      }),
    ).toBe(false)

    // Short split pane lowers card threshold so moderately tall cards still stick.
    expect(
      shouldEnableCollapsibleSticky({
        kind: 'card',
        open: true,
        contentHeight: 200,
        viewportHeight: 450,
      }),
    ).toBe(true)
  })

  it('computes nested sticky offset below an expanded outer ToolCallGroup header', () => {
    expect(resolveNestedStickyOffset(false, 36)).toBe(0)
    expect(resolveNestedStickyOffset(true, 0)).toBe(0)
    expect(resolveNestedStickyOffset(true, 35.6)).toBe(36)
    expect(resolveNestedStickyOffset(true, Number.NaN)).toBe(0)
  })

  it('detects stuck state accurately for top-level and nested sticky headers', () => {
    // Resting below viewport top: not stuck.
    expect(
      isStickyHeaderStuck({
        blockTop: 120,
        blockBottom: 920,
        viewportTop: 80,
        stickyTopOffset: 0,
        headerHeight: 36,
      }),
    ).toBe(false)

    // Scrolled into middle of block: stuck.
    expect(
      isStickyHeaderStuck({
        blockTop: -120,
        blockBottom: 680,
        viewportTop: 80,
        stickyTopOffset: 0,
        headerHeight: 36,
      }),
    ).toBe(true)

    // Nested card crossing outer group sticky bottom edge (80 + 36 = 116): stuck.
    expect(
      isStickyHeaderStuck({
        blockTop: 100,
        blockBottom: 500,
        viewportTop: 80,
        stickyTopOffset: 36,
        headerHeight: 30,
      }),
    ).toBe(true)

    // Nested card still below outer group sticky edge (120 > 116): not stuck.
    expect(
      isStickyHeaderStuck({
        blockTop: 120,
        blockBottom: 500,
        viewportTop: 80,
        stickyTopOffset: 36,
        headerHeight: 30,
      }),
    ).toBe(false)

    // Block bottom reached the bottom of the sticky header: un-sticks cleanly.
    expect(
      isStickyHeaderStuck({
        blockTop: -700,
        blockBottom: 116,
        viewportTop: 80,
        stickyTopOffset: 0,
        headerHeight: 36,
      }),
    ).toBe(false)

    // Invalid geometry stays false.
    expect(
      isStickyHeaderStuck({
        blockTop: 50,
        blockBottom: 50,
        viewportTop: 80,
        stickyTopOffset: 0,
        headerHeight: 36,
      }),
    ).toBe(false)
  })

  it('anchors scrollTop back to block top only when top scrolled past sticky clearance', () => {
    // Block top already visible inside viewport: no scroll jump.
    expect(
      computeCollapseAnchorScrollTop({
        blockTop: 140,
        viewportTop: 80,
        viewportHeight: 700,
        scrollTop: 500,
      }),
    ).toBeNull()

    // Block top sits right at the viewport top within epsilon: no scroll jump.
    expect(
      computeCollapseAnchorScrollTop({
        blockTop: 79.5,
        viewportTop: 80,
        viewportHeight: 700,
        scrollTop: 500,
      }),
    ).toBeNull()

    // Collapsing mid-block or from bottom bar when top is 1200px above viewport.
    // blockScrollY = 2400 + (-1200) = 1200; target = 1200 - 12 = 1188.
    expect(
      computeCollapseAnchorScrollTop({
        blockTop: -1120,
        viewportTop: 80,
        viewportHeight: 700,
        scrollTop: 2400,
      }),
    ).toBe(1188)

    // Nested card collapsed while outer group header (36px) is stuck:
    // card top (95) is hidden behind outer sticky line (80 + 36 = 116).
    // blockScrollY = 800 + (95 - 80) = 815; target = 815 - 36 - 12 = 767.
    expect(
      computeCollapseAnchorScrollTop({
        blockTop: 95,
        viewportTop: 80,
        viewportHeight: 700,
        scrollTop: 800,
        stickyTopOffset: 36,
      }),
    ).toBe(767)

    // Block near very start of thread clamps to 0.
    expect(
      computeCollapseAnchorScrollTop({
        blockTop: -200,
        viewportTop: 80,
        viewportHeight: 700,
        scrollTop: 285,
      }),
    ).toBe(0)

    // Respects maxScrollTop cap when provided.
    expect(
      computeCollapseAnchorScrollTop({
        blockTop: -400,
        viewportTop: 80,
        viewportHeight: 700,
        scrollTop: 1500,
        maxScrollTop: 900,
      }),
    ).toBe(900)
  })

  it('corrects post-collapse layout drift without oscillating at scroll bounds', () => {
    // Already aligned at target (viewportTop 80 + clearance 0 + margin 12 = 92).
    expect(
      computeCollapseDriftCorrection({
        blockTop: 93,
        viewportTop: 80,
        scrollTop: 1188,
        maxScrollTop: 2000,
      }),
    ).toBeNull()

    // An off-screen item above expanded by 40px, pushing blockTop down to 132.
    expect(
      computeCollapseDriftCorrection({
        blockTop: 132,
        viewportTop: 80,
        scrollTop: 1188,
        maxScrollTop: 2000,
      }),
    ).toBe(1228)

    // Nested card with 36px outer sticky header drifted upward behind the header (blockTop = 100, target = 128).
    expect(
      computeCollapseDriftCorrection({
        blockTop: 100,
        viewportTop: 80,
        scrollTop: 767,
        maxScrollTop: 2000,
        stickyTopOffset: 36,
      }),
    ).toBe(739)

    // Near bottom of thread (scrollTop already clamped at maxScrollTop): returns null.
    expect(
      computeCollapseDriftCorrection({
        blockTop: 420,
        viewportTop: 80,
        scrollTop: 700,
        maxScrollTop: 700,
      }),
    ).toBeNull()
  })
})
