// Unit tests for Pi config options, model scope prioritization, and per-model thinking levels.

import { describe, expect, it } from 'vitest'
import { CONFIG, configOptions, modelLevels, parseScope, sameScope } from './options'
import type { PiModel } from './protocol'

const CATALOG: readonly PiModel[] = [
  { provider: 'anthropic', id: 'claude-opus-4-6', name: 'Claude Opus 4.6', reasoning: true },
  { provider: 'anthropic', id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', reasoning: true },
  { provider: 'openai', id: 'gpt-5.4', name: 'GPT-5.4', reasoning: true },
  { provider: 'openai', id: 'gpt-5-mini', name: 'GPT-5 Mini', reasoning: false },
  { provider: 'deepseek', id: 'deepseek-chat', name: 'DeepSeek Chat', reasoning: false },
  {
    provider: 'deepseek',
    id: 'deepseek-reasoner',
    name: 'DeepSeek Reasoner',
    reasoning: true,
    thinkingLevelMap: { off: null, minimal: null, medium: null, xhigh: 'xhigh' },
  },
  { provider: 'kettu_managed', id: 'proxy-model', name: 'Proxy Model', reasoning: true },
]

describe('Pi options and model scope (#7207)', () => {
  it('prioritizes scoped models as featured while keeping all other available models selectable', () => {
    const scope = parseScope(
      JSON.stringify({ models: ['deepseek/deepseek-chat', 'anthropic/claude-sonnet-4-5'] }),
    )
    const options = configOptions({
      model: CATALOG[4]!,
      level: 'off',
      models: CATALOG,
      levels: ['off'],
      scope,
    })
    const modelOption = options.find((option) => option.id === CONFIG.model)!
    expect(modelOption.value).toBe('deepseek/deepseek-chat')
    expect(modelOption.choices).toEqual([
      {
        value: 'deepseek/deepseek-chat',
        name: 'deepseek/DeepSeek Chat',
        modelId: 'deepseek-chat',
        group: 'deepseek',
        featured: true,
      },
      {
        value: 'anthropic/claude-sonnet-4-5',
        name: 'anthropic/Claude Sonnet 4.5',
        modelId: 'claude-sonnet-4-5',
        group: 'anthropic',
        featured: true,
      },
      {
        value: 'anthropic/claude-opus-4-6',
        name: 'anthropic/Claude Opus 4.6',
        modelId: 'claude-opus-4-6',
        group: 'anthropic',
      },
      {
        value: 'openai/gpt-5.4',
        name: 'openai/GPT-5.4',
        modelId: 'gpt-5.4',
        group: 'openai',
      },
      {
        value: 'openai/gpt-5-mini',
        name: 'openai/GPT-5 Mini',
        modelId: 'gpt-5-mini',
        group: 'openai',
      },
      {
        value: 'deepseek/deepseek-reasoner',
        name: 'deepseek/DeepSeek Reasoner',
        modelId: 'deepseek-reasoner',
        group: 'deepseek',
      },
    ])
  })

  it('keeps active non-scoped model selected without snapping back or marking it featured', () => {
    const scope = new Set(['deepseek/deepseek-chat'])
    const options = configOptions({
      model: CATALOG[2]!,
      level: 'high',
      models: CATALOG,
      levels: ['low', 'medium', 'high'],
      scope,
    })
    const modelOption = options.find((option) => option.id === CONFIG.model)!
    expect(modelOption.value).toBe('openai/gpt-5.4')
    expect(modelOption.choices!.map((c) => ({ value: c.value, featured: c.featured }))).toEqual([
      { value: 'deepseek/deepseek-chat', featured: true },
      { value: 'anthropic/claude-opus-4-6', featured: undefined },
      { value: 'anthropic/claude-sonnet-4-5', featured: undefined },
      { value: 'openai/gpt-5.4', featured: undefined },
      { value: 'openai/gpt-5-mini', featured: undefined },
      { value: 'deepseek/deepseek-reasoner', featured: undefined },
    ])
  })

  it('falls back to first scoped model when active model is null', () => {
    const scope = new Set(['openai/gpt-5.4', 'deepseek/deepseek-chat'])
    const options = configOptions({
      model: null,
      level: 'off',
      models: CATALOG,
      levels: [],
      scope,
    })
    const modelOption = options.find((option) => option.id === CONFIG.model)!
    expect(modelOption.value).toBe('openai/gpt-5.4')
    expect(modelOption.choices!.slice(0, 2).map((c) => c.value)).toEqual([
      'openai/gpt-5.4',
      'deepseek/deepseek-chat',
    ])
  })

  it('lists all models grouped by provider with no featured flags when scope is null or empty', () => {
    expect(parseScope(JSON.stringify({ models: [] }))).toBeNull()
    expect(parseScope(undefined)).toBeNull()
    expect(parseScope('not-json')).toBeNull()

    const options = configOptions({
      model: CATALOG[0]!,
      level: 'medium',
      models: CATALOG,
      levels: ['low', 'medium', 'high'],
      scope: null,
    })
    const modelOption = options.find((option) => option.id === CONFIG.model)!
    expect(modelOption.choices!.map((c) => c.value)).toEqual([
      'anthropic/claude-opus-4-6',
      'anthropic/claude-sonnet-4-5',
      'openai/gpt-5.4',
      'openai/gpt-5-mini',
      'deepseek/deepseek-chat',
      'deepseek/deepseek-reasoner',
    ])
    expect(modelOption.choices!.some((c) => c.featured)).toBe(false)
  })

  it('ignores stale scope entries not in catalog and preserves unlisted active native models', () => {
    const unlisted: PiModel = { provider: 'custom', id: 'legacy-model', name: 'Legacy' }
    const options = configOptions({
      model: unlisted,
      level: 'off',
      models: CATALOG.slice(0, 2),
      levels: ['off'],
      scope: new Set(['gone/model-x', 'anthropic/claude-sonnet-4-5']),
    })
    const modelOption = options.find((option) => option.id === CONFIG.model)!
    expect(modelOption.value).toBe('custom/legacy-model')
    expect(modelOption.choices!.map((c) => ({ value: c.value, featured: c.featured }))).toEqual([
      { value: 'anthropic/claude-sonnet-4-5', featured: true },
      { value: 'custom/legacy-model', featured: undefined },
      { value: 'anthropic/claude-opus-4-6', featured: undefined },
    ])
  })

  it('keeps active kettu_* managed value without duplicating it into native choices when scoped', () => {
    const managed = CATALOG[6]!
    const options = configOptions({
      model: managed,
      level: 'medium',
      models: CATALOG,
      levels: ['low', 'medium', 'high'],
      scope: new Set(['openai/gpt-5.4']),
    })
    const modelOption = options.find((option) => option.id === CONFIG.model)!
    expect(modelOption.value).toBe('kettu_managed/proxy-model')
    expect(modelOption.choices!.some((c) => c.value.startsWith('kettu_'))).toBe(false)
    expect(modelOption.choices![0]).toMatchObject({ value: 'openai/gpt-5.4', featured: true })
    expect(modelOption.choices!).toHaveLength(6)
  })

  it('computes modelLevels for all native Pi models including non-scoped models', () => {
    const levels = modelLevels(CATALOG)
    expect(levels['anthropic/claude-opus-4-6']?.choices?.map((c) => c.value)).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
    ])
    expect(levels['openai/gpt-5.4']?.choices?.map((c) => c.value)).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
    ])
    expect(levels['deepseek/deepseek-reasoner']?.choices?.map((c) => c.value)).toEqual([
      'low',
      'high',
      'xhigh',
    ])
    expect(levels['openai/gpt-5-mini']).toBeNull()
    expect(levels['deepseek/deepseek-chat']).toBeNull()
    expect('kettu_managed/proxy-model' in levels).toBe(false)
  })

  it('compares scopes by elements and order via sameScope', () => {
    expect(sameScope(null, null)).toBe(true)
    expect(sameScope(null, new Set(['a/1']))).toBe(false)
    expect(sameScope(new Set(['a/1', 'b/2']), new Set(['a/1', 'b/2']))).toBe(true)
    expect(sameScope(new Set(['a/1', 'b/2']), new Set(['b/2', 'a/1']))).toBe(false)
    expect(sameScope(new Set(['a/1']), new Set(['a/1', 'b/2']))).toBe(false)
  })
})
