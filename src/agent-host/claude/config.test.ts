import { describe, expect, it } from 'vitest'
import {
  allowsBypassPermissions,
  buildConfig,
  defaultModeFromSettings,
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

  it('attaches modelId to unlisted custom models so slash-delimited names stay intact', () => {
    const listed = modelChoices(MODELS, 'group/pro')
    expect(listed.find((c) => c.value === 'group/pro')).toEqual({
      value: 'group/pro',
      name: 'group/pro',
      modelId: 'group/pro',
    })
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
