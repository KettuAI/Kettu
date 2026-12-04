import { describe, expect, it } from 'vitest'
import type { AgentOptions, AgentStatus } from '@shared/agent-host'
import type { ConfigOption } from '@shared/thread'
import {
  mergeWorkflowOptions,
  optionsOfPick,
  pickOfOptions,
  workflowAgents,
  workflowOptionsFromConfig,
} from './host-agents'

const CLAUDE_OPTIONS: AgentOptions = {
  agentId: 'claude-code',
  config: [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'sonnet',
      choices: [
        { value: 'sonnet', name: 'Sonnet' },
        { value: 'opus', name: 'Opus' },
        { value: 'haiku', name: 'Haiku' },
      ],
    },
    {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: 'medium',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ],
  levels: {
    opus: {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: 'high',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  },
  remembered: {},
  observedAt: 1,
}

const CODEX_OPTIONS: AgentOptions = {
  agentId: 'codex',
  config: [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gpt-5',
      choices: [
        { value: 'gpt-5', name: 'GPT-5' },
        { value: 'gpt-5-codex', name: 'GPT-5 Codex' },
      ],
    },
    {
      id: 'reasoning_effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: 'medium',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ],
  levels: {
    'gpt-5-codex': {
      id: 'reasoning_effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: 'medium',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  },
  remembered: { model: 'gpt-5-codex', reasoning_effort: 'high' },
  observedAt: 1,
}

describe('workflow host-agents option conversion', () => {
  it('preserves explicit model and effort even before agent options are cached', () => {
    expect(pickOfOptions(null, 'claude-code', { model: 'opus', effort: 'high' })).toEqual({
      agentId: 'claude-code',
      model: 'opus',
      effort: 'high',
    })

    expect(optionsOfPick(null, { agentId: 'claude-code', model: 'opus', effort: 'high' })).toEqual({
      model: 'opus',
      effort: 'high',
    })

    expect(optionsOfPick(null, { agentId: 'codex', model: 'gpt-5-codex', effort: 'high' })).toEqual(
      {
        model: 'gpt-5-codex',
        reasoning_effort: 'high',
      },
    )

    expect(
      optionsOfPick(null, { agentId: 'antigravity', model: 'gemini-2.5-pro', effort: 'high' }),
    ).toEqual({
      model: 'gemini-2.5-pro',
      thought_level: 'high',
    })
    expect(
      pickOfOptions(null, 'antigravity~work', {
        model: 'gemini-2.5-pro',
        thought_level: 'medium',
      }),
    ).toEqual({
      agentId: 'antigravity~work',
      model: 'gemini-2.5-pro',
      effort: 'medium',
    })
  })

  it('does not attach the default model effort when a different model has no cached levels', () => {
    expect(pickOfOptions(CLAUDE_OPTIONS, 'claude-code', { model: 'haiku' })).toEqual({
      agentId: 'claude-code',
      model: 'haiku',
      effort: null,
    })
  })

  it('falls back to the agent configured remembered model when a pick omits model', () => {
    expect(optionsOfPick(CODEX_OPTIONS, { agentId: 'codex', model: null, effort: null })).toEqual({
      model: 'gpt-5-codex',
      reasoning_effort: 'high',
    })
  })

  it('merges inherited and explicit workflow options without leaking stale effort across model overrides', () => {
    expect(
      mergeWorkflowOptions(CLAUDE_OPTIONS, 'claude-code', { model: 'opus', effort: 'high' }, {}),
    ).toEqual({ model: 'opus', effort: 'high' })

    expect(
      mergeWorkflowOptions(
        CLAUDE_OPTIONS,
        'claude-code',
        { model: 'opus', effort: 'high' },
        { model: 'opus' },
      ),
    ).toEqual({ model: 'opus', effort: 'high' })

    expect(
      mergeWorkflowOptions(
        CLAUDE_OPTIONS,
        'claude-code',
        { model: 'opus', effort: 'high' },
        { model: 'sonnet' },
      ),
    ).toEqual({ model: 'sonnet' })

    expect(
      mergeWorkflowOptions(
        CLAUDE_OPTIONS,
        'claude-code',
        { model: 'opus', effort: 'high' },
        { model: 'sonnet', effort: 'low' },
      ),
    ).toEqual({ model: 'sonnet', effort: 'low' })

    expect(
      mergeWorkflowOptions(
        CLAUDE_OPTIONS,
        'claude-code',
        { model: 'opus', effort: 'high' },
        { effort: 'low' },
      ),
    ).toEqual({ model: 'opus', effort: 'low' })
  })

  it('inherits source session model and effort for same agent, adapts cross-account, and falls back safely cross-agent', () => {
    const sourceConfig: ConfigOption[] = [
      { id: 'mode', name: 'Mode', category: 'mode', type: 'select', value: 'bypassPermissions' },
      { id: 'model', name: 'Model', category: 'model', type: 'select', value: 'opus' },
      { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', value: 'high' },
    ]

    // Same agent inherits non-default model and effort (never permission mode).
    expect(
      workflowOptionsFromConfig('claude-code', sourceConfig, null, 'claude-code', CLAUDE_OPTIONS),
    ).toEqual({ model: 'opus', effort: 'high' })

    // Same agent falls back to remembered/default if the old source model is no longer offered.
    const removedConfig: ConfigOption[] = [
      { id: 'model', name: 'Model', category: 'model', type: 'select', value: 'retired-model' },
    ]
    expect(
      workflowOptionsFromConfig('claude-code', removedConfig, null, 'claude-code', CLAUDE_OPTIONS),
    ).toEqual({})

    // Cross-agent without the source model falls back safely to target agent configured options.
    expect(
      workflowOptionsFromConfig('claude-code', sourceConfig, null, 'codex', CODEX_OPTIONS),
    ).toEqual({ model: 'gpt-5-codex', reasoning_effort: 'high' })

    // Cross-agent with no remembered options falls back to empty (agent default).
    expect(
      workflowOptionsFromConfig('claude-code', sourceConfig, null, 'codex', {
        ...CODEX_OPTIONS,
        remembered: {},
      }),
    ).toEqual({})

    // Cross-account agent offering the same model inherits it and carries effort down if needed.
    const claudeWork: AgentOptions = {
      ...CLAUDE_OPTIONS,
      agentId: 'claude-code~work',
      levels: {
        opus: {
          id: 'effort',
          name: 'Effort',
          category: 'thought_level',
          type: 'select',
          value: 'medium',
          choices: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
          ],
        },
      },
    }
    expect(
      workflowOptionsFromConfig('claude-code', sourceConfig, null, 'claude-code~work', claudeWork),
    ).toEqual({ model: 'opus', effort: 'medium' })

    // Cross-harness never carries the sentinel `default` model.
    const defaultClaude: ConfigOption[] = [
      { id: 'model', name: 'Model', category: 'model', type: 'select', value: 'default' },
    ]
    const piWithDefault: AgentOptions = {
      agentId: 'pi',
      config: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'default',
          choices: [{ value: 'default', name: 'Default' }],
        },
      ],
      levels: {},
      remembered: {},
      observedAt: 1,
    }
    expect(
      workflowOptionsFromConfig('claude-code', defaultClaude, null, 'pi', piWithDefault),
    ).toEqual({})
  })

  it('marks kettu false in workflowAgents when mcpHttp is false or kettuServer is off', () => {
    const base = (id: AgentStatus['id'], more: Partial<AgentStatus> = {}): AgentStatus =>
      ({
        id,
        name: id,
        harnessId: id,
        disabled: false,
        registered: true,
        uninstalled: false,
        limits: [],
        ...more,
      }) as AgentStatus

    const list = workflowAgents({
      statuses: [
        base('antigravity', { capabilities: { mcpHttp: true } as AgentStatus['capabilities'] }),
        base('gemini', { capabilities: { mcpHttp: false } as AgentStatus['capabilities'] }),
        base('pi', { kettuServer: { runs: false, active: false } }),
      ],
      options: () => null,
      catalog: [],
      marketplace: { mcp: [], skills: [] },
    })

    expect(list.map((a) => [a.id, a.kettu])).toEqual([
      ['antigravity', true],
      ['gemini', false],
      ['pi', false],
    ])
  })
})
