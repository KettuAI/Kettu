import { describe, expect, it } from 'vitest'
import {
  findSpeedOption,
  isSpeedOption,
  modelHasNoSpeeds,
  peerSpeedOptionIds,
  speedValueForOption,
  translateSpeedValue,
} from './speed-option'
import type { ConfigOption } from './thread'

const FAST_TOGGLE: ConfigOption = {
  id: 'fast-mode',
  name: 'Fast mode',
  category: 'model_config',
  type: 'boolean',
  value: false,
}

const SERVICE_TIER_SELECT: ConfigOption = {
  id: 'service-tier',
  name: 'Speed',
  category: 'model_config',
  type: 'select',
  value: 'default',
  choices: [
    { value: 'default', name: 'Standard' },
    { value: 'priority', name: 'Fast' },
    { value: 'ultrafast', name: 'Ultrafast' },
  ],
}

const CONTEXT_WINDOW: ConfigOption = {
  id: 'context_window',
  name: 'Context window',
  category: 'model_config',
  type: 'select',
  value: '200k',
  choices: [
    { value: '200k', name: '200k' },
    { value: '1m', name: '1M' },
  ],
}

const ULTRACODE_TOGGLE: ConfigOption = {
  id: 'ultracode',
  name: 'Ultracode',
  category: 'model_config',
  type: 'boolean',
  value: false,
}

describe('speed-option helpers', () => {
  it('identifies speed options without matching context window or ultracode switches', () => {
    expect(isSpeedOption(FAST_TOGGLE)).toBe(true)
    expect(isSpeedOption(SERVICE_TIER_SELECT)).toBe(true)
    expect(isSpeedOption(CONTEXT_WINDOW)).toBe(false)
    expect(isSpeedOption(ULTRACODE_TOGGLE)).toBe(false)
    expect(findSpeedOption([CONTEXT_WINDOW, ULTRACODE_TOGGLE, SERVICE_TIER_SELECT])).toBe(
      SERVICE_TIER_SELECT,
    )
    expect(modelHasNoSpeeds(['gpt-daybreak'], 'gpt-daybreak')).toBe(true)
    expect(modelHasNoSpeeds(['gpt-daybreak'], 'gpt-6.2-sol')).toBe(false)
    expect(peerSpeedOptionIds('service-tier')).toContain('fast-mode')
    expect(peerSpeedOptionIds('fast-mode')).toContain('service-tier')
  })

  it('translates compatible values across fast-mode boolean and service-tier select while dropping ultrafast on Fast-only toggles', () => {
    expect(translateSpeedValue(SERVICE_TIER_SELECT, 'fast-mode', true)).toBe('priority')
    expect(translateSpeedValue(SERVICE_TIER_SELECT, 'fast-mode', false)).toBe('default')
    expect(translateSpeedValue(SERVICE_TIER_SELECT, 'service-tier', 'ultra_fast')).toBe('ultrafast')

    expect(translateSpeedValue(FAST_TOGGLE, 'service-tier', 'priority')).toBe(true)
    expect(translateSpeedValue(FAST_TOGGLE, 'service-tier', 'default')).toBe(false)
    expect(translateSpeedValue(FAST_TOGGLE, 'service-tier', 'ultrafast')).toBeNull()

    expect(speedValueForOption(SERVICE_TIER_SELECT, { 'fast-mode': true })).toBe('priority')
    expect(speedValueForOption(FAST_TOGGLE, { 'service-tier': 'ultrafast' })).toBeNull()
    expect(
      speedValueForOption(SERVICE_TIER_SELECT, {
        'fast-mode': false,
        'service-tier': 'ultrafast',
      }),
    ).toBe('ultrafast')
  })
})
