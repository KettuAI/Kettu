import { describe, expect, it } from 'vitest'
import type { ConfigOption } from './thread'
import {
  carriedEffort,
  clampConfigThoughtLevel,
  effectiveEffortOf,
  effortRank,
  formatEffortLabel,
  isFastModeOption,
  loweredEffort,
  loweredLevel,
  lowestEffort,
  namedEffortLevel,
  normalizeEffortOption,
  reconcileThoughtLevelForModelSwitch,
  rememberedEffortForModel,
  resolveSessionEffectiveEffortLabel,
  stripEffortPrefix,
  supportedRememberedEffort,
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
  it('knows the common levels, and leaves the others to the agent', () => {
    expect(namedEffortLevel('XHigh')).toBe('xhigh')
    expect(namedEffortLevel(' max ')).toBe('max')
    for (const text of ['none', 'ultra', 'default', 'on', 'high-thinking', '', null, undefined]) {
      expect(namedEffortLevel(text)).toBeNull()
    }
  })

  it('strips redundant Thinking prefixes from effort labels and normalizes option choices (#11044)', () => {
    expect(stripEffortPrefix('Thinking Off')).toBe('Off')
    expect(stripEffortPrefix('Thinking Low')).toBe('Low')
    expect(stripEffortPrefix('Thinking Medium')).toBe('Medium')
    expect(stripEffortPrefix('Thinking High')).toBe('High')
    expect(stripEffortPrefix('Thinking Xhigh')).toBe('Xhigh')
    expect(stripEffortPrefix('Thinking Extra High')).toBe('Extra High')
    expect(stripEffortPrefix('Thinking Max')).toBe('Max')
    expect(stripEffortPrefix('Thinking: high', 'Thinking')).toBe('high')
    expect(stripEffortPrefix('Thinking')).toBe('Thinking')
    expect(stripEffortPrefix('Thinking mode')).toBe('Thinking mode')

    expect(formatEffortLabel('Thinking High')).toBe('High')
    expect(formatEffortLabel('Thinking Max')).toBe('Max')
    expect(formatEffortLabel('Thinking Xhigh')).toBe('Xhigh')

    const kimiOption: ConfigOption = {
      id: 'thinking',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select',
      value: 'max',
      choices: [
        { value: 'off', name: 'Thinking Off' },
        { value: 'low', name: 'Thinking Low' },
        { value: 'medium', name: 'Thinking Medium' },
        { value: 'high', name: 'Thinking High' },
        { value: 'xhigh', name: 'Thinking Xhigh' },
        { value: 'max', name: 'Thinking Max' },
      ],
    }
    expect(normalizeEffortOption(kimiOption).choices).toEqual([
      { value: 'off', name: 'Off' },
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'Xhigh' },
      { value: 'max', name: 'Max' },
    ])

    const alreadyClean: ConfigOption = {
      id: 'thinking',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: 'high',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
        { value: 'max', name: 'Max' },
      ],
    }
    expect(normalizeEffortOption(alreadyClean)).toBe(alreadyClean)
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

  it('resolves per-model remembered effort verbatim and falls back to model default when unsupported (#10227)', () => {
    const modelOpt: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'Default', shownAs: 'opus' },
        { value: 'opus', name: 'Opus' },
        { value: 'sonnet', name: 'Sonnet' },
      ],
    }

    // Resolves direct model keys and shownAs aliases without losing isolation across models.
    const saved = { opus: 'xhigh', sonnet: 'low' }
    expect(rememberedEffortForModel(saved, 'opus', modelOpt)).toBe('xhigh')
    expect(rememberedEffortForModel(saved, 'default', modelOpt)).toBe('xhigh')
    expect(rememberedEffortForModel(saved, 'sonnet', modelOpt)).toBe('low')
    expect(rememberedEffortForModel(undefined, 'opus', modelOpt)).toBeUndefined()

    // supportedRememberedEffort checks exact support and never clamps down to a lower level.
    const narrow = effortOption('medium', ['low', 'medium', 'high'])
    const wide = effortOption('medium', ['low', 'medium', 'high', 'xhigh'])
    expect(supportedRememberedEffort(wide, 'xhigh')).toBe('xhigh')
    expect(supportedRememberedEffort(narrow, 'xhigh')).toBeNull()

    // Model switch with supported rememberedEffort restores it and emits effortSync.
    const toOpus = reconcileThoughtLevelForModelSwitch({
      config: [
        { ...modelOpt, value: 'opus' },
        effortOption('low', ['low', 'medium', 'high', 'xhigh']),
      ],
      targetModel: 'opus',
      previousConfig: [
        { ...modelOpt, value: 'sonnet' },
        effortOption('low', ['low', 'medium', 'high', 'xhigh']),
      ],
      knownLevels: { opus: wide, sonnet: wide },
      trustUpstreamChoices: true,
      rememberedEffort: 'xhigh',
    })
    expect(toOpus.effortSync).toEqual({ id: 'thought_level', value: 'xhigh' })
    expect(toOpus.config.find((o) => o.id === 'thought_level')?.value).toBe('xhigh')

    // Model switch when saved xhigh is no longer supported falls back to model default (medium, NOT high).
    const unsupported = reconcileThoughtLevelForModelSwitch({
      config: [{ ...modelOpt, value: 'opus' }, effortOption('high', ['low', 'medium', 'high'])],
      targetModel: 'opus',
      previousConfig: [
        { ...modelOpt, value: 'sonnet' },
        effortOption('high', ['low', 'medium', 'high']),
      ],
      knownLevels: { opus: narrow, sonnet: wide },
      trustUpstreamChoices: true,
      rememberedEffort: 'xhigh',
    })
    expect(unsupported.effortSync).toEqual({ id: 'thought_level', value: 'medium' })
    expect(unsupported.config.find((o) => o.id === 'thought_level')?.value).toBe('medium')
  })

  it('keeps concrete model effort preferences isolated when an alias retargets to a new version', () => {
    const choicesV1: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'opus',
      choices: [
        { value: 'default', name: 'Default', shownAs: 'opus' },
        { value: 'opus', name: 'Opus 4.6' },
        { value: 'claude-opus-4-6', name: 'Opus 4.6', shownAs: 'opus' },
      ],
    }
    const choicesV2: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'opus',
      choices: [
        { value: 'default', name: 'Default', shownAs: 'opus' },
        { value: 'opus', name: 'Opus 4.7' },
        { value: 'claude-opus-4-7', name: 'Opus 4.7', shownAs: 'opus' },
        { value: 'claude-opus-4-6', name: 'Opus 4.6' },
      ],
    }

    const saved = { 'claude-opus-4-6': 'high' }
    expect(rememberedEffortForModel(saved, 'opus', choicesV1)).toBe('high')
    expect(rememberedEffortForModel(saved, 'default', choicesV1)).toBe('high')
    expect(rememberedEffortForModel(saved, 'claude-opus-4-6', choicesV1)).toBe('high')

    expect(rememberedEffortForModel(saved, 'claude-opus-4-6', choicesV2)).toBe('high')
    expect(rememberedEffortForModel(saved, 'claude-opus-4-7', choicesV2)).toBeUndefined()
    expect(rememberedEffortForModel(saved, 'opus', choicesV2)).toBeUndefined()
  })

  it('emits effortSync when upstream omits thought_level during a model switch only when resolved effort differs (#11606)', () => {
    const modelOpt = (value: string): ConfigOption => ({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value,
      choices: [
        { value: 'model-a', name: 'Model A' },
        { value: 'model-b', name: 'Model B' },
        { value: 'model-plain', name: 'Model Plain' },
      ],
    })
    const knownLevels = {
      'model-a': effortOption('medium', ['low', 'medium', 'high']),
      'model-b': effortOption('medium', ['low', 'medium', 'high']),
    }

    // 1. Upstream omits thought_level, remembered effort ('low') differs from model-b default ('medium') -> must sync!
    const rememberedDiffers = reconcileThoughtLevelForModelSwitch({
      config: [modelOpt('model-b')],
      targetModel: 'model-b',
      previousConfig: [modelOpt('model-a'), effortOption('medium', ['low', 'medium', 'high'])],
      knownLevels,
      trustUpstreamChoices: true,
      rememberedEffort: 'low',
    })
    expect(rememberedDiffers.config.find((o) => o.id === 'thought_level')?.value).toBe('low')
    expect(rememberedDiffers.effortSync).toEqual({ id: 'thought_level', value: 'low' })

    // 2. Upstream omits thought_level, previous model ran at 'high', remembered effort for model-b is 'medium' (matches default, differs from prevValue) -> must sync!
    const differsFromPrev = reconcileThoughtLevelForModelSwitch({
      config: [modelOpt('model-b')],
      targetModel: 'model-b',
      previousConfig: [modelOpt('model-a'), effortOption('high', ['low', 'medium', 'high'])],
      knownLevels,
      trustUpstreamChoices: true,
      rememberedEffort: 'medium',
    })
    expect(differsFromPrev.config.find((o) => o.id === 'thought_level')?.value).toBe('medium')
    expect(differsFromPrev.effortSync).toEqual({ id: 'thought_level', value: 'medium' })

    // 3. Upstream omits thought_level, resolved effort equals BOTH known default and previous model effort -> no redundant sync!
    const unchanged = reconcileThoughtLevelForModelSwitch({
      config: [modelOpt('model-b')],
      targetModel: 'model-b',
      previousConfig: [modelOpt('model-a'), effortOption('medium', ['low', 'medium', 'high'])],
      knownLevels,
      trustUpstreamChoices: true,
      rememberedEffort: 'medium',
    })
    expect(unchanged.config.find((o) => o.id === 'thought_level')?.value).toBe('medium')
    expect(unchanged.effortSync).toBeNull()

    // 4. Target model has no effort levels (noLevels or unknown) -> never emits effortSync.
    const unsupported = reconcileThoughtLevelForModelSwitch({
      config: [modelOpt('model-plain')],
      targetModel: 'model-plain',
      previousConfig: [modelOpt('model-a'), effortOption('high', ['low', 'medium', 'high'])],
      knownLevels,
      noLevels: ['model-plain'],
      trustUpstreamChoices: true,
      rememberedEffort: 'low',
    })
    expect(unsupported.config.find((o) => o.category === 'thought_level')).toBeUndefined()
    expect(unsupported.effortSync).toBeNull()
  })

  it('normalizes none/off synonyms and clamps Codex levels for DeepSeek Harness (#12813)', () => {
    const deepseekLevels = ['off', 'low', 'high', 'max']
    expect(carriedEffort(deepseekLevels, 'none')).toBe('off')
    expect(carriedEffort(deepseekLevels, 'off')).toBe('off')
    expect(carriedEffort(deepseekLevels, 'minimal')).toBe('off')
    expect(carriedEffort(deepseekLevels, 'low')).toBe('low')
    expect(carriedEffort(deepseekLevels, 'medium')).toBe('low')
    expect(carriedEffort(deepseekLevels, 'high')).toBe('high')
    expect(carriedEffort(deepseekLevels, 'xhigh')).toBe('high')
    expect(carriedEffort(deepseekLevels, 'max')).toBe('max')
    expect(carriedEffort(deepseekLevels, 'ultra')).toBe('max')
    expect(carriedEffort(['none', 'low', 'high', 'max'], 'off')).toBe('none')
    expect(carriedEffort(['low', 'high'], 'none')).toBeNull()
  })

  it('orders standard effort ranks consistently and treats none/off as equivalent (#12960)', () => {
    expect(effortRank('none')).toBe(0)
    expect(effortRank('off')).toBe(0)
    expect(effortRank('minimal')).toBeGreaterThan(effortRank('off'))
    expect(effortRank('low')).toBeGreaterThan(effortRank('minimal'))
    expect(effortRank('medium')).toBeGreaterThan(effortRank('low'))
    expect(effortRank('high')).toBeGreaterThan(effortRank('medium'))
    expect(effortRank('xhigh')).toBeGreaterThan(effortRank('high'))
    expect(effortRank('max')).toBeGreaterThan(effortRank('xhigh'))
    expect(effortRank('ultra')).toBeGreaterThan(effortRank('max'))
    expect(effortRank('persistent')).toBeGreaterThan(effortRank('ultra'))
    expect(effortRank('HIGH')).toBe(effortRank('high'))
    expect(effortRank('default')).toBe(-1)
    expect(effortRank('custom')).toBe(-1)
    expect(effortRank(null)).toBe(-1)
  })
})
