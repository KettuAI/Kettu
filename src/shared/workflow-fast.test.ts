import { describe, expect, it } from 'vitest'
import type { ConfigOption } from './thread'
import {
  applyFastOption,
  explicitFastFromValues,
  fastValueFromConfig,
  speedChoiceForFast,
} from './workflow-fast'

function codexConfig(fastDefault: boolean): ConfigOption[] {
  return [
    {
      id: 'model',
      name: 'Model',
      type: 'select',
      category: 'model',
      value: '6-luna',
      choices: [{ value: '6-luna', name: '6 Luna' }],
    },
    {
      id: 'fast-mode',
      name: 'Fast mode',
      type: 'boolean',
      category: 'model_config',
      value: fastDefault,
    },
  ]
}

function codexMultiTierConfig(tierDefault: string): ConfigOption[] {
  return [
    {
      id: 'model',
      name: 'Model',
      type: 'select',
      category: 'model',
      value: '6-luna',
      choices: [{ value: '6-luna', name: '6 Luna' }],
    },
    {
      id: 'service-tier',
      name: 'Speed',
      type: 'select',
      category: 'model_config',
      value: tierDefault,
      choices: [
        { value: 'default', name: 'Standard' },
        { value: 'priority', name: 'Fast' },
        { value: 'ultrafast', name: 'Ultrafast' },
      ],
    },
  ]
}

describe('workflow-fast option serialization (#5218)', () => {
  it('reads and writes boolean fast-mode values (true, false, omitted/null)', () => {
    const defaultOn = codexConfig(true)
    expect(fastValueFromConfig(defaultOn)).toBe(true)

    const toggledOff = codexConfig(false)
    expect(fastValueFromConfig(toggledOff)).toBe(false)

    const outFalse: Record<string, string | boolean> = { model: '6-luna' }
    applyFastOption(outFalse, defaultOn, false)
    expect(outFalse).toEqual({ model: '6-luna', 'fast-mode': false })

    const outTrue: Record<string, string | boolean> = { model: '6-luna' }
    applyFastOption(outTrue, toggledOff, true)
    expect(outTrue).toEqual({ model: '6-luna', 'fast-mode': true })

    const outOmitted: Record<string, string | boolean> = { model: '6-luna' }
    applyFastOption(outOmitted, defaultOn, undefined)
    applyFastOption(outOmitted, defaultOn, null)
    expect(outOmitted).toEqual({ model: '6-luna' })
  })

  it('maps multi-tier service-tier choices cleanly and leaves non-binary tiers undefined', () => {
    const fastCfg = codexMultiTierConfig('priority')
    expect(fastValueFromConfig(fastCfg)).toBe(true)
    expect(fastValueFromConfig(codexMultiTierConfig('default'))).toBe(false)
    expect(fastValueFromConfig(codexMultiTierConfig('ultrafast'))).toBeUndefined()

    const speedOpt = fastCfg[1]!
    expect(speedChoiceForFast(speedOpt, false)).toBe('default')
    expect(speedChoiceForFast(speedOpt, true)).toBe('priority')

    const outOff: Record<string, string | boolean> = {}
    applyFastOption(outOff, fastCfg, false)
    expect(outOff).toEqual({ 'service-tier': 'default' })

    const outOn: Record<string, string | boolean> = {}
    applyFastOption(outOn, fastCfg, true)
    expect(outOn).toEqual({ 'service-tier': 'priority' })
  })

  it('extracts explicit fast values from option maps and respects fallback option ids when uncached', () => {
    expect(explicitFastFromValues({ 'fast-mode': false })).toBe(false)
    expect(explicitFastFromValues({ fast: true })).toBe(true)
    expect(explicitFastFromValues({ 'service-tier': 'default' })).toBe(false)
    expect(explicitFastFromValues({ 'service-tier': 'priority' })).toBe(true)
    expect(explicitFastFromValues({ 'service-tier': 'ultrafast' })).toBeUndefined()
    expect(explicitFastFromValues({ model: '6-luna' })).toBeUndefined()

    const outFallback: Record<string, string | boolean> = {}
    applyFastOption(outFallback, undefined, false, 'fast-mode')
    expect(outFallback).toEqual({ 'fast-mode': false })
  })
})
