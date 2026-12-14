import { describe, expect, it } from 'vitest'
import { computeProjectCardRowLayout } from './board'

describe('computeProjectCardRowLayout (#5199)', () => {
  it('keeps long branch tags inline without premature 140px truncation when row width fits', () => {
    const layout = computeProjectCardRowLayout({
      rowWidth: 520,
      rowGap: 7,
      tagsGap: 6,
      markWidth: 22,
      nameNatural: 60,
      scopeWidth: 88,
      branchWidth: 240,
      endWidth: 68,
    })
    expect(layout).toEqual({ wrapTags: false, overflowPx: 0 })
  })

  it('wraps tags to a dedicated full-width line when full branch width exceeds inline space', () => {
    const layout = computeProjectCardRowLayout({
      rowWidth: 360,
      rowGap: 7,
      tagsGap: 6,
      markWidth: 22,
      nameNatural: 60,
      scopeWidth: 88,
      branchWidth: 240,
      endWidth: 68,
    })
    expect(layout).toEqual({ wrapTags: true, overflowPx: 0 })
  })

  it('computes name overflow accurately on narrow cards after wrapping tags', () => {
    const layout = computeProjectCardRowLayout({
      rowWidth: 220,
      rowGap: 7,
      tagsGap: 6,
      markWidth: 22,
      nameNatural: 160,
      scopeWidth: 88,
      branchWidth: 180,
      endWidth: 68,
    })
    // Available width for name when wrapped: 220 - 22 - 68 - 14 = 116 -> overflow 44.
    expect(layout).toEqual({ wrapTags: true, overflowPx: 44 })
  })
})
