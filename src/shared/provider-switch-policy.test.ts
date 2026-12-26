// 单元测试：验证运行中模型/服务商切换策略、跨协议/跨官方拦截及四层权威展示优先级。

import { describe, expect, it } from 'vitest'
import { classifyProviderSwitch, sameSessionProvider } from './agent-providers'
import type { AgentId } from './thread'
import {
  buildRunningPendingProviderNotice,
  decideProviderSelection,
  providerHandoffTarget,
  resolveEffectiveProvider,
  runningHandoffToastKeys,
} from './provider-switch-policy'

describe('sameSessionProvider', () => {
  it('正确比较空值、同服务商同模型及不同模型', () => {
    expect(sameSessionProvider(null, undefined)).toBe(true)
    expect(
      sameSessionProvider(
        { providerId: 'deepseek', model: 'deepseek-v4.1-flash-1017', protocol: 'anthropic' },
        { providerId: 'deepseek', model: 'deepseek-v4.1-flash-1017' },
      ),
    ).toBe(true)
    expect(
      sameSessionProvider(
        { providerId: 'deepseek', model: 'deepseek-v4.1-flash-1017' },
        { providerId: 'deepseek', model: 'claude-opus-5-5' },
      ),
    ).toBe(false)
    expect(
      sameSessionProvider(null, { providerId: 'deepseek', model: 'deepseek-v4.1-flash-1017' }),
    ).toBe(false)
  })
})

describe('decideProviderSelection', () => {
  it('blocks switching back to the official subscription while running', () => {
    const mode = classifyProviderSwitch({
      harnessId: 'claude-code',
      hasTurns: true,
      current: {
        kind: 'provider',
        providerId: 'deepseek',
        protocol: 'anthropic',
        model: 'deepseek-v4.1-flash-1017',
      },
      next: { kind: 'official' },
    })
    expect(mode).toEqual({ kind: 'handoff', reason: 'official-boundary' })
    expect(
      decideProviderSelection({
        turnBusy: true,
        sessionProvider: {
          providerId: 'deepseek',
          protocol: 'anthropic',
          model: 'deepseek-v4.1-flash-1017',
        },
        nextProvider: null,
        mode,
      }),
    ).toEqual({ action: 'block-handoff', reason: 'official-boundary' })
  })

  it('queues cross-protocol provider switches while running for the next turn', () => {
    const mode = classifyProviderSwitch({
      harnessId: 'opencode',
      hasTurns: true,
      current: {
        kind: 'provider',
        providerId: 'anthropic-proxy',
        protocol: 'anthropic',
        model: 'claude-opus-5-5',
      },
      next: {
        kind: 'provider',
        providerId: 'openai-proxy',
        protocol: 'responses',
        model: 'gpt-5',
      },
    })
    expect(mode).toEqual({ kind: 'same-protocol' })
    expect(
      decideProviderSelection({
        turnBusy: true,
        sessionProvider: {
          providerId: 'anthropic-proxy',
          protocol: 'anthropic',
          model: 'claude-opus-5-5',
        },
        nextProvider: {
          providerId: 'openai-proxy',
          protocol: 'responses',
          model: 'gpt-5',
        },
        mode,
      }),
    ).toEqual({ action: 'queue-provider', sameProtocol: true })
  })

  it('运行中同服务商换模型与同协议跨服务商允许预约切换', () => {
    expect(
      decideProviderSelection({
        turnBusy: true,
        sessionProvider: {
          providerId: 'relay-gateway',
          protocol: 'anthropic',
          model: 'claude-opus-5-5',
        },
        nextProvider: {
          providerId: 'relay-gateway',
          protocol: 'anthropic',
          model: 'deepseek-v4.1-flash-1017',
        },
        mode: { kind: 'in-place' },
      }),
    ).toEqual({ action: 'queue-provider', sameProtocol: false })

    expect(
      decideProviderSelection({
        turnBusy: true,
        sessionProvider: {
          providerId: 'provider-a',
          protocol: 'anthropic',
          model: 'claude-opus-5-5',
        },
        nextProvider: {
          providerId: 'deepseek',
          protocol: 'anthropic',
          model: 'deepseek-v4.1-flash-1017',
        },
        mode: { kind: 'same-protocol' },
      }),
    ).toEqual({ action: 'queue-provider', sameProtocol: true })
  })

  it('运行中切回与会话真实底座一致的服务商与模型时取消预约', () => {
    expect(
      decideProviderSelection({
        turnBusy: true,
        sessionProvider: {
          providerId: 'provider-a',
          protocol: 'anthropic',
          model: 'claude-opus-5-5',
        },
        nextProvider: {
          providerId: 'provider-a',
          protocol: 'anthropic',
          model: 'claude-opus-5-5',
        },
        mode: { kind: 'in-place' },
      }),
    ).toEqual({ action: 'cancel-pending' })
  })

  it('空闲态保持原地、同协议与交接新建会话三分流', () => {
    expect(
      decideProviderSelection({
        turnBusy: false,
        sessionProvider: null,
        nextProvider: {
          providerId: 'deepseek',
          protocol: 'anthropic',
          model: 'deepseek-v4.1-flash-1017',
        },
        mode: { kind: 'handoff', reason: 'official-boundary' },
      }),
    ).toEqual({ action: 'stage-handoff', reason: 'official-boundary' })
  })
})

describe('resolveEffectiveProvider', () => {
  const base = {
    providerId: 'provider-a',
    protocol: 'anthropic' as const,
    model: 'claude-opus-5-5',
  }
  const queued = {
    providerId: 'deepseek',
    protocol: 'anthropic' as const,
    model: 'deepseek-v4.1-flash-1017',
  }

  it('按 optimistic > pendingProvider > localSwitch > sessionProvider 优先级展示，且支持预约切回官方（null）不穿透', () => {
    // 预约切换至第三方服务商
    expect(
      resolveEffectiveProvider({
        optimistic: undefined,
        pendingProvider: { provider: queued, sameProtocol: true },
        localSwitch: null,
        sessionProvider: base,
      }),
    ).toEqual(queued)

    // 预约切回官方登录（provider: null）绝不能回落到旧 sessionProvider
    expect(
      resolveEffectiveProvider({
        optimistic: undefined,
        pendingProvider: { provider: null, sameProtocol: true },
        localSwitch: null,
        sessionProvider: base,
      }),
    ).toBeNull()

    // 飞行中的乐观切换优先于旧 pendingProvider
    expect(
      resolveEffectiveProvider({
        optimistic: null,
        pendingProvider: { provider: queued, sameProtocol: true },
        localSwitch: null,
        sessionProvider: base,
      }),
    ).toBeNull()
  })
})

describe('runningHandoffToastKeys 与 buildRunningPendingProviderNotice', () => {
  it('针对三种跨边界原因返回对应双语 key', () => {
    expect(runningHandoffToastKeys('official-boundary')).toEqual({
      titleKey: 'providers.runningHandoffBlocked.officialBoundaryTitle',
      bodyKey: 'providers.runningHandoffBlocked.officialBoundaryBody',
    })
    expect(runningHandoffToastKeys('protocol')).toEqual({
      titleKey: 'providers.runningHandoffBlocked.protocolTitle',
      bodyKey: 'providers.runningHandoffBlocked.protocolBody',
    })
    expect(runningHandoffToastKeys('thinking-format')).toEqual({
      titleKey: 'providers.runningHandoffBlocked.thinkingFormatTitle',
      bodyKey: 'providers.runningHandoffBlocked.thinkingFormatBody',
    })
  })

  it('仅为同协议跨服务商预约构建提示条数据，同服务商换模型返回 null', () => {
    expect(
      buildRunningPendingProviderNotice({
        pendingProvider: {
          provider: {
            providerId: 'relay',
            protocol: 'anthropic',
            model: 'deepseek-v4.1-flash-1017',
          },
          sameProtocol: false,
        },
        sessionProvider: { providerId: 'relay', protocol: 'anthropic', model: 'claude-opus-5-5' },
        officialLabel: '官方登录',
        providerNameOf: (id) => id,
        modelNameOf: (_id, m) => m,
        officialModelLabel: 'Opus',
        previousModelValue: 'claude-opus-5-5',
      }),
    ).toBeNull()

    const notice = buildRunningPendingProviderNotice({
      pendingProvider: {
        provider: {
          providerId: 'deepseek',
          protocol: 'anthropic',
          model: 'deepseek-v4.1-flash-1017',
        },
        sameProtocol: true,
      },
      sessionProvider: {
        providerId: 'provider-a',
        protocol: 'anthropic',
        model: 'claude-opus-5-5',
      },
      officialLabel: '官方登录',
      providerNameOf: (id) => (id === 'deepseek' ? 'DeepSeek' : id),
      modelNameOf: (_id, m) => (m === 'deepseek-v4.1-flash-1017' ? 'DeepSeek V4.1 Flash 1017' : m),
      officialModelLabel: 'Opus',
      previousModelValue: 'claude-opus-5-5',
    })
    expect(notice).toMatchObject({
      mode: 'same-protocol',
      targetProviderName: 'DeepSeek',
      targetModel: 'DeepSeek V4.1 Flash 1017',
    })
  })
})

describe('providerHandoffTarget', () => {
  it('uses targetModelOptionId and staged targetOptions when handing off to the own account', () => {
    const target = providerHandoffTarget({
      agentId: 'codex' as AgentId,
      modelOptionId: undefined,
      providerSwitch: {
        target: { kind: 'official' },
        targetProviderName: 'ChatGPT',
        targetModel: 'GPT-5.9 Codex',
        targetModelValue: 'gpt-5.9-codex',
        targetModelOptionId: 'model',
        targetOptions: { reasoning_effort: 'xhigh', 'service-tier': 'fast' },
        mode: 'handoff',
        reason: 'official-boundary',
        previousTarget: {
          kind: 'provider',
          providerId: 'deepseek',
          protocol: 'responses',
          model: 'v4',
        },
        previousModelValue: 'v4',
      },
    })
    expect(target).toEqual({
      agentId: 'codex',
      provider: null,
      options: {
        reasoning_effort: 'xhigh',
        'service-tier': 'fast',
        model: 'gpt-5.9-codex',
      },
    })
  })

  it('falls back to modelOptionId when targetModelOptionId is absent', () => {
    const target = providerHandoffTarget({
      agentId: 'codex' as AgentId,
      modelOptionId: 'model',
      providerSwitch: {
        target: { kind: 'official' },
        targetProviderName: 'ChatGPT',
        targetModel: 'GPT-5.9 Codex',
        targetModelValue: 'gpt-5.9-codex',
        mode: 'handoff',
        reason: 'official-boundary',
        previousTarget: {
          kind: 'provider',
          providerId: 'deepseek',
          protocol: 'responses',
          model: 'v4',
        },
        previousModelValue: 'v4',
      },
    })
    expect(target).toEqual({
      agentId: 'codex',
      provider: null,
      options: { model: 'gpt-5.9-codex' },
    })
  })

  it('preserves displayed permission mode on handoff back to official and to custom provider (#11563)', () => {
    const claudePlanConfig = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode' as const,
        type: 'select' as const,
        value: 'plan',
        choices: [
          { value: 'default', name: 'Ask' },
          { value: 'plan', name: 'Plan' },
          { value: 'acceptEdits', name: 'Accept edits' },
          { value: 'bypassPermissions', name: 'Full access' },
        ],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        type: 'select' as const,
        value: 'claude-sonnet-4-6',
        choices: [{ value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
      },
    ]

    const toOfficial = providerHandoffTarget({
      agentId: 'claude-code' as AgentId,
      modelOptionId: 'model',
      sessionConfig: claudePlanConfig,
      providerSwitch: {
        target: { kind: 'official' },
        targetProviderName: 'Claude',
        targetModel: 'Claude Sonnet 4.6',
        targetModelValue: 'claude-sonnet-4-6',
        targetModelOptionId: 'model',
        mode: 'handoff',
        reason: 'official-boundary',
        previousTarget: {
          kind: 'provider',
          providerId: 'deepseek',
          protocol: 'anthropic',
          model: 'deepseek-v4',
        },
        previousModelValue: 'deepseek-v4',
      },
    })
    expect(toOfficial).toEqual({
      agentId: 'claude-code',
      provider: null,
      options: {
        mode: 'plan',
        model: 'claude-sonnet-4-6',
      },
    })

    const toProvider = providerHandoffTarget({
      agentId: 'claude-code' as AgentId,
      modelOptionId: 'model',
      sessionConfig: claudePlanConfig,
      providerSwitch: {
        target: {
          kind: 'provider',
          providerId: 'deepseek',
          protocol: 'anthropic',
          model: 'deepseek-v4',
        },
        targetProviderName: 'DeepSeek',
        targetModel: 'DeepSeek V4',
        targetModelValue: 'deepseek-v4',
        mode: 'handoff',
        reason: 'official-boundary',
        previousTarget: { kind: 'official' },
        previousModelValue: 'claude-sonnet-4-6',
      },
    })
    expect(toProvider).toEqual({
      agentId: 'claude-code',
      provider: {
        providerId: 'deepseek',
        protocol: 'anthropic',
        model: 'deepseek-v4',
      },
      options: {
        mode: 'plan',
      },
    })

    const codexPlanConfig = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode' as const,
        type: 'select' as const,
        value: 'agent',
        choices: [
          { value: 'read-only', name: 'Read only' },
          { value: 'agent', name: 'Auto' },
        ],
      },
      {
        id: 'collaboration_mode',
        name: 'Collaboration',
        category: 'other' as const,
        type: 'select' as const,
        value: 'plan',
        choices: [
          { value: 'default', name: 'Default' },
          { value: 'plan', name: 'Plan' },
        ],
      },
    ]

    const codexToOfficial = providerHandoffTarget({
      agentId: 'codex' as AgentId,
      modelOptionId: 'model',
      sessionConfig: codexPlanConfig,
      providerSwitch: {
        target: { kind: 'official' },
        targetProviderName: 'ChatGPT',
        targetModel: 'GPT-5.9 Codex',
        targetModelValue: 'gpt-5.9-codex',
        targetModelOptionId: 'model',
        mode: 'handoff',
        reason: 'official-boundary',
        previousTarget: {
          kind: 'provider',
          providerId: 'deepseek',
          protocol: 'responses',
          model: 'v4',
        },
        previousModelValue: 'v4',
      },
    })
    expect(codexToOfficial).toEqual({
      agentId: 'codex',
      provider: null,
      options: {
        mode: 'agent',
        collaboration_mode: 'plan',
        model: 'gpt-5.9-codex',
      },
    })
  })
})
