// Model choice resolution for a Bot's main chat (#3587):
// - Preserves real `choice.value` (including third-party provider prefixes such as `<route>/<model>`)
//   instead of bare `choice.modelId`.
// - Keeps distinct routes that share the same bare `modelId` separate without deduplicating them away.
// - Matches legacy Bots saved with a bare `modelId` to the real choice when unique.
// - Refuses to guess when multiple routes expose the same bare `modelId`.

import { describe, expect, it } from 'vitest'
import type { AgentOptions } from '@shared/agent-host'
import { buildBotModelChoices, resolveBotModelChoice } from './bot-model-choices'

const DSH_OPTIONS: AgentOptions = {
  agentId: 'deepseek',
  config: [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gpt-6.2-astra',
      choices: [
        { value: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', modelId: 'gpt-6.2-astra' },
        {
          value: 'magpie/Responses/deepseek-v4.1-flash-1017',
          name: 'DeepSeek V4.1 Flash',
          modelId: 'Responses/deepseek-v4.1-flash-1017',
        },
        {
          value: 'magpie/deepseek-r1',
          name: 'DeepSeek R1 (Magpie)',
          modelId: 'deepseek-r1',
        },
        {
          value: 'openrouter/deepseek-r1',
          name: 'DeepSeek R1 (OpenRouter)',
          modelId: 'deepseek-r1',
        },
        {
          value: 'legacy/old-model',
          name: 'Old Model',
          modelId: 'old-model',
          older: true,
        },
      ],
    },
  ],
  levels: {},
  remembered: {},
  observedAt: 1000,
}

const CLAUDE_OPTIONS: AgentOptions = {
  agentId: 'claude-code',
  config: [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'default',
      choices: [
        {
          value: 'default',
          name: 'Default (recommended)',
          modelId: 'claude-opus-4-6',
          shownAs: 'opus',
        },
        { value: 'opus', name: 'Opus', modelId: 'claude-opus-4-6' },
        { value: 'sonnet', name: 'Sonnet', modelId: 'claude-sonnet-4-6' },
      ],
    },
  ],
  levels: {},
  remembered: {},
  observedAt: 1000,
}

describe('buildBotModelChoices and resolveBotModelChoice', () => {
  it('stores real choice.value including third-party route prefixes and keeps duplicate bare modelIds separate', () => {
    const choices = buildBotModelChoices(DSH_OPTIONS)
    expect(choices).toEqual([
      { value: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', modelId: 'gpt-6.2-astra' },
      {
        value: 'magpie/Responses/deepseek-v4.1-flash-1017',
        name: 'DeepSeek V4.1 Flash',
        modelId: 'Responses/deepseek-v4.1-flash-1017',
      },
      {
        value: 'magpie/deepseek-r1',
        name: 'DeepSeek R1 (Magpie)',
        modelId: 'deepseek-r1',
      },
      {
        value: 'openrouter/deepseek-r1',
        name: 'DeepSeek R1 (OpenRouter)',
        modelId: 'deepseek-r1',
      },
    ])
  })

  it('skips shownAs duplicate aliases and matches legacy bare modelId or alias to canonical choice', () => {
    const choices = buildBotModelChoices(CLAUDE_OPTIONS)
    expect(choices.map((c) => c.value)).toEqual(['opus', 'sonnet'])
    expect(resolveBotModelChoice(CLAUDE_OPTIONS, choices, 'claude-opus-4-6')?.value).toBe('opus')
    expect(resolveBotModelChoice(CLAUDE_OPTIONS, choices, 'default')?.value).toBe('opus')
  })

  it('matches a unique legacy bare modelId but refuses ambiguous multi-route bare modelId', () => {
    const choices = buildBotModelChoices(DSH_OPTIONS)
    expect(
      resolveBotModelChoice(DSH_OPTIONS, choices, 'Responses/deepseek-v4.1-flash-1017')?.value,
    ).toBe('magpie/Responses/deepseek-v4.1-flash-1017')
    expect(resolveBotModelChoice(DSH_OPTIONS, choices, 'deepseek-r1')).toBeUndefined()
  })
})
