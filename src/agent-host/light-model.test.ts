import { describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption } from '@shared/thread'
import { currentLocale, setLocale } from './i18n'
import {
  COMMIT_MESSAGE_ERROR_KEYS,
  formatHiddenLightTargetError,
  HiddenLightExecutionError,
  HiddenLightTargetError,
  lightTarget,
  resolveHiddenLightTargets,
  runHiddenLightTask,
  type LightAgentCandidateInfo,
} from './light-model'
import { LocalizedError } from './localized-error'
import { pickModel } from './outline-titles'
import type { HiddenRuntime } from './reports'

const config: ConfigOption[] = [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value: 'gpt-5.5',
    choices: [
      { value: 'gpt-5.5', name: 'GPT-5.5' },
      { value: 'gpt-5.5-mini', name: 'GPT-5.5 mini' },
    ],
  },
]

describe('which model a lightweight task asks', () => {
  it('takes the task agent’s small model, else the session’s', () => {
    const target = lightTarget({ mode: 'small' }, 'codex', 'gpt-5.5')
    expect(target.agentId).toBe('codex')
    expect(pickModel(config, target.model)).toBe('gpt-5.5-mini')
    expect(pickModel([], target.model)).toBe('gpt-5.5')
  })

  it('keeps the session’s agent and model when it follows the session', () => {
    const target = lightTarget({ mode: 'session' }, 'codex', 'gpt-5.5')
    expect(target.agentId).toBe('codex')
    expect(pickModel(config, target.model)).toBe('gpt-5.5')
    // No session: the hidden session keeps the agent's own model.
    expect(pickModel(config, lightTarget({ mode: 'session' }, 'codex', null).model)).toBeNull()
  })

  it('goes to the pinned agent and model whatever the task’s agent', () => {
    const setting = { mode: 'pinned', agentId: 'codex', model: 'gpt-5.5' } as const
    for (const agentId of ['claude-code', null] as const) {
      const target = lightTarget(setting, agentId, 'claude-opus-5-5')
      expect(target?.agentId).toBe('codex')
      expect(pickModel(config, target!.model)).toBe('gpt-5.5')
    }
  })

  it('fails rather than ask another model when the pinned one is gone', () => {
    const setting = { mode: 'pinned', agentId: 'codex', model: 'gpt-4' } as const
    const target = lightTarget(setting, 'codex', null)
    expect(() => pickModel(config, target.model)).toThrow(/no longer offers the model gpt-4/)
    expect(() => pickModel([], target.model)).toThrow()
  })

  it('has nowhere to go without an agent unless one is pinned', () => {
    expect(lightTarget({ mode: 'small' }, null, null)).toBeNull()
    expect(lightTarget({ mode: 'session' }, null, null)).toBeNull()
  })

  it('picks custom gateway models across small, follow, and pinned modes', () => {
    const gatewayConfig: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'auto/claude-sonnet-4-6',
        choices: [
          { value: 'auto/claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
          { value: 'auto/deepseek-v4.1-flash[1m]', name: 'DeepSeek V4.1 Flash' },
        ],
      },
    ]

    expect(
      pickModel(
        gatewayConfig,
        lightTarget({ mode: 'small' }, 'claude-code', 'auto/claude-sonnet-4-6').model,
      ),
    ).toBe('auto/deepseek-v4.1-flash[1m]')
    expect(
      pickModel(
        gatewayConfig,
        lightTarget({ mode: 'session' }, 'claude-code', 'auto/claude-sonnet-4-6').model,
      ),
    ).toBe('auto/claude-sonnet-4-6')
    expect(
      pickModel(
        gatewayConfig,
        lightTarget(
          { mode: 'pinned', agentId: 'claude-code', model: 'auto/deepseek-v4.1-flash[1m]' },
          'claude-code',
          'auto/claude-sonnet-4-6',
        ).model,
      ),
    ).toBe('auto/deepseek-v4.1-flash[1m]')
  })
})

const AGENT_NAMES: Record<string, string> = {
  antigravity: 'Google Antigravity',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini CLI',
  cline: 'Cline',
  pi: 'Pi',
}

function agentName(agentId: AgentId): string {
  return AGENT_NAMES[agentId] ?? agentId
}

function fakeRuntime(hiddenSessions: boolean): HiddenRuntime {
  return {
    connection: { hiddenSessions } as HiddenRuntime['connection'],
  }
}

describe('后台轻量任务的隐藏会话无痕清理筛选与回退', () => {
  it('自动选择时跳过静态已知不支持无痕清理的智能体并回退到可用智能体', () => {
    const infos: Record<string, LightAgentCandidateInfo> = {
      antigravity: {
        agentId: 'antigravity',
        usable: true,
        version: '1.5.18',
        runtimeHiddenSessions: null,
      },
      gemini: {
        agentId: 'gemini',
        usable: true,
        version: '0.40.0',
        runtimeHiddenSessions: null,
      },
      codex: {
        agentId: 'codex',
        usable: true,
        version: '0.1.0',
        runtimeHiddenSessions: null,
      },
    }

    const resolved = resolveHiddenLightTargets({
      setting: { mode: 'small' },
      preferredAgentId: 'antigravity',
      candidates: ['gemini', 'codex'],
      inspect: (id) => infos[id] ?? null,
    })

    expect(resolved).toEqual({
      kind: 'targets',
      targets: [{ agentId: 'codex', model: { small: true, model: null } }],
      skippedUnsupported: ['antigravity', 'gemini'],
    })
  })

  it('启动前版本未知但运行时确认 Antigravity 不支持无痕清理时，自动回退到下一个支持智能体', async () => {
    const infos: Record<string, LightAgentCandidateInfo> = {
      antigravity: {
        agentId: 'antigravity',
        usable: true,
        version: null,
        runtimeHiddenSessions: null,
      },
      'claude-code': {
        agentId: 'claude-code',
        usable: true,
        version: null,
        runtimeHiddenSessions: null,
      },
    }
    const ensureReady = vi.fn(async (id: AgentId) =>
      fakeRuntime(id === 'antigravity' ? false : true),
    )
    const run = vi.fn(async (_runtime: HiddenRuntime, target: { agentId: AgentId }) => {
      return `feat: drafted by ${target.agentId}`
    })
    const logs: string[] = []

    const result = await runHiddenLightTask({
      setting: { mode: 'small' },
      preferredAgentId: 'antigravity',
      candidates: ['claude-code'],
      inspect: (id) => infos[id] ?? null,
      ensureReady,
      agentName,
      log: (line) => logs.push(line),
      run,
    })

    expect(result.target.agentId).toBe('claude-code')
    expect(result.value).toBe('feat: drafted by claude-code')
    expect(ensureReady).toHaveBeenCalledTimes(2)
    expect(ensureReady).toHaveBeenNthCalledWith(1, 'antigravity')
    expect(ensureReady).toHaveBeenNthCalledWith(2, 'claude-code')
    expect(run).toHaveBeenCalledTimes(1)
    expect(logs[0]).toContain('Google Antigravity')
  })

  it('执行阶段遇到 light.noRemoval 错误时同样自动回退到下一个支持智能体', async () => {
    const infos: Record<string, LightAgentCandidateInfo> = {
      antigravity: {
        agentId: 'antigravity',
        usable: true,
        version: '1.5.19',
        runtimeHiddenSessions: true,
      },
      pi: {
        agentId: 'pi',
        usable: true,
        version: '1.0.0',
        runtimeHiddenSessions: true,
      },
    }
    const run = vi.fn(async (_runtime: HiddenRuntime, target: { agentId: AgentId }) => {
      if (target.agentId === 'antigravity') {
        throw new LocalizedError({ key: 'light.noRemoval' })
      }
      return 'fix: fallback message'
    })

    const result = await runHiddenLightTask({
      setting: { mode: 'small' },
      preferredAgentId: 'antigravity',
      candidates: ['pi'],
      inspect: (id) => infos[id] ?? null,
      ensureReady: async () => fakeRuntime(true),
      agentName,
      log: () => {},
      run,
    })

    expect(result.target.agentId).toBe('pi')
    expect(result.value).toBe('fix: fallback message')
  })

  it('新版 Antigravity 支持无痕清理时直接使用，无需回退', async () => {
    const infos: Record<string, LightAgentCandidateInfo> = {
      antigravity: {
        agentId: 'antigravity',
        usable: true,
        version: '1.5.19',
        runtimeHiddenSessions: true,
      },
      codex: {
        agentId: 'codex',
        usable: true,
        version: '1.0.0',
        runtimeHiddenSessions: true,
      },
    }
    const ensureReady = vi.fn(async () => fakeRuntime(true))

    const result = await runHiddenLightTask({
      setting: { mode: 'small' },
      preferredAgentId: 'antigravity',
      candidates: ['codex'],
      inspect: (id) => infos[id] ?? null,
      ensureReady,
      agentName,
      log: () => {},
      run: async (_runtime, target) => `chore: from ${target.agentId}`,
    })

    expect(result.target.agentId).toBe('antigravity')
    expect(ensureReady).toHaveBeenCalledTimes(1)
  })

  it('所有可用候选均不支持无痕清理时抛出明确的 no-hidden-agent，而非上游接口失败', async () => {
    const singleInfo: Record<string, LightAgentCandidateInfo> = {
      antigravity: {
        agentId: 'antigravity',
        usable: true,
        version: null,
        runtimeHiddenSessions: null,
      },
    }

    await expect(
      runHiddenLightTask({
        setting: { mode: 'small' },
        preferredAgentId: 'antigravity',
        candidates: [],
        inspect: (id) => singleInfo[id] ?? null,
        ensureReady: async () => fakeRuntime(false),
        agentName,
        log: () => {},
        run: async () => 'never',
      }),
    ).rejects.toMatchObject({
      name: 'HiddenLightTargetError',
      kind: 'no-hidden-agent',
      skippedAgents: ['antigravity'],
    })

    const multiInfo: Record<string, LightAgentCandidateInfo> = {
      gemini: { agentId: 'gemini', usable: true, version: '0.40.0', runtimeHiddenSessions: null },
      antigravity: {
        agentId: 'antigravity',
        usable: true,
        version: null,
        runtimeHiddenSessions: null,
      },
    }

    await expect(
      runHiddenLightTask({
        setting: { mode: 'small' },
        preferredAgentId: 'gemini',
        candidates: ['antigravity'],
        inspect: (id) => multiInfo[id] ?? null,
        ensureReady: async () => fakeRuntime(false),
        agentName,
        log: () => {},
        run: async () => 'never',
      }),
    ).rejects.toMatchObject({
      name: 'HiddenLightTargetError',
      kind: 'no-hidden-agent',
      skippedAgents: ['gemini', 'antigravity'],
    })
  })

  it('pinned 模式严格遵循用户指定的智能体：不支持或不可用时明确报错且不静默切换', async () => {
    const infos: Record<string, LightAgentCandidateInfo> = {
      antigravity: {
        agentId: 'antigravity',
        usable: true,
        version: '1.5.18',
        runtimeHiddenSessions: false,
      },
      codex: { agentId: 'codex', usable: true, version: '1.0.0', runtimeHiddenSessions: true },
    }
    const ensureReady = vi.fn(async () => fakeRuntime(true))

    await expect(
      runHiddenLightTask({
        setting: { mode: 'pinned', agentId: 'antigravity', model: 'gemini-2.5-flash' },
        preferredAgentId: 'codex',
        candidates: ['codex'],
        inspect: (id) => infos[id] ?? null,
        ensureReady,
        agentName,
        log: () => {},
        run: async () => 'never',
      }),
    ).rejects.toMatchObject({
      name: 'HiddenLightTargetError',
      kind: 'pinned-unsupported',
      agentId: 'antigravity',
    })
    expect(ensureReady).not.toHaveBeenCalled()

    await expect(
      runHiddenLightTask({
        setting: { mode: 'pinned', agentId: 'cline', model: 'default' },
        preferredAgentId: 'codex',
        candidates: ['codex'],
        inspect: (id) => infos[id] ?? null,
        ensureReady,
        agentName,
        log: () => {},
        run: async () => 'never',
      }),
    ).rejects.toMatchObject({
      name: 'HiddenLightTargetError',
      kind: 'pinned-unavailable',
      agentId: 'cline',
    })
  })

  it('有效智能体执行时遇到真实故障，包装为 HiddenLightExecutionError 并保留实际执行的智能体', async () => {
    const infos: Record<string, LightAgentCandidateInfo> = {
      gemini: { agentId: 'gemini', usable: true, version: '0.40.0', runtimeHiddenSessions: null },
      codex: { agentId: 'codex', usable: true, version: '1.0.0', runtimeHiddenSessions: true },
    }
    const cause = new Error('network timeout')

    let caught: unknown
    try {
      await runHiddenLightTask({
        setting: { mode: 'small' },
        preferredAgentId: 'gemini',
        candidates: ['codex'],
        inspect: (id) => infos[id] ?? null,
        ensureReady: async () => fakeRuntime(true),
        agentName,
        log: () => {},
        run: async () => {
          throw cause
        },
      })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(HiddenLightExecutionError)
    expect((caught as HiddenLightExecutionError).agentId).toBe('codex')
    expect((caught as HiddenLightExecutionError).cause).toBe(cause)
  })

  it('各类缺少支持智能体的错误文案清晰准确且不误导为上游接口失败', () => {
    const prev = currentLocale()
    try {
      setLocale('zh-CN')
      const singleZh = formatHiddenLightTargetError(
        new HiddenLightTargetError('no-hidden-agent', { skippedAgents: ['antigravity'] }),
        COMMIT_MESSAGE_ERROR_KEYS,
        agentName,
      )
      expect(singleZh).toContain('Google Antigravity')
      expect(singleZh).toContain('临时会话无痕清理')
      expect(singleZh).toContain('设置')
      expect(singleZh).not.toContain('没能写出提交信息')

      const multiZh = formatHiddenLightTargetError(
        new HiddenLightTargetError('no-hidden-agent', {
          skippedAgents: ['antigravity', 'gemini'],
        }),
        COMMIT_MESSAGE_ERROR_KEYS,
        agentName,
      )
      expect(multiZh).toContain('临时会话无痕清理')
      expect(multiZh).toContain('设置')

      const pinnedZh = formatHiddenLightTargetError(
        new HiddenLightTargetError('pinned-unsupported', { agentId: 'antigravity' }),
        COMMIT_MESSAGE_ERROR_KEYS,
        agentName,
      )
      expect(pinnedZh).toContain('Google Antigravity')
      expect(pinnedZh).toContain('轻量任务模型')

      const noAgentZh = formatHiddenLightTargetError(
        new HiddenLightTargetError('no-agent'),
        COMMIT_MESSAGE_ERROR_KEYS,
        agentName,
      )
      expect(noAgentZh).toContain('设置')

      setLocale('en')
      const singleEn = formatHiddenLightTargetError(
        new HiddenLightTargetError('no-hidden-agent', { skippedAgents: ['antigravity'] }),
        COMMIT_MESSAGE_ERROR_KEYS,
        agentName,
      )
      expect(singleEn).toContain('Google Antigravity')
      expect(singleEn).toContain('temporary sessions')
      expect(singleEn).toContain('Settings')
      expect(singleEn).not.toContain('could not write the message')
    } finally {
      setLocale(prev === 'zh-CN' ? 'zh-CN' : 'en')
    }
  })
})
