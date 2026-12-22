import { describe, expect, it } from 'vitest'
import {
  continuesSeries,
  modelSeries,
  newModelsPolicy,
  starterModelIds,
  ticksNewModel,
} from './provider-new-models'
import type { ProviderModel } from './providers'

function model(id: string, enabled: boolean): ProviderModel {
  return { id, contextWindow: null, price: null, enabled, source: 'synced' }
}

describe('new provider models', () => {
  it('reads the series and version out of a model id', () => {
    expect(modelSeries('claude-opus-5-6')).toEqual({ key: 'claude-opus', version: [5, 6] })
    expect(modelSeries('anthropic/claude-opus-5.6')).toEqual({
      key: 'anthropic/claude-opus',
      version: [5, 6],
    })
    expect(modelSeries('claude-sonnet-4-5-20250929').version).toEqual([4, 5])
    expect(modelSeries('gpt-5.5-mini')).toEqual({ key: 'gpt-mini', version: [5, 5] })
    expect(modelSeries('llama-3.3-70b').key).not.toBe(modelSeries('llama-3.3-8b').key)
  })

  it('continues a series only with a newer version of it', () => {
    const inMenu = ['claude-opus-5-5', 'gpt-5.5']
    expect(continuesSeries('claude-opus-5-6', inMenu)).toBe(true)
    expect(continuesSeries('claude-opus-4-8', inMenu)).toBe(false)
    expect(continuesSeries('gpt-5.6-mini', inMenu)).toBe(false)
    expect(continuesSeries('claude-haiku-5-5', inMenu)).toBe(false)
  })

  it('takes everything from a small catalog and a series from a large one', () => {
    expect(newModelsPolicy(undefined, { size: 30, allTicked: false })).toBe('all')
    expect(newModelsPolicy(undefined, { size: 300, allTicked: false })).toBe('series')
    expect(newModelsPolicy('none', { size: 3, allTicked: true })).toBe('none')
  })

  it('leaves the menu empty when the user emptied it', () => {
    const cleared = { models: [model('glm-5', false)], modelsPicked: true }
    expect(ticksNewModel(cleared, 'glm-5.2')).toBe(false)
    expect(ticksNewModel({ models: [model('glm-5', true)] }, 'glm-5.2')).toBe(true)
  })

  it('starts a large catalog with the newest of the leading series', () => {
    const ids = [
      'openai/gpt-5.5',
      'openai/gpt-5.5-mini',
      'anthropic/claude-opus-5.5',
      'anthropic/claude-opus-5.6',
      'anthropic/claude-sonnet-5.6',
      'google/gemini-3-pro',
      'deepseek/deepseek-v4',
    ]
    expect(starterModelIds(ids)).toEqual([
      'anthropic/claude-opus-5.6',
      'anthropic/claude-sonnet-5.6',
      'openai/gpt-5.5',
      'google/gemini-3-pro',
    ])
    expect(starterModelIds(['a-1', 'b-1'], 1)).toEqual(['a-1'])
  })
})
