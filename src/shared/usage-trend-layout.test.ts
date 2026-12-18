import { describe, expect, it } from 'vitest'
import {
  MIN_Y_AXIS_PAD_LEFT,
  computeYAxisPadLeft,
  formatCostAxis,
  placeNowLabel,
  placePeakLabel,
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
