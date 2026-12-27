import { describe, expect, it } from 'vitest'
import type { ConfigOption } from '@shared/thread'
import { resolveModelChoiceValue, withFreshModels } from '../agent-options'
import {
  allowsBypassPermissions,
  buildConfig,
  buildModelLevels,
  defaultModeFromSettings,
  effortLevelsForModel,
  fallbackClaudeEffortOption,
  isKnownUnsupportedClaudeModel,
  modelInfo,
  resolveListedModel,
  settingsModel,
  shouldApplyClaudeStartEffort,
  type SessionChoices,
} from './config'
import type { ModelInfo } from './sdk'

const MODELS: ModelInfo[] = [
  {
    value: 'default',
    resolvedModel: 'claude-opus-5-5',
    displayName: 'Default (recommended)',
    description: 'Opus 5.5 · Best for everyday, complex tasks',
  },
  {
    value: 'opus',
    resolvedModel: 'claude-opus-5-5',
    displayName: 'Opus 5.5',
    description: 'For complex work and everyday tasks',
  },
  {
    value: 'fable',
    resolvedModel: 'claude-fable-5-2',
    displayName: 'Fable 5.2',
    description: 'For your toughest challenges',
  },
  { value: 'claude-fable-5-1', displayName: 'Fable 5.1', description: 'Most capable' },
]

const choices = (model: string): SessionChoices => ({
  mode: 'default',
  model,
  effort: 'default',
  fast: false,
  ultracode: 'default',
})

function modelChoices(models: readonly ModelInfo[], model: string) {
  const option = buildConfig(models, choices(model), ['default']).find((o) => o.id === 'model')
  return option?.choices ?? []
}

describe('the model choices of a Claude Code session', () => {
  it('shows a full model id an alias resolves to as that alias', () => {
    const listed = modelChoices(
      [
        ...MODELS,
        {
          value: 'claude-fable-5-2',
          resolvedModel: 'claude-fable-5-2',
          displayName: 'Fable 5.2',
          description: 'For your toughest challenges',
        },
      ],
      'claude-fable-5-2',
    )
    const rows = listed.filter((c) => !c.shownAs)
    expect(rows.filter((c) => c.name === 'Fable 5.2').map((c) => c.value)).toEqual(['fable'])
    expect(listed.find((c) => c.value === 'claude-fable-5-2')?.shownAs).toBe('fable')
  })

  it('shows a settings model left out of the list as the alias that resolves to it', () => {
    const listed = modelChoices(MODELS, 'claude-fable-5-2')
    expect(listed.find((c) => c.value === 'claude-fable-5-2')?.shownAs).toBe('fable')
  })

  it('keeps a full model id no alias resolves to as a row of its own', () => {
    const listed = modelChoices(MODELS, 'claude-fable-5-1')
    expect(listed.find((c) => c.value === 'claude-fable-5-1')?.shownAs).toBeUndefined()
  })

  it('still shows Default as the alias of the same model', () => {
    const listed = modelChoices(MODELS, 'default')
    expect(listed.find((c) => c.value === 'default')?.shownAs).toBe('opus')
    expect(listed.find((c) => c.value === 'opus')?.shownAs).toBeUndefined()
  })

  const sonnet: ModelInfo = {
    value: 'sonnet',
    resolvedModel: 'gw/claude-sonnet-5-6',
    displayName: 'Claude Sonnet 5.6 · gw (Sonnet)',
    description: '',
  }
  const longSonnet: ModelInfo = {
    value: 'gw/claude-sonnet-5-6[1m]',
    resolvedModel: 'gw/claude-sonnet-5-6',
    displayName: 'Claude Sonnet 5.6 · gw',
    description: '',
  }
  const rowsOf = (models: readonly ModelInfo[], model = 'default') =>
    modelChoices(models, model).filter((c) => !c.shownAs)

  it('lists a model once when only the [1m] suffix differs, with the longer context (#10149)', () => {
    const models: ModelInfo[] = [
      { ...sonnet, value: 'default', displayName: 'Default (recommended)' },
      longSonnet,
      sonnet,
    ]
    expect(rowsOf(models)).toMatchObject([
      { value: 'gw/claude-sonnet-5-6[1m]', name: 'Claude Sonnet 5.6 · gw' },
    ])
    const listed = modelChoices(models, 'sonnet')
    for (const value of ['default', 'sonnet']) {
      expect(listed.find((c) => c.value === value)?.shownAs).toBe('gw/claude-sonnet-5-6[1m]')
    }
    // Saved values stay valid as they are, and one no longer listed finds the row.
    const option = { type: 'select' as const, choices: listed }
    expect(resolveModelChoiceValue(option, 'sonnet')).toBe('sonnet')
    expect(resolveModelChoiceValue(option, 'gw/claude-sonnet-5-6')).toBe('gw/claude-sonnet-5-6[1m]')
  })

  it('keeps the family name as the row when it has the longer context', () => {
    const opus = { ...sonnet, value: 'opus', resolvedModel: 'gw/deepseek[1m]' }
    expect(
      rowsOf([opus, { ...longSonnet, value: 'gw/deepseek', resolvedModel: 'gw/deepseek' }]),
    ).toMatchObject([{ value: 'opus' }, { value: 'default' }])
  })

  it('keeps the same model of two providers apart', () => {
    const other = { ...longSonnet, value: 'b/claude-sonnet-5-6', resolvedModel: undefined }
    expect(rowsOf([longSonnet, other], other.value).map((c) => c.value)).toEqual([
      longSonnet.value,
      other.value,
    ])
  })

  it('keeps both sizes of a model offered with both, each named', () => {
    const names = (models: readonly ModelInfo[]) =>
      rowsOf(models, models[0]!.value).map((c) => [c.value, c.name])
    const opus = { value: 'opus', resolvedModel: 'claude-opus-4-7', displayName: 'Opus 4.7' }
    const long = {
      value: 'opus[1m]',
      resolvedModel: 'claude-opus-4-7[1m]',
      displayName: 'Opus 4.7 (1M context)',
    }
    const id = { value: 'claude-opus-4-7[1m]', displayName: 'Opus 4.7' }
    const listed = [opus, long, id].map((model) => ({ ...model, description: '' }))
    expect(names(listed)).toEqual([
      ['opus', 'Opus 4.7 (200K context)'],
      ['opus[1m]', 'Opus 4.7 (1M context)'],
    ])
    const plain = { ...longSonnet, value: 'gw/claude-sonnet-5-6' }
    expect(names([plain, longSonnet, sonnet])).toEqual([
      [longSonnet.value, 'Claude Sonnet 5.6 · gw (1M context)'],
      ['sonnet', 'Claude Sonnet 5.6 · gw (Sonnet) (200K context)'],
    ])
  })

  it('attaches modelId to unlisted custom models so slash-delimited names stay intact', () => {
    const listed = modelChoices(MODELS, 'group/pro')
    expect(listed.find((c) => c.value === 'group/pro')).toEqual({
      value: 'group/pro',
      name: 'group/pro',
      modelId: 'group/pro',
    })
  })

  it('normalizes bare alias fable to listed full model id claude-fable-5-2 instead of emitting lowercase fable', () => {
    const fullIdModels: ModelInfo[] = [
      {
        value: 'default',
        resolvedModel: 'claude-haiku-5-5',
        displayName: 'Default (recommended)',
        description: 'Haiku 5.5',
      },
      {
        value: 'haiku',
        resolvedModel: 'claude-haiku-5-5',
        displayName: 'Haiku 5.5',
        description: 'Fastest',
      },
      {
        value: 'claude-fable-5-2',
        displayName: 'Fable 5.2',
        description: 'For your toughest challenges',
      },
      {
        value: 'claude-fable-5-1',
        displayName: 'Fable 5.1',
        description: 'Previous Fable',
      },
    ]

    expect(resolveListedModel(fullIdModels, 'fable')?.value).toBe('claude-fable-5-2')
    expect(resolveListedModel(fullIdModels, 'Fable')?.value).toBe('claude-fable-5-2')
    expect(settingsModel(fullIdModels, 'fable')).toBe('claude-fable-5-2')
    expect(modelInfo(fullIdModels, 'fable')?.displayName).toBe('Fable 5.2')

    const config = buildConfig(fullIdModels, choices('fable'), ['default'])
    const model = config.find((o) => o.id === 'model')
    const fableChoice = model?.choices?.find((c) => c.value === 'fable')
    expect(fableChoice).toEqual({
      value: 'fable',
      name: 'Fable 5.2',
      modelId: 'claude-fable-5-2',
      shownAs: 'claude-fable-5-2',
    })
    // Visible rows never show raw lowercase 'fable'.
    expect(model?.choices?.filter((c) => !c.shownAs).map((c) => c.name)).not.toContain('fable')
    // Effort defaults follow Fable 5.2 ('medium'), not generic fallback ('high').
    expect(config.find((o) => o.id === 'effort')?.value).toBe('medium')
  })

  it('matches versioned full id to alias without resolvedModel and avoids collapsing older versions', () => {
    const aliasWithoutResolved: ModelInfo[] = [
      { value: 'default', displayName: 'Default (recommended)', description: '' },
      { value: 'fable', displayName: 'Fable 5.2', description: 'Strongest' },
    ]
    expect(resolveListedModel(aliasWithoutResolved, 'claude-fable-5-2')?.value).toBe('fable')
    expect(settingsModel(aliasWithoutResolved, 'claude-fable-5-2')).toBe('fable')
    expect(resolveListedModel(aliasWithoutResolved, 'claude-fable-5-1')).toBeUndefined()
  })

  it('resolves aliases and full ids bidirectionally in resolveModelChoiceValue and withFreshModels', () => {
    const fullIdOption: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'haiku',
      choices: [
        { value: 'haiku', name: 'Haiku 5.5', modelId: 'claude-haiku-5-5' },
        { value: 'claude-fable-5-2', name: 'Fable 5.2', modelId: 'claude-fable-5-2' },
        { value: 'claude-fable-5-1', name: 'Fable 5.1', modelId: 'claude-fable-5-1' },
      ],
    }
    const aliasOption: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'fable',
      choices: [
        { value: 'haiku', name: 'Haiku 5.5', modelId: 'claude-haiku-5-5' },
        { value: 'fable', name: 'Fable 5.2', modelId: 'claude-fable-5-2' },
      ],
    }

    expect(resolveModelChoiceValue(fullIdOption, 'fable')).toBe('claude-fable-5-2')
    expect(resolveModelChoiceValue(aliasOption, 'claude-fable-5-2')).toBe('fable')
    expect(resolveModelChoiceValue(aliasOption, 'claude-fable-5-2-20261001')).toBe('fable')

    // Multi-provider slash routes with duplicate canonical ids stay ambiguous (null).
    const multiProvider: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'anthropic/claude-fable-5-2',
      choices: [
        { value: 'anthropic/claude-fable-5-2', name: 'Anthropic Fable 5.2' },
        { value: 'openrouter/claude-fable-5-2', name: 'OpenRouter Fable 5.2' },
      ],
    }
    expect(resolveModelChoiceValue(multiProvider, 'claude-fable-5-2')).toBeNull()
    expect(resolveModelChoiceValue(multiProvider, 'fable')).toBeNull()

    // Refreshing choices from alias -> full id remaps active value without leaving duplicate rows.
    const refreshed = withFreshModels([aliasOption], [fullIdOption])
    expect(refreshed?.config[0]?.value).toBe('claude-fable-5-2')
    expect(refreshed?.config[0]?.choices?.map((c) => c.value)).toEqual([
      'haiku',
      'claude-fable-5-2',
      'claude-fable-5-1',
    ])
  })
})

describe('root bypass permission detection', () => {
  it('allows bypass for non-root users regardless of IS_SANDBOX', () => {
    expect(allowsBypassPermissions({}, 1000)).toBe(true)
    expect(allowsBypassPermissions({}, undefined)).toBe(true)
    expect(allowsBypassPermissions({ IS_SANDBOX: '0' }, 501)).toBe(true)
  })

  it('allows bypass for root only when IS_SANDBOX is strictly "1"', () => {
    expect(allowsBypassPermissions({}, 0)).toBe(false)
    expect(allowsBypassPermissions({ IS_SANDBOX: '' }, 0)).toBe(false)
    expect(allowsBypassPermissions({ IS_SANDBOX: '0' }, 0)).toBe(false)
    expect(allowsBypassPermissions({ IS_SANDBOX: 'true' }, 0)).toBe(false)
    expect(allowsBypassPermissions({ IS_SANDBOX: '1' }, 0)).toBe(true)
  })

  it('keeps bypassPermissions as default mode when allowBypass is enabled', () => {
    const settings = { permissions: { defaultMode: 'bypassPermissions' } }
    expect(defaultModeFromSettings(settings, allowsBypassPermissions({}, 0))).toBe('default')
    expect(defaultModeFromSettings(settings, allowsBypassPermissions({ IS_SANDBOX: '1' }, 0))).toBe(
      'bypassPermissions',
    )
  })
})

describe('Claude model effort levels and fallbacks', () => {
  const ALL = ['low', 'medium', 'high', 'xhigh', 'max']
  const FOUR_SIX = ['low', 'medium', 'high', 'max']

  function effortOf(models: readonly ModelInfo[], model: string) {
    return buildConfig(models, choices(model), ['default']).find((o) => o.id === 'effort')
  }

  it('prefers explicit SDK supportedEffortLevels over fallback, even when supportsEffort is omitted', () => {
    const models: ModelInfo[] = [
      {
        value: 'opus',
        resolvedModel: 'claude-opus-5-5',
        displayName: 'Opus 5.5',
        description: '',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium'],
      },
      {
        value: 'sonnet',
        resolvedModel: 'claude-sonnet-5-5',
        displayName: 'Sonnet 5.5',
        description: '',
        supportedEffortLevels: ['low', 'medium', 'high'],
      },
    ]
    expect(effortLevelsForModel(models, 'opus')).toEqual(['low', 'medium'])
    expect(effortLevelsForModel(models, 'sonnet')).toEqual(['low', 'medium', 'high'])
    expect(effortOf(models, 'sonnet')?.choices?.map((c) => c.value)).toEqual([
      'low',
      'medium',
      'high',
    ])
  })

  it('respects explicit supportsEffort: false from SDK even for effort-capable models', () => {
    const models: ModelInfo[] = [
      {
        value: 'opus',
        resolvedModel: 'claude-opus-5-5',
        displayName: 'Opus 5.5',
        description: '',
        supportsEffort: false,
        supportedEffortLevels: ['low', 'medium'],
      },
    ]
    expect(effortLevelsForModel(models, 'opus')).toEqual([])
    expect(effortOf(models, 'opus')).toBeUndefined()
    expect(isKnownUnsupportedClaudeModel(models[0]!)).toBe(true)
  })

  it('inherits explicit SDK metadata from a sibling model sharing the same resolvedModel', () => {
    const models: ModelInfo[] = [
      {
        value: 'default',
        resolvedModel: 'claude-opus-5-5',
        displayName: 'Default (recommended)',
        description: 'Opus 5.5',
      },
      {
        value: 'opus',
        resolvedModel: 'claude-opus-5-5',
        displayName: 'Opus 5.5',
        description: '',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium'],
      },
    ]
    expect(effortLevelsForModel(models, 'default')).toEqual(['low', 'medium'])
    expect(effortLevelsForModel(models, 'claude-opus-5-5')).toEqual(['low', 'medium'])
    expect(effortLevelsForModel(models, 'claude-opus-5-5-20261001')).toEqual(['low', 'medium'])
  })

  it('falls back to documented levels when SDK omits supportsEffort and supportedEffortLevels', () => {
    const models: ModelInfo[] = [
      {
        value: 'default',
        resolvedModel: 'claude-opus-5-5',
        displayName: 'Default (recommended)',
        description: 'Opus 5.5 · Best for everyday, complex tasks',
      },
      { value: 'opus', displayName: 'Opus', description: 'Most capable' },
      { value: 'sonnet', displayName: 'Sonnet', description: 'Everyday work' },
      {
        value: 'haiku',
        resolvedModel: 'claude-haiku-5-5',
        displayName: 'Haiku 5.5',
        description: 'Fastest',
      },
      {
        value: 'fable',
        resolvedModel: 'claude-fable-5-2',
        displayName: 'Fable 5.2',
        description: '',
      },
      { value: 'claude-opus-4-7', displayName: 'Opus 4.7', description: '' },
      { value: 'claude-opus-4-6', displayName: 'Opus 4.6', description: '' },
      { value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', description: '' },
      {
        value: 'us.anthropic.claude-opus-4-6-v1:0',
        displayName: 'Bedrock Opus 4.6',
        description: '',
      },
      { value: 'auto/claude-sonnet-4-6', displayName: 'Gateway Sonnet 4.6', description: '' },
    ]

    expect(effortLevelsForModel(models, 'default')).toEqual(ALL)
    expect(effortOf(models, 'default')?.value).toBe('medium')
    expect(effortLevelsForModel(models, 'opus')).toEqual(ALL)
    expect(effortLevelsForModel(models, 'opus[1m]')).toEqual(ALL)
    expect(effortLevelsForModel(models, 'best')).toEqual(ALL)
    expect(effortLevelsForModel(models, 'sonnet')).toEqual(ALL)
    expect(effortLevelsForModel(models, 'sonnet[1m]')).toEqual(ALL)
    expect(effortLevelsForModel(models, 'opusplan')).toEqual(ALL)
    expect(effortLevelsForModel(models, 'haiku')).toEqual(ALL)
    expect(effortOf(models, 'haiku')?.value).toBe('medium')
    expect(effortLevelsForModel(models, 'fable')).toEqual(ALL)
    expect(effortOf(models, 'fable')?.value).toBe('medium')
    expect(effortLevelsForModel(models, 'claude-opus-4-7')).toEqual(ALL)
    expect(effortOf(models, 'claude-opus-4-7')?.value).toBe('xhigh')
    expect(effortLevelsForModel(models, 'claude-opus-4-6')).toEqual(FOUR_SIX)
    expect(effortOf(models, 'claude-opus-4-6')?.value).toBe('high')
    expect(effortLevelsForModel(models, 'claude-sonnet-4-6')).toEqual(FOUR_SIX)
    expect(effortLevelsForModel(models, 'us.anthropic.claude-opus-4-6-v1:0')).toEqual(FOUR_SIX)
    expect(effortLevelsForModel(models, 'auto/claude-sonnet-4-6')).toEqual(FOUR_SIX)
  })

  it('derives effort for Haiku 5.5 and default from displayName/description when resolvedModel is absent', () => {
    const models: ModelInfo[] = [
      {
        value: 'default',
        displayName: 'Default (recommended)',
        description: 'Opus 5.5 · Best for everyday, complex tasks',
      },
      { value: 'haiku', displayName: 'Haiku 5.5', description: 'Fastest' },
      { value: 'claude-fable-5-1', displayName: 'Fable 5.1', description: 'Upgrade to Fable 5.2' },
    ]
    expect(effortOf(models, 'default')).toMatchObject({ value: 'medium' })
    expect(effortOf(models, 'default')?.choices?.map((c) => c.value)).toEqual(ALL)
    expect(effortOf(models, 'haiku')).toMatchObject({ value: 'medium' })
    expect(effortOf(models, 'haiku')?.choices?.map((c) => c.value)).toEqual(ALL)
    // Versioned model id keeps its own documented default rather than matching description copy.
    expect(effortOf(models, 'claude-fable-5-1')?.value).toBe('high')
  })

  it('derives effort for unlisted full Claude model ids and supportsEffort: true custom models', () => {
    const models: ModelInfo[] = [
      {
        value: 'custom-reasoning',
        displayName: 'Custom Reasoning',
        description: '',
        supportsEffort: true,
      },
    ]
    expect(effortOf(models, 'claude-opus-4-7')?.choices?.map((c) => c.value)).toEqual(ALL)
    expect(effortOf(models, 'claude-opus-4-7')?.value).toBe('xhigh')
    expect(effortOf(models, 'claude-sonnet-4-6')?.choices?.map((c) => c.value)).toEqual(FOUR_SIX)
    expect(effortOf(models, 'custom-reasoning')?.choices?.map((c) => c.value)).toEqual([
      'low',
      'medium',
      'high',
    ])
  })

  it('returns no effort levels for models that do not support effort or have ambiguous metadata', () => {
    const unsupported: ModelInfo[] = [
      { value: 'default', displayName: 'Default', description: '' },
      {
        value: 'haiku',
        resolvedModel: 'claude-haiku-4-5-20251001',
        displayName: 'Haiku 4.5',
        description: 'Fastest',
      },
      { value: 'claude-haiku-4-5', displayName: 'Haiku 4.5', description: '' },
      { value: 'claude-sonnet-4-5', displayName: 'Sonnet 4.5', description: '' },
      { value: 'claude-opus-4-5', displayName: 'Opus 4.5', description: '' },
      { value: 'claude-sonnet-4-20250514', displayName: 'Sonnet 4', description: '' },
      {
        value: 'anthropic.claude-sonnet-4-20250514-v1:0',
        displayName: 'Bedrock Sonnet 4',
        description: '',
      },
      { value: 'claude-3-5-sonnet-20241022', displayName: 'Claude 3.5 Sonnet', description: '' },
      { value: 'claude-3-7-sonnet', displayName: 'Claude 3.7 Sonnet', description: '' },
      { value: 'claude-3-haiku-20240307', displayName: 'Claude 3 Haiku', description: '' },
      { value: 'group/pro', displayName: 'group/pro', description: '' },
      { value: 'auto/deepseek-v4.1-flash', displayName: 'DeepSeek', description: '' },
    ]
    for (const model of unsupported) {
      expect(effortLevelsForModel([model], model.value)).toEqual([])
      expect(effortOf([model], model.value)).toBeUndefined()
    }
    expect(
      effortLevelsForModel(
        [{ value: 'haiku', displayName: 'Haiku', description: 'Faster than Sonnet 5.5' }],
        'haiku',
      ),
    ).toEqual([])
    expect(isKnownUnsupportedClaudeModel({ value: 'claude-haiku-4-5' })).toBe(true)
    expect(isKnownUnsupportedClaudeModel({ value: 'claude-3-5-sonnet-20241022' })).toBe(true)
    expect(isKnownUnsupportedClaudeModel({ value: 'group/pro' })).toBe(false)
  })

  it('builds per-model levels map for every listed Claude model and null for unsupported ones', () => {
    const models: ModelInfo[] = [
      {
        value: 'default',
        resolvedModel: 'claude-opus-5-5',
        displayName: 'Default',
        description: '',
      },
      { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: '' },
      {
        value: 'sonnet',
        resolvedModel: 'claude-sonnet-4-6',
        displayName: 'Sonnet 4.6',
        description: '',
      },
      {
        value: 'haiku',
        resolvedModel: 'claude-haiku-4-5',
        displayName: 'Haiku 4.5',
        description: '',
      },
    ]
    const map = buildModelLevels(models)
    expect(map.default?.choices?.map((c) => c.value)).toEqual(ALL)
    expect(map.opus?.choices?.map((c) => c.value)).toEqual(ALL)
    expect(map.sonnet?.choices?.map((c) => c.value)).toEqual(FOUR_SIX)
    expect(map.haiku).toBeNull()
    expect(
      fallbackClaudeEffortOption({
        value: 'opus',
        name: 'Opus 5.5',
        modelId: 'claude-opus-5-5',
      })?.choices?.map((c) => c.value),
    ).toEqual(ALL)
    expect(
      fallbackClaudeEffortOption({
        value: 'haiku',
        name: 'Haiku 4.5',
        modelId: 'claude-haiku-4-5',
      }),
    ).toBeUndefined()
  })

  it('exposes custom effort levels for third-party provider models in buildConfig', () => {
    const custom = buildConfig(
      [],
      { ...choices('deepseek-reasoner'), effort: 'high' },
      ['default'],
      null,
      {},
      ['low', 'medium', 'high', 'max'],
    ).find((o) => o.id === 'effort')
    expect(custom?.value).toBe('high')
    expect(custom?.choices?.map((c) => c.value)).toEqual(['low', 'medium', 'high', 'max'])

    const disabled = buildConfig([], choices('deepseek-chat'), ['default'], null, {}, []).find(
      (o) => o.id === 'effort',
    )
    expect(disabled).toBeUndefined()
  })

  it('defaults Claude 5.5+ models (including 5.6 and 6.x) to medium effort (#12600)', () => {
    const models: ModelInfo[] = [
      {
        value: 'default',
        resolvedModel: 'claude-sonnet-5-6',
        displayName: 'Default (recommended)',
        description: 'Sonnet 5.6',
      },
      {
        value: 'sonnet',
        resolvedModel: 'claude-sonnet-5-6',
        displayName: 'Sonnet 5.6',
        description: '',
      },
      {
        value: 'opus',
        resolvedModel: 'claude-opus-5-6-20261101',
        displayName: 'Opus 5.6',
        description: '',
      },
      {
        value: 'haiku',
        resolvedModel: 'claude-haiku-5-6',
        displayName: 'Haiku 5.6',
        description: '',
      },
      {
        value: 'sonnet-5-7',
        displayName: 'Sonnet 5.7',
        description: '',
      },
      {
        value: 'claude-opus-5-10',
        displayName: 'Opus 5.10',
        description: '',
      },
      {
        value: 'claude-sonnet-6-0',
        displayName: 'Sonnet 6.0',
        description: '',
      },
      {
        value: 'gw/claude-opus-5-6[1m]',
        displayName: 'Gateway Opus 5.6',
        description: '',
      },
      {
        value: 'us.anthropic.claude-sonnet-5-6-v1:0',
        displayName: 'Bedrock Sonnet 5.6',
        description: '',
      },
      {
        value: 'claude-fable-5-3',
        displayName: 'Fable 5.3',
        description: '',
      },
      {
        value: 'claude-opus-5-4',
        displayName: 'Opus 5.4',
        description: '',
      },
      {
        value: 'claude-opus-4-7',
        displayName: 'Opus 4.7',
        description: '',
      },
      {
        value: 'claude-opus-4-6',
        displayName: 'Opus 4.6',
        description: '',
      },
      {
        value: 'claude-fable-5-1',
        displayName: 'Fable 5.1',
        description: '',
      },
    ]

    for (const model of [
      'default',
      'sonnet',
      'opus',
      'haiku',
      'sonnet-5-7',
      'claude-opus-5-10',
      'claude-sonnet-6-0',
      'gw/claude-opus-5-6[1m]',
      'us.anthropic.claude-sonnet-5-6-v1:0',
      'claude-fable-5-3',
    ]) {
      expect(effortOf(models, model)?.value, model).toBe('medium')
    }
    expect(effortOf(models, 'claude-opus-5-4')?.value).toBe('high')
    expect(effortOf(models, 'claude-opus-4-6')?.value).toBe('high')
    expect(effortOf(models, 'claude-fable-5-1')?.value).toBe('high')
    expect(effortOf(models, 'claude-opus-4-7')?.value).toBe('xhigh')
  })

  it('requires applying explicit non-default Claude start effort values (#12600)', () => {
    const effortOption = { id: 'effort', category: 'thought_level' as const }
    const modelOption = { id: 'model', category: 'model' as const }
    expect(shouldApplyClaudeStartEffort(effortOption, 'medium')).toBe(true)
    expect(shouldApplyClaudeStartEffort(effortOption, 'high')).toBe(true)
    expect(shouldApplyClaudeStartEffort(effortOption, 'xhigh')).toBe(true)
    expect(shouldApplyClaudeStartEffort(effortOption, 'max')).toBe(true)
    expect(shouldApplyClaudeStartEffort(effortOption, 'default')).toBe(false)
    expect(shouldApplyClaudeStartEffort(effortOption, '')).toBe(false)
    expect(shouldApplyClaudeStartEffort(effortOption, undefined)).toBe(false)
    expect(shouldApplyClaudeStartEffort(modelOption, 'sonnet')).toBe(false)
    expect(shouldApplyClaudeStartEffort(undefined, 'high')).toBe(false)
  })
})
