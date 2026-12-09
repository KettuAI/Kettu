import { describe, expect, it } from 'vitest'
import { isContextWindowSelect, isFast } from '@renderer/features/session/composer/switch-options'

describe('switch-options helpers for Cursor model parameters', () => {
  it('recognizes both context_window and Cursor context selects as context window options', () => {
    expect(
      isContextWindowSelect({
        id: 'context_window',
        name: 'Context',
        category: 'model_config',
        type: 'select',
        value: '300000',
        choices: [
          { value: '300000', name: '300K' },
          { value: '1000000', name: '1M' },
        ],
      }),
    ).toBe(true)

    expect(
      isContextWindowSelect({
        id: 'context',
        name: 'Context',
        category: 'model_config',
        type: 'select',
        value: '300k',
        choices: [
          { value: '300k', name: '300K' },
          { value: '1m', name: '1M' },
        ],
      }),
    ).toBe(true)

    expect(
      isContextWindowSelect({
        id: 'service-tier',
        name: 'Speed',
        category: 'model_config',
        type: 'select',
        value: 'default',
        choices: [{ value: 'default', name: 'Standard' }],
      }),
    ).toBe(false)

    expect(
      isContextWindowSelect({
        id: 'context',
        name: 'Context',
        category: 'model_config',
        type: 'boolean',
        value: true,
      }),
    ).toBe(false)
  })

  it('recognizes Cursor fast boolean toggle via isFast', () => {
    expect(
      isFast({
        id: 'fast',
        name: 'Fast',
        category: 'model_config',
        type: 'boolean',
        value: false,
      }),
    ).toBe(true)
  })
})
