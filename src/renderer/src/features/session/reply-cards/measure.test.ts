import { describe, expect, it } from 'vitest'
import { isNarrowCard } from './measure'

describe('isNarrowCard', () => {
  it('gives a framed card one layout at every width, whatever padding that layout has', () => {
    // As the styles have it: 20 on a side in the wide layout, 16 in the narrow one.
    const inside = (box: number, narrow: boolean) => box - (narrow ? 32 : 40)
    const layouts = Array.from({ length: 81 }, (_, i) => isNarrowCard(480 + i, true))
    expect(layouts.indexOf(false)).toBe(40)
    expect(layouts.lastIndexOf(true)).toBe(39)
    // The widths at which the room inside says narrow in one layout and wide in the other.
    const looped = layouts.filter(
      (_, i) => inside(480 + i, false) < 480 && inside(480 + i, true) >= 480,
    )
    expect(looped).toEqual(Array(8).fill(true))
  })

  it('takes a card without a frame by its own width', () => {
    expect([479, 480].map((width) => isNarrowCard(width, false))).toEqual([true, false])
  })
})
