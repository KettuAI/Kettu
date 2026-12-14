import { describe, expect, it } from 'vitest'
import type { ConfigOption } from './thread'
import {
  carriedEffort,
  effectiveEffortOf,
  formatEffortLabel,
  loweredEffort,
  loweredLevel,
  lowestEffort,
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
})
