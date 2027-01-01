import { describe, expect, it } from 'vitest'
import { contextUsageOf } from './text'

describe('contextUsageOf (#12887)', () => {
  it('clamps reported context usage percentage to at most 100%', () => {
    expect(
      contextUsageOf({
        used: 1_570_000,
        size: 1_000_000,
        cost: null,
        tokens: null,
      }),
    ).toEqual({
      used: 1_570_000,
      size: 1_000_000,
      percent: 100,
    })

    expect(
      contextUsageOf({
        used: 340_000,
        size: 1_000_000,
        cost: null,
        tokens: null,
      }),
    ).toEqual({
      used: 340_000,
      size: 1_000_000,
      percent: 34,
    })

    expect(
      contextUsageOf({
        used: 467_000,
        size: 1_000_000,
        autoCompactWindow: 500_000,
        cost: null,
        tokens: null,
      }),
    ).toEqual({
      used: 467_000,
      size: 500_000,
      percent: 93,
    })
  })
})
