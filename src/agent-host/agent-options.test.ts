import { describe, expect, it } from 'vitest'
import type { AgentOptions } from '@shared/agent-host'
import type { ConfigOption } from '@shared/thread'
import {
  AgentOptionsStore,
  parseAgentOptionsFile,
  resolveModelChoiceValue,
  resolveStartOption,
  startOrder,
  type AgentOptionsFile,
} from './agent-options'
import type { JsonFile } from './storage'

function modelOption(value: string): ConfigOption {
  return {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value,
    choices: [
      { value: 'default', name: 'Default (recommended)', shownAs: 'opus' },
      { value: 'opus', name: 'Opus 5.5' },
      { value: 'sonnet', name: 'Sonnet 5.5' },
      { value: 'haiku', name: 'Haiku 5.5' },
      { value: 'claude-fable-5-2', name: 'Fable 5.2' },
      { value: 'claude-opus-4-8', name: 'Opus 4.8' },
    ],
  }
}

function store(): { options: AgentOptionsStore; saved: AgentOptionsFile[] } {
  const saved: AgentOptionsFile[] = []
  const file = {
    load: async () => ({ version: 1, agents: {} }),
    save: (data: AgentOptionsFile) => saved.push(structuredClone(data)),
    flush: async () => {},
  } as unknown as JsonFile<AgentOptionsFile>
  const options = new AgentOptionsStore({ file, changed: () => {}, now: () => 1 })
  options.started('claude-code', [modelOption('default')])
  return { options, saved }
}

describe('the models an agent keeps for its model menu', () => {
  it('keeps pins in the order they were pinned and refuses a fifth', () => {
    const { options } = store()
    options.pin('claude-code', 'sonnet', true)
    options.pin('claude-code', 'opus', true)
    options.pin('claude-code', 'sonnet', true)
    expect(options.get('claude-code')?.pinned).toEqual(['sonnet', 'opus'])
    options.pin('claude-code', 'haiku', true)
    options.pin('claude-code', 'claude-fable-5-2', true)
    expect(() => options.pin('claude-code', 'claude-opus-4-8', true)).toThrow(
      expect.objectContaining({ code: 'conflict' }),
    )
    options.pin('claude-code', 'opus', false)
    expect(options.get('claude-code')?.pinned).toEqual(['sonnet', 'haiku', 'claude-fable-5-2'])
  })

  it('drops the pins once none is left, and pins nothing for an agent it has not seen', () => {
    const { options } = store()
    options.pin('claude-code', 'opus', true)
    options.pin('claude-code', 'opus', false)
    expect(options.get('claude-code')).not.toHaveProperty('pinned')
    expect(() => options.pin('codex', 'gpt-6.2-sol', true)).toThrow(
      expect.objectContaining({ code: 'not_found' }),
    )
  })

  it('sets the pins as one ordered list, replacing the ones before, and clears them', () => {
    const { options, saved } = store()
    options.pin('claude-code', 'haiku', true)
    options.setPinned('claude-code', ['sonnet', 'opus', 'claude-fable-5-2'])
    expect(options.get('claude-code')?.pinned).toEqual(['sonnet', 'opus', 'claude-fable-5-2'])
    expect(saved.at(-1)?.agents['claude-code']?.pinned).toEqual([
      'sonnet',
      'opus',
      'claude-fable-5-2',
    ])
    options.setPinned('claude-code', ['claude-fable-5-2', 'sonnet', 'opus'])
    expect(options.get('claude-code')?.pinned).toEqual(['claude-fable-5-2', 'sonnet', 'opus'])
    options.setPinned('claude-code', [])
    expect(options.get('claude-code')).not.toHaveProperty('pinned')
  })

  it('refuses more pins than the menu takes, and pins for an agent it has not seen', () => {
    const { options } = store()
    expect(() =>
      options.setPinned('claude-code', ['opus', 'sonnet', 'haiku', 'claude-fable-5-2', 'x']),
    ).toThrow(expect.objectContaining({ code: 'conflict' }))
    expect(options.get('claude-code')).not.toHaveProperty('pinned')
    expect(() => options.setPinned('codex', ['gpt-6.2-sol'])).toThrow(
      expect.objectContaining({ code: 'not_found' }),
    )
  })

  it('keeps the pins in their order across a reload and a fresh list of models', async () => {
    const { options, saved } = store()
    options.setPinned('claude-code', ['haiku', 'opus'])
    options.opened('claude-code', [modelOption('sonnet')])
    options.started('claude-code', [modelOption('default')], '/repo')
    const file = {
      load: async () => saved.at(-1)!,
      save: () => {},
      flush: async () => {},
    } as unknown as JsonFile<AgentOptionsFile>
    const reloaded = new AgentOptionsStore({ file, changed: () => {} })
    await reloaded.load()
    expect(reloaded.get('claude-code')?.pinned).toEqual(['haiku', 'opus'])
  })

  it('puts the model a session is used on first, once, keeping eight', () => {
    const { options } = store()
    for (const model of ['sonnet', 'haiku', 'opus', 'sonnet']) {
      options.used('claude-code', [modelOption(model)])
    }
    expect(options.get('claude-code')?.recent).toEqual(['sonnet', 'opus', 'haiku'])
    for (let i = 0; i < 10; i++) options.used('claude-code', [modelOption(`m${i}`)])
    expect(options.get('claude-code')?.recent).toEqual([
      'm9',
      'm8',
      'm7',
      'm6',
      'm5',
      'm4',
      'm3',
      'm2',
    ])
  })

  it('counts a choice shown as another as that model, and a switch of model as a use', () => {
    const { options } = store()
    options.used('claude-code', [modelOption('default')])
    expect(options.get('claude-code')?.recent).toEqual(['opus'])
    const option = modelOption('haiku')
    options.chose('claude-code', option, 'haiku', [option])
    expect(options.get('claude-code')?.recent).toEqual(['haiku', 'opus'])
  })

  it('writes nothing when the model used is already the latest', () => {
    const { options, saved } = store()
    options.used('claude-code', [modelOption('sonnet')])
    const writes = saved.length
    options.used('claude-code', [modelOption('sonnet')])
    expect(saved).toHaveLength(writes)
  })

  it("keeps a value an agent set as seen levels only, never as the user's choice", () => {
    const { options } = store()
    const option = modelOption('opus')
    options.chose('claude-code', option, 'opus', [option])
    const haiku = modelOption('haiku')
    const level: ConfigOption = {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: 'low',
      choices: [{ value: 'low', name: 'Low' }],
    }
    options.seen('claude-code', [haiku, level])
    expect(options.rememberedOf('claude-code')).toEqual({ model: 'opus' })
    expect(options.get('claude-code')?.recent).toEqual(['opus'])
    expect(options.get('claude-code')?.levels.haiku).toEqual(level)
  })

  it('keeps pins and recent models when a new session reports the agent’s options again', () => {
    const { options } = store()
    options.pin('claude-code', 'sonnet', true)
    options.used('claude-code', [modelOption('haiku')])
    options.started('claude-code', [modelOption('default')], '/repo')
    expect(options.get('claude-code')).toMatchObject({ pinned: ['sonnet'], recent: ['haiku'] })
  })

  it('clears the peer Codex speed key when remembering service-tier or fast-mode', () => {
    const { options } = store()
    const speedSelect: ConfigOption = {
      id: 'service-tier',
      name: 'Speed',
      category: 'model_config',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'Standard' },
        { value: 'priority', name: 'Fast' },
        { value: 'ultrafast', name: 'Ultrafast' },
      ],
    }
    const fastToggle: ConfigOption = {
      id: 'fast-mode',
      name: 'Fast mode',
      category: 'model_config',
      type: 'boolean',
      value: false,
    }
    options.started('codex', [modelOption('default'), speedSelect], '/repo')
    options.chose('codex', speedSelect, 'priority', [
      modelOption('default'),
      { ...speedSelect, value: 'priority' },
    ])
    expect(options.rememberedOf('codex')).toEqual({ 'service-tier': 'priority' })

    options.chose('codex', fastToggle, true, [
      modelOption('default'),
      { ...fastToggle, value: true },
    ])
    expect(options.rememberedOf('codex')).toEqual({ 'fast-mode': true })

    options.chose('codex', speedSelect, 'ultrafast', [
      modelOption('default'),
      { ...speedSelect, value: 'ultrafast' },
    ])
    expect(options.rememberedOf('codex')).toEqual({ 'service-tier': 'ultrafast' })
  })

  it('remembers last-used permission mode per agent without treating fullAccess launches as external folder changes', async () => {
    const { options, saved } = store()
    const claudeMode: ConfigOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'Default' },
        { value: 'acceptEdits', name: 'Accept edits' },
        { value: 'bypassPermissions', name: 'Full access' },
      ],
    }
    const agyMode: ConfigOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'Default' },
        { value: 'auto', name: 'Auto' },
        { value: 'dangerously-skip-permissions', name: 'Full access' },
      ],
    }
    options.started('claude-code', [modelOption('default'), claudeMode], '/repo')
    options.started('antigravity', [modelOption('default'), agyMode], '/repo')

    options.chose('claude-code', claudeMode, 'bypassPermissions', [
      modelOption('default'),
      { ...claudeMode, value: 'bypassPermissions' },
    ])
    options.chose('antigravity', agyMode, 'dangerously-skip-permissions', [
      modelOption('default'),
      { ...agyMode, value: 'dangerously-skip-permissions' },
    ])
    expect(options.rememberedOf('claude-code')).toEqual({ mode: 'bypassPermissions' })
    expect(options.rememberedOf('antigravity')).toEqual({ mode: 'dangerously-skip-permissions' })

    // Reopening Antigravity with fullAccess: true reports mode = dangerously-skip-permissions on
    // session/new; started() must not drop the remembered mode or report an external change.
    const replaced = options.started(
      'antigravity',
      [modelOption('default'), { ...agyMode, value: 'dangerously-skip-permissions' }],
      '/repo',
    )
    expect(replaced).toEqual([])
    expect(options.rememberedOf('antigravity')).toEqual({ mode: 'dangerously-skip-permissions' })

    // Persists across reload and can be cleared independently via forgetMode().
    const file = {
      load: async () => saved.at(-1)!,
      save: () => {},
      flush: async () => {},
    } as unknown as JsonFile<AgentOptionsFile>
    const reloaded = new AgentOptionsStore({ file, changed: () => {} })
    await reloaded.load()
    expect(reloaded.rememberedOf('claude-code')).toEqual({ mode: 'bypassPermissions' })
    expect(reloaded.rememberedOf('antigravity')).toEqual({ mode: 'dangerously-skip-permissions' })

    expect(reloaded.forgetMode('claude-code')).toBe(true)
    expect(reloaded.rememberedOf('claude-code')).toEqual({})
    expect(reloaded.forgetMode('claude-code')).toBe(false)
    expect(reloaded.rememberedOf('antigravity')).toEqual({ mode: 'dangerously-skip-permissions' })
  })

  it('keeps provisional resumed caches free of mode options while preserving remembered choices', () => {
    const { options } = store()
    const codexMode: ConfigOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'agent-full-access',
      choices: [
        { value: 'agent', name: 'Agent' },
        { value: 'agent-full-access', name: 'Full access' },
      ],
    }
    options.opened('codex', [modelOption('opus'), codexMode])
    expect(options.get('codex')?.provisional).toBe(true)
    expect(options.get('codex')?.config.some((o) => o.category === 'mode')).toBe(false)
  })
})

describe('parseAgentOptionsFile', () => {
  const entry = (extra: Partial<Record<keyof AgentOptions, unknown>>) => ({
    version: 1,
    agents: {
      codex: {
        config: [modelOption('opus')],
        levels: {},
        remembered: {},
        observedAt: 1,
        ...extra,
      },
    },
  })

  it('keeps the pinned and recent models, each once and within their limits', () => {
    const parsed = parseAgentOptionsFile(
      entry({
        pinned: ['a', 'b', 'a', 7, '', 'c', 'd', 'e'],
        recent: ['x', 'y', 'x', ...Array.from({ length: 12 }, (_, i) => `r${i}`)],
      }),
    )
    if (typeof parsed === 'string') throw new Error(parsed)
    expect(parsed.agents.codex?.pinned).toEqual(['a', 'b', 'c', 'd'])
    expect(parsed.agents.codex?.recent).toEqual(['x', 'y', 'r0', 'r1', 'r2', 'r3', 'r4', 'r5'])
  })

  it('leaves out lists that are not lists or hold no model', () => {
    const parsed = parseAgentOptionsFile(entry({ pinned: 'opus', recent: [null, 3] }))
    if (typeof parsed === 'string') throw new Error(parsed)
    expect(parsed.agents.codex).not.toHaveProperty('pinned')
    expect(parsed.agents.codex).not.toHaveProperty('recent')
  })
})

describe('resolveModelChoiceValue and resolveStartOption', () => {
  const dshModelOption: ConfigOption = {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value: 'deepseek-flash',
    choices: [
      { value: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', modelId: 'deepseek-flash' },
      {
        value: 'magpie/Responses/deepseek-v4.1-flash-1017',
        name: 'DeepSeek V4.1 Flash (Magpie)',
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
    ],
  }

  const dshEffortOption: ConfigOption = {
    id: 'effort',
    name: 'Effort',
    category: 'thought_level',
    type: 'select',
    value: 'high',
    choices: [
      { value: 'off', name: 'Off' },
      { value: 'low', name: 'Low' },
      { value: 'high', name: 'High' },
      { value: 'max', name: 'Max' },
    ],
  }

  const clineThinkingOption: ConfigOption = {
    id: 'thinking',
    name: 'Thinking',
    category: 'thought_level',
    type: 'select',
    value: 'off',
    choices: [
      { value: 'off', name: 'Off' },
      { value: 'on', name: 'On' },
    ],
  }

  it('matches exact choice.value directly including third-party provider prefixes', () => {
    expect(
      resolveModelChoiceValue(dshModelOption, 'magpie/Responses/deepseek-v4.1-flash-1017'),
    ).toBe('magpie/Responses/deepseek-v4.1-flash-1017')
  })

  it('maps a legacy bare modelId to its real choice.value when uniquely matched', () => {
    expect(resolveModelChoiceValue(dshModelOption, 'Responses/deepseek-v4.1-flash-1017')).toBe(
      'magpie/Responses/deepseek-v4.1-flash-1017',
    )
  })

  it('refuses to guess when multiple routes share the same bare modelId', () => {
    expect(resolveModelChoiceValue(dshModelOption, 'deepseek-r1')).toBeNull()
  })

  it('disambiguates shownAs aliases such as Claude Code default -> opus when matching modelId', () => {
    const claudeModel: ConfigOption = {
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
      ],
    }
    expect(resolveModelChoiceValue(claudeModel, 'claude-opus-4-6')).toBe('opus')
  })

  it('resolves thought_level to harness-specific option ids such as effort and thinking', () => {
    const dshResolved = resolveStartOption(
      [dshModelOption, dshEffortOption],
      'thought_level',
      'low',
    )
    expect(dshResolved).toEqual({ option: dshEffortOption, value: 'low', mapped: true })

    const clineResolved = resolveStartOption(
      [dshModelOption, clineThinkingOption],
      'thought_level',
      'on',
    )
    expect(clineResolved).toEqual({ option: clineThinkingOption, value: 'on', mapped: true })
  })

  it('orders logical model before thought_level even when harness option ids differ', () => {
    const customModel: ConfigOption = { ...dshModelOption, id: 'custom_model' }
    expect(startOrder([customModel, dshEffortOption], ['thought_level', 'model'])).toEqual([
      'model',
      'thought_level',
    ])
  })
})

describe('记录与恢复无思考等级的模型（noLevels）', () => {
  const agyModel = (value: string): ConfigOption => ({
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value,
    choices: [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
    ],
  })
  const agyLevel: ConfigOption = {
    id: 'thought_level',
    name: 'Thinking Level',
    category: 'thought_level',
    type: 'select',
    value: 'high',
    choices: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
    ],
  }

  it('在模型切到不返回 thought_level 的目标时记录 noLevels，并在重新出现时自动清除', async () => {
    const { options, saved } = store()
    options.started('antigravity', [agyModel('gemini-4-neon'), agyLevel], '/repo')
    expect(options.get('antigravity')?.levels['gemini-4-neon']).toEqual(agyLevel)
    expect(options.get('antigravity')?.noLevels).toBeUndefined()

    // 切到 Orchestrator (Neon) 后上游不再返回 thought_level，应记录到 noLevels 并触发保存。
    const beforeWrites = saved.length
    const orchestrator = agyModel('gemini-pro-orchestrator-neon')
    options.chose('antigravity', orchestrator, 'gemini-pro-orchestrator-neon', [orchestrator])
    expect(options.get('antigravity')?.noLevels).toEqual(['gemini-pro-orchestrator-neon'])
    expect(saved.length).toBeGreaterThan(beforeWrites)

    // 经文件持久化与重新解析后仍保留 noLevels，且剔除与 levels 冲突的项。
    const parsed = parseAgentOptionsFile(
      structuredClone(saved.at(-1)) as unknown as Record<string, unknown>,
    )
    expect(typeof parsed).not.toBe('string')
    if (typeof parsed !== 'string') {
      expect(parsed.agents.antigravity?.noLevels).toEqual(['gemini-pro-orchestrator-neon'])
    }

    // 若上游后续为该模型恢复了 thought_level，应自动迁入 levels 并从 noLevels 移除。
    options.seen('antigravity', [orchestrator, agyLevel])
    expect(options.get('antigravity')?.levels['gemini-pro-orchestrator-neon']).toEqual(agyLevel)
    expect(options.get('antigravity')?.noLevels).toBeUndefined()
  })
})
