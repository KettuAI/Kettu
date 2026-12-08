import { describe, expect, it } from 'vitest'
import {
  checkHarnessProviderCompatibility,
  classifyProviderSwitch,
  decodeProviderModelChoice,
  encodeProviderModelChoice,
  formatContextTokens,
  formatProviderBalance,
  isProviderUnreachable,
  supportedProtocolsForHarness,
  supportsModelProviders,
} from './agent-providers'

describe('agent-providers 共享规则', () => {
  it('正确声明各内置智能体支持的直连协议', () => {
    expect(supportedProtocolsForHarness('claude-code')).toEqual(['anthropic'])
    expect(supportedProtocolsForHarness('codex')).toEqual(['responses'])
    expect(supportedProtocolsForHarness('opencode')).toEqual(['anthropic', 'chat', 'responses'])
    expect(supportedProtocolsForHarness('pi')).toEqual(['anthropic', 'chat', 'responses'])
    expect(supportsModelProviders('claude-code')).toBe(true)
    expect(supportsModelProviders('antigravity')).toBe(false)
  })

  it('按优先级校验智能体与服务商协议兼容性', () => {
    expect(
      checkHarnessProviderCompatibility('claude-code', {
        anthropic: 'https://api.deepseek.com/anthropic',
        chat: 'https://api.deepseek.com/v1',
      }),
    ).toEqual({ compatible: true, protocol: 'anthropic' })

    expect(
      checkHarnessProviderCompatibility('codex', {
        anthropic: 'https://api.deepseek.com/anthropic',
        chat: 'https://api.deepseek.com/v1',
      }),
    ).toEqual({
      compatible: false,
      availableProtocols: ['anthropic', 'chat'],
      supportedProtocols: ['responses'],
    })

    expect(
      checkHarnessProviderCompatibility('opencode', {
        chat: 'http://127.0.0.1:11434/v1',
      }),
    ).toEqual({ compatible: true, protocol: 'chat' })
  })

  it('准确判定会话中切换服务商的模式（原地 / 同协议下一轮 / 跨边界交接）', () => {
    expect(
      classifyProviderSwitch({
        harnessId: 'claude-code',
        hasTurns: false,
        current: { kind: 'official' },
        next: {
          kind: 'provider',
          providerId: 'deepseek',
          protocol: 'anthropic',
          model: 'deepseek-chat',
        },
      }),
    ).toEqual({ kind: 'in-place' })

    expect(
      classifyProviderSwitch({
        harnessId: 'claude-code',
        hasTurns: true,
        current: { kind: 'official' },
        next: {
          kind: 'provider',
          providerId: 'deepseek',
          protocol: 'anthropic',
          model: 'deepseek-chat',
        },
      }),
    ).toEqual({ kind: 'handoff', reason: 'official-boundary' })

    expect(
      classifyProviderSwitch({
        harnessId: 'claude-code',
        hasTurns: true,
        current: {
          kind: 'provider',
          providerId: 'deepseek',
          protocol: 'anthropic',
          model: 'deepseek-chat',
        },
        next: { kind: 'provider', providerId: 'glm', protocol: 'anthropic', model: 'glm-4.7' },
      }),
    ).toEqual({ kind: 'same-protocol' })

    expect(
      classifyProviderSwitch({
        harnessId: 'claude-code',
        hasTurns: true,
        current: {
          kind: 'provider',
          providerId: 'deepseek',
          protocol: 'anthropic',
          model: 'deepseek-reasoner',
        },
        next: { kind: 'provider', providerId: 'glm', protocol: 'anthropic', model: 'glm-4.7' },
        currentHasReasoning: true,
      }),
    ).toEqual({ kind: 'handoff', reason: 'thinking-format' })

    expect(
      classifyProviderSwitch({
        harnessId: 'opencode',
        hasTurns: true,
        current: { kind: 'provider', providerId: 'a', protocol: 'anthropic', model: 'm1' },
        next: { kind: 'provider', providerId: 'b', protocol: 'chat', model: 'm2' },
      }),
    ).toEqual({ kind: 'handoff', reason: 'protocol' })
  })

  it('正确编解码模型菜单中的服务商模型标识', () => {
    const encoded = encodeProviderModelChoice('my_proxy-1', 'anthropic/claude-sonnet-4-5')
    expect(decodeProviderModelChoice(encoded)).toEqual({
      providerId: 'my_proxy-1',
      modelId: 'anthropic/claude-sonnet-4-5',
    })
    expect(decodeProviderModelChoice('claude-sonnet-4-5')).toBeNull()
    expect(decodeProviderModelChoice('kettu-provider:/model')).toBeNull()
  })

  it('格式化上下文窗口、余额与不可达状态', () => {
    expect(formatContextTokens(128_000)).toBe('128K')
    expect(formatContextTokens(1_000_000)).toBe('1M')
    expect(formatContextTokens(0)).toBe('')
    expect(
      formatProviderBalance({
        total: 82.4,
        currency: 'CNY',
        fetchedAt: Date.now(),
        error: null,
      }),
    ).toBe('¥82.40')
    expect(
      formatProviderBalance({
        total: 12.5,
        currency: 'USD',
        fetchedAt: Date.now(),
        error: null,
      }),
    ).toBe('$12.50')
    expect(
      isProviderUnreachable({
        status: { state: 'unreachable', checkedAt: 1, latencyMs: null, error: 'refused' },
      }),
    ).toBe(true)
    expect(
      isProviderUnreachable({
        status: { state: 'connected', checkedAt: 1, latencyMs: 12, error: null },
      }),
    ).toBe(false)
  })
})
