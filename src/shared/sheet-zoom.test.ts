import { describe, expect, it } from 'vitest'
import {
  SHEET_DEFAULT_COL,
  SHEET_DEFAULT_ROW,
  SHEET_HEAD_HEIGHT,
  SHEET_ZOOM_DEFAULT,
  SHEET_ZOOM_MAX,
  SHEET_ZOOM_MIN,
  SHEET_ZOOM_STEPS,
  anchoredSheetScroll,
  atMaxSheetZoom,
  atMinSheetZoom,
  buildScaledAxis,
  clampSheetZoom,
  isDefaultSheetZoom,
  matchSheetZoomShortcut,
  placeAt,
  resetSheetZoom,
  rowCells,
  scaleSheetSize,
  sheetZoomMetrics,
  sheetZoomPercent,
  sizeOf,
  startOf,
  stepSheetZoom,
  wheelSheetZoom,
} from './sheet-zoom'

describe('sheet-zoom', () => {
  describe('clampSheetZoom and boundary predicates', () => {
    it('clamps zoom to [70%, 160%] and recovers from non-finite values', () => {
      expect(clampSheetZoom(0.2)).toBe(SHEET_ZOOM_MIN)
      expect(clampSheetZoom(0.7)).toBe(0.7)
      expect(clampSheetZoom(1)).toBe(1)
      expect(clampSheetZoom(1.35)).toBe(1.35)
      expect(clampSheetZoom(1.6)).toBe(1.6)
      expect(clampSheetZoom(3)).toBe(SHEET_ZOOM_MAX)
      expect(clampSheetZoom(Number.NaN)).toBe(SHEET_ZOOM_DEFAULT)
      expect(clampSheetZoom(Number.POSITIVE_INFINITY)).toBe(SHEET_ZOOM_DEFAULT)
      expect(clampSheetZoom(Number.NEGATIVE_INFINITY)).toBe(SHEET_ZOOM_DEFAULT)
    })

    it('reports percentage and boundary states consistently', () => {
      expect(sheetZoomPercent(0.7)).toBe(70)
      expect(sheetZoomPercent(1)).toBe(100)
      expect(sheetZoomPercent(1.6)).toBe(160)
      expect(sheetZoomPercent(0.1)).toBe(70)
      expect(sheetZoomPercent(5)).toBe(160)

      expect(atMinSheetZoom(0.7)).toBe(true)
      expect(atMinSheetZoom(0.704)).toBe(true)
      expect(atMinSheetZoom(0.8)).toBe(false)

      expect(atMaxSheetZoom(1.6)).toBe(true)
      expect(atMaxSheetZoom(1.596)).toBe(true)
      expect(atMaxSheetZoom(1.5)).toBe(false)

      expect(isDefaultSheetZoom(1)).toBe(true)
      expect(isDefaultSheetZoom(1.004)).toBe(true)
      expect(isDefaultSheetZoom(0.996)).toBe(true)
      expect(isDefaultSheetZoom(1.1)).toBe(false)
      expect(resetSheetZoom()).toBe(1)
    })
  })

  describe('stepSheetZoom', () => {
    it('walks every 10% stop cleanly from 70% to 160% and back without floating-point drift', () => {
      let current: number = SHEET_ZOOM_MIN
      const upward: number[] = [current]
      for (let i = 0; i < 12; i++) {
        current = stepSheetZoom(current, 1)
        upward.push(current)
      }
      expect(upward.slice(0, SHEET_ZOOM_STEPS.length)).toEqual([...SHEET_ZOOM_STEPS])
      expect(upward.at(-1)).toBe(SHEET_ZOOM_MAX)

      const downward: number[] = [current]
      for (let i = 0; i < 12; i++) {
        current = stepSheetZoom(current, -1)
        downward.push(current)
      }
      expect(downward.slice(0, SHEET_ZOOM_STEPS.length)).toEqual([...SHEET_ZOOM_STEPS].reverse())
      expect(downward.at(-1)).toBe(SHEET_ZOOM_MIN)
    })

    it('snaps cleanly to the next 10% stop from fractional continuous wheel zoom levels', () => {
      expect(stepSheetZoom(1.13, 1)).toBe(1.2)
      expect(stepSheetZoom(1.13, -1)).toBe(1.1)
      // 1.096 displays as 110%, so stepping +1 advances to 120% and -1 returns to 100%.
      expect(stepSheetZoom(1.096, 1)).toBe(1.2)
      expect(stepSheetZoom(1.096, -1)).toBe(1)
      // 1.104 displays as 110%, so stepping +1 advances to 120% and -1 returns to 100%.
      expect(stepSheetZoom(1.104, 1)).toBe(1.2)
      expect(stepSheetZoom(1.104, -1)).toBe(1)
    })
  })

  describe('wheelSheetZoom', () => {
    it('zooms in on negative deltaY and out on positive deltaY while clamping to [70%, 160%]', () => {
      const zoomedIn = wheelSheetZoom(1, -100)
      expect(zoomedIn).toBeGreaterThan(1.08)
      expect(zoomedIn).toBeLessThan(1.15)

      const zoomedOut = wheelSheetZoom(1, 100)
      expect(zoomedOut).toBeGreaterThan(0.88)
      expect(zoomedOut).toBeLessThan(0.93)

      expect(wheelSheetZoom(1, 0)).toBe(1)
      expect(wheelSheetZoom(1, Number.NaN)).toBe(1)
      expect(wheelSheetZoom(SHEET_ZOOM_MAX, -100)).toBe(SHEET_ZOOM_MAX)
      expect(wheelSheetZoom(SHEET_ZOOM_MIN, 100)).toBe(SHEET_ZOOM_MIN)
    })

    it('accumulates small trackpad pinch deltas smoothly and handles line/page deltaMode', () => {
      let z = 1
      for (let i = 0; i < 20; i++) {
        z = wheelSheetZoom(z, -4, 0)
      }
      expect(z).toBeGreaterThan(1.15)
      expect(z).toBeLessThan(1.3)

      expect(wheelSheetZoom(1, -3, 1)).toBeGreaterThan(1.08)
      expect(wheelSheetZoom(1, 1, 2)).toBeLessThan(0.93)
    })
  })

  describe('matchSheetZoomShortcut', () => {
    it('recognizes Mod+=/+/-/_/0 and numpad variants', () => {
      expect(matchSheetZoomShortcut({ key: '=', code: 'Equal' }, true)).toBe(1)
      expect(matchSheetZoomShortcut({ key: '+', code: 'Equal', shiftKey: true }, true)).toBe(1)
      expect(matchSheetZoomShortcut({ key: '+', code: 'NumpadAdd' }, true)).toBe(1)
      expect(matchSheetZoomShortcut({ key: '-', code: 'Minus' }, true)).toBe(-1)
      expect(matchSheetZoomShortcut({ key: '_', code: 'Minus', shiftKey: true }, true)).toBe(-1)
      expect(matchSheetZoomShortcut({ key: '-', code: 'NumpadSubtract' }, true)).toBe(-1)
      expect(matchSheetZoomShortcut({ key: '0', code: 'Digit0' }, true)).toBe(0)
      expect(matchSheetZoomShortcut({ key: '0', code: 'Numpad0' }, true)).toBe(0)
    })

    it('ignores non-Mod keys, Alt combos, Shift+0, IME composition, and unrelated keys', () => {
      expect(matchSheetZoomShortcut({ key: '=', code: 'Equal' }, false)).toBeNull()
      expect(matchSheetZoomShortcut({ key: '=', code: 'Equal', altKey: true }, true)).toBeNull()
      expect(matchSheetZoomShortcut({ key: ')', code: 'Digit0', shiftKey: true }, true)).toBeNull()
      expect(
        matchSheetZoomShortcut({ key: '0', code: 'Digit0', isComposing: true }, true),
      ).toBeNull()
      expect(matchSheetZoomShortcut({ key: '0', code: 'Digit0', keyCode: 229 }, true)).toBeNull()
      expect(matchSheetZoomShortcut({ key: 's', code: 'KeyS' }, true)).toBeNull()
    })
  })

  describe('vector layout scaling', () => {
    it('preserves exact baseline metrics at 100% and scales proportionally without transform', () => {
      const base = sheetZoomMetrics(1, 60)
      expect(base).toEqual({
        zoom: 1,
        defaultCol: SHEET_DEFAULT_COL,
        defaultRow: SHEET_DEFAULT_ROW,
        headHeight: SHEET_HEAD_HEIGHT,
        headWidth: 40,
        fontSize: 12,
        cellLineHeight: 19,
        cellPaddingX: 6,
      })

      const small = sheetZoomMetrics(0.7, 60)
      expect(small.defaultCol).toBe(45)
      expect(small.defaultRow).toBe(14)
      expect(small.headHeight).toBe(15)
      expect(small.headWidth).toBe(28)
      expect(small.fontSize).toBe(8.4)
      expect(small.cellLineHeight).toBe(13)
      expect(small.cellPaddingX).toBe(4)

      const large = sheetZoomMetrics(1.6, 10000)
      expect(large.defaultCol).toBe(102)
      expect(large.defaultRow).toBe(32)
      expect(large.headHeight).toBe(35)
      expect(large.headWidth).toBe(Math.round((5 * 8 + 20) * 1.6))
      expect(large.fontSize).toBe(19.2)
      expect(large.cellLineHeight).toBe(31)
      expect(large.cellPaddingX).toBe(10)
    })

    it('scales uniform and variable axes while keeping hidden rows/columns at 0', () => {
      const uniform = buildScaledAxis(10, null, SHEET_DEFAULT_COL, 1.5)
      expect(uniform.offsets).toBeNull()
      expect(uniform.fallback).toBe(96)
      expect(uniform.total).toBe(960)

      const varied = buildScaledAxis(4, new Float32Array([100, 0, 50]), SHEET_DEFAULT_COL, 1.2)
      expect(varied.offsets).not.toBeNull()
      expect(Array.from(varied.offsets!)).toEqual([0, 120, 120, 180, 257])
      expect(varied.total).toBe(257)
      expect(scaleSheetSize(0, 1.6)).toBe(0)
      expect(scaleSheetSize(64.5, 1)).toBe(64.5)
    })

    it('passes over cells in hidden columns without losing the ones after them', () => {
      const cols = buildScaledAxis(6, new Float32Array([64, 0, 64, 0, 0, 64]), 64)
      // A row with A to E filled, and one with B and F alone.
      const cellCol = Uint16Array.from([0, 1, 2, 3, 4, 1, 5])
      expect(rowCells(cols, cellCol, 0, 5, 0, 5)).toEqual([
        { col: 0, cell: 0 },
        { col: 2, cell: 2 },
        { col: 5, cell: -1 },
      ])
      expect(rowCells(cols, cellCol, 5, 7, 0, 5)).toEqual([
        { col: 0, cell: -1 },
        { col: 2, cell: -1 },
        { col: 5, cell: 6 },
      ])
      expect(rowCells(cols, cellCol, 1, 5, 1, 2)).toEqual([{ col: 2, cell: 2 }])
    })

    describe('anchoredSheetScroll', () => {
      const layoutAt = (zoom: number, rows: number[], cols: number[]) => ({
        rows: buildScaledAxis(rows.length, new Float32Array(rows), SHEET_DEFAULT_ROW, zoom),
        cols: buildScaledAxis(cols.length, new Float32Array(cols), SHEET_DEFAULT_COL, zoom),
        metrics: sheetZoomMetrics(zoom, rows.length),
      })
      /** The orders of #10144: rows of 25 px, then of 24 px; columns alike, some of them hidden. */
      const orders = (zoom: number) =>
        layoutAt(
          zoom,
          Array.from({ length: 4000 }, (_, i) => (i < 2000 ? 25 : 24)),
          Array.from({ length: 300 }, (_, i) => (i % 7 === 3 ? 0 : i < 100 ? 45 : 64)),
        )

      it('keeps the top left cell and the place in it, whatever the other rows measure', () => {
        const prev = orders(1)
        const next = orders(1.1)
        expect(prev.rows.total).not.toBe(4000 * 25)
        const at = { left: startOf(prev.cols, 151), top: 2000 * 25 }
        expect(anchoredSheetScroll(prev, next, at, null)).toEqual({
          left: startOf(next.cols, 151),
          top: startOf(next.rows, 2000),
        })
        const half = { left: startOf(prev.cols, 151) + 32, top: 2000 * 25 + 6 }
        const moved = anchoredSheetScroll(prev, next, half, null)
        expect(moved.top).toBeCloseTo(startOf(next.rows, 2000) + sizeOf(next.rows, 2000) / 4)
        expect(moved.left).toBeCloseTo(startOf(next.cols, 151) + sizeOf(next.cols, 151) / 2)
        expect(anchoredSheetScroll(prev, next, { left: 0, top: 0 }, null)).toEqual({
          left: 0,
          top: 0,
        })
      })

      it('keeps the cell under the pointer', () => {
        for (const [from, to] of [
          [1, 1.1],
          [1.6, 0.7],
          [0.93, 1.27],
        ] as const) {
          const prev = orders(from)
          const next = orders(to)
          const anchor = { x: 340, y: 210 }
          const under = (layout: typeof prev, scroll: { left: number; top: number }) => ({
            row: placeAt(layout.rows, scroll.top + anchor.y - layout.metrics.headHeight),
            col: placeAt(layout.cols, scroll.left + anchor.x - layout.metrics.headWidth),
          })
          const at = { left: startOf(prev.cols, 180) + 11, top: startOf(prev.rows, 2600) + 7 }
          const before = under(prev, at)
          const after = under(next, anchoredSheetScroll(prev, next, at, anchor))
          expect(after.row.index).toBe(before.row.index)
          expect(after.row.part).toBeCloseTo(before.row.part)
          expect(after.col.index).toBe(before.col.index)
          expect(after.col.part).toBeCloseTo(before.col.part)
        }
      })

      it('goes there and back over every zoom step', () => {
        const start = { left: startOf(orders(1).cols, 120), top: startOf(orders(1).rows, 3100) + 5 }
        let zoom = 1
        let scroll = start
        for (const step of [1.1, 1.2, 1.3, 1.6, 1.3, 0.9, 0.7, 0.8, 1]) {
          scroll = anchoredSheetScroll(orders(zoom), orders(step), scroll, null)
          zoom = step
        }
        expect(scroll.left).toBeCloseTo(start.left)
        expect(scroll.top).toBeCloseTo(start.top)
      })

      it('holds past the last row and in a sheet of one size', () => {
        const small = (zoom: number) => ({
          rows: buildScaledAxis(3, null, SHEET_DEFAULT_ROW, zoom),
          cols: buildScaledAxis(3, null, SHEET_DEFAULT_COL, zoom),
          metrics: sheetZoomMetrics(zoom, 3),
        })
        expect(
          anchoredSheetScroll(small(1), small(1.5), { left: 0, top: 0 }, { x: 9, y: 400 }),
        ).toEqual({ left: 0, top: expect.closeTo((400 - 22) * 1.5 - (400 - 33)) })
      })
    })
  })
})
