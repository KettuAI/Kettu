import { describe, expect, it } from 'vitest'
import { contextUsageOf, modelsText } from './text'

describe('modelsText', () => {
  it('distinguishes an alias from an older model alongside efforts and varying tiers', () => {
    const efforts = ['low', 'high']
    expect(
      modelsText([
        { id: 'opus', name: 'Opus 5.6', efforts },
        {
          id: 'claude-opus-5-5',
          name: 'Opus 5.5',
          efforts,
          service_tiers: [
            { id: 'standard', name: 'Standard' },
            { id: 'fast', name: 'Fast' },
          ],
        },
      ]),
    ).toBe(
      'opus (Opus 5.6) [low, high], claude-opus-5-5 (Opus 5.5) [low, high; tiers: standard, fast]',
    )
  })

  it('omits blank and redundant names while preserving the exact model id', () => {
    expect(
      modelsText([
        { id: 'default', name: ' Default\n(recommended) ', efforts: null },
        { id: 'gpt-6.3-astra', name: 'gpt-6.3-astra', efforts: null },
        { id: 'OpenAI/gpt', name: ' OpenAI/GPT ', efforts: ['high'] },
        { id: 'a', name: '', efforts: null },
        { id: 'b', name: '   ', efforts: null },
      ]),
    ).toBe('default (Default (recommended)), gpt-6.3-astra, OpenAI/gpt [high], a, b')
  })
})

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
