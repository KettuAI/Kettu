import { describe, expect, it } from 'vitest'
import { computePopPlacement, computeSafeX, POP_EDGE, POP_GAP } from './artifact-pop-place'

describe('artifact popover horizontal safe bounds (computeSafeX)', () => {
  it('uses full stage width minus edge padding when no side cards are open', () => {
    const safeX = computeSafeX({
      area: { left: 260, right: 1460, width: 1200 },
    })
    expect(safeX).toEqual({ lo: POP_EDGE, hi: 1200 - POP_EDGE })
  })

  it('subtracts floating right-side card footprint rendered via right.body on float layout', () => {
    // 1280px canvas stage with a 320px right card inset 12px from the right edge (332px total).
    const safeX = computeSafeX({
      area: { left: 100, right: 1380, width: 1280 },
      rightCard: {
        side: 'right',
        rect: { left: 1048, top: 60, right: 1368, bottom: 848 },
      },
      chrome: { left: 0, right: 332 },
    })
    expect(safeX).toEqual({ lo: 8, hi: 940 })
  })

  it('holds full settled right clearance during card slide-in animation via chrome.right', () => {
    // Frame 0 of slide('right') shifts the card +12px right before settling; chrome.right keeps 332px.
    const safeX = computeSafeX({
      area: { left: 0, right: 1280, width: 1280 },
      rightCard: {
        side: 'right',
        rect: { left: 960, top: 12, right: 1280, bottom: 788 },
      },
      chrome: { left: 0, right: 332 },
    })
    expect(safeX).toEqual({ lo: 8, hi: 940 })
  })

  it('avoids right-side card even when only the DOM card footprint is measured', () => {
    const safeX = computeSafeX({
      area: { left: 0, right: 1280, width: 1280 },
      rightCard: {
        side: 'right',
        rect: { left: 948, top: 12, right: 1268, bottom: 788 },
      },
    })
    expect(safeX).toEqual({ lo: 8, hi: 940 })
  })

  it('does not double-subtract under beside layout where the stage already stops before the card', () => {
    // 1280px body padded 332px on the right leaves an 948px stage adjacent to the right card.
    const safeX = computeSafeX({
      area: { left: 260, right: 1208, width: 948 },
      rightCard: {
        side: 'right',
        rect: { left: 1208, top: 60, right: 1528, bottom: 848 },
      },
      chrome: { left: 0, right: 0 },
    })
    expect(safeX).toEqual({ lo: 8, hi: 940 })
  })

  it('does not subtract horizontal width when the right card docks at the bottom on narrow viewports', () => {
    // Narrow 560px stage with a full-width bottom-docked card (data-side="bottom").
    const safeX = computeSafeX({
      area: { left: 700, right: 1260, width: 560 },
      rightCard: {
        side: 'bottom',
        rect: { left: 708, top: 460, right: 1252, bottom: 792 },
      },
      chrome: { left: 0, right: 0 },
    })
    expect(safeX).toEqual({ lo: 8, hi: 552 })
  })

  it('ignores stale chrome.right when the mounted right card is explicitly bottom-docked', () => {
    const safeX = computeSafeX({
      area: { left: 0, right: 560, width: 560 },
      rightCard: {
        side: 'bottom',
        rect: { left: 8, top: 460, right: 552, bottom: 792 },
      },
      chrome: { left: 0, right: 332 },
    })
    expect(safeX).toEqual({ lo: 8, hi: 552 })
  })

  it('accounts for both floating left and right cards simultaneously', () => {
    // 1280px canvas with 288px PagesCard (+12px edge = 300px) and 320px CommentsCard (+12px = 332px).
    const safeX = computeSafeX({
      area: { left: 0, right: 1280, width: 1280 },
      leftCard: {
        side: 'left',
        rect: { left: 12, top: 12, right: 300, bottom: 788 },
      },
      rightCard: {
        side: 'right',
        rect: { left: 948, top: 12, right: 1268, bottom: 788 },
      },
      chrome: { left: 300, right: 332 },
    })
    expect(safeX).toEqual({ lo: 308, hi: 940 })
  })

  it('ignores zero-dimension or non-overlapping card rects', () => {
    const safeX = computeSafeX({
      area: { left: 100, right: 1000, width: 900 },
      leftCard: {
        side: 'left',
        rect: { left: 100, top: 12, right: 100, bottom: 788 },
      },
      rightCard: {
        side: 'right',
        rect: { left: 1000, top: 12, right: 1320, bottom: 788 },
      },
    })
    expect(safeX).toEqual({ lo: 8, hi: 892 })
  })
})

describe('artifact popover placement with side-card avoidance (computePopPlacement)', () => {
  const POP = { width: 320, height: 180 }

  it('flips a popover to the left of a right-side canvas anchor instead of entering CommentsCard', () => {
    const area = { left: 0, right: 1280, width: 1280, height: 800 }
    const safeX = computeSafeX({
      area,
      rightCard: {
        side: 'right',
        rect: { left: 948, top: 12, right: 1268, bottom: 788 },
      },
      chrome: { left: 0, right: 332 },
    })

    const placed = computePopPlacement({
      anchor: { left: 760, top: 200, right: 900, bottom: 260 },
      area: { width: area.width, height: area.height },
      popover: POP,
      safeX,
      narrow: false,
    })

    expect(placed.side).toBe('left')
    expect(placed.left).toBe(760 - POP_GAP - POP.width)
    expect(placed.left + placed.width).toBeLessThanOrEqual(safeX.hi)
  })

  it('clamps left placement clear of the right card when the anchor extends behind the card', () => {
    const safeX = computeSafeX({
      area: { left: 0, right: 1280, width: 1280 },
      rightCard: {
        side: 'right',
        rect: { left: 948, top: 12, right: 1268, bottom: 788 },
      },
      chrome: { left: 0, right: 332 },
    })

    const placed = computePopPlacement({
      anchor: { left: 1020, top: 220, right: 1120, bottom: 270 },
      area: { width: 1280, height: 800 },
      popover: POP,
      safeX,
      narrow: false,
    })

    expect(placed.side).toBe('left')
    expect(placed.left).toBe(safeX.hi - POP.width)
    expect(placed.left + placed.width).toBe(safeX.hi)
    expect(placed.left + placed.width).toBeLessThan(948)
  })

  it('clamps right placement clear of a floating left card when the anchor sits behind it', () => {
    const safeX = computeSafeX({
      area: { left: 0, right: 1280, width: 1280 },
      leftCard: {
        side: 'left',
        rect: { left: 12, top: 12, right: 300, bottom: 788 },
      },
      chrome: { left: 300, right: 0 },
    })

    const placed = computePopPlacement({
      anchor: { left: 80, top: 220, right: 160, bottom: 270 },
      area: { width: 1280, height: 800 },
      popover: POP,
      safeX,
      narrow: false,
    })

    expect(placed.side).toBe('right')
    expect(placed.left).toBe(safeX.lo)
    expect(placed.left).toBeGreaterThan(300)
  })

  it('fits inside the remaining unobstructed width at the tightest side-docked middle tier (640px)', () => {
    const safeX = computeSafeX({
      area: { left: 0, right: 640, width: 640 },
      rightCard: {
        side: 'right',
        rect: { left: 308, top: 12, right: 628, bottom: 788 },
      },
      chrome: { left: 0, right: 332 },
    })

    const placed = computePopPlacement({
      anchor: { left: 180, top: 160, right: 280, bottom: 210 },
      area: { width: 640, height: 800 },
      popover: POP,
      safeX,
      narrow: false,
    })

    expect(placed.width).toBe(292)
    expect(placed.left).toBe(8)
    expect(placed.left + placed.width).toBe(300)
    expect(placed.left + placed.width).toBeLessThan(308)
  })

  it('preserves full popover width when narrow tier docks the right card at the bottom', () => {
    const safeX = computeSafeX({
      area: { left: 0, right: 560, width: 560 },
      rightCard: {
        side: 'bottom',
        rect: { left: 8, top: 440, right: 552, bottom: 792 },
      },
      chrome: { left: 0, right: 0 },
    })

    const placed = computePopPlacement({
      anchor: { left: 320, top: 100, right: 480, bottom: 150 },
      area: { width: 560, height: 424 },
      popover: POP,
      safeX,
      narrow: true,
    })

    expect(placed.width).toBe(320)
    expect(placed.left).toBe(560 - POP_EDGE - 320)
    expect(placed.left + placed.width).toBe(560 - POP_EDGE)
  })

  it('centers anchorless popovers inside the unobstructed area between side cards', () => {
    const safeX = computeSafeX({
      area: { left: 0, right: 1280, width: 1280 },
      rightCard: {
        side: 'right',
        rect: { left: 948, top: 12, right: 1268, bottom: 788 },
      },
      chrome: { left: 0, right: 332 },
    })

    const placed = computePopPlacement({
      anchor: null,
      area: { width: 1280, height: 800 },
      popover: POP,
      safeX,
      narrow: false,
    })

    expect(placed.side).toBe('center')
    expect(placed.left).toBe(8 + (932 - 320) / 2)
    expect(placed.left + placed.width).toBeLessThanOrEqual(safeX.hi)
  })

  it('keeps offscreen docked popovers outside the right card', () => {
    const safeX = computeSafeX({
      area: { left: 0, right: 1280, width: 1280 },
      rightCard: {
        side: 'right',
        rect: { left: 948, top: 12, right: 1268, bottom: 788 },
      },
      chrome: { left: 0, right: 332 },
    })

    const placed = computePopPlacement({
      anchor: { left: 960, top: -120, right: 1100, bottom: -40 },
      area: { width: 1280, height: 800 },
      popover: POP,
      safeX,
      narrow: false,
    })

    expect(placed.side).toBe('dock')
    expect(placed.offscreen).toBe('top')
    expect(placed.left + placed.width).toBeLessThanOrEqual(safeX.hi)
  })
})
