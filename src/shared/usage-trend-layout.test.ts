import { describe, expect, it } from 'vitest'
import {
  MIN_Y_AXIS_PAD_LEFT,
  computeYAxisPadLeft,
  formatCostAxis,
  placeNowLabel,
  placePeakLabel,
  placeTrendLabels,
  type AxisTextPlacement,
} from './usage-trend-layout'

describe('formatCostAxis', () => {
  it('uses narrow currency symbols and strips trailing .00 across locales', () => {
    for (const locale of ['en', 'en-US', 'zh-CN', 'ja-JP']) {
      expect(formatCostAxis(10, locale)).toBe('$10')
      expect(formatCostAxis(2.5, locale)).toBe('$2.5')
      expect(formatCostAxis(0.05, locale)).toBe('$0.05')
      expect(formatCostAxis(0.5, locale)).toBe('$0.5')
      expect(formatCostAxis(100, locale)).toBe('$100')
      expect(formatCostAxis(1250, locale)).toBe('$1,250')
    }
  })

  it('keeps narrow symbol without US prefix in European locales too', () => {
    expect(formatCostAxis(10, 'de-DE')).not.toContain('US')
    expect(formatCostAxis(10, 'de-DE')).toContain('$')
    expect(formatCostAxis(2.5, 'de-DE')).toContain('2,5')
    expect(formatCostAxis(0.05, 'fr-FR')).not.toContain('US')
    expect(formatCostAxis(0.05, 'fr-FR')).toContain('0,05')
  })

  it('handles zero, sub-cent, negative zero, and non-finite edge cases', () => {
    expect(formatCostAxis(0, 'zh-CN')).toBe('$0')
    expect(formatCostAxis(-0, 'zh-CN')).toBe('$0')
    expect(formatCostAxis(Number.NaN, 'en-US')).toBe('$0')
    expect(formatCostAxis(Number.POSITIVE_INFINITY, 'en-US')).toBe('$0')
    expect(formatCostAxis(0.005, 'zh-CN')).toBe('$0.005')
    expect(formatCostAxis(0.0025, 'en-US')).toBe('$0.0025')
    expect(formatCostAxis(99.95, 'zh-CN')).toBe('$99.95')
    expect(formatCostAxis(100.4, 'zh-CN')).toBe('$100')
  })
})

describe('computeYAxisPadLeft', () => {
  it('keeps the 40px minimum fallback when labels are narrow', () => {
    expect(computeYAxisPadLeft(['0', '$5', '$10'], { measuredMaxWidth: 22 })).toBe(
      MIN_Y_AXIS_PAD_LEFT,
    )
    expect(computeYAxisPadLeft(['0', '$2.5', '$5'])).toBe(MIN_Y_AXIS_PAD_LEFT)
  })

  it('expands to fit wide measured labels plus gap', () => {
    expect(computeYAxisPadLeft(['0', '$12,500'], { measuredMaxWidth: 46 })).toBe(54)
    expect(computeYAxisPadLeft(['0', '$12,500'], { measuredMaxWidth: 45.2 })).toBe(54)
  })

  it('expands using fallback width estimation when no DOM measurement is available', () => {
    const pad = computeYAxisPadLeft(['0', '$125,000'])
    expect(pad).toBeGreaterThan(MIN_Y_AXIS_PAD_LEFT)
  })
})

describe('placePeakLabel', () => {
  it('centers over interior bars when there is room on both sides', () => {
    expect(placePeakLabel({ centerX: 200, labelWidth: 48, minX: 40, maxX: 600 })).toEqual({
      x: 200,
      textAnchor: 'middle',
    })
  })

  it('pins to the right edge when the peak is on the last bar', () => {
    expect(placePeakLabel({ centerX: 590, labelWidth: 48, minX: 40, maxX: 600 })).toEqual({
      x: 600,
      textAnchor: 'end',
    })
  })

  it('pins to the left plot edge when the peak is on the first bar', () => {
    expect(placePeakLabel({ centerX: 48, labelWidth: 48, minX: 40, maxX: 600 })).toEqual({
      x: 40,
      textAnchor: 'start',
    })
  })

  it('stays within the card even on very narrow plots', () => {
    const res = placePeakLabel({ centerX: 82, labelWidth: 60, minX: 50, maxX: 90 })
    expect(res).toEqual({ x: 90, textAnchor: 'end' })
  })
})

describe('placeNowLabel', () => {
  it('prefers the left side of the now line when it fits inside the plot', () => {
    expect(placeNowLabel({ nowX: 400, labelWidth: 24, minX: 40, maxX: 600 })).toEqual({
      x: 395,
      textAnchor: 'end',
    })
  })

  it('flips to the right side of the now line early in the day so it never overflows left', () => {
    expect(placeNowLabel({ nowX: 48, labelWidth: 24, minX: 40, maxX: 600 })).toEqual({
      x: 53,
      textAnchor: 'start',
    })
  })

  it('keeps the label inside the card near the right edge and on very narrow plots', () => {
    expect(placeNowLabel({ nowX: 598, labelWidth: 24, minX: 40, maxX: 600 })).toEqual({
      x: 593,
      textAnchor: 'end',
    })
    expect(placeNowLabel({ nowX: 55, labelWidth: 40, minX: 40, maxX: 85 })).toEqual({
      x: 85,
      textAnchor: 'end',
    })
  })
})

describe('placeTrendLabels', () => {
  const minX = 40
  const maxX = 640
  const slot = (maxX - minX) / 24
  const span = ({ x, textAnchor }: AxisTextPlacement, width: number) => {
    const left = textAnchor === 'start' ? x : textAnchor === 'end' ? x - width : x - width / 2
    return { left, right: left + width }
  }
  /** The busiest hour is the one under way, `into` of it gone, and its bar reaches the top. */
  const at = (hour: number, into: number, peakWidth: number, nowWidth: number) => {
    const centerX = minX + slot * (hour + 0.5)
    const nowX = minX + slot * (hour + into)
    const placed = placeTrendLabels({
      peak: { centerX, labelWidth: peakWidth, y: 15 },
      now: { x: nowX, labelWidth: nowWidth, y: 24 },
      textHeight: 14,
      minX,
      maxX,
    })
    return { ...placed, centerX, nowX }
  }

  // "now" and its Chinese are about 24 px wide; long values such as "$12,345.67" about 90.
  for (const [name, hour] of [
    ['first', 0],
    ['second', 1],
    ['middle', 12],
    ['next to last', 22],
    ['last', 23],
  ] as const) {
    it(`keeps the two labels apart and in the plot at the ${name} hour`, () => {
      for (const into of [0, 0.25, 0.5, 0.75, 0.99]) {
        for (const peakWidth of [12, 36, 90]) {
          for (const nowWidth of [22, 40]) {
            const { peak, now } = at(hour, into, peakWidth, nowWidth)
            expect(now).not.toBeNull()
            const a = span(peak, peakWidth)
            const b = span(now!, nowWidth)
            expect(a.right < b.left || a.left > b.right).toBe(true)
            expect(a.left).toBeGreaterThanOrEqual(minX)
            expect(a.right).toBeLessThanOrEqual(maxX)
          }
        }
      }
    })
  }

  it('moves the value to the nearer side with room', () => {
    // Right of the now label in the first hour, right of the line at noon, left in the last hour.
    const first = at(0, 0.5, 36, 24)
    expect(first.peak).toEqual({ x: first.nowX + 5 + 24 + 5, textAnchor: 'start' })
    const noon = at(12, 0.5, 36, 24)
    expect(noon.peak).toEqual({ x: noon.nowX + 5, textAnchor: 'start' })
    const last = at(23, 0.5, 36, 24)
    expect(last.peak).toEqual({ x: last.nowX - 5 - 24 - 5, textAnchor: 'end' })
  })

  it('hides the now label when neither side has room', () => {
    const placed = placeTrendLabels({
      peak: { centerX: 80, labelWidth: 60, y: 15 },
      now: { x: 80, labelWidth: 24, y: 24 },
      textHeight: 14,
      minX: 40,
      maxX: 120,
    })
    expect(placed).toEqual({ peak: { x: 80, textAnchor: 'middle' }, now: null })
  })

  it('leaves both in place when they are apart, across or up and down', () => {
    const base = { textHeight: 14, minX, maxX }
    const now = { x: 400, labelWidth: 24, y: 24 }
    const across = { centerX: 200, labelWidth: 48, y: 15 }
    const below = { centerX: 395, labelWidth: 48, y: 80 }
    for (const peak of [across, below]) {
      expect(placeTrendLabels({ ...base, peak, now })).toEqual({
        peak: { x: peak.centerX, textAnchor: 'middle' },
        now: { x: 395, textAnchor: 'end' },
      })
    }
  })
})
