import { describe, expect, it } from 'vitest'
import type { ConfigOption } from '@shared/thread'
import { needsRestore } from './agy-access'
import {
  agyModelOptionOf,
  isAgyModelOptionId,
  isValidAgyModelId,
  pickFallbackAgyModel,
  sanitizeAgyModelChoices,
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
})
