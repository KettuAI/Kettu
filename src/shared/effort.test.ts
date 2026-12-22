import { describe, expect, it } from 'vitest'
import type { ConfigOption } from './thread'
import {
  carriedEffort,
  clampConfigThoughtLevel,
  effectiveEffortOf,
  formatEffortLabel,
  isFastModeOption,
  loweredEffort,
  loweredLevel,
  lowestEffort,
  namedEffortLevel,
  reconcileThoughtLevelForModelSwitch,
  resolveSessionEffectiveEffortLabel,
} from './effort'

function effortOption(
  value: string,
  values: readonly string[],
  id = 'thought_level',
): ConfigOption {
  return {
    id,
    name: 'Thinking',
    category: 'thought_level',
    type: 'select',
    value,
    choices: values.map((choice) => ({ value: choice, name: choice })),
  }
}

describe('names Kettu gives agent options', () => {
  it('names the known levels whatever the agent calls them', () => {
    for (const level of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
      expect(namedEffortLevel({ value: level, name: `Agent ${level}` })).toBe(level)
    }
    expect(namedEffortLevel({ value: 'XHigh', name: 'Extra High' })).toBe('xhigh')
    expect(namedEffortLevel({ value: 'reasoning-1', name: 'High' })).toBe('high')
  })

  it('leaves the levels only the agent knows to the agent', () => {
    for (const value of ['none', 'ultra', 'default', 'on', 'high-thinking', '']) {
      expect(namedEffortLevel({ value, name: value })).toBeNull()
    }
  })

  it('tells fast mode from other options', () => {
    const option = (id: string, category: ConfigOption['category'] = 'model_config') => ({
      id,
      category,
    })
    expect(isFastModeOption(option('fast'))).toBe(true)
    expect(isFastModeOption(option('fast-mode'))).toBe(true)
    expect(isFastModeOption(option('agent.fast_mode', 'other'))).toBe(true)
    expect(isFastModeOption(option('ultracode', 'other'))).toBe(false)
    expect(isFastModeOption(option('service-tier'))).toBe(false)
    expect(isFastModeOption(option('fast_model'))).toBe(false)
    expect(isFastModeOption(option('fast', 'model'))).toBe(false)
  })
})

describe('effort selection helpers', () => {
  it('picks the lowest ranked effort offered across Codex, Pi and OpenCode conventions', () => {
    expect(lowestEffort(['high', 'medium', 'low', 'none'])).toBe('none')
    expect(lowestEffort(['high', 'medium', 'low', 'off'])).toBe('off')
    expect(lowestEffort(['high', 'medium', 'low', 'minimal'])).toBe('minimal')
    expect(lowestEffort(['xhigh', 'high', 'medium', 'low'])).toBe('low')
    expect(lowestEffort(['high', 'medium'])).toBe('medium')
    expect(lowestEffort(['default', 'custom'])).toBeNull()
    expect(lowestEffort([])).toBeNull()
  })

  it('lowers thinking effort for lightweight forks without raising already-low or default levels', () => {
    // Codex and Pi ranked choices.
    expect(loweredEffort(['none', 'low', 'medium', 'high'], 'high')).toBe('none')
    expect(loweredEffort(['off', 'minimal', 'low', 'medium', 'high'], 'high')).toBe('off')
    expect(loweredEffort(['minimal', 'low', 'medium', 'high'], 'xhigh')).toBe('minimal')
    expect(loweredEffort(['low', 'medium', 'high', 'xhigh'], 'high')).toBe('low')
    expect(loweredEffort(['low', 'medium', 'high'], 'low')).toBeNull()
    expect(loweredEffort(['medium', 'high'], 'high')).toBe('medium')
    expect(loweredEffort(['medium', 'high'], 'medium')).toBeNull()
    expect(loweredEffort(['medium', 'high'], 'low')).toBeNull()
    expect(loweredEffort(['high'], 'high')).toBeNull()
    expect(loweredEffort(['low', 'medium', 'high'], null)).toBe('low')

    // OpenCode variants with a trailing 'default' (no-variant) choice.
    expect(loweredEffort(['low', 'high', 'default'], 'high')).toBe('low')
    expect(loweredEffort(['low', 'high', 'default'], 'default')).toBe('low')
    expect(loweredEffort(['low', 'high', 'default'], 'low')).toBeNull()
    expect(loweredEffort(['medium', 'high', 'default'], 'high')).toBe('medium')
    expect(loweredEffort(['medium', 'high', 'default'], 'medium')).toBeNull()
    expect(loweredEffort(['medium', 'high', 'default'], 'default')).toBeNull()
    expect(loweredEffort(['high', 'max', 'default'], 'max')).toBe('default')
    expect(loweredEffort(['high', 'default'], 'high')).toBe('default')
    expect(loweredEffort(['high', 'default'], 'default')).toBeNull()
  })

  it('resolves loweredLevel from a ConfigOption and keeps carriedEffort intact', () => {
    expect(loweredLevel(effortOption('high', ['off', 'minimal', 'low', 'high']))).toBe('off')
    expect(loweredLevel(effortOption('high', ['low', 'high', 'default'], 'effort'))).toBe('low')
    expect(loweredLevel(effortOption('low', ['low', 'high', 'default'], 'effort'))).toBeNull()
    expect(loweredLevel(undefined)).toBeNull()
    expect(carriedEffort(['low', 'medium'], 'high')).toBe('medium')
  })

  it('extracts and formats confirmed effective effort without guessing on unsupported or default configs (#5447)', () => {
    const modelOnly: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'gpt-4o-mini',
        choices: [{ value: 'gpt-4o-mini', name: 'gpt-4o-mini' }],
      },
    ]
    const withEffort: ConfigOption[] = [
      ...modelOnly,
      effortOption('xhigh', ['low', 'medium', 'high', 'xhigh'], 'reasoning_effort'),
    ]
    const withDefault: ConfigOption[] = [
      ...modelOnly,
      effortOption('default', ['high', 'default'], 'effort'),
    ]
    const piEffort: ConfigOption[] = [
      ...modelOnly,
      {
        id: 'thought_level',
        name: 'Thinking',
        category: 'thought_level',
        type: 'select',
        value: 'high',
        choices: [{ value: 'high', name: 'Thinking: high' }],
      },
    ]

    expect(effectiveEffortOf(withEffort)).toBe('xhigh')
    expect(effectiveEffortOf(piEffort)).toBe('high')
    expect(effectiveEffortOf(modelOnly)).toBeNull()
    expect(effectiveEffortOf(withDefault)).toBeNull()
    expect(effectiveEffortOf([])).toBeNull()

    expect(formatEffortLabel('high')).toBe('High')
    expect(formatEffortLabel('xhigh')).toBe('Xhigh')
    expect(formatEffortLabel('max')).toBe('Max')
    expect(formatEffortLabel('default')).toBeNull()
    expect(formatEffortLabel(null)).toBeNull()
    expect(formatEffortLabel('custom_tier')).toBe('Custom_tier')
    expect(
      formatEffortLabel('deep', {
        name: 'Thinking',
        choices: [{ value: 'deep', name: 'Thinking: deep' }],
      }),
    ).toBe('Deep')

    // Live confirmed config takes precedence over summary (including hiding when model has no effort).
    expect(resolveSessionEffectiveEffortLabel({ summaryEffort: 'high', config: withEffort })).toBe(
      'Xhigh',
    )
    expect(
      resolveSessionEffectiveEffortLabel({ summaryEffort: 'high', config: modelOnly }),
    ).toBeNull()
    expect(resolveSessionEffectiveEffortLabel({ summaryEffort: 'high', config: piEffort })).toBe(
      'High',
    )

    // Falls back to confirmed target summary when live thread is not opened in memory.
    expect(resolveSessionEffectiveEffortLabel({ summaryEffort: 'max' })).toBe('Max')
    expect(resolveSessionEffectiveEffortLabel({ summaryEffort: null })).toBeNull()
    expect(resolveSessionEffectiveEffortLabel({})).toBeNull()

    // Synthetic-only config (e.g. Kettu-injected permission toggle before agent attaches) falls back cleanly.
    const syntheticOnly: ConfigOption[] = [
      {
        id: 'kettu-allow-session',
        name: 'Allow session',
        category: 'other',
        type: 'boolean',
        value: true,
      },
    ]
    expect(
      resolveSessionEffectiveEffortLabel({ summaryEffort: 'high', config: syntheticOnly }),
    ).toBe('High')
    expect(
      resolveSessionEffectiveEffortLabel({ summaryEffort: null, config: syntheticOnly }),
    ).toBeNull()
  })

  it('clamps invalid effort values and reconciles Antigravity Neon <-> Carbon effort switches (#6452)', () => {
    const modelOpt = (value: string): ConfigOption => ({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value,
      choices: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
      ],
    })
    const neonLevels = effortOption('high', ['low', 'medium', 'high', 'xhigh'])
    const carbonLevels = effortOption('high', ['low', 'medium', 'high'])
    const knownLevels = {
      'gemini-4-neon': neonLevels,
      'gemini-4-carbon': carbonLevels,
    }

    // 1. Upstream returns Carbon choices [low, medium, high] with stale value xhigh -> clamps to high.
    const clampedDirect = clampConfigThoughtLevel([
      modelOpt('gemini-4-carbon'),
      effortOption('xhigh', ['low', 'medium', 'high']),
    ])
    expect(clampedDirect.clamped).toEqual({ id: 'thought_level', value: 'high' })
    expect(clampedDirect.config.find((o) => o.id === 'thought_level')?.value).toBe('high')

    // 2. Switching Neon (xhigh) -> Carbon when upstream leaves Neon choices untouched -> narrows to Carbon & clamps xhigh -> high.
    const neonToCarbon = reconcileThoughtLevelForModelSwitch({
      config: [
        modelOpt('gemini-4-carbon'),
        effortOption('xhigh', ['low', 'medium', 'high', 'xhigh']),
      ],
      targetModel: 'gemini-4-carbon',
      previousConfig: [
        modelOpt('gemini-4-neon'),
        effortOption('xhigh', ['low', 'medium', 'high', 'xhigh']),
      ],
      knownLevels,
    })
    expect(neonToCarbon.effortSync).toEqual({ id: 'thought_level', value: 'high' })
    expect(neonToCarbon.config.find((o) => o.id === 'thought_level')).toMatchObject({
      value: 'high',
      choices: [
        { value: 'low', name: 'low' },
        { value: 'medium', name: 'medium' },
        { value: 'high', name: 'high' },
      ],
    })

    // 3. Switching Carbon (high) -> Neon when upstream leaves Carbon choices untouched -> refreshes Neon choices including xhigh.
    const carbonToNeon = reconcileThoughtLevelForModelSwitch({
      config: [modelOpt('gemini-4-neon'), effortOption('high', ['low', 'medium', 'high'])],
      targetModel: 'gemini-4-neon',
      previousConfig: [
        modelOpt('gemini-4-carbon'),
        effortOption('high', ['low', 'medium', 'high']),
      ],
      knownLevels,
    })
    expect(carbonToNeon.effortSync).toBeNull()
    expect(
      carbonToNeon.config.find((o) => o.id === 'thought_level')?.choices?.map((c) => c.value),
    ).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(carbonToNeon.config.find((o) => o.id === 'thought_level')?.value).toBe('high')

    // 4. Fresh upstream choices differing from previous model are kept over stale cached levels.
    const freshUpstream = reconcileThoughtLevelForModelSwitch({
      config: [
        modelOpt('gemini-4-neon'),
        effortOption('high', ['low', 'medium', 'high', 'xhigh', 'max']),
      ],
      targetModel: 'gemini-4-neon',
      previousConfig: [
        modelOpt('gemini-4-carbon'),
        effortOption('high', ['low', 'medium', 'high']),
      ],
      knownLevels,
    })
    expect(
      freshUpstream.config.find((o) => o.id === 'thought_level')?.choices?.map((c) => c.value),
    ).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  })
})
