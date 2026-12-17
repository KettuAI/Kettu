import { describe, expect, it } from 'vitest'
import type { ConfigOption } from '@shared/thread'
import { needsRestore } from './agy-access'
import {
  agyModelOptionOf,
  hasEmptyAgyModelTable,
  isAgyModelOptionId,
  isAgyPoisonedModelError,
  isSuspiciousAgyModelShrink,
  isValidAgyModelId,
  pickFallbackAgyModel,
  sanitizeAgyModelChoices,
  validAgyModelChoices,
  withAgyModelValue,
} from './agy-model'

describe('agy-model', () => {
  it('rejects empty strings, sentinel placeholders, and unresolved MODEL_PLACEHOLDER_* enums', () => {
    expect(isValidAgyModelId('')).toBe(false)
    expect(isValidAgyModelId('   ')).toBe(false)
    expect(isValidAgyModelId(null)).toBe(false)
    expect(isValidAgyModelId(undefined)).toBe(false)
    expect(isValidAgyModelId(true)).toBe(false)
    expect(isValidAgyModelId('none')).toBe(false)
    expect(isValidAgyModelId('None')).toBe(false)
    expect(isValidAgyModelId('MODEL_UNSPECIFIED')).toBe(false)
    expect(isValidAgyModelId('unspecified')).toBe(false)
    expect(isValidAgyModelId('MODEL_PLACEHOLDER_M532')).toBe(false)
    expect(isValidAgyModelId('model_placeholder_m999')).toBe(false)

    expect(isValidAgyModelId('gemini-4-neon')).toBe(true)
    expect(isValidAgyModelId('claude-opus-4-6-thinking')).toBe(true)
    expect(isValidAgyModelId('gemini')).toBe(true)
  })

  it('sanitizes invalid model choices without touching valid options', () => {
    const config: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: '',
        choices: [
          { value: '', name: 'None' },
          { value: 'MODEL_PLACEHOLDER_M999', name: 'Unknown' },
          { value: 'none', name: 'No model' },
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
        ],
      },
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'default',
        choices: [{ value: 'default', name: 'Default' }],
      },
    ]

    const sanitized = sanitizeAgyModelChoices(config)
    expect(sanitized[0]?.choices?.map((choice) => choice.value)).toEqual([
      'gemini-4-neon',
      'claude-sonnet-4-6',
    ])
    expect(sanitized[1]).toEqual(config[1])
  })

  it('picks preferred valid model, known placeholder mapping, or first valid choice as fallback', () => {
    const modelOption: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'MODEL_PLACEHOLDER_M532',
      choices: [
        { value: '', name: 'Empty' },
        { value: 'gemini-3-flash', name: 'Gemini 3 Flash' },
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
      ],
    }

    // 优先匹配合法的 preferredModel。
    expect(pickFallbackAgyModel(modelOption, 'claude-sonnet-4-6')).toBe('claude-sonnet-4-6')
    // 已知占位符 MODEL_PLACEHOLDER_M532 解析为 gemini-4-neon 并命中可选列表。
    expect(pickFallbackAgyModel(modelOption)).toBe('gemini-4-neon')
    // 空串或未知占位符回落至第一个有效选项。
    expect(pickFallbackAgyModel({ ...modelOption, value: '' })).toBe('gemini-3-flash')
    expect(pickFallbackAgyModel({ ...modelOption, value: 'MODEL_PLACEHOLDER_M999' })).toBe(
      'gemini-3-flash',
    )
    // 无任何有效可选项时返回 null。
    expect(
      pickFallbackAgyModel({
        ...modelOption,
        value: '',
        choices: [
          { value: '', name: 'Empty' },
          { value: 'MODEL_PLACEHOLDER_M999', name: 'Placeholder' },
        ],
      }),
    ).toBeNull()
  })

  it('identifies model options and prevents needsRestore from replaying invalid model values', () => {
    const config: ConfigOption[] = [
      {
        id: 'plan_model',
        name: 'Plan Model',
        category: 'model',
        type: 'select',
        value: 'gemini-4-neon',
        choices: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      },
    ]
    expect(agyModelOptionOf(config)?.id).toBe('plan_model')
    expect(isAgyModelOptionId('model')).toBe(true)
    expect(isAgyModelOptionId('plan_model', config)).toBe(true)
    expect(isAgyModelOptionId('mode', config)).toBe(false)
    expect(withAgyModelValue(config, 'plan_model', 'claude')[0]?.value).toBe('claude')

    expect(
      needsRestore([], {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: '',
        choices: [],
      }),
    ).toBe(false)
    expect(
      needsRestore([], {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'MODEL_PLACEHOLDER_M999',
        choices: [],
      }),
    ).toBe(false)
    expect(
      needsRestore([], {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'gemini-4-neon',
        choices: [],
      }),
    ).toBe(true)
  })

  it('detects poisoned agy model errors and empty startup model tables (#5190)', () => {
    expect(
      isAgyPoisonedModelError('unknown model key MODEL_PLACEHOLDER_M532: model not found'),
    ).toBe(true)
    expect(isAgyPoisonedModelError(new Error('Unknown model ID: gemini-4-neon'))).toBe(true)
    expect(
      isAgyPoisonedModelError(
        'failed to construct executor: plan model not specified; you must specify a valid model',
      ),
    ).toBe(true)
    expect(isAgyPoisonedModelError('could not restore omitted model: Unknown model ID')).toBe(true)
    expect(isAgyPoisonedModelError('FetchAvailableModels failed: dial tcp timeout')).toBe(true)
    expect(isAgyPoisonedModelError('failed to get model config')).toBe(true)
    expect(isAgyPoisonedModelError('Antigravity 尚未指定有效模型')).toBe(true)
    expect(isAgyPoisonedModelError('There was a network issue connecting to the server')).toBe(
      false,
    )
    expect(isAgyPoisonedModelError(null)).toBe(false)

    expect(hasEmptyAgyModelTable([])).toBe(true)
    expect(
      hasEmptyAgyModelTable([
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: '',
          choices: [{ value: 'MODEL_PLACEHOLDER_M999', name: 'Broken' }],
        },
      ]),
    ).toBe(true)
    // Healthy session/resume omitting model (mode-only config, #3387) is not flagged as empty table,
    // while session/new requiring a model option (#5510) flags mode-only responses as poisoned.
    const modeOnly: ConfigOption[] = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'default',
        choices: [{ value: 'default', name: 'Default' }],
      },
    ]
    expect(hasEmptyAgyModelTable(modeOnly)).toBe(false)
    expect(hasEmptyAgyModelTable(modeOnly, { requireModelOption: true })).toBe(true)
    expect(
      hasEmptyAgyModelTable([
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'MODEL_PLACEHOLDER_M532',
          choices: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
        },
      ]),
    ).toBe(false)
    expect(
      hasEmptyAgyModelTable([
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'gemini-4-neon',
          choices: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
        },
      ]),
    ).toBe(false)
  })

  it('extracts deduplicated valid choices and flags transient single-model subset shrinks (#6339)', () => {
    const fullCatalog: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'gemini-4-neon',
        choices: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          { value: 'MODEL_PLACEHOLDER_M999', name: 'Placeholder' },
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon Duplicate' },
        ],
      },
    ]
    const degradedHydrogenOnly: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'gemini-4-hydrogen',
        choices: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }],
      },
    ]
    const smallerMultiModel: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'gemini-4-neon',
        choices: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        ],
      },
    ]
    const unrelatedSingleModel: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'gemini-5-preview',
        choices: [{ value: 'gemini-5-preview', name: 'Gemini 5 Preview' }],
      },
    ]

    expect(validAgyModelChoices(fullCatalog).map((c) => c.value)).toEqual([
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-4-hydrogen',
      'claude-opus-5-5',
    ])
    expect(isSuspiciousAgyModelShrink(fullCatalog, degradedHydrogenOnly)).toBe(true)
    expect(isSuspiciousAgyModelShrink(degradedHydrogenOnly, degradedHydrogenOnly)).toBe(false)
    expect(isSuspiciousAgyModelShrink(degradedHydrogenOnly, fullCatalog)).toBe(false)
    expect(isSuspiciousAgyModelShrink(fullCatalog, smallerMultiModel)).toBe(false)
    expect(isSuspiciousAgyModelShrink(fullCatalog, unrelatedSingleModel)).toBe(false)
  })
})
