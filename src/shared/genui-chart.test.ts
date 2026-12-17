import { describe, expect, it } from 'vitest'
import {
  buildGenUiBarPath,
  computeGenUiBarChartLayout,
  computeGenUiChartScale,
  computeGenUiLineChartLayout,
} from './genui-chart'

describe('computeGenUiChartScale', () => {
  it('computes [0, max] for all-positive datasets', () => {
    expect(computeGenUiChartScale([10, 25, 40])).toEqual({
      domainMin: 0,
      domainMax: 40,
      span: 40,
      hasNegative: false,
      hasPositive: true,
    })
  })

  it('computes [min, 0] for all-negative datasets without clamping to zero', () => {
    const scale = computeGenUiChartScale([-14.19, -25.05, -26.72, -36.32, -0.21])
    expect(scale).toEqual({
      domainMin: -36.32,
      domainMax: 0,
      span: 36.32,
      hasNegative: true,
      hasPositive: false,
    })
  })

  it('computes [min, max] for mixed positive and negative datasets', () => {
    const scale = computeGenUiChartScale([
      42.5, -18.2, 26.8, -9.5, 15, 58.4, -31.6, -12.4, 21.3, 34.7, -24, 49.2,
    ])
    expect(scale.domainMin).toBe(-31.6)
    expect(scale.domainMax).toBe(58.4)
    expect(scale.span).toBeCloseTo(90, 6)
    expect(scale.hasNegative).toBe(true)
    expect(scale.hasPositive).toBe(true)
  })

  it('preserves sub-unit fractional ranges instead of clamping span to 1', () => {
    expect(computeGenUiChartScale([-0.02, 0.01])).toEqual({
      domainMin: -0.02,
      domainMax: 0.01,
      span: 0.03,
      hasNegative: true,
      hasPositive: true,
    })
    expect(computeGenUiChartScale([0.01, 0.05])).toEqual({
      domainMin: 0,
      domainMax: 0.05,
      span: 0.05,
      hasNegative: false,
      hasPositive: true,
    })
  })

  it('handles all-zero, empty, -0, and non-finite inputs safely', () => {
    expect(computeGenUiChartScale([0, -0, 0])).toEqual({
      domainMin: 0,
      domainMax: 1,
      span: 1,
      hasNegative: false,
      hasPositive: false,
    })
    expect(computeGenUiChartScale([])).toEqual({
      domainMin: 0,
      domainMax: 1,
      span: 1,
      hasNegative: false,
      hasPositive: false,
    })
    expect(computeGenUiChartScale([Number.NaN, Number.POSITIVE_INFINITY, -5])).toEqual({
      domainMin: -5,
      domainMax: 0,
      span: 5,
      hasNegative: true,
      hasPositive: false,
    })
  })
})

describe('computeGenUiBarChartLayout', () => {
  it('anchors all-positive bars to the bottom zero baseline', () => {
    const layout = computeGenUiBarChartLayout([10, 20, 40])
    expect(layout.scale.hasNegative).toBe(false)
    expect(layout.zeroY).toBeCloseTo(layout.plotBottom, 6)

    for (const bar of layout.bars) {
      expect(bar.direction).toBe('positive')
      expect(bar.y + bar.height).toBeCloseTo(layout.zeroY, 6)
      expect(bar.valueLabelY).toBeLessThan(bar.y)
    }
    expect(layout.bars[2]!.y).toBeCloseTo(layout.plotTop, 6)
    expect(layout.bars[1]!.height).toBeCloseTo(layout.bars[2]!.height / 2, 6)
  })

  it('draws all-negative bars hanging downward from the top zero baseline', () => {
    const values = [-14.19, -25.05, -26.72, -36.32, -0.21]
    const layout = computeGenUiBarChartLayout(values)
    expect(layout.scale.hasNegative).toBe(true)
    expect(layout.zeroY).toBeCloseTo(layout.plotTop, 6)

    for (const bar of layout.bars) {
      expect(bar.direction).toBe('negative')
      expect(bar.y).toBeCloseTo(layout.zeroY, 6)
      expect(bar.height).toBeGreaterThanOrEqual(2)
      expect(bar.valueLabelY).toBeGreaterThan(bar.y + bar.height)
      expect(bar.valueLabelY).toBeLessThan(layout.categoryLabelY - 8)
      expect(bar.path).toMatch(/^M.*Z$/)
    }

    // -36.32 reaches plotBottom while -14.19, -25.05, -26.72 scale proportionally
    expect(layout.bars[3]!.y + layout.bars[3]!.height).toBeCloseTo(layout.plotBottom, 6)
    expect(layout.bars[0]!.height).toBeLessThan(layout.bars[1]!.height)
    expect(layout.bars[1]!.height).toBeLessThan(layout.bars[2]!.height)
    expect(layout.bars[2]!.height).toBeLessThan(layout.bars[3]!.height)
    // Tiny -0.21 bar keeps minimum visible height
    expect(layout.bars[4]!.height).toBe(2)
  })

  it('splits positive and negative bars across an interior zero baseline', () => {
    const values = [5.85, -0.78, 1.31, -18.31, -0.01]
    const layout = computeGenUiBarChartLayout(values)

    expect(layout.zeroY).toBeGreaterThan(layout.plotTop)
    expect(layout.zeroY).toBeLessThan(layout.plotBottom)
    expect(layout.zeroY).toBeCloseTo(
      layout.plotTop + (5.85 / (5.85 + 18.31)) * layout.plotHeight,
      6,
    )

    // Positive bars grow upward from zeroY
    expect(layout.bars[0]!.direction).toBe('positive')
    expect(layout.bars[0]!.y).toBeCloseTo(layout.plotTop, 6)
    expect(layout.bars[0]!.y + layout.bars[0]!.height).toBeCloseTo(layout.zeroY, 6)
    expect(layout.bars[0]!.valueLabelY).toBeLessThan(layout.bars[0]!.y)
    expect(layout.bars[0]!.valueLabelY).toBeGreaterThan(0)

    expect(layout.bars[2]!.direction).toBe('positive')
    expect(layout.bars[2]!.y + layout.bars[2]!.height).toBeCloseTo(layout.zeroY, 6)
    expect(layout.bars[2]!.height).toBeLessThan(layout.bars[0]!.height)

    // Negative bars hang downward from zeroY
    expect(layout.bars[3]!.direction).toBe('negative')
    expect(layout.bars[3]!.y).toBeCloseTo(layout.zeroY, 6)
    expect(layout.bars[3]!.y + layout.bars[3]!.height).toBeCloseTo(layout.plotBottom, 6)
    expect(layout.bars[3]!.valueLabelY).toBeGreaterThan(layout.plotBottom)
    expect(layout.bars[3]!.valueLabelY).toBeLessThan(layout.categoryLabelY - 8)

    expect(layout.bars[1]!.direction).toBe('negative')
    expect(layout.bars[1]!.y).toBeCloseTo(layout.zeroY, 6)
    expect(layout.bars[1]!.height).toBeLessThan(layout.bars[3]!.height)

    expect(layout.bars[4]!.direction).toBe('negative')
    expect(layout.bars[4]!.height).toBe(2)
  })

  it('places zero bars on the zero baseline without overlapping negative labels', () => {
    const mixed = computeGenUiBarChartLayout([10, 0, -10])
    expect(mixed.bars[1]!.direction).toBe('zero')
    expect(mixed.bars[1]!.y + mixed.bars[1]!.height / 2).toBeCloseTo(mixed.zeroY, 6)
    expect(mixed.bars[1]!.valueLabelY).toBeLessThan(mixed.zeroY)

    const nonPositive = computeGenUiBarChartLayout([-10, 0, -20])
    expect(nonPositive.zeroY).toBeCloseTo(nonPositive.plotTop, 6)
    expect(nonPositive.bars[1]!.direction).toBe('zero')
    expect(nonPositive.bars[1]!.valueLabelY).toBeGreaterThan(0)
    expect(nonPositive.bars[1]!.valueLabelY).toBeLessThan(nonPositive.zeroY)
  })

  it('handles extreme positive/negative ratios and small heights without label overlap', () => {
    const tinyNeg = computeGenUiBarChartLayout([1000, -0.001], { height: 140 })
    expect(tinyNeg.bars[1]!.height).toBe(2)
    expect(tinyNeg.bars[1]!.valueLabelY).toBeLessThan(tinyNeg.categoryLabelY - 8)

    const tinyPos = computeGenUiBarChartLayout([0.001, -1000], { height: 90 })
    expect(tinyPos.plotHeight).toBeGreaterThanOrEqual(60)
    expect(tinyPos.bars[0]!.height).toBe(2)
    expect(tinyPos.bars[0]!.valueLabelY).toBeGreaterThan(0)
    expect(tinyPos.bars[1]!.valueLabelY).toBeLessThan(tinyPos.categoryLabelY - 8)
  })

  it('builds closed SVG paths for positive, negative, and zero bars', () => {
    expect(buildGenUiBarPath(10, 20, 24, 50, 'positive')).toMatch(/^M10,70V25Q10,20 15,20H29/)
    expect(buildGenUiBarPath(10, 70, 24, 50, 'negative')).toMatch(/^M10,70V115Q10,120 15,120H29/)
    expect(buildGenUiBarPath(10, 69, 24, 2, 'zero', 1)).toMatch(/^M11,69H33.*Z$/)
    expect(buildGenUiBarPath(10, 20, 0, 50, 'positive')).toBe('')
  })
})

describe('computeGenUiLineChartLayout', () => {
  it('maps positive points above and negative points below the zero baseline', () => {
    const values = [42.5, -18.2, 26.8, -9.5, 15, 58.4, -31.6, -12.4, 21.3, 34.7, -24, 49.2]
    const layout = computeGenUiLineChartLayout(values)

    expect(layout.zeroY).toBeGreaterThan(layout.plotTop)
    expect(layout.zeroY).toBeLessThan(layout.plotBottom)

    values.forEach((v, idx) => {
      const pt = layout.points[idx]!
      if (v > 0) {
        expect(pt.y).toBeLessThan(layout.zeroY)
        expect(pt.valueLabelY).toBeLessThan(pt.y)
      } else {
        expect(pt.y).toBeGreaterThan(layout.zeroY)
        expect(pt.valueLabelY).toBeGreaterThan(pt.y)
        expect(pt.valueLabelY).toBeLessThan(layout.categoryLabelY - 8)
      }
    })

    // Maximum (+58.4) touches plotTop; minimum (-31.6) touches plotBottom
    expect(layout.points[5]!.y).toBeCloseTo(layout.plotTop, 6)
    expect(layout.points[6]!.y).toBeCloseTo(layout.plotBottom, 6)

    // Area fill anchors both ends to zeroY rather than plotBottom
    expect(layout.areaPath.startsWith(`M ${layout.points[0]!.x},${layout.zeroY} L `)).toBe(true)
    expect(
      layout.areaPath.endsWith(
        ` L ${layout.points[layout.points.length - 1]!.x},${layout.zeroY} Z`,
      ),
    ).toBe(true)

    // First point is inset from plotLeft so labels do not collide with the left "0" tick
    expect(layout.points[0]!.x).toBeGreaterThan(layout.plotLeft)
    expect(layout.points[layout.points.length - 1]!.x).toBeLessThan(layout.plotRight)
  })

  it('renders all-negative line charts below a top zero baseline', () => {
    const layout = computeGenUiLineChartLayout([-10, -30, -20])
    expect(layout.zeroY).toBeCloseTo(layout.plotTop, 6)
    expect(layout.points[1]!.y).toBeCloseTo(layout.plotBottom, 6)
    expect(layout.points[0]!.y).toBeGreaterThan(layout.zeroY)
    expect(layout.points[0]!.y).toBeLessThan(layout.points[2]!.y)
    expect(layout.points[2]!.y).toBeLessThan(layout.points[1]!.y)
    expect(layout.areaPath.startsWith(`M ${layout.points[0]!.x},${layout.zeroY} L `)).toBe(true)
  })

  it('preserves bottom baseline for all-positive line charts and handles single-point charts', () => {
    const pos = computeGenUiLineChartLayout([10, 30, 20])
    expect(pos.scale.hasNegative).toBe(false)
    expect(pos.zeroY).toBeCloseTo(pos.plotBottom, 6)
    expect(pos.points[0]!.x).toBe(pos.plotLeft)
    expect(pos.points[2]!.x).toBe(pos.plotRight)
    expect(pos.points[1]!.y).toBeCloseTo(pos.plotTop, 6)

    const singleNeg = computeGenUiLineChartLayout([-42])
    expect(singleNeg.areaPath).toBe('')
    expect(singleNeg.points).toHaveLength(1)
    expect(singleNeg.points[0]!.x).toBeCloseTo(singleNeg.plotLeft + singleNeg.plotWidth / 2, 6)
    expect(singleNeg.points[0]!.y).toBeCloseTo(singleNeg.plotBottom, 6)
    expect(singleNeg.points[0]!.valueLabelY).toBeGreaterThan(singleNeg.plotBottom)
    expect(singleNeg.points[0]!.valueLabelY).toBeLessThan(singleNeg.categoryLabelY - 8)
  })

  it('keeps 60 dense points strictly ordered within plot bounds', () => {
    const values = Array.from({ length: 60 }, (_, i) => (i % 2 === 0 ? i : -i))
    const layout = computeGenUiLineChartLayout(values)
    expect(layout.points).toHaveLength(60)
    for (let i = 1; i < layout.points.length; i++) {
      expect(layout.points[i]!.x).toBeGreaterThan(layout.points[i - 1]!.x)
      expect(layout.points[i]!.x).toBeGreaterThanOrEqual(layout.plotLeft)
      expect(layout.points[i]!.x).toBeLessThanOrEqual(layout.plotRight)
    }
  })
})
