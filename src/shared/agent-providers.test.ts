import { describe, expect, it } from 'vitest'
import {
  buildProviderEffortOption,
  classifyProviderSwitch,
  hasUsableBoundProvider,
  isProviderConversionEnabled,
  isProviderKeyQuota,
  providerModelEffortLevels,
  resolveConvertedProtocolProbe,
  resolveProviderRoute,
  routeUpstreamProtocol,
} from './agent-providers'

describe('isProviderConversionEnabled', () => {
  it('defaults to true when binding or convert flag is absent', () => {
    expect(isProviderConversionEnabled(undefined)).toBe(true)
    expect(isProviderConversionEnabled(null)).toBe(true)
    expect(isProviderConversionEnabled({})).toBe(true)
    expect(isProviderConversionEnabled({ convert: true })).toBe(true)
    expect(isProviderConversionEnabled({ convert: false })).toBe(false)
  })
})

describe('resolveProviderRoute', () => {
  it('uses direct connection whenever agent and provider share a native protocol', () => {
    expect(
      resolveProviderRoute(
        'claude-code',
        {
          endpoints: {
            anthropic: 'https://api.example.com/anthropic',
            chat: 'https://api.example.com/v1',
          },
        },
        { convert: false },
      ),
    ).toEqual({ kind: 'direct', protocol: 'anthropic' })

    expect(
      resolveProviderRoute(
        'codex',
        {
          endpoints: {
            responses: 'https://api.example.com/v1',
            chat: 'https://api.example.com/v1',
          },
        },
        { convert: false },
      ),
    ).toEqual({ kind: 'direct', protocol: 'responses' })
  })

  it('always routes OpenCode and Pi directly across all three protocols', () => {
    for (const agent of ['opencode', 'pi'] as const) {
      expect(
        resolveProviderRoute(agent, { endpoints: { chat: 'https://api.example.com/v1' } }),
      ).toEqual({ kind: 'direct', protocol: 'chat' })
      expect(
        resolveProviderRoute(agent, { endpoints: { responses: 'https://api.example.com/v1' } }),
      ).toEqual({ kind: 'direct', protocol: 'responses' })
      expect(
        resolveProviderRoute(agent, {
          endpoints: { anthropic: 'https://api.example.com/anthropic' },
        }),
      ).toEqual({ kind: 'direct', protocol: 'anthropic' })
    }
  })

  it('prefers OpenAI Chat then Responses when converting for Claude Code', () => {
    expect(
      resolveProviderRoute('claude-code', {
        endpoints: {
          chat: 'https://api.example.com/v1',
          responses: 'https://api.example.com/v1',
        },
      }),
    ).toEqual({
      kind: 'convert',
      agentProtocol: 'anthropic',
      upstreamProtocol: 'chat',
    })

    expect(
      resolveProviderRoute('claude-code~work', {
        endpoints: { responses: 'https://api.example.com/v1' },
      }),
    ).toEqual({
      kind: 'convert',
      agentProtocol: 'anthropic',
      upstreamProtocol: 'responses',
    })
  })

  it('prefers OpenAI Chat then Anthropic when converting for Codex', () => {
    expect(
      resolveProviderRoute('codex', {
        endpoints: {
          anthropic: 'https://api.example.com/anthropic',
          chat: 'https://api.example.com/v1',
        },
      }),
    ).toEqual({
      kind: 'convert',
      agentProtocol: 'responses',
      upstreamProtocol: 'chat',
    })

    expect(
      resolveProviderRoute('codex~team', {
        endpoints: { anthropic: 'https://api.example.com/anthropic' },
      }),
    ).toEqual({
      kind: 'convert',
      agentProtocol: 'responses',
      upstreamProtocol: 'anthropic',
    })
  })

  it('marks route unavailable when conversion is disabled on the binding', () => {
    const route = resolveProviderRoute(
      'codex',
      { endpoints: { chat: 'https://api.deepseek.com/v1' } },
      { convert: false },
    )
    expect(route).toEqual({
      kind: 'unavailable',
      reason: 'conversion-disabled',
      agentProtocol: 'responses',
      upstreamProtocol: 'chat',
      availableProtocols: ['chat'],
      supportedProtocols: ['responses'],
    })
    expect(routeUpstreamProtocol(route)).toBeNull()
  })

  it('respects model-level protocol restrictions and reports missing endpoints or unsupported agents', () => {
    const restricted = resolveProviderRoute(
      'claude-code',
      {
        endpoints: {
          anthropic: 'https://api.example.com/anthropic',
          chat: 'https://api.example.com/v1',
        },
      },
      null,
      { protocols: ['chat'] },
    )
    expect(restricted).toEqual({
      kind: 'convert',
      agentProtocol: 'anthropic',
      upstreamProtocol: 'chat',
    })
    expect(routeUpstreamProtocol(restricted)).toBe('chat')

    expect(resolveProviderRoute('codex', { endpoints: {} })).toMatchObject({
      kind: 'unavailable',
      reason: 'no-endpoints',
    })

    expect(
      resolveProviderRoute('qwen', { endpoints: { chat: 'https://api.example.com/v1' } }),
    ).toMatchObject({
      kind: 'unavailable',
      reason: 'unsupported-agent',
    })
  })

  it('prefers the Gemini endpoint when converting for Claude Code and Codex', () => {
    const google = {
      endpoints: {
        chat: 'https://generativelanguage.googleapis.com/v1beta/openai',
        gemini: 'https://generativelanguage.googleapis.com/v1beta',
      },
    }
    expect(resolveProviderRoute('claude-code', google)).toEqual({
      kind: 'convert',
      agentProtocol: 'anthropic',
      upstreamProtocol: 'gemini',
    })
    expect(resolveProviderRoute('codex~team', google)).toEqual({
      kind: 'convert',
      agentProtocol: 'responses',
      upstreamProtocol: 'gemini',
    })
    // A native endpoint still wins over conversion.
    expect(
      resolveProviderRoute('claude-code', {
        endpoints: { ...google.endpoints, anthropic: 'https://api.example.com/anthropic' },
      }),
    ).toEqual({ kind: 'direct', protocol: 'anthropic' })
    // A model limited to Chat skips the Gemini endpoint.
    expect(resolveProviderRoute('codex', google, null, { protocols: ['chat'] })).toEqual({
      kind: 'convert',
      agentProtocol: 'responses',
      upstreamProtocol: 'chat',
    })
  })

  it('routes Gemini CLI to Gemini directly, else converts through Chat, Anthropic, then Responses', () => {
    expect(
      resolveProviderRoute('gemini', {
        endpoints: {
          chat: 'https://generativelanguage.googleapis.com/v1beta/openai',
          gemini: 'https://generativelanguage.googleapis.com/v1beta',
        },
      }),
    ).toEqual({ kind: 'direct', protocol: 'gemini' })

    const all = {
      anthropic: 'https://api.example.com/anthropic',
      chat: 'https://api.example.com/v1',
      responses: 'https://api.example.com/v1',
    }
    expect(resolveProviderRoute('gemini', { endpoints: all })).toEqual({
      kind: 'convert',
      agentProtocol: 'gemini',
      upstreamProtocol: 'chat',
    })
    expect(
      resolveProviderRoute('gemini', {
        endpoints: { anthropic: all.anthropic, responses: all.responses },
      }),
    ).toEqual({ kind: 'convert', agentProtocol: 'gemini', upstreamProtocol: 'anthropic' })
    expect(resolveProviderRoute('gemini', { endpoints: { responses: all.responses } })).toEqual({
      kind: 'convert',
      agentProtocol: 'gemini',
      upstreamProtocol: 'responses',
    })
    expect(
      resolveProviderRoute('gemini', { endpoints: { chat: all.chat } }, { convert: false }),
    ).toMatchObject({
      kind: 'unavailable',
      reason: 'conversion-disabled',
      agentProtocol: 'gemini',
      upstreamProtocol: 'chat',
    })
  })

  it('leaves a Gemini-only provider unavailable to agents that do not convert', () => {
    expect(
      resolveProviderRoute('opencode', {
        endpoints: { gemini: 'https://generativelanguage.googleapis.com/v1beta' },
      }),
    ).toMatchObject({ kind: 'unavailable', reason: 'no-compatible-protocol' })
  })

  it('skips configured protocols whose latest probe failed when another protocol probed ok', () => {
    const provider = {
      endpoints: {
        anthropic: 'https://api.example.com',
        chat: 'https://api.example.com/v1',
        responses: 'https://api.example.com/v1',
        gemini: 'https://api.example.com/v1beta',
      },
      status: {
        protocols: {
          anthropic: {
            protocol: 'anthropic' as const,
            status: 'ok' as const,
            url: 'https://api.example.com',
            latencyMs: 185,
          },
          chat: {
            protocol: 'chat' as const,
            status: 'error' as const,
            url: 'https://api.example.com/v1',
            latencyMs: 90,
            httpStatus: 403,
          },
          responses: {
            protocol: 'responses' as const,
            status: 'unsupported' as const,
            url: 'https://api.example.com/v1',
            latencyMs: 95,
            httpStatus: 404,
          },
          gemini: {
            protocol: 'gemini' as const,
            status: 'error' as const,
            url: 'https://api.example.com/v1beta',
            latencyMs: 100,
            httpStatus: 403,
          },
        },
      },
    }

    // Claude Code still uses direct Anthropic; Codex and Gemini CLI convert through Anthropic
    // instead of routing directly to the failed/unsupported preset endpoints.
    expect(resolveProviderRoute('claude-code', provider)).toEqual({
      kind: 'direct',
      protocol: 'anthropic',
    })
    expect(resolveProviderRoute('codex', provider)).toEqual({
      kind: 'convert',
      agentProtocol: 'responses',
      upstreamProtocol: 'anthropic',
    })
    expect(resolveProviderRoute('gemini', provider)).toEqual({
      kind: 'convert',
      agentProtocol: 'gemini',
      upstreamProtocol: 'anthropic',
    })

    // When zero protocols probed ok, fall back to configured endpoints as before.
    expect(
      resolveProviderRoute('codex', {
        endpoints: provider.endpoints,
        status: {
          protocols: {
            anthropic: {
              protocol: 'anthropic',
              status: 'error',
              url: provider.endpoints.anthropic,
              latencyMs: 120,
              httpStatus: 401,
            },
            responses: {
              protocol: 'responses',
              status: 'skipped',
              url: provider.endpoints.responses,
              latencyMs: null,
            },
          },
        },
      }),
    ).toEqual({ kind: 'direct', protocol: 'responses' })
  })
})

describe('resolveConvertedProtocolProbe', () => {
  it('picks the preferred working upstream and carries its latency for unreached protocols', () => {
    const results = {
      anthropic: {
        protocol: 'anthropic' as const,
        status: 'ok' as const,
        url: 'https://claude.example.com',
        latencyMs: 198,
      },
      chat: {
        protocol: 'chat' as const,
        status: 'error' as const,
        url: 'https://claude.example.com/v1',
        latencyMs: 120,
        httpStatus: 403,
      },
      responses: {
        protocol: 'responses' as const,
        status: 'unsupported' as const,
        url: 'https://claude.example.com/v1',
        latencyMs: 110,
        httpStatus: 404,
      },
    }

    expect(resolveConvertedProtocolProbe('anthropic', results)).toBeNull()
    expect(resolveConvertedProtocolProbe('chat', results)).toEqual({
      upstream: 'anthropic',
      latencyMs: 198,
    })
    expect(resolveConvertedProtocolProbe('responses', results)).toEqual({
      upstream: 'anthropic',
      latencyMs: 198,
    })
    expect(resolveConvertedProtocolProbe('gemini', results)).toEqual({
      upstream: 'anthropic',
      latencyMs: 198,
    })

    // Prefers Chat over Anthropic for Responses and Gemini when both are ok.
    const dual = {
      ...results,
      chat: {
        protocol: 'chat' as const,
        status: 'ok' as const,
        url: 'https://claude.example.com/v1',
        latencyMs: 142,
      },
    }
    expect(resolveConvertedProtocolProbe('responses', dual)).toEqual({
      upstream: 'chat',
      latencyMs: 142,
    })
    expect(resolveConvertedProtocolProbe('gemini', dual)).toEqual({
      upstream: 'chat',
      latencyMs: 142,
    })

    // Returns null when no protocol probed ok (total failure).
    expect(
      resolveConvertedProtocolProbe('chat', {
        anthropic: {
          protocol: 'anthropic',
          status: 'error',
          url: 'https://claude.example.com',
          latencyMs: 80,
          httpStatus: 401,
        },
        chat: {
          protocol: 'chat',
          status: 'skipped',
          url: 'https://claude.example.com/v1',
          latencyMs: null,
        },
      }),
    ).toBeNull()
  })
})

describe('classifyProviderSwitch (D7 next-turn cross-protocol policy)', () => {
  it('switches mid-session across protocols on the next turn', () => {
    expect(
      classifyProviderSwitch({
        harnessId: 'codex',
        hasTurns: true,
        current: {
          kind: 'provider',
          providerId: 'openai-p',
          protocol: 'responses',
          model: 'gpt-5',
        },
        next: {
          kind: 'provider',
          providerId: 'deepseek',
          protocol: 'chat',
          model: 'deepseek-chat',
        },
      }),
    ).toEqual({ kind: 'same-protocol' })

    expect(
      classifyProviderSwitch({
        harnessId: 'claude-code',
        hasTurns: true,
        current: { kind: 'official' },
        next: {
          kind: 'provider',
          providerId: 'deepseek',
          protocol: 'chat',
          model: 'deepseek-chat',
        },
      }),
    ).toEqual({ kind: 'same-protocol' })
  })

  it('only requires an agent handoff when switching back to the official subscription', () => {
    expect(
      classifyProviderSwitch({
        harnessId: 'claude-code',
        hasTurns: true,
        current: {
          kind: 'provider',
          providerId: 'deepseek',
          protocol: 'chat',
          model: 'deepseek-chat',
        },
        next: { kind: 'official' },
      }),
    ).toEqual({ kind: 'handoff', reason: 'official-boundary' })

    expect(
      classifyProviderSwitch({
        harnessId: 'codex',
        hasTurns: true,
        current: {
          kind: 'provider',
          providerId: 'deepseek',
          protocol: 'chat',
          model: 'deepseek-chat',
        },
        next: { kind: 'official' },
      }),
    ).toEqual({ kind: 'handoff', reason: 'official-boundary' })

    expect(
      classifyProviderSwitch({
        harnessId: 'opencode',
        hasTurns: true,
        current: {
          kind: 'provider',
          providerId: 'deepseek',
          protocol: 'chat',
          model: 'deepseek-chat',
        },
        next: { kind: 'official' },
      }),
    ).toEqual({ kind: 'same-protocol' })
  })
})

describe('providerModelEffortLevels and buildProviderEffortOption', () => {
  it('resolves configured and default reasoning levels for OpenCode custom provider models', () => {
    expect(
      providerModelEffortLevels('opencode', {
        id: 'deepseek-v4.1-flash:1017',
        reasoning: true,
        reasoningLevels: ['low', 'high', 'max'],
      }),
    ).toEqual(['low', 'high', 'max'])

    expect(
      providerModelEffortLevels('opencode', {
        id: 'deepseek-reasoner',
        reasoning: true,
      }),
    ).toEqual(['low', 'medium', 'high', 'max'])

    expect(
      providerModelEffortLevels('opencode', {
        id: 'deepseek-chat',
        reasoning: false,
        reasoningLevels: ['low', 'high'],
      }),
    ).toEqual([])

    expect(
      providerModelEffortLevels('opencode', {
        id: 'deepseek-chat',
      }),
    ).toEqual([])

    const option = buildProviderEffortOption(
      'opencode',
      {
        id: 'deepseek-v4.1-flash:1017',
        reasoning: true,
        reasoningLevels: ['low', 'high', 'max'],
      },
      'max',
    )
    expect(option).toEqual({
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: 'max',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
        { value: 'max', name: 'Max' },
      ],
    })
  })

  it('preserves configured max and xhigh levels for Pi without remapping max to xhigh', () => {
    expect(
      providerModelEffortLevels('pi', {
        id: 'DeepSeek-V4-Pro',
        reasoning: true,
        reasoningLevels: ['low', 'high', 'max'],
      }),
    ).toEqual(['low', 'high', 'max'])

    expect(
      providerModelEffortLevels('pi', {
        id: 'DeepSeek-V4-Pro',
        reasoning: true,
        reasoningLevels: ['none', 'low', 'xhigh', 'max'],
      }),
    ).toEqual(['off', 'low', 'xhigh', 'max'])

    expect(
      providerModelEffortLevels('pi', {
        id: 'deepseek-reasoner',
        reasoning: true,
      }),
    ).toEqual(['off', 'minimal', 'low', 'medium', 'high'])

    expect(
      providerModelEffortLevels('pi', {
        id: 'deepseek-chat',
        reasoning: false,
        reasoningLevels: ['low', 'high', 'max'],
      }),
    ).toEqual([])

    const option = buildProviderEffortOption(
      'pi',
      {
        id: 'DeepSeek-V4-Pro',
        reasoning: true,
        reasoningLevels: ['low', 'high', 'max'],
      },
      'max',
    )
    expect(option).toEqual({
      id: 'thought_level',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select',
      value: 'max',
      choices: [
        { value: 'low', name: 'Thinking: low' },
        { value: 'high', name: 'Thinking: high' },
        { value: 'max', name: 'Thinking: max' },
      ],
    })
  })
})

describe('hasUsableBoundProvider', () => {
  it('returns true only when at least one bound provider resolves a direct or converted route', () => {
    const anthropicProvider = {
      id: 'p-anth',
      endpoints: { anthropic: 'https://anth.example/v1' },
      status: { protocols: {} },
    }
    const chatOnlyProvider = {
      id: 'p-chat',
      endpoints: { chat: 'https://chat.example/v1' },
      status: { protocols: {} },
    }

    expect(
      hasUsableBoundProvider('claude-code', { bindings: [{ providerId: 'p-anth' }] }, [
        anthropicProvider,
      ]),
    ).toBe(true)

    // Conversion enabled by default makes chat-only provider usable on Claude Code.
    expect(
      hasUsableBoundProvider('claude-code', { bindings: [{ providerId: 'p-chat' }] }, [
        chatOnlyProvider,
      ]),
    ).toBe(true)

    // Disabling conversion on an incompatible protocol makes the binding unusable.
    expect(
      hasUsableBoundProvider(
        'claude-code',
        { bindings: [{ providerId: 'p-chat', convert: false }] },
        [chatOnlyProvider],
      ),
    ).toBe(false)

    // Missing provider or unsupported harness returns false.
    expect(
      hasUsableBoundProvider('claude-code', { bindings: [{ providerId: 'missing' }] }, []),
    ).toBe(false)
    expect(
      hasUsableBoundProvider('antigravity', { bindings: [{ providerId: 'p-anth' }] }, [
        anthropicProvider,
      ]),
    ).toBe(false)
  })
})

describe('isProviderKeyQuota', () => {
  it('distinguishes account balances from API key quotas across new and legacy entries', () => {
    expect(
      isProviderKeyQuota(
        { total: 25, currency: 'CNY', scope: 'account', fetchedAt: 1, error: null },
        { reader: 'deepseek' },
      ),
    ).toBe(false)
    expect(
      isProviderKeyQuota(
        { total: 50, currency: 'USD', scope: 'key', fetchedAt: 1, error: null },
        { reader: 'new-api' },
      ),
    ).toBe(true)
    // Legacy cached entries without `scope` fall back to `unlimited` or gateway readers.
    expect(
      isProviderKeyQuota(
        { total: null, currency: 'USD', unlimited: true, fetchedAt: 1, error: null },
        null,
      ),
    ).toBe(true)
    expect(
      isProviderKeyQuota(
        { total: 10, currency: 'USD', fetchedAt: 1, error: null },
        { reader: 'new-api' },
      ),
    ).toBe(true)
    expect(
      isProviderKeyQuota(
        { total: 10, currency: 'USD', fetchedAt: 1, error: null },
        { reader: 'sub2api' },
      ),
    ).toBe(true)
    expect(
      isProviderKeyQuota(
        { total: 10, currency: 'USD', fetchedAt: 1, error: null },
        { reader: 'custom' },
      ),
    ).toBe(false)
  })
})
