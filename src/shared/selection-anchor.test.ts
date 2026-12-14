import { describe, expect, it } from 'vitest'
import {
  clampSelectionRect,
  firstLineSelectionRect,
  type RectLike,
  type SelectionBounds,
} from './selection-anchor'

function rect(left: number, top: number, right: number, bottom: number): RectLike {
  return { left, top, right, bottom, width: right - left, height: bottom - top }
}

describe('firstLineSelectionRect', () => {
  it('anchors a wrapped multi-line selection to the first line fragment instead of the union midpoint', () => {
    // Line 1 tail: [520, 680] at y=200..222; Line 2 head: [40, 210] at y=224..246.
    // Full bounding box would span [40, 680] with midpoint 360 (over unselected text on line 1).
    const line1 = rect(520, 200, 680, 222)
    const line2 = rect(40, 224, 210, 246)
    const union = rect(40, 200, 680, 246)

    const anchor = firstLineSelectionRect([line1, line2], union)
    expect(anchor).toEqual({
      left: 520,
      top: 200,
      right: 680,
      bottom: 222,
      width: 160,
      height: 22,
    })
    expect((anchor!.left + anchor!.right) / 2).toBe(600)
  })

  it('keeps a single-line selection centered and merges inline fragments within vertical tolerance', () => {
    const plain = rect(120, 100, 200, 120)
    const inlineCode = rect(200, 99, 260, 121)
    const trailing = rect(260, 101, 310, 120)

    const anchor = firstLineSelectionRect([plain, inlineCode, trailing])
    expect(anchor).toEqual({
      left: 120,
      top: 99,
      right: 310,
      bottom: 121,
      width: 190,
      height: 22,
    })
    expect((anchor!.left + anchor!.right) / 2).toBe(215)
  })

  it('merges only the first visual line across three or more wrapped lines', () => {
    const line1A = rect(410, 100, 500, 120)
    const line1B = rect(500, 102, 620, 121)
    const line2 = rect(80, 126, 620, 146)
    const line3 = rect(80, 152, 240, 172)

    expect(firstLineSelectionRect([line2, line1B, line3, line1A])).toEqual({
      left: 410,
      top: 100,
      right: 620,
      bottom: 121,
      width: 210,
      height: 21,
    })
  })

  it('ignores zero-width, zero-height, and non-finite phantom rects', () => {
    const phantomBreak = rect(680, 180, 680, 200)
    const phantomFlat = rect(40, 190, 680, 190)
    const invalid: RectLike = { left: Number.NaN, top: 0, right: 100, bottom: 20 }
    const line1 = rect(500, 200, 660, 220)
    const line2 = rect(80, 224, 200, 244)

    expect(firstLineSelectionRect([phantomBreak, phantomFlat, invalid, line1, line2])).toEqual({
      left: 500,
      top: 200,
      right: 660,
      bottom: 220,
      width: 160,
      height: 20,
    })
  })

  it('falls back to the bounding rect when clientRects is empty or contains only empty rects', () => {
    const fallback = rect(100, 200, 260, 222)
    expect(firstLineSelectionRect([], fallback)).toEqual({
      left: 100,
      top: 200,
      right: 260,
      bottom: 222,
      width: 160,
      height: 22,
    })
    expect(firstLineSelectionRect([rect(100, 200, 100, 220)], fallback)).toEqual({
      left: 100,
      top: 200,
      right: 260,
      bottom: 222,
      width: 160,
      height: 22,
    })
    expect(firstLineSelectionRect(null, fallback)).toEqual({
      left: 100,
      top: 200,
      right: 260,
      bottom: 222,
      width: 160,
      height: 22,
    })
    expect(firstLineSelectionRect([], rect(100, 200, 100, 200))).toBeNull()
    expect(firstLineSelectionRect([], null)).toBeNull()
  })

  it('clamps to viewport bounds and prefers the topmost visible line when line 1 scrolled above view', () => {
    const bounds: SelectionBounds = { left: 60, top: 100, right: 640, bottom: 500 }

    // Line 1 scrolled completely above bounds.top; line 2 is visible inside bounds.
    const scrolledOffLine1 = rect(480, 40, 620, 62)
    const visibleLine2 = rect(80, 120, 320, 142)
    const visibleLine3 = rect(80, 146, 200, 168)
    expect(
      firstLineSelectionRect([scrolledOffLine1, visibleLine2, visibleLine3], null, { bounds }),
    ).toEqual({
      left: 80,
      top: 120,
      right: 320,
      bottom: 142,
      width: 240,
      height: 22,
    })

    // Horizontally overflowing line 1 gets clamped within bounds.left..bounds.right.
    const overflowing = rect(580, 140, 760, 162)
    expect(firstLineSelectionRect([overflowing], null, { bounds })).toEqual({
      left: 580,
      top: 140,
      right: 640,
      bottom: 162,
      width: 60,
      height: 22,
    })

    // Fallback rect is also clamped to bounds.
    expect(firstLineSelectionRect([], rect(20, 80, 700, 120), { bounds })).toEqual({
      left: 60,
      top: 100,
      right: 640,
      bottom: 120,
      width: 580,
      height: 20,
    })
  })

  it('respects a custom lineTolerance option', () => {
    const a = rect(100, 100, 180, 120)
    const b = rect(180, 106, 260, 126)

    // With default 4px tolerance, b is treated as the next line.
    expect(firstLineSelectionRect([a, b])).toEqual({
      left: 100,
      top: 100,
      right: 180,
      bottom: 120,
      width: 80,
      height: 20,
    })

    // With 8px tolerance, a and b merge on the first line.
    expect(firstLineSelectionRect([a, b], null, { lineTolerance: 8 })).toEqual({
      left: 100,
      top: 100,
      right: 260,
      bottom: 126,
      width: 160,
      height: 26,
    })
  })
})

describe('clampSelectionRect', () => {
  it('clamps coordinates without inverting right/bottom when a rect lies outside bounds', () => {
    const bounds: SelectionBounds = { left: 100, top: 50, right: 500, bottom: 400 }
    expect(
      clampSelectionRect(
        { left: 600, top: 450, right: 700, bottom: 480, width: 100, height: 30 },
        bounds,
      ),
    ).toEqual({
      left: 500,
      top: 400,
      right: 500,
      bottom: 400,
      width: 0,
      height: 0,
    })
  })
})
