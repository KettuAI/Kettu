import { describe, expect, it } from 'vitest'
import { modelLists, splitChoiceName } from '@renderer/features/session/composer/model-list'
import { formatBotModelShort } from '@renderer/features/sidebar/bot-row-line'

describe('splitChoiceName and modelLists with custom slash-delimited models', () => {
  it('keeps bare single-provider custom model names containing slashes intact', () => {
    const choice = { value: 'group/pro', name: 'group/pro', modelId: 'group/pro' }
    const nested = {
      value: 'org/team/custom-v1',
      name: 'org/team/custom-v1',
      modelId: 'org/team/custom-v1',
    }
    expect(splitChoiceName(choice)).toEqual(['', 'group/pro'])
    expect(splitChoiceName(nested)).toEqual(['', 'org/team/custom-v1'])

    const lists = modelLists(
      [
        choice,
        { value: 'gpt-5.4', name: '5.4', modelId: 'gpt-5.4' },
        { value: 'gpt-5.4-mini', name: '5.4 Mini', modelId: 'gpt-5.4-mini' },
      ],
      'group/pro',
    )
    expect(lists.several).toBe(false)
    expect(lists.chosen?.name).toBe('group/pro')
    expect(lists.chosen?.provider).toBe('')
  })

  it('strips only the explicit Custom group prefix for saved custom menu choices', () => {
    const savedSlash = {
      value: 'group/pro',
      name: 'Custom/group/pro',
      group: 'Custom',
      modelId: 'group/pro',
    }
    const savedPlain = {
      value: 'my-model',
      name: 'Custom/my-model',
      group: 'Custom',
      modelId: 'my-model',
    }
    expect(splitChoiceName(savedSlash)).toEqual(['Custom/', 'group/pro'])
    expect(splitChoiceName(savedPlain)).toEqual(['Custom/', 'my-model'])
  })

  it('preserves provider prefix splitting for Pi, dsh, and OpenCode choices', () => {
    // Single-provider Pi choice whose underlying model id contains a slash.
    const piSingle = {
      value: 'openrouter/openai/gpt-6.1-sol',
      name: 'openrouter/openai/gpt-6.1-sol',
      modelId: 'openai/gpt-6.1-sol',
    }
    expect(splitChoiceName(piSingle)).toEqual(['openrouter/', 'openai/gpt-6.1-sol'])

    // Multi-provider Pi choice with explicit group.
    const piGrouped = {
      value: 'openrouter/openai/gpt-6.1-sol',
      name: 'openrouter/openai/gpt-6.1-sol',
      group: 'openrouter',
      modelId: 'openai/gpt-6.1-sol',
    }
    expect(splitChoiceName(piGrouped)).toEqual(['openrouter/', 'openai/gpt-6.1-sol'])

    // Single-route dsh choice where display group name differs from route id.
    const dshSingle = {
      value: 'magpie/gpt-5',
      name: 'My Gateway/Fast',
      modelId: 'gpt-5',
    }
    expect(splitChoiceName(dshSingle)).toEqual(['My Gateway/', 'Fast'])

    // Multi-route dsh choice whose custom model name contains a slash.
    const dshGrouped = {
      value: 'magpie/group/pro',
      name: 'My Gateway/group/pro',
      group: 'My Gateway',
      modelId: 'group/pro',
    }
    expect(splitChoiceName(dshGrouped)).toEqual(['My Gateway/', 'group/pro'])

    // OpenCode choice without modelId still splits on `/`.
    const opencode = {
      value: 'deepseek/deepseek-chat',
      name: 'deepseek/DeepSeek Chat',
    }
    expect(splitChoiceName(opencode)).toEqual(['deepseek/', 'DeepSeek Chat'])

    const multi = modelLists(
      [
        { value: 'deepseek/deepseek-chat', name: 'deepseek/DeepSeek Chat' },
        { value: 'anthropic/claude-opus-4-6', name: 'anthropic/Opus 4.6' },
      ],
      'deepseek/deepseek-chat',
    )
    expect(multi.several).toBe(true)
    expect(multi.chosen?.provider).toBe('deepseek')
    expect(multi.chosen?.name).toBe('DeepSeek Chat')
  })

  it('keeps custom slash-delimited model names intact in formatBotModelShort for single-vendor agents', () => {
    const codexChoices = [{ value: 'group/pro', name: 'group/pro', modelId: 'group/pro' }]
    expect(formatBotModelShort('codex', 'group/pro', 'Codex', codexChoices)).toBe('group/pro')
    expect(formatBotModelShort('codex', 'group/pro', 'Codex', [])).toBe('group/pro')
    expect(
      formatBotModelShort('pi', 'openrouter/openai/gpt-6.1-sol', 'Pi', [
        {
          value: 'openrouter/openai/gpt-6.1-sol',
          name: 'openrouter/openai/gpt-6.1-sol',
          modelId: 'openai/gpt-6.1-sol',
        },
      ]),
    ).toBe('openai/gpt-6.1-sol')
    expect(formatBotModelShort('opencode', 'deepseek/deepseek-chat', 'OpenCode', [])).toBe(
      'deepseek-chat',
    )
  })
})
