import { describe, expect, it } from 'vitest'
import {
  DEFAULT_VIRTUAL_ROW_HEIGHT,
  VIRTUAL_ROW_OVERSCAN,
  computeRevealRowScrollTop,
  computeVirtualWindow,
  nextVirtualViewport,
  resolveVirtualRowHeight,
  shouldTriggerVirtualReveal,
} from './virtual-rows'

describe('resolveVirtualRowHeight', () => {
  it('preserves positive finite row heights and falls back to 28px on invalid or missing values', () => {
    expect(resolveVirtualRowHeight(40)).toBe(40)
    expect(resolveVirtualRowHeight(28)).toBe(28)
    expect(resolveVirtualRowHeight(undefined)).toBe(DEFAULT_VIRTUAL_ROW_HEIGHT)
    expect(resolveVirtualRowHeight(null)).toBe(DEFAULT_VIRTUAL_ROW_HEIGHT)
    expect(resolveVirtualRowHeight(Number.NaN)).toBe(DEFAULT_VIRTUAL_ROW_HEIGHT)
    expect(resolveVirtualRowHeight(0)).toBe(DEFAULT_VIRTUAL_ROW_HEIGHT)
    expect(resolveVirtualRowHeight(-12)).toBe(DEFAULT_VIRTUAL_ROW_HEIGHT)
    expect(resolveVirtualRowHeight(Number.POSITIVE_INFINITY)).toBe(DEFAULT_VIRTUAL_ROW_HEIGHT)
  })
})

describe('computeVirtualWindow', () => {
  it('computes bounded row slices and whole-pixel offsetY for large workspaces (260k rows)', () => {
    const count = 267_049
    const win = computeVirtualWindow({ top: 1_400_000.4, height: 616 }, count, 28, 8)
    // Math.floor(1_400_000.4 / 28) = 50_000 -> first = 49_992, last = ceil((1_400_000.4 + 616)/28) + 8 = 50_031
    expect(win.first).toBe(49_992)
    expect(win.last).toBe(50_031)
    expect(win.totalHeight).toBe(count * 28)
    expect(win.offsetY).toBe(49_992 * 28)
    expect(Number.isInteger(win.offsetY)).toBe(true)
  })

  it('clamps scrollTop when a list shrinks or overshoots maxScrollTop', () => {
    const win = computeVirtualWindow({ top: 5_000, height: 280 }, 20, 28, 8)
    // totalHeight = 560, maxScrollTop = 280 -> floor(280/28) - 8 = 2
    expect(win.totalHeight).toBe(560)
    expect(win.first).toBe(2)
    expect(win.last).toBe(20)
    expect(win.offsetY).toBe(56)
  })

  it('handles empty, negative, and non-finite inputs safely', () => {
    expect(computeVirtualWindow({ top: 100, height: 300 }, 0, 28)).toEqual({
      first: 0,
      last: 0,
      totalHeight: 0,
      offsetY: 0,
    })
    expect(computeVirtualWindow({ top: Number.NaN, height: Number.NaN }, 10, Number.NaN)).toEqual({
      first: 0,
      last: 8,
      totalHeight: 280,
      offsetY: 0,
    })
  })
})

describe('nextVirtualViewport', () => {
  it('preserves viewport reference identity for sub-row scroll/height jitter within the same slice', () => {
    const prev = { top: 282, height: 420 }
    // Small scroll or height variations within the same [first, end) window do not trigger a render.
    const same1 = nextVirtualViewport(prev, 285, 420, 28, VIRTUAL_ROW_OVERSCAN)
    const same2 = nextVirtualViewport(prev, 282, 420.4, 28, VIRTUAL_ROW_OVERSCAN)
    expect(same1).toBe(prev)
    expect(same2).toBe(prev)
  })

  it('ignores zero or non-finite heights from hidden containers so scroll state is never wiped', () => {
    const prev = { top: 840, height: 500 }
    expect(nextVirtualViewport(prev, 0, 0, 28)).toBe(prev)
    expect(nextVirtualViewport(prev, 0, -10, 28)).toBe(prev)
    expect(nextVirtualViewport(prev, 0, Number.NaN, 28)).toBe(prev)
  })

  it('records the first positive measured height even when initialScroll stays unchanged', () => {
    const initial = { top: 560, height: 0 }
    const measured = nextVirtualViewport(initial, 560, 420, 28)
    expect(measured).not.toBe(initial)
    expect(measured).toEqual({ top: 560, height: 420 })
  })

  it('updates when crossing a row boundary or when resize changes the rendered slice', () => {
    const prev = { top: 280, height: 420 }
    const scrolled = nextVirtualViewport(prev, 308, 420, 28)
    expect(scrolled).not.toBe(prev)
    expect(scrolled).toEqual({ top: 308, height: 420 })

    const resized = nextVirtualViewport(prev, 280, 460, 28)
    expect(resized).not.toBe(prev)
    expect(resized).toEqual({ top: 280, height: 460 })
  })
})

describe('computeRevealRowScrollTop', () => {
  it('returns null when unmeasured, out of bounds, or already fully visible', () => {
    expect(
      computeRevealRowScrollTop({
        scrollTop: 0,
        clientHeight: 0,
        paddingTop: 4,
        paddingBottom: 4,
        index: 10,
        rowHeight: 28,
        count: 50,
      }),
    ).toBeNull()
    expect(
      computeRevealRowScrollTop({
        scrollTop: 0,
        clientHeight: 280,
        paddingTop: 0,
        paddingBottom: 0,
        index: -1,
        rowHeight: 28,
        count: 50,
      }),
    ).toBeNull()
    expect(
      computeRevealRowScrollTop({
        scrollTop: 0,
        clientHeight: 280,
        paddingTop: 0,
        paddingBottom: 0,
        index: 50,
        rowHeight: 28,
        count: 50,
      }),
    ).toBeNull()
    expect(
      computeRevealRowScrollTop({
        scrollTop: 100,
        clientHeight: 280,
        paddingTop: 0,
        paddingBottom: 0,
        index: 5,
        rowHeight: 28,
        count: 50,
      }),
    ).toBeNull()
  })

  it('scrolls minimally up or down to reveal rows outside the viewport', () => {
    // Row 2 starts at 60px (paddingTop 4 + 2*28), above scrollTop 200 -> scrolls to 60.
    expect(
      computeRevealRowScrollTop({
        scrollTop: 200,
        clientHeight: 280,
        paddingTop: 4,
        paddingBottom: 4,
        index: 2,
        rowHeight: 28,
        count: 50,
      }),
    ).toBe(60)
    // Row 20 ends at 4 + 21*28 + 4 = 596, below 0 + 280 -> scrolls to 316.
    expect(
      computeRevealRowScrollTop({
        scrollTop: 0,
        clientHeight: 280,
        paddingTop: 4,
        paddingBottom: 4,
        index: 20,
        rowHeight: 28,
        count: 50,
      }),
    ).toBe(316)
  })
})

describe('shouldTriggerVirtualReveal (#7011)', () => {
  it('triggers once per scrollKey and ignores subsequent index shifts from refreshes or folder toggles', () => {
    // Waiting for async root load (scrollTo === null) does not trigger.
    expect(
      shouldTriggerVirtualReveal({
        scrollTo: null,
        scrollKey: 'open:1',
        lastRevealedKey: null,
        count: 100,
        clientHeight: 400,
      }),
    ).toBe(false)

    // Waiting for layout measurement (clientHeight === 0) does not trigger.
    expect(
      shouldTriggerVirtualReveal({
        scrollTo: 42,
        scrollKey: 'open:1',
        lastRevealedKey: null,
        count: 100,
        clientHeight: 0,
      }),
    ).toBe(false)

    // Once resolved and measured, reveals once.
    expect(
      shouldTriggerVirtualReveal({
        scrollTo: 42,
        scrollKey: 'open:1',
        lastRevealedKey: null,
        count: 100,
        clientHeight: 400,
      }),
    ).toBe(true)

    // Expanding a folder or receiving a background refresh shifts openIndex 42 -> 75: must NOT re-scroll.
    expect(
      shouldTriggerVirtualReveal({
        scrollTo: 75,
        scrollKey: 'open:1',
        lastRevealedKey: 'open:1',
        count: 133,
        clientHeight: 400,
      }),
    ).toBe(false)

    // An explicit new reveal request with a fresh monotonic key triggers once again.
    expect(
      shouldTriggerVirtualReveal({
        scrollTo: 90,
        scrollKey: 'folder:2',
        lastRevealedKey: 'open:1',
        count: 133,
        clientHeight: 400,
      }),
    ).toBe(true)
  })

  it('suppresses auto-scroll when scrollKey is null (e.g. remounting an already-revealed panel)', () => {
    expect(
      shouldTriggerVirtualReveal({
        scrollTo: 12,
        scrollKey: null,
        lastRevealedKey: null,
        count: 100,
        clientHeight: 400,
      }),
    ).toBe(false)
  })

  it('supports legacy callers without scrollKey without re-triggering on count-only changes', () => {
    expect(
      shouldTriggerVirtualReveal({
        scrollTo: 10,
        lastRevealedKey: null,
        count: 50,
        clientHeight: 400,
      }),
    ).toBe(true)
    expect(
      shouldTriggerVirtualReveal({
        scrollTo: 10,
        lastRevealedKey: 10,
        count: 60,
        clientHeight: 400,
      }),
    ).toBe(false)
    expect(
      shouldTriggerVirtualReveal({
        scrollTo: 15,
        lastRevealedKey: 10,
        count: 60,
        clientHeight: 400,
      }),
    ).toBe(true)
  })
})
