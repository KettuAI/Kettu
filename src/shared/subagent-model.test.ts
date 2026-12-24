import { describe, expect, it } from 'vitest'
import type { ConfigOption } from './thread'
import { normalizeSubagentModel, subagentModelName, subagentRan } from './subagent-model'

const PARENT_CONFIG: ConfigOption[] = [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value: 'sonnet',
    choices: [
      { value: 'sonnet', modelId: 'claude-sonnet-4-5', name: 'Sonnet 4.5' },
      { value: 'haiku', modelId: 'claude-haiku-4-5', name: 'Haiku 4.5' },
      {
        value: 'haiku-alias',
        modelId: 'claude-haiku-4-5-alias',
        name: 'Haiku Alias',
        shownAs: 'haiku',
      },
      { value: 'deepseek/deepseek-flash', name: 'DeepSeek Flash' },
    ],
  },
]

describe('subagent model resolution (#6162)', () => {
  it('normalizes empty or missing model ids to null', () => {
    expect(normalizeSubagentModel(null)).toBeNull()
    expect(normalizeSubagentModel(undefined)).toBeNull()
    expect(normalizeSubagentModel('')).toBeNull()
    expect(normalizeSubagentModel('   ')).toBeNull()
    expect(normalizeSubagentModel(' claude-haiku-4-5 ')).toBe('claude-haiku-4-5')
  })

  it('resolves parent model menu labels via canonical Claude model id and shownAs', () => {
    expect(subagentModelName(PARENT_CONFIG, 'claude-haiku-4-5-20251001')).toBe('Haiku 4.5')
    expect(subagentModelName(PARENT_CONFIG, 'claude-haiku-4-5-alias')).toBe('Haiku 4.5')
    expect(subagentModelName(PARENT_CONFIG, 'deepseek/deepseek-flash')).toBe('DeepSeek Flash')
  })

  it('falls back to the raw id when parent config is missing or has no match', () => {
    expect(subagentModelName(undefined, 'claude-haiku-4-5-20251001')).toBe(
      'claude-haiku-4-5-20251001',
    )
    expect(subagentModelName(PARENT_CONFIG, 'custom/model-x')).toBe('custom/model-x')
  })

  it('returns null for unknown models instead of a placeholder label', () => {
    expect(subagentModelName(PARENT_CONFIG, null)).toBeNull()
    expect(subagentModelName(PARENT_CONFIG, undefined)).toBeNull()
    expect(subagentModelName(PARENT_CONFIG, '  ')).toBeNull()
  })
})

describe('what a subagent ran on (#7447)', () => {
  it('takes the model and the effort its agent reported', () => {
    expect(subagentRan({ model: 'claude-haiku-4-5', effort: 'high' })).toEqual({
      model: 'claude-haiku-4-5',
      effort: 'high',
    })
    expect(subagentRan({ model: 'claude-haiku-4-5' })).toEqual({
      model: 'claude-haiku-4-5',
      effort: null,
    })
    expect(subagentRan(undefined)).toEqual({ model: null, effort: null })
  })

  it('splits an effort named behind the model, and nothing else in parentheses', () => {
    expect(subagentRan({ model: 'openai/gpt-5 (medium)' })).toEqual({
      model: 'openai/gpt-5',
      effort: 'medium',
    })
    expect(subagentRan({ model: 'local/qwen (8bit)' })).toEqual({
      model: 'local/qwen (8bit)',
      effort: null,
    })
  })
})
