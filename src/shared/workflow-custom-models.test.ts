import { describe, expect, it } from 'vitest'
import type { AgentOptions } from './agent-host'
import { LIGHT_MODEL_CHARS } from './settings'
import {
  addWorkflowCustomModel,
  buildWorkflowCustomModelOptions,
  extractDiscoveredModels,
  isImeComposingKeyEvent,
  listWorkflowCustomModels,
  MAX_CUSTOM_MODELS_PER_AGENT,
  removeWorkflowCustomModel,
  setWorkflowCustomModelTier,
  validateCustomModelInput,
} from './workflow-custom-models'

const sampleOptions: AgentOptions = {
  agentId: 'antigravity',
  config: [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'auto',
      choices: [{ value: 'auto', name: 'Auto' }],
    },
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gemini-4-neon',
      choices: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon', group: 'Google' },
        {
          value: 'gemini-4-neon-alias',
          name: 'Gemini 4 Neon Alias',
          shownAs: 'gemini-4-neon',
        },
        { value: 'gemini-4-argon', name: 'Gemini 4 Argon', group: 'Google' },
        { value: 'gemini-4-neon', name: 'Duplicate Gemini 4 Neon' },
        {
          value: 'openrouter/deepseek-r2',
          name: 'DeepSeek R2',
          group: 'OpenRouter',
          modelId: 'deepseek-r2',
        },
        { value: '   ', name: 'Blank' },
      ],
    },
  ],
  remembered: {},
  levels: {},
  observedAt: 0,
}

describe('extractDiscoveredModels', () => {
  it('extracts selectable model choices, skips shownAs/blank entries and deduplicates by value', () => {
    expect(extractDiscoveredModels(sampleOptions)).toEqual([
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', group: 'Google', modelId: null },
      { id: 'gemini-4-argon', name: 'Gemini 4 Argon', group: 'Google', modelId: null },
      {
        id: 'openrouter/deepseek-r2',
        name: 'DeepSeek R2',
        group: 'OpenRouter',
        modelId: 'deepseek-r2',
      },
    ])
  })

  it('returns an empty list when options are missing or contain no model select option', () => {
    expect(extractDiscoveredModels(undefined)).toEqual([])
    expect(
      extractDiscoveredModels({
        agentId: 'codex',
        config: [],
        remembered: {},
        levels: {},
        observedAt: 0,
      }),
    ).toEqual([])
  })
})

describe('validateCustomModelInput', () => {
  it('validates empty, NUL, max length, duplicates and per-agent limit', () => {
    expect(validateCustomModelInput('   ', [])).toEqual({ id: '', issue: 'empty' })
    expect(validateCustomModelInput('bad\0id', [])).toEqual({
      id: 'bad\0id',
      issue: 'invalid_chars',
    })
    const tooLong = 'a'.repeat(LIGHT_MODEL_CHARS + 1)
    expect(validateCustomModelInput(tooLong, [])).toEqual({ id: tooLong, issue: 'too_long' })
    expect(validateCustomModelInput('  gemini-4-neon  ', ['gemini-4-neon'])).toEqual({
      id: 'gemini-4-neon',
      issue: 'duplicate',
    })
    const full = Array.from({ length: MAX_CUSTOM_MODELS_PER_AGENT }, (_, i) => `model-${i}`)
    expect(validateCustomModelInput('model-new', full)).toEqual({
      id: 'model-new',
      issue: 'limit_reached',
    })
    expect(validateCustomModelInput('  relay/gpt-5.4  ', ['gemini-4-neon'])).toEqual({
      id: 'relay/gpt-5.4',
      issue: null,
    })
  })
})

describe('buildWorkflowCustomModelOptions', () => {
  const discovered = extractDiscoveredModels(sampleOptions)

  it('excludes already saved models when browsing with an empty query', () => {
    const result = buildWorkflowCustomModelOptions(discovered, ['gemini-4-neon'], '')
    expect(result.validation).toEqual({ id: '', issue: 'empty' })
    expect(result.options).toEqual([
      { id: 'gemini-4-argon', name: 'Gemini 4 Argon', group: 'Google' },
      { id: 'openrouter/deepseek-r2', name: 'DeepSeek R2', group: 'OpenRouter' },
    ])
  })

  it('filters by name, model id, modelId and group, and appends manual fallback when not exact id', () => {
    const partial = buildWorkflowCustomModelOptions(discovered, [], 'gemini neon')
    expect(partial.options).toEqual([
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', group: 'Google' },
      { id: 'gemini neon', name: null, group: null, custom: true },
    ])

    const byGroup = buildWorkflowCustomModelOptions(discovered, [], 'openrouter')
    expect(byGroup.options).toEqual([
      { id: 'openrouter/deepseek-r2', name: 'DeepSeek R2', group: 'OpenRouter' },
      { id: 'openrouter', name: null, group: null, custom: true },
    ])

    const exact = buildWorkflowCustomModelOptions(discovered, [], 'gemini-4-neon')
    expect(exact.options).toEqual([{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', group: 'Google' }])
  })

  it('keeps manual custom ID entry available when discovered models are empty or failed to load', () => {
    const result = buildWorkflowCustomModelOptions([], [], '  custom/my-model  ')
    expect(result.validation).toEqual({ id: 'custom/my-model', issue: null })
    expect(result.options).toEqual([
      { id: 'custom/my-model', name: null, group: null, custom: true },
    ])
  })

  it('omits manual custom fallback on duplicate or invalid inputs', () => {
    const dup = buildWorkflowCustomModelOptions(discovered, ['custom/my-model'], 'custom/my-model')
    expect(dup.validation.issue).toBe('duplicate')
    expect(dup.options).toEqual([])

    const invalid = buildWorkflowCustomModelOptions(discovered, [], 'bad\0model')
    expect(invalid.validation.issue).toBe('invalid_chars')
    expect(invalid.options).toEqual([])
  })
})

describe('workflow custom models state helpers', () => {
  it('distinguishes unlabeled models (null) from explicit balanced/fast/strong tiers', () => {
    const rows = listWorkflowCustomModels(
      {
        antigravity: ['gemini-4-neon', 'gemini-4-argon'],
        codex: ['custom/model-a'],
      },
      {
        'antigravity:gemini-4-argon': 'balanced',
        'codex:custom/model-a': 'strong',
      },
    )
    expect(rows).toEqual([
      { agentId: 'antigravity', model: 'gemini-4-neon', tier: null },
      { agentId: 'antigravity', model: 'gemini-4-argon', tier: 'balanced' },
      { agentId: 'codex', model: 'custom/model-a', tier: 'strong' },
    ])
  })

  it('adds, updates tier (including clearing back to unlabeled), and removes models cleanly', () => {
    const added1 = addWorkflowCustomModel({}, 'codex', '  custom/gpt-5  ')
    expect(added1).toEqual({
      next: { codex: ['custom/gpt-5'] },
      added: true,
      id: 'custom/gpt-5',
      issue: null,
    })

    const dup = addWorkflowCustomModel(added1.next, 'codex', 'custom/gpt-5')
    expect(dup.added).toBe(false)
    expect(dup.issue).toBe('duplicate')
    expect(dup.next).toBe(added1.next)

    const withTier = setWorkflowCustomModelTier({}, 'codex', 'custom/gpt-5', 'balanced')
    expect(withTier).toEqual({ 'codex:custom/gpt-5': 'balanced' })

    const clearedTier = setWorkflowCustomModelTier(withTier, 'codex', 'custom/gpt-5', null)
    expect(clearedTier).toEqual({})

    const removed = removeWorkflowCustomModel(added1.next, withTier, 'codex', 'custom/gpt-5')
    expect(removed).toEqual({ customModels: {}, customModelTiers: {} })
  })

  it('detects CJK IME composition events via isComposing or keyCode 229', () => {
    expect(isImeComposingKeyEvent({ keyCode: 13, nativeEvent: { isComposing: false } })).toBe(false)
    expect(isImeComposingKeyEvent({ keyCode: 13, nativeEvent: { isComposing: true } })).toBe(true)
    expect(isImeComposingKeyEvent({ keyCode: 229, nativeEvent: { isComposing: false } })).toBe(true)
  })
})
