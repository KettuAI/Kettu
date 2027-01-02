import { describe, expect, it } from 'vitest'
import {
  antigravityCatalogEffortLevels,
  antigravityListedEffortGroup,
  buildProviderEffortOption,
  groupAntigravityProviderModels,
  offeredProviderModelsForHarness,
  classifyProviderSwitch,
  encodeProviderModelChoice,
  hasUsableBoundProvider,
  hasUsableEffortChoices,
  hasUsableEffortLevels,
  isKettuManagedModelChoice,
  isKettuManagedModelValue,
  isProviderConversionEnabled,
  isProviderKeyQuota,
  providerEffortOptionId,
  protocolsForModel,
  providerModelEffortLevels,
  resolveAgentDefaultProviderView,
  resolveBotActiveProvider,
  resolveBotPickedProviderEffort,
  resolveConvertedProtocolProbe,
  resolvePickerEffortOption,
  resolveProviderEffortOption,
  resolveProviderRoute,
  routeUpstreamProtocol,
  type SelectConfigOption,
} from './agent-providers'
import type { ModelEdits, ModelReasoningLevel } from './providers'
import type { ConfigOption } from './thread'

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
      resolveProviderRoute('kiro', { endpoints: { chat: 'https://api.example.com/v1' } }),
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
        { value: 'default', name: 'Default' },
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
        id: 'relay-unspecified',
      }),
    ).toEqual(['off', 'minimal', 'low', 'medium', 'high'])

    expect(providerModelEffortLevels('pi', null)).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
    ])

    expect(providerModelEffortLevels('pi', undefined)).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
    ])

    expect(
      providerModelEffortLevels('pi', {
        id: 'relay-explicit-without-flag',
        reasoningLevels: ['low', 'xhigh', 'max'],
      }),
    ).toEqual(['low', 'xhigh', 'max'])

    expect(
      providerModelEffortLevels('pi', {
        id: 'deepseek-chat',
        reasoning: false,
        reasoningLevels: ['low', 'high', 'max'],
      }),
    ).toEqual([])

    expect(
      providerModelEffortLevels('pi', {
        id: 'plain-non-reasoning',
        reasoning: false,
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
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
        { value: 'max', name: 'Max' },
      ],
    })
  })

  it('resolves configured and default reasoning levels for DeepSeek Harness custom provider models', () => {
    expect(providerEffortOptionId('deepseek')).toBe('effort')

    expect(
      providerModelEffortLevels('deepseek', {
        id: 'deepseek-v4.1-flash',
        reasoning: true,
        reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      }),
    ).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])

    expect(
      providerModelEffortLevels('deepseek', {
        id: 'deepseek-v4.1-flash',
        reasoning: true,
        reasoningLevels: ['none', 'low', 'high', 'max'],
      }),
    ).toEqual(['off', 'low', 'high', 'max'])

    expect(
      providerModelEffortLevels('deepseek', {
        id: 'deepseek-reasoner',
        reasoning: true,
      }),
    ).toEqual(['off', 'low', 'high', 'max'])

    expect(
      providerModelEffortLevels('deepseek', {
        id: 'off-only-model',
        reasoning: true,
        reasoningLevels: ['none'],
      }),
    ).toEqual([])

    expect(
      providerModelEffortLevels('deepseek', {
        id: 'deepseek-chat',
        reasoning: false,
        reasoningLevels: ['low', 'high'],
      }),
    ).toEqual([])

    expect(
      providerModelEffortLevels('deepseek', {
        id: 'deepseek-chat',
      }),
    ).toEqual(['off', 'low', 'high', 'max'])

    expect(providerModelEffortLevels('deepseek', null)).toEqual(['off', 'low', 'high', 'max'])
    expect(providerModelEffortLevels('deepseek', undefined)).toEqual(['off', 'low', 'high', 'max'])

    expect(
      providerModelEffortLevels('deepseek', {
        id: 'plain-non-reasoning',
        reasoning: false,
      }),
    ).toEqual([])

    const optionWithOff = buildProviderEffortOption('deepseek', {
      id: 'deepseek-v4.1-flash',
      reasoning: true,
      reasoningLevels: ['none', 'low', 'high', 'max'],
    })
    expect(optionWithOff).toEqual({
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: 'low',
      choices: [
        { value: 'off', name: 'Off' },
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
        { value: 'max', name: 'Max' },
      ],
    })

    const optionWithPicked = buildProviderEffortOption(
      'deepseek',
      {
        id: 'deepseek-v4.1-flash',
        reasoning: true,
        reasoningLevels: ['none', 'low', 'high', 'max'],
      },
      'off',
    )
    expect(optionWithPicked?.value).toBe('off')

    // DeepSeek custom provider resolution must not inherit colliding official cached levels:
    // reasoning: false offers none, while unknown reasoning uses DSH defaults rather than cached choices.
    const collidingProvider = {
      models: [
        {
          id: 'deepseek-flash',
          name: 'Custom Flash Plain',
          contextWindow: null,
          price: null,
          enabled: true,
          source: 'custom' as const,
          reasoning: false,
        },
        {
          id: 'deepseek-v4-unknown',
          name: 'Custom Unknown Reasoning',
          contextWindow: null,
          price: null,
          enabled: true,
          source: 'custom' as const,
        },
        {
          id: 'deepseek-v4-pro',
          name: 'Custom Pro Reasoning',
          contextWindow: null,
          price: null,
          enabled: true,
          source: 'custom' as const,
          reasoning: true,
        },
      ],
    }
    const officialCached: Record<string, ConfigOption> = {
      'deepseek-flash': {
        id: 'effort',
        name: 'Reasoning',
        category: 'thought_level',
        type: 'select',
        value: 'high',
        choices: [
          { value: 'off', name: 'Off' },
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
          { value: 'max', name: 'Max' },
        ],
      },
      'deepseek-v4-unknown': {
        id: 'effort',
        name: 'Reasoning',
        category: 'thought_level',
        type: 'select',
        value: 'medium',
        choices: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
        ],
      },
      'deepseek-v4-pro': {
        id: 'effort',
        name: 'Reasoning',
        category: 'thought_level',
        type: 'select',
        value: 'high',
        choices: [
          { value: 'off', name: 'Off' },
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
          { value: 'max', name: 'Max' },
        ],
      },
    }
    expect(
      resolveProviderEffortOption({
        harnessId: 'deepseek',
        providerView: { providerId: 'p-custom', protocol: 'chat', model: 'deepseek-flash' },
        providerRecord: collidingProvider,
        knownLevels: officialCached,
        fallbackOption: undefined,
        pickedValue: 'high',
      }),
    ).toBeUndefined()
    expect(
      resolvePickerEffortOption({
        isBotMode: false,
        harnessId: 'deepseek',
        providerView: { providerId: 'p-custom', protocol: 'chat', model: 'deepseek-flash' },
        providerRecord: collidingProvider,
        knownLevels: officialCached,
        fallbackOption: undefined,
        pickedValue: 'high',
      }),
    ).toBeUndefined()

    const customUnknown = resolveProviderEffortOption({
      harnessId: 'deepseek',
      providerView: { providerId: 'p-custom', protocol: 'chat', model: 'deepseek-v4-unknown' },
      providerRecord: collidingProvider,
      knownLevels: officialCached,
      fallbackOption: undefined,
      pickedValue: 'high',
    })
    expect(customUnknown?.id).toBe('effort')
    expect(customUnknown?.value).toBe('high')
    expect(customUnknown?.choices.map((c) => c.value)).toEqual(['off', 'low', 'high', 'max'])

    const pickerUnknown = resolvePickerEffortOption({
      isBotMode: false,
      harnessId: 'deepseek',
      providerView: { providerId: 'p-custom', protocol: 'chat', model: 'deepseek-v4-unknown' },
      providerRecord: collidingProvider,
      knownLevels: officialCached,
      fallbackOption: undefined,
      pickedValue: 'high',
    })
    expect(pickerUnknown).toEqual(customUnknown)
    const optionWithMedium = buildProviderEffortOption(
      'deepseek',
      {
        id: 'deepseek-reasoner',
        reasoning: true,
      },
      'medium',
    )
    expect(optionWithMedium?.value).toBe('low')
    expect(optionWithMedium?.choices?.map((c) => c.value)).toEqual(['off', 'low', 'high', 'max'])

    const optionWithXhigh = buildProviderEffortOption(
      'deepseek',
      {
        id: 'deepseek-reasoner',
        reasoning: true,
      },
      'xhigh',
    )
    expect(optionWithXhigh?.value).toBe('high')

    const optionWithNone = buildProviderEffortOption(
      'deepseek',
      {
        id: 'deepseek-reasoner',
        reasoning: true,
      },
      'none',
    )
    expect(optionWithNone?.value).toBe('off')

    const customReasoning = resolveProviderEffortOption({
      harnessId: 'deepseek',
      providerView: { providerId: 'p-custom', protocol: 'chat', model: 'deepseek-v4-pro' },
      providerRecord: collidingProvider,
      knownLevels: officialCached,
      fallbackOption: undefined,
      pickedValue: 'high',
    })
    expect(customReasoning?.id).toBe('effort')
    expect(customReasoning?.value).toBe('high')
    expect(customReasoning?.choices.map((c) => c.value)).toEqual(['off', 'low', 'high', 'max'])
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
      hasUsableBoundProvider('cursor', { bindings: [{ providerId: 'p-anth' }] }, [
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

function makeEffortOption(
  id: string,
  value: string,
  choices: readonly string[],
): SelectConfigOption {
  return {
    id,
    name: 'Reasoning effort',
    category: 'thought_level',
    type: 'select',
    value,
    choices: choices.map((c) => ({ value: c, name: c.charAt(0).toUpperCase() + c.slice(1) })),
  }
}

describe('hasUsableEffortLevels and hasUsableEffortChoices', () => {
  it('rejects empty and non-tunable placeholder options while keeping multi-level options', () => {
    expect(hasUsableEffortLevels(undefined)).toBe(false)
    expect(hasUsableEffortLevels([])).toBe(false)
    expect(hasUsableEffortLevels(['none'])).toBe(false)
    expect(hasUsableEffortLevels(['None'])).toBe(false)
    expect(hasUsableEffortLevels(['off'])).toBe(false)
    expect(hasUsableEffortLevels(['default'])).toBe(false)
    expect(hasUsableEffortLevels(['none', 'default'])).toBe(false)
    expect(hasUsableEffortLevels(['none', 'low', 'high'])).toBe(true)
    expect(hasUsableEffortLevels(['medium'])).toBe(true)

    expect(hasUsableEffortChoices(undefined)).toBe(false)
    expect(hasUsableEffortChoices(makeEffortOption('reasoning_effort', 'none', []))).toBe(false)
    expect(hasUsableEffortChoices(makeEffortOption('reasoning_effort', 'none', ['none']))).toBe(
      false,
    )
    expect(hasUsableEffortChoices(makeEffortOption('thought_level', 'off', ['off']))).toBe(false)
    expect(
      hasUsableEffortChoices(makeEffortOption('reasoning_effort', 'none', ['none', 'default'])),
    ).toBe(false)
    expect(
      hasUsableEffortChoices({
        id: 'thinking',
        name: 'Thinking',
        category: 'thought_level',
        type: 'boolean',
        value: true,
      }),
    ).toBe(false)
    expect(
      hasUsableEffortChoices(
        makeEffortOption('reasoning_effort', 'medium', ['none', 'low', 'medium', 'high']),
      ),
    ).toBe(true)
  })
})

describe('resolveProviderEffortOption and resolvePickerEffortOption', () => {
  const customProvider = {
    id: 'p-custom',
    endpoints: { responses: 'https://proxy.example/v1' },
    models: [
      {
        id: 'gpt-6.3-astra',
        name: '6.3 Astra',
        contextWindow: null,
        price: null,
        enabled: true,
        source: 'custom' as const,
      },
      {
        id: 'gpt-6.3-explicit',
        name: '6.3 Explicit',
        contextWindow: null,
        price: null,
        enabled: true,
        source: 'custom' as const,
        reasoning: true,
        reasoningLevels: ['low', 'high', 'max'] as const,
      },
      {
        id: 'gpt-non-reasoning',
        name: 'Plain Chat',
        contextWindow: null,
        price: null,
        enabled: true,
        source: 'custom' as const,
        reasoning: false,
      },
      {
        id: 'reasoner-opencode',
        name: 'Reasoner',
        contextWindow: null,
        price: null,
        enabled: true,
        source: 'custom' as const,
        reasoning: true,
      },
    ],
  }

  it('falls back to synthesized provider levels when cached levels only contain none or are empty', () => {
    const noneOnly = makeEffortOption('reasoning_effort', 'none', ['none'])
    const emptyCached = makeEffortOption('reasoning_effort', 'none', [])

    for (const cached of [noneOnly, emptyCached]) {
      const resolved = resolveProviderEffortOption({
        harnessId: 'codex',
        providerView: { providerId: 'p-custom', protocol: 'responses', model: 'gpt-6.3-astra' },
        providerRecord: customProvider,
        knownLevels: { 'gpt-6.3-astra': cached },
        fallbackOption: noneOnly,
        pickedValue: undefined,
      })
      expect(resolved?.id).toBe('reasoning_effort')
      expect(resolved?.value).toBe('medium')
      expect(resolved?.choices.map((c) => c.value)).toEqual(['low', 'medium', 'high', 'xhigh'])
    }

    // Codex's own modes join the levels the provider lists, never the ones the user set (#11973).
    const own = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
    const codexLevels = (reasoningLevels: ModelReasoningLevel[], edits?: ModelEdits) =>
      resolveProviderEffortOption({
        harnessId: 'codex',
        providerView: { providerId: 'p-custom', protocol: 'responses', model: 'gpt-6.3-astra' },
        providerRecord: {
          models: [{ ...customProvider.models[0]!, reasoning: true, reasoningLevels, edits }],
        },
        knownLevels: { 'gpt-6.3-astra': makeEffortOption('reasoning_effort', 'medium', own) },
        fallbackOption: undefined,
        pickedValue: undefined,
      })?.choices.map((c) => c.value)
    expect(codexLevels(['low', 'high', 'max'])).toEqual([
      'low',
      'high',
      'max',
      'ultra',
      'persistent',
    ])
    expect(codexLevels(['low', 'high'])).toEqual(['low', 'high'])
    expect(codexLevels(['low', 'high', 'max'], { reasoning: true })).toEqual(['low', 'high', 'max'])

    // Claude Code also falls back to its default levels when cached levels only contain none.
    const claudeResolved = resolveProviderEffortOption({
      harnessId: 'claude-code',
      providerView: { providerId: 'p-custom', protocol: 'anthropic', model: 'gpt-6.3-astra' },
      providerRecord: customProvider,
      knownLevels: { 'gpt-6.3-astra': makeEffortOption('effort', 'none', ['none']) },
      fallbackOption: undefined,
      pickedValue: 'high',
    })
    expect(claudeResolved?.value).toBe('high')
    expect(claudeResolved?.choices.map((c) => c.value)).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])

    // Pi reasoning model falls back without letting a degenerate off placeholder override default.
    const piResolved = resolveProviderEffortOption({
      harnessId: 'pi',
      providerView: { providerId: 'p-custom', protocol: 'responses', model: 'reasoner-opencode' },
      providerRecord: customProvider,
      knownLevels: { 'reasoner-opencode': makeEffortOption('thought_level', 'off', ['off']) },
      fallbackOption: makeEffortOption('thought_level', 'off', ['off']),
      pickedValue: undefined,
    })
    expect(piResolved?.value).toBe('medium')
    expect(piResolved?.choices.map((c) => c.value)).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
    ])

    // Pi custom model without an explicit reasoning flag defaults to standard Pi thinking levels.
    const piUnspecified = resolveProviderEffortOption({
      harnessId: 'pi',
      providerView: { providerId: 'p-custom', protocol: 'responses', model: 'gpt-6.3-astra' },
      providerRecord: customProvider,
      knownLevels: { 'gpt-6.3-astra': makeEffortOption('thought_level', 'off', ['off']) },
      fallbackOption: makeEffortOption('thought_level', 'off', ['off']),
      pickedValue: 'high',
    })
    expect(piUnspecified?.id).toBe('thought_level')
    expect(piUnspecified?.value).toBe('high')
    expect(piUnspecified?.choices.map((c) => c.value)).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
    ])

    // Pi custom model with explicit reasoning: false still disables thinking.
    const piDisabled = resolveProviderEffortOption({
      harnessId: 'pi',
      providerView: { providerId: 'p-custom', protocol: 'responses', model: 'gpt-non-reasoning' },
      providerRecord: customProvider,
      knownLevels: undefined,
      fallbackOption: makeEffortOption('thought_level', 'high', ['off', 'low', 'medium', 'high']),
      pickedValue: 'high',
    })
    expect(piDisabled).toBeUndefined()
  })

  it("shows an open session's own levels, whatever the provider or another session lists", () => {
    const own = makeEffortOption('thought_level', 'high', ['minimal', 'low', 'medium', 'high'])
    const params = {
      harnessId: 'pi' as const,
      providerView: { providerId: 'p-custom', model: 'reasoner-opencode' },
      providerRecord: {
        models: [
          { ...customProvider.models[0]!, reasoningLevels: ['low' as const, 'max' as const] },
        ],
      },
      knownLevels: { 'reasoner-opencode': makeEffortOption('thought_level', 'max', ['max']) },
      fallbackOption: own,
      pickedValue: undefined,
    }
    expect(resolveProviderEffortOption({ ...params, sessionConfig: [own] })).toBe(own)
    const model: ConfigOption = { ...own, id: 'model', category: 'model' }
    expect(resolveProviderEffortOption({ ...params, sessionConfig: [model] })).toBeUndefined()
    // Before the session reported any, the provider's stand in.
    expect(resolveProviderEffortOption({ ...params, sessionConfig: [] })).toBeDefined()
  })

  it("gives a provider's Claude models the levels their session starts with", () => {
    const levelsOf = (model: string) =>
      resolveProviderEffortOption({
        harnessId: 'claude-code',
        providerView: { providerId: 'p-custom', protocol: 'anthropic', model },
        providerRecord: customProvider,
        // What Claude Code listed for its own account never reaches a session on the provider.
        knownLevels: { [model]: makeEffortOption('effort', 'high', ['low', 'high']) },
        fallbackOption: undefined,
        pickedValue: undefined,
      })?.choices.map((c) => c.value)
    expect(levelsOf('claude-opus-5-6')).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(levelsOf('claude-sonnet-4-6')).toEqual(['low', 'medium', 'high', 'max'])
    expect(levelsOf('some-other-model')).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    for (const id of ['claude-opus-5-6', 'claude-sonnet-4-6', 'some-other-model']) {
      expect(providerModelEffortLevels('claude-code', { id })).toEqual(levelsOf(id))
    }
  })

  it('routes Bot mode (isBotMode: true) through resolveProviderEffortOption for custom provider models', () => {
    const noneOnly = makeEffortOption('reasoning_effort', 'none', ['none'])
    const officialFallback = makeEffortOption('reasoning_effort', 'high', [
      'low',
      'medium',
      'high',
      'xhigh',
    ])

    // Bot mode with unset effort does not leak an unrelated official default ('high') and ignores none-only cache.
    const botDefault = resolvePickerEffortOption({
      isBotMode: true,
      harnessId: 'codex',
      providerView: { providerId: 'p-custom', protocol: 'responses', model: 'gpt-6.3-astra' },
      providerRecord: customProvider,
      knownLevels: { 'gpt-6.3-astra': noneOnly },
      fallbackOption: officialFallback,
      pickedValue: undefined,
    })
    expect(botDefault?.value).toBe('medium')
    expect(botDefault?.choices.map((c) => c.value)).toEqual(['low', 'medium', 'high', 'xhigh'])

    // Bot mode carries an explicit saved effort value onto synthesized choices.
    const botExplicit = resolvePickerEffortOption({
      isBotMode: true,
      harnessId: 'codex',
      providerView: { providerId: 'p-custom', protocol: 'responses', model: 'gpt-6.3-astra' },
      providerRecord: customProvider,
      knownLevels: { 'gpt-6.3-astra': noneOnly },
      fallbackOption: officialFallback,
      pickedValue: 'xhigh',
    })
    expect(botExplicit?.value).toBe('xhigh')
    expect(botExplicit?.choices.map((c) => c.value)).toEqual(['low', 'medium', 'high', 'xhigh'])

    // Standard session mode preserves a live usable fallback value when pickedValue is undefined.
    const sessionResolved = resolvePickerEffortOption({
      isBotMode: false,
      harnessId: 'codex',
      providerView: { providerId: 'p-custom', protocol: 'responses', model: 'gpt-6.3-astra' },
      providerRecord: customProvider,
      knownLevels: { 'gpt-6.3-astra': noneOnly },
      fallbackOption: officialFallback,
      pickedValue: undefined,
    })
    expect(sessionResolved?.value).toBe('high')
    expect(sessionResolved?.choices.map((c) => c.value)).toEqual(['low', 'medium', 'high', 'xhigh'])
  })

  it('includes xhigh in default Claude Code levels for unversioned custom models', () => {
    expect(providerModelEffortLevels('claude-code', { id: 'custom-gateway/my-model' })).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
  })

  it('restores remembered per-model effort in resolvePickerEffortOption for custom models without affecting Bot mode', () => {
    const officialFallback = makeEffortOption('reasoning_effort', 'medium', [
      'low',
      'medium',
      'high',
    ])
    const rememberedEfforts = {
      [encodeProviderModelChoice('p-custom', 'gpt-6.3-astra')]: 'low',
    }

    const restored = resolvePickerEffortOption({
      isBotMode: false,
      harnessId: 'codex',
      providerView: { providerId: 'p-custom', protocol: 'responses', model: 'gpt-6.3-astra' },
      providerRecord: customProvider,
      knownLevels: undefined,
      fallbackOption: officialFallback,
      pickedValue: undefined,
      rememberedEfforts,
    })
    expect(restored?.value).toBe('low')

    // Unremembered custom provider model uses its own default instead of leaking official fallback.
    const unremembered = resolvePickerEffortOption({
      isBotMode: false,
      harnessId: 'codex',
      providerView: { providerId: 'p-custom', protocol: 'responses', model: 'reasoner-opencode' },
      providerRecord: customProvider,
      knownLevels: undefined,
      fallbackOption: makeEffortOption('reasoning_effort', 'high', [
        'low',
        'medium',
        'high',
        'xhigh',
      ]),
      pickedValue: undefined,
      rememberedEfforts,
    })
    expect(unremembered?.value).toBe('medium')

    // Explicit draft pick (e.g. after one Alt+E) takes precedence over remembered value.
    const picked = resolvePickerEffortOption({
      isBotMode: false,
      harnessId: 'codex',
      providerView: { providerId: 'p-custom', protocol: 'responses', model: 'gpt-6.3-astra' },
      providerRecord: customProvider,
      knownLevels: undefined,
      fallbackOption: officialFallback,
      pickedValue: 'medium',
      rememberedEfforts,
    })
    expect(picked?.value).toBe('medium')

    // Bot mode ignores user rememberedEfforts.
    const botMode = resolvePickerEffortOption({
      isBotMode: true,
      harnessId: 'codex',
      providerView: { providerId: 'p-custom', protocol: 'responses', model: 'gpt-6.3-astra' },
      providerRecord: customProvider,
      knownLevels: undefined,
      fallbackOption: officialFallback,
      pickedValue: undefined,
      rememberedEfforts,
    })
    expect(botMode?.value).toBe('medium')
  })

  it('reuses cached provider choices without their selected level in assignments', () => {
    const cached = makeEffortOption('reasoning_effort', 'high', ['low', 'medium', 'high'])
    const params = {
      isBotMode: true,
      harnessId: 'codex',
      providerView: { providerId: 'p-custom', model: 'shared' },
      providerRecord: undefined,
      knownLevels: { shared: cached },
      fallbackOption: undefined,
      pickedValue: undefined,
    } as const
    expect(resolvePickerEffortOption(params)?.value).toBe('high')
    const assignment = { ...params, ignoreCachedEffort: true }
    expect(resolvePickerEffortOption(assignment)?.value).toBe('medium')
    expect(resolvePickerEffortOption({ ...assignment, pickedValue: 'low' })?.value).toBe('low')
  })

  it('ignores cached, fallback and remembered OpenCode effort only for assignments', () => {
    const key = encodeProviderModelChoice('p-custom', 'shared')
    const cached = makeEffortOption('effort', 'high', ['default', 'low', 'high'])
    const params = {
      isBotMode: true,
      harnessId: 'opencode',
      providerView: { providerId: 'p-custom', model: 'shared' },
      providerRecord: undefined,
      knownLevels: { [key]: cached },
      fallbackOption: undefined,
      pickedValue: undefined,
    } as const
    expect(resolvePickerEffortOption(params)?.value).toBe('high')
    const assignment = { ...params, ignoreCachedEffort: true }
    expect(resolvePickerEffortOption(assignment)?.value).toBe('default')
    expect(resolveProviderEffortOption({ ...assignment, fallbackOption: cached })?.value).toBe(
      'default',
    )
    const remembered = { ...assignment, rememberedEfforts: { [key]: 'low' } }
    expect(resolveProviderEffortOption(remembered)?.value).toBe('default')
    expect(resolveProviderEffortOption({ ...remembered, pickedValue: 'high' })?.value).toBe('high')
  })

  it('preserves explicit reasoningLevels, usable cached levels, non-reasoning models, and built-in models', () => {
    const usableCached = makeEffortOption('reasoning_effort', 'medium', [
      'none',
      'low',
      'medium',
      'high',
      'max',
    ])

    // Explicit model reasoningLevels take precedence over cached levels.
    const explicit = resolvePickerEffortOption({
      isBotMode: true,
      harnessId: 'codex',
      providerView: { providerId: 'p-custom', protocol: 'responses', model: 'gpt-6.3-explicit' },
      providerRecord: customProvider,
      knownLevels: { 'gpt-6.3-explicit': makeEffortOption('reasoning_effort', 'none', ['none']) },
      fallbackOption: undefined,
      pickedValue: 'max',
    })
    expect(explicit?.value).toBe('max')
    expect(explicit?.choices.map((c) => c.value)).toEqual(['low', 'high', 'max'])

    // Usable cached levels (with real tiers alongside none) are preserved and carry picked values.
    const fromUsableCache = resolveProviderEffortOption({
      harnessId: 'codex',
      providerView: { providerId: 'p-custom', protocol: 'responses', model: 'gpt-6.3-astra' },
      providerRecord: customProvider,
      knownLevels: { 'gpt-6.3-astra': usableCached },
      fallbackOption: undefined,
      pickedValue: 'ultra',
    })
    expect(fromUsableCache?.value).toBe('max')
    expect(fromUsableCache?.choices.map((c) => c.value)).toEqual([
      'none',
      'low',
      'medium',
      'high',
      'max',
    ])

    // Non-reasoning custom provider model (reasoning: false) always returns undefined.
    const nonReasoning = resolvePickerEffortOption({
      isBotMode: true,
      harnessId: 'codex',
      providerView: { providerId: 'p-custom', protocol: 'responses', model: 'gpt-non-reasoning' },
      providerRecord: customProvider,
      knownLevels: { 'gpt-non-reasoning': usableCached },
      fallbackOption: usableCached,
      pickedValue: 'high',
    })
    expect(nonReasoning).toBeUndefined()

    // OpenCode custom model without reasoning: true or reasoningLevels stays non-reasoning.
    const opencodePlain = resolveProviderEffortOption({
      harnessId: 'opencode',
      providerView: { providerId: 'p-custom', protocol: 'responses', model: 'gpt-6.3-astra' },
      providerRecord: customProvider,
      knownLevels: { 'gpt-6.3-astra': makeEffortOption('effort', 'none', ['none']) },
      fallbackOption: undefined,
      pickedValue: 'high',
    })
    expect(opencodePlain).toBeUndefined()

    // Official built-in models (providerView: null) return fallbackOption untouched in both modes.
    const officialBuiltIn = makeEffortOption('reasoning_effort', 'medium', [
      'low',
      'medium',
      'high',
    ])
    expect(
      resolvePickerEffortOption({
        isBotMode: true,
        harnessId: 'codex',
        providerView: null,
        providerRecord: undefined,
        knownLevels: undefined,
        fallbackOption: officialBuiltIn,
        pickedValue: 'high',
      }),
    ).toBe(officialBuiltIn)
    expect(
      resolvePickerEffortOption({
        isBotMode: false,
        harnessId: 'codex',
        providerView: null,
        providerRecord: undefined,
        knownLevels: undefined,
        fallbackOption: undefined,
        pickedValue: undefined,
      }),
    ).toBeUndefined()

    // Official-disabled Bot without a provider never surfaces stale official levels.
    expect(
      resolvePickerEffortOption({
        isBotMode: true,
        harnessId: 'codex',
        providerView: null,
        providerRecord: undefined,
        knownLevels: undefined,
        fallbackOption: officialBuiltIn,
        pickedValue: undefined,
        officialDisabled: true,
      }),
    ).toBeUndefined()
  })

  it('carries or clears effort accurately when picking a provider model in Bot mode', () => {
    const noneOnly: Record<string, ConfigOption> = {
      'gpt-6.3-astra': makeEffortOption('reasoning_effort', 'none', ['none']),
    }
    const usableWithMax: Record<string, ConfigOption> = {
      'gpt-6.3-astra': makeEffortOption('reasoning_effort', 'medium', [
        'low',
        'medium',
        'high',
        'xhigh',
        'max',
      ]),
    }

    // Ignores none-only cache and keeps supported effort.
    expect(
      resolveBotPickedProviderEffort({
        harnessId: 'codex',
        providerView: { providerId: 'p-custom', protocol: 'responses', model: 'gpt-6.3-astra' },
        providerRecord: customProvider,
        knownLevels: noneOnly,
        wantedEffort: 'high',
      }),
    ).toBe('high')

    // Carries down 'max' to 'xhigh' on default Codex provider levels.
    expect(
      resolveBotPickedProviderEffort({
        harnessId: 'codex',
        providerView: { providerId: 'p-custom', protocol: 'responses', model: 'gpt-6.3-astra' },
        providerRecord: customProvider,
        knownLevels: noneOnly,
        wantedEffort: 'max',
      }),
    ).toBe('xhigh')

    // Preserves 'max' when explicit reasoningLevels or usable cached levels offer it.
    expect(
      resolveBotPickedProviderEffort({
        harnessId: 'codex',
        providerView: { providerId: 'p-custom', protocol: 'responses', model: 'gpt-6.3-explicit' },
        providerRecord: customProvider,
        knownLevels: noneOnly,
        wantedEffort: 'max',
      }),
    ).toBe('max')
    expect(
      resolveBotPickedProviderEffort({
        harnessId: 'codex',
        providerView: { providerId: 'p-custom', protocol: 'responses', model: 'gpt-6.3-astra' },
        providerRecord: customProvider,
        knownLevels: usableWithMax,
        wantedEffort: 'max',
      }),
    ).toBe('max')

    // Clears effort on non-reasoning models and keeps null when wantedEffort is null.
    expect(
      resolveBotPickedProviderEffort({
        harnessId: 'codex',
        providerView: { providerId: 'p-custom', protocol: 'responses', model: 'gpt-non-reasoning' },
        providerRecord: customProvider,
        knownLevels: usableWithMax,
        wantedEffort: 'high',
      }),
    ).toBeNull()
    expect(
      resolveBotPickedProviderEffort({
        harnessId: 'codex',
        providerView: { providerId: 'p-custom', protocol: 'responses', model: 'gpt-6.3-astra' },
        providerRecord: customProvider,
        knownLevels: noneOnly,
        wantedEffort: null,
      }),
    ).toBeNull()
  })

  it('resolves default and Bot active providers across encoded, default, unsigned-in, and bare models', () => {
    const providers = [customProvider]

    // Encoded provider model decodes directly with resolved protocol.
    expect(
      resolveBotActiveProvider({
        harnessId: 'codex',
        botModel: encodeProviderModelChoice('p-custom', 'gpt-6.3-astra'),
        providerConfig: { bindings: [{ providerId: 'p-custom' }] },
        providers,
      }),
    ).toEqual({
      providerId: 'p-custom',
      protocol: 'responses',
      model: 'gpt-6.3-astra',
    })

    // Unset botModel inherits default provider or unsigned-in bound provider.
    expect(
      resolveAgentDefaultProviderView({
        harnessId: 'codex',
        providerConfig: {
          bindings: [{ providerId: 'p-custom', mainModel: 'gpt-6.3-astra' }],
        },
        providers,
        missingNativeSignIn: true,
      }),
    ).toEqual({
      providerId: 'p-custom',
      protocol: 'responses',
      model: 'gpt-6.3-astra',
    })

    // Signed-in official agent with no provider default stays official (returns null).
    expect(
      resolveBotActiveProvider({
        harnessId: 'codex',
        botModel: null,
        providerConfig: {
          bindings: [{ providerId: 'p-custom', mainModel: 'gpt-6.3-astra' }],
        },
        providers,
        missingNativeSignIn: false,
      }),
    ).toBeNull()

    // Bare official model stays official when listed in official choices.
    expect(
      resolveBotActiveProvider({
        harnessId: 'codex',
        botModel: 'gpt-5.4',
        providerConfig: {
          bindings: [{ providerId: 'p-custom', mainModel: 'gpt-6.3-astra' }],
        },
        providers,
        officialModelValues: ['gpt-5.4'],
      }),
    ).toBeNull()

    // Bare unlisted custom model resolves to the matching bound provider.
    expect(
      resolveBotActiveProvider({
        harnessId: 'codex',
        botModel: 'gpt-6.3-astra',
        providerConfig: {
          bindings: [{ providerId: 'p-custom' }],
        },
        providers,
        officialModelValues: ['gpt-5.4'],
      }),
    ).toEqual({
      providerId: 'p-custom',
      protocol: 'responses',
      model: 'gpt-6.3-astra',
    })

    // Bare model when official is disabled resolves via bound provider.
    expect(
      resolveBotActiveProvider({
        harnessId: 'codex',
        botModel: 'gpt-6.3-astra',
        providerConfig: {
          bindings: [{ providerId: 'p-custom' }],
          officialDisabled: true,
        },
        providers,
      }),
    ).toEqual({
      providerId: 'p-custom',
      protocol: 'responses',
      model: 'gpt-6.3-astra',
    })
  })
})

describe('resolveProviderRoute on plain ACP harnesses', () => {
  const chat = 'https://api.example.com/v1'
  const anthropic = 'https://api.example.com/anthropic'

  it('takes each protocol Goose speaks directly, keeping the order it lists them in', () => {
    expect(resolveProviderRoute('goose', { endpoints: { chat } })).toEqual({
      kind: 'direct',
      protocol: 'chat',
    })
    expect(resolveProviderRoute('goose', { endpoints: { responses: chat, anthropic } })).toEqual({
      kind: 'direct',
      protocol: 'responses',
    })
    expect(
      resolveProviderRoute('goose', {
        endpoints: { gemini: 'https://generativelanguage.example.com/v1beta' },
      }),
    ).toEqual({ kind: 'direct', protocol: 'gemini' })
  })

  it('sends a provider through the bridge on its own protocol when the auth scheme does not fit', () => {
    expect(
      resolveProviderRoute('goose', { endpoints: { chat }, authKind: 'x-api-key', headers: {} }),
    ).toEqual({ kind: 'convert', agentProtocol: 'chat', upstreamProtocol: 'chat' })
    expect(
      resolveProviderRoute('goose', { endpoints: { anthropic }, authKind: 'bearer', headers: {} }),
    ).toEqual({ kind: 'convert', agentProtocol: 'anthropic', upstreamProtocol: 'anthropic' })
    // A protocol that fits is taken over one that does not, whatever the order.
    expect(
      resolveProviderRoute('goose', {
        endpoints: { chat, anthropic },
        authKind: 'x-api-key',
        headers: {},
      }),
    ).toEqual({ kind: 'direct', protocol: 'anthropic' })
  })

  it('does the same when the harness has no setting for the headers, or for these headers', () => {
    expect(
      resolveProviderRoute('goose', {
        endpoints: { anthropic },
        authKind: 'x-api-key',
        headers: { 'X-Tenant': 'acme' },
      }),
    ).toEqual({ kind: 'convert', agentProtocol: 'anthropic', upstreamProtocol: 'anthropic' })
    expect(
      resolveProviderRoute('goose', {
        endpoints: { chat },
        authKind: 'bearer',
        headers: { 'X-Tenant': 'acme' },
      }),
    ).toEqual({ kind: 'direct', protocol: 'chat' })
    expect(
      resolveProviderRoute('goose', {
        endpoints: { chat },
        authKind: 'bearer',
        headers: { 'X-Ids': 'a,b' },
      }),
    ).toEqual({ kind: 'convert', agentProtocol: 'chat', upstreamProtocol: 'chat' })
  })

  it('takes a Gemini endpoint only on the version Goose adds itself', () => {
    expect(
      resolveProviderRoute('goose', {
        endpoints: { gemini: 'https://generativelanguage.example.com/v1' },
      }),
    ).toEqual({ kind: 'convert', agentProtocol: 'gemini', upstreamProtocol: 'gemini' })
  })

  it('keeps Goose direct for standard OpenAI query params and bridges unsupported query forms', () => {
    expect(
      resolveProviderRoute('goose', {
        endpoints: { chat: 'https://example.org/proxy/v1?api-version=2025-01-01' },
        authKind: 'none',
        headers: {},
      }),
    ).toEqual({ kind: 'direct', protocol: 'chat' })
    expect(
      resolveProviderRoute('goose', {
        endpoints: { responses: 'https://example.org/proxy/v1?api-version=2025-01-01' },
        authKind: 'bearer',
        headers: {},
      }),
    ).toEqual({ kind: 'direct', protocol: 'responses' })
    expect(
      resolveProviderRoute('goose', {
        endpoints: { chat: 'https://example.org/proxy/v1?scope=a/' },
        authKind: 'none',
        headers: {},
      }),
    ).toEqual({ kind: 'convert', agentProtocol: 'chat', upstreamProtocol: 'chat' })
    expect(
      resolveProviderRoute('goose', {
        endpoints: { chat: 'https://example.org/proxy/v1?next=/responses' },
        authKind: 'none',
        headers: {},
      }),
    ).toEqual({ kind: 'convert', agentProtocol: 'chat', upstreamProtocol: 'chat' })
    expect(
      resolveProviderRoute('goose', {
        endpoints: { anthropic: 'https://example.org/anthropic?api-version=2025-01-01' },
        authKind: 'x-api-key',
        headers: {},
      }),
    ).toEqual({ kind: 'convert', agentProtocol: 'anthropic', upstreamProtocol: 'anthropic' })
    expect(
      resolveProviderRoute('goose', {
        endpoints: {
          gemini: 'https://generativelanguage.example.com/v1beta?api-version=2025-01-01',
        },
        authKind: 'none',
        headers: {},
      }),
    ).toEqual({ kind: 'convert', agentProtocol: 'gemini', upstreamProtocol: 'gemini' })
    for (const agent of ['dimcode', 'qwen', 'kimi', 'antigravity'] as const) {
      expect(
        resolveProviderRoute(agent, {
          endpoints: {
            gemini: 'https://generativelanguage.example.com/v1beta?api-version=2025-01-01',
          },
          authKind: 'none',
          headers: {},
        }),
      ).toEqual({ kind: 'convert', agentProtocol: 'gemini', upstreamProtocol: 'gemini' })
    }
  })

  it('carries headers where the harness has a setting for them and not where it has none', () => {
    const headers = { 'X-Tenant': 'acme' }
    for (const agent of ['fast-agent', 'codewhale'] as const) {
      expect(
        resolveProviderRoute(agent, { endpoints: { chat }, authKind: 'bearer', headers }),
      ).toEqual({ kind: 'direct', protocol: 'chat' })
    }
    for (const agent of ['poolside', 'dirac', 'sigit'] as const) {
      expect(
        resolveProviderRoute(agent, { endpoints: { chat }, authKind: 'bearer', headers }),
      ).toEqual({ kind: 'convert', agentProtocol: 'chat', upstreamProtocol: 'chat' })
      expect(
        resolveProviderRoute(agent, { endpoints: { chat }, authKind: 'bearer', headers: {} }),
      ).toEqual({ kind: 'direct', protocol: 'chat' })
    }
  })

  it('converts a provider with no endpoint of the harness, to its first protocol', () => {
    expect(resolveProviderRoute('poolside', { endpoints: { anthropic } })).toEqual({
      kind: 'convert',
      agentProtocol: 'chat',
      upstreamProtocol: 'anthropic',
    })
    expect(resolveProviderRoute('deepagents', { endpoints: { chat } })).toEqual({
      kind: 'convert',
      agentProtocol: 'anthropic',
      upstreamProtocol: 'chat',
    })
    expect(
      resolveProviderRoute('poolside', { endpoints: { anthropic } }, { convert: false }),
    ).toMatchObject({
      kind: 'unavailable',
      reason: 'conversion-disabled',
      agentProtocol: 'chat',
      upstreamProtocol: 'anthropic',
    })
  })

  it('keeps the bridge between GLM and every provider, so its tools never see the key', () => {
    expect(resolveProviderRoute('glm', { endpoints: { chat } })).toEqual({
      kind: 'convert',
      agentProtocol: 'chat',
      upstreamProtocol: 'chat',
    })
    expect(resolveProviderRoute('glm', { endpoints: { anthropic } })).toEqual({
      kind: 'convert',
      agentProtocol: 'chat',
      upstreamProtocol: 'anthropic',
    })
    // A pass-through converts nothing, so the binding's switch for conversion does not stop it.
    expect(resolveProviderRoute('glm', { endpoints: { chat } }, { convert: false })).toEqual({
      kind: 'convert',
      agentProtocol: 'chat',
      upstreamProtocol: 'chat',
    })
    expect(
      resolveProviderRoute('glm', { endpoints: { anthropic } }, { convert: false }),
    ).toMatchObject({ kind: 'unavailable', reason: 'conversion-disabled' })
  })

  it('never converts for OpenCode, Pi and DeepSeek Harness', () => {
    for (const agent of ['opencode', 'pi', 'deepseek'] as const) {
      expect(
        resolveProviderRoute(agent, {
          endpoints: { gemini: 'https://generativelanguage.example.com/v1beta' },
        }),
      ).toMatchObject({ kind: 'unavailable', reason: 'no-compatible-protocol' })
    }
  })
})

describe('provider effort on plain ACP harnesses', () => {
  it('maps Dirac and Goose to tunable effort options', () => {
    expect(providerEffortOptionId('dirac')).toBe('reasoning_effort')
    expect(providerEffortOptionId('goose')).toBe('thought_level')
    for (const harness of ['fast-agent', 'codewhale', 'poolside', 'sigit', 'glm'] as const) {
      expect(providerEffortOptionId(harness)).toBeNull()
      expect(providerModelEffortLevels(harness, { id: 'm', reasoning: true })).toEqual([])
    }
  })

  it('offers Dirac levels from the model, or the usual ones for a model that reasons', () => {
    expect(providerModelEffortLevels('dirac', { id: 'm', reasoning: true })).toEqual([
      'low',
      'medium',
      'high',
    ])
    expect(
      providerModelEffortLevels('dirac', { id: 'm', reasoningLevels: ['none', 'high', 'max'] }),
    ).toEqual(['none', 'high', 'max'])
    expect(providerModelEffortLevels('dirac', { id: 'm', reasoning: false })).toEqual([])
    expect(providerModelEffortLevels('dirac', { id: 'm' })).toEqual([])
  })
})

describe('resolveProviderRoute on harnesses that take a private config', () => {
  const chat = 'https://api.example.com/v1'
  const anthropic = 'https://api.example.com/anthropic'
  const convert = (agentProtocol: string, upstreamProtocol: string) => ({
    kind: 'convert',
    agentProtocol,
    upstreamProtocol,
  })

  it('sends any scheme and header Junie has a setting for, except a value it would expand', () => {
    const base = { endpoints: { chat }, authKind: 'x-api-key' as const }
    expect(resolveProviderRoute('junie', { ...base, headers: { 'X-Tenant': 'acme' } })).toEqual({
      kind: 'direct',
      protocol: 'chat',
    })
    expect(resolveProviderRoute('junie', { ...base, headers: { 'X-Ref': '${HOME}' } })).toEqual(
      convert('chat', 'chat'),
    )
  })

  it('has Mistral Vibe send x-api-key on Anthropic only, and any scheme on the OpenAI protocols', () => {
    expect(
      resolveProviderRoute('mistral-vibe', {
        endpoints: { anthropic },
        authKind: 'bearer',
        headers: {},
      }),
    ).toEqual(convert('anthropic', 'anthropic'))
    expect(
      resolveProviderRoute('mistral-vibe', {
        endpoints: { chat },
        authKind: 'x-api-key',
        headers: { 'X-Tenant': 'acme' },
      }),
    ).toEqual({ kind: 'direct', protocol: 'chat' })
  })

  it('has CodeBuddy take no Anthropic endpoint and no header it cannot put on a line', () => {
    expect(resolveProviderRoute('codebuddy', { endpoints: { anthropic } })).toEqual(
      convert('chat', 'anthropic'),
    )
    expect(
      resolveProviderRoute('codebuddy', {
        endpoints: { chat },
        authKind: 'bearer',
        headers: { 'X-Note': 'a\nb' },
      }),
    ).toEqual(convert('chat', 'chat'))
    expect(
      resolveProviderRoute('codebuddy', {
        endpoints: { chat },
        authKind: 'x-api-key',
        headers: { 'X-Tenant': 'acme' },
      }),
    ).toEqual({ kind: 'direct', protocol: 'chat' })
  })

  it('has Minion and VT Code send a bearer key with no header of the provider, and convert the rest', () => {
    for (const agent of ['minion', 'vtcode'] as const) {
      expect(
        resolveProviderRoute(agent, { endpoints: { chat }, authKind: 'bearer', headers: {} }),
      ).toEqual({ kind: 'direct', protocol: 'chat' })
      expect(
        resolveProviderRoute(agent, { endpoints: { chat }, authKind: 'x-api-key', headers: {} }),
      ).toEqual(convert('chat', 'chat'))
      expect(
        resolveProviderRoute(agent, {
          endpoints: { chat },
          authKind: 'bearer',
          headers: { 'X-Tenant': 'acme' },
        }),
      ).toEqual(convert('chat', 'chat'))
    }
    expect(resolveProviderRoute('minion', { endpoints: { anthropic } })).toEqual(
      convert('chat', 'anthropic'),
    )
  })

  it('has TRAE send the scheme of each protocol, and convert a provider with headers', () => {
    expect(
      resolveProviderRoute('trae', { endpoints: { chat }, authKind: 'bearer', headers: {} }),
    ).toEqual({ kind: 'direct', protocol: 'chat' })
    expect(
      resolveProviderRoute('trae', {
        endpoints: { anthropic },
        authKind: 'x-api-key',
        headers: {},
      }),
    ).toEqual({ kind: 'direct', protocol: 'anthropic' })
    expect(
      resolveProviderRoute('trae', { endpoints: { anthropic }, authKind: 'bearer', headers: {} }),
    ).toEqual(convert('anthropic', 'anthropic'))
    expect(
      resolveProviderRoute('trae', {
        endpoints: { chat },
        authKind: 'bearer',
        headers: { 'X-Tenant': 'acme' },
      }),
    ).toEqual(convert('chat', 'chat'))
  })

  it('has Muse Code take Responses only, and carry headers that fit on a line', () => {
    const responses = 'https://api.example.com/v1'
    expect(
      resolveProviderRoute('muse', {
        endpoints: { responses },
        authKind: 'bearer',
        headers: { 'X-Tenant': 'acme' },
      }),
    ).toEqual({ kind: 'direct', protocol: 'responses' })
    expect(resolveProviderRoute('muse', { endpoints: { chat }, authKind: 'bearer' })).toEqual(
      convert('responses', 'chat'),
    )
    expect(
      resolveProviderRoute('muse', {
        endpoints: { responses },
        authKind: 'x-api-key',
        headers: {},
      }),
    ).toEqual(convert('responses', 'responses'))
  })

  it('has Qoder send any auth scheme on every protocol, and convert a provider with headers', () => {
    for (const agent of ['qoder', 'qoder-cn'] as const) {
      expect(
        resolveProviderRoute(agent, {
          endpoints: { anthropic },
          authKind: 'x-api-key',
          headers: {},
        }),
      ).toEqual({ kind: 'direct', protocol: 'anthropic' })
      expect(
        resolveProviderRoute(agent, {
          endpoints: { chat },
          authKind: 'bearer',
          headers: { 'X-Tenant': 'acme' },
        }),
      ).toEqual(convert('chat', 'chat'))
    }
  })

  it('has OMP resolve a header value that names a variable, so it converts one', () => {
    const base = { endpoints: { anthropic }, authKind: 'bearer' as const }
    expect(resolveProviderRoute('omp', { ...base, headers: { 'X-Tenant': 'acme' } })).toEqual({
      kind: 'direct',
      protocol: 'anthropic',
    })
    expect(resolveProviderRoute('omp', { ...base, headers: { 'X-Region': 'HOME' } })).toEqual(
      convert('anthropic', 'anthropic'),
    )
  })
})

describe('provider effort on harnesses that take a private config', () => {
  it('maps the reasoning option each of them has', () => {
    expect(providerEffortOptionId('junie')).toBe('effort')
    expect(providerEffortOptionId('mistral-vibe')).toBe('thinking')
    expect(providerEffortOptionId('codebuddy')).toBe('thought_level')
    expect(providerEffortOptionId('omp')).toBe('thinking')
    expect(providerEffortOptionId('kilo')).toBe('effort')
    expect(providerEffortOptionId('qoder')).toBe('reasoning_effort')
    expect(providerEffortOptionId('qoder-cn')).toBe('reasoning_effort')
    for (const harness of ['minion', 'vtcode'] as const) {
      expect(providerEffortOptionId(harness)).toBeNull()
    }
  })

  it('offers the levels of the model, or the usual ones for a model that reasons', () => {
    const reasons = { id: 'm', reasoning: true }
    expect(providerModelEffortLevels('junie', reasons)).toEqual(['low', 'medium', 'high'])
    expect(
      providerModelEffortLevels('junie', { id: 'm', reasoningLevels: ['low', 'xhigh', 'max'] }),
    ).toEqual(['low', 'xhigh'])
    expect(providerModelEffortLevels('mistral-vibe', reasons)).toEqual([
      'low',
      'medium',
      'high',
      'max',
    ])
    expect(
      providerModelEffortLevels('mistral-vibe', { id: 'm', reasoningLevels: ['none', 'high'] }),
    ).toEqual(['off', 'high'])
    expect(providerModelEffortLevels('codebuddy', reasons)).toEqual(['low', 'medium', 'high'])
    expect(providerModelEffortLevels('qoder', reasons)).toEqual(['low', 'medium', 'high'])
    expect(
      providerModelEffortLevels('qoder-cn', { id: 'm', reasoningLevels: ['none', 'high', 'max'] }),
    ).toEqual(['high', 'max'])
    expect(providerModelEffortLevels('omp', reasons)).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
    expect(
      providerModelEffortLevels('omp', { id: 'm', reasoningLevels: ['none', 'low', 'max'] }),
    ).toEqual(['off', 'low', 'max'])
    expect(providerModelEffortLevels('pi', reasons)).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
    ])
    for (const harness of ['junie', 'mistral-vibe', 'codebuddy', 'omp'] as const) {
      expect(providerModelEffortLevels(harness, { id: 'm', reasoning: false })).toEqual([])
    }
    expect(providerModelEffortLevels('junie', { id: 'm' })).toEqual([])
  })
})

describe('resolveProviderRoute on Copilot, Qwen Code, Grok, Factory Droid, MiniMax and Kimi', () => {
  const chat = 'https://api.example.com/v1'
  const anthropic = 'https://api.example.com'
  const gemini = 'https://api.example.com/v1beta'
  const convert = (agentProtocol: string, upstreamProtocol: string) => ({
    kind: 'convert',
    agentProtocol,
    upstreamProtocol,
  })

  it('has Copilot send either scheme on its three protocols, and convert a header it cannot carry', () => {
    expect(
      resolveProviderRoute('copilot', {
        endpoints: { anthropic },
        authKind: 'bearer',
        headers: { 'X-Tenant': 'acme' },
      }),
    ).toEqual({ kind: 'direct', protocol: 'anthropic' })
    expect(
      resolveProviderRoute('copilot', {
        endpoints: { chat },
        authKind: 'bearer',
        headers: { 'x-api-key': 'a' },
      }),
    ).toEqual(convert('chat', 'chat'))
    expect(resolveProviderRoute('copilot', { endpoints: { gemini } })).toEqual(
      convert('chat', 'gemini'),
    )
  })

  it('has Qwen Code take a Gemini endpoint only on the version it adds, and no header with a $', () => {
    expect(resolveProviderRoute('qwen', { endpoints: { gemini } })).toEqual({
      kind: 'direct',
      protocol: 'gemini',
    })
    expect(
      resolveProviderRoute('qwen', { endpoints: { gemini: 'https://api.example.com/v1' } }),
    ).toEqual(convert('gemini', 'gemini'))
    expect(
      resolveProviderRoute('qwen', {
        endpoints: { chat },
        authKind: 'bearer',
        headers: { 'X-Ref': '$HOME' },
      }),
    ).toEqual(convert('chat', 'chat'))
  })

  it('has Grok and MiniMax Code send the scheme of each protocol', () => {
    expect(
      resolveProviderRoute('grok', { endpoints: { anthropic }, authKind: 'x-api-key' }),
    ).toEqual({ kind: 'direct', protocol: 'anthropic' })
    expect(resolveProviderRoute('grok', { endpoints: { gemini } })).toEqual(
      convert('chat', 'gemini'),
    )
    expect(resolveProviderRoute('minimax', { endpoints: { chat }, authKind: 'x-api-key' })).toEqual(
      convert('chat', 'chat'),
    )
    expect(
      resolveProviderRoute('minimax', { endpoints: { anthropic }, authKind: 'x-api-key' }),
    ).toEqual({ kind: 'direct', protocol: 'anthropic' })
  })

  it('has Hermes send a bearer key on the OpenAI protocols, expand no reference and bridge the rest', () => {
    expect(resolveProviderRoute('hermes', { endpoints: { chat }, authKind: 'x-api-key' })).toEqual(
      convert('chat', 'chat'),
    )
    expect(resolveProviderRoute('hermes', { endpoints: { chat }, authKind: 'bearer' })).toEqual({
      kind: 'direct',
      protocol: 'chat',
    })
    expect(
      resolveProviderRoute('hermes', { endpoints: { anthropic }, authKind: 'x-api-key' }),
    ).toEqual(convert('chat', 'anthropic'))
    expect(resolveProviderRoute('hermes', { endpoints: { gemini } })).toEqual(
      convert('chat', 'gemini'),
    )
    expect(
      resolveProviderRoute('hermes', {
        endpoints: { chat },
        authKind: 'bearer',
        headers: { 'X-Ref': '${HOME}' },
      }),
    ).toEqual(convert('chat', 'chat'))
    expect(
      resolveProviderRoute('hermes', {
        endpoints: { responses: chat },
        authKind: 'bearer',
        headers: { 'X-Tenant': 'acme' },
      }),
    ).toEqual({ kind: 'direct', protocol: 'responses' })
  })

  it('has Kimi Code take its headers one to a line, never the authorization', () => {
    expect(
      resolveProviderRoute('kimi', {
        endpoints: { chat },
        authKind: 'bearer',
        headers: { Authorization: 'Bearer x' },
      }),
    ).toEqual(convert('chat', 'chat'))
    expect(
      resolveProviderRoute('kimi', {
        endpoints: { chat },
        authKind: 'bearer',
        headers: { 'X-Tenant': 'acme' },
      }),
    ).toEqual({ kind: 'direct', protocol: 'chat' })
  })

  it('has Factory Droid send a bearer key on the OpenAI protocols and expand no reference', () => {
    expect(resolveProviderRoute('droid', { endpoints: { chat }, authKind: 'x-api-key' })).toEqual(
      convert('chat', 'chat'),
    )
    expect(
      resolveProviderRoute('droid', {
        endpoints: { anthropic },
        authKind: 'x-api-key',
        headers: { 'X-Ref': '${HOME}' },
      }),
    ).toEqual(convert('anthropic', 'anthropic'))
    expect(resolveProviderRoute('droid', { endpoints: { anthropic }, authKind: 'bearer' })).toEqual(
      {
        kind: 'direct',
        protocol: 'anthropic',
      },
    )
  })

  it('maps their reasoning options', () => {
    expect(providerEffortOptionId('qwen')).toBe('reasoning_effort')
    expect(providerEffortOptionId('grok')).toBe('reasoning_effort')
    expect(providerEffortOptionId('minimax')).toBe('thinkingEffort')
    expect(providerEffortOptionId('kimi')).toBe('thinking')
    expect(providerEffortOptionId('droid')).toBe('reasoning_effort')
    expect(providerEffortOptionId('copilot')).toBeNull()
    expect(providerModelEffortLevels('kimi', { id: 'm', reasoning: true })).toEqual([
      'low',
      'medium',
      'high',
    ])
    expect(
      providerModelEffortLevels('kimi', {
        id: 'deepseek-flash',
        reasoning: true,
        reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      }),
    ).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(
      providerModelEffortLevels('kimi', {
        id: 'deepseek-flash',
        reasoning: true,
        reasoningLevels: ['none', 'low', 'medium', 'high', 'max'],
      }),
    ).toEqual(['off', 'low', 'medium', 'high', 'max'])
    expect(providerModelEffortLevels('kimi', { id: 'm', reasoning: false })).toEqual([])
    expect(
      buildProviderEffortOption(
        'kimi',
        {
          id: 'deepseek-flash',
          reasoning: true,
          reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        'max',
      ),
    ).toEqual({
      id: 'thinking',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: 'max',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Xhigh' },
        { value: 'max', name: 'Max' },
      ],
    })
    const kimiAcpOption: SelectConfigOption = {
      id: 'thinking',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select',
      value: 'high',
      choices: [
        { value: 'off', name: 'Thinking Off' },
        { value: 'low', name: 'Thinking Low' },
        { value: 'medium', name: 'Thinking Medium' },
        { value: 'high', name: 'Thinking High' },
        { value: 'xhigh', name: 'Thinking Xhigh' },
        { value: 'max', name: 'Thinking Max' },
      ],
    }
    expect(
      resolveProviderEffortOption({
        harnessId: 'kimi',
        providerView: { providerId: 'p-custom', protocol: 'chat', model: 'deepseek-flash' },
        providerRecord: {
          models: [
            {
              id: 'deepseek-flash',
              contextWindow: null,
              price: null,
              enabled: true,
              source: 'custom',
              reasoning: true,
              reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
            },
          ],
        },
        knownLevels: undefined,
        fallbackOption: undefined,
        pickedValue: undefined,
        sessionConfig: [kimiAcpOption],
      })?.choices,
    ).toEqual([
      { value: 'off', name: 'Off' },
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'Xhigh' },
      { value: 'max', name: 'Max' },
    ])
    expect(
      resolveProviderEffortOption({
        harnessId: 'kimi',
        providerView: null,
        providerRecord: undefined,
        knownLevels: undefined,
        fallbackOption: kimiAcpOption,
        pickedValue: undefined,
      })?.choices,
    ).toEqual([
      { value: 'off', name: 'Off' },
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'Xhigh' },
      { value: 'max', name: 'Max' },
    ])
    expect(
      providerModelEffortLevels('grok', { id: 'm', reasoningLevels: ['high', 'max'] }),
    ).toEqual(['high'])
    expect(providerModelEffortLevels('copilot', { id: 'm', reasoning: true })).toEqual([])
  })
})

describe('a harness that routes a model by its name (Stakpak)', () => {
  const chat = 'https://api.example.com/v1'
  const anthropic = 'https://api.example.com'

  it.each([
    ['claude-sonnet-4', ['anthropic']],
    ['anthropic/foo', ['anthropic']],
    ['my-claude-model', ['anthropic']],
    ['gpt-4o', ['chat']],
    ['openai/x', ['chat']],
    // The first of its rules that matches wins, in this order.
    ['openai/claude-3', ['anthropic']],
    ['gemini-gpt', ['chat']],
  ] as const)('takes %s on the one protocol its name selects', (model, protocols) => {
    expect(protocolsForModel('stakpak', model)).toEqual(protocols)
  })

  it.each(['deepseek-chat', 'qwen3-coder', 'o3', 'kimi-k2', 'Claude-3', 'GPT-4o', 'gemini-2'])(
    'takes no protocol for %s, which its service would receive instead',
    (model) => {
      expect(protocolsForModel('stakpak', model)).toEqual([])
    },
  )

  it('leaves every other harness all of its protocols, and a model without a name too', () => {
    expect(protocolsForModel('kimi', 'deepseek-chat')).toEqual(
      expect.arrayContaining(['chat', 'anthropic']),
    )
    expect(protocolsForModel('stakpak', undefined)).toEqual(['anthropic', 'chat'])
  })

  it('offers a model on the protocol its name selects, through the bridge when the provider lacks it', () => {
    const model = (id: string) => ({ id })
    expect(
      resolveProviderRoute(
        'stakpak',
        { endpoints: { anthropic }, authKind: 'x-api-key' },
        null,
        model('claude-x'),
      ),
    ).toEqual({ kind: 'direct', protocol: 'anthropic' })
    expect(
      resolveProviderRoute(
        'stakpak',
        { endpoints: { chat }, authKind: 'bearer' },
        null,
        model('claude-x'),
      ),
    ).toEqual({ kind: 'convert', agentProtocol: 'anthropic', upstreamProtocol: 'chat' })
    expect(
      resolveProviderRoute(
        'stakpak',
        { endpoints: { chat }, authKind: 'bearer' },
        null,
        model('deepseek-chat'),
      ),
    ).toMatchObject({ kind: 'unavailable', reason: 'no-compatible-protocol' })
  })

  it('sends the name of no model to a harness that cannot take a model API', () => {
    expect(
      resolveProviderRoute('kiro', { endpoints: { chat } }, null, { id: 'gpt-4o' }),
    ).toMatchObject({ kind: 'unavailable', reason: 'unsupported-agent' })
  })
})

describe('Claude Code provider default effort (#7481)', () => {
  const opencodeProvider = {
    id: 'opencode',
    endpoints: { anthropic: 'https://opencode.example/v1' },
    models: [
      {
        id: 'deepseek-v4.1-flash-1214',
        name: 'DeepSeek V4.1 Flash 1214',
        contextWindow: null,
        price: null,
        enabled: true,
        source: 'custom' as const,
      },
      {
        id: 'claude-opus-4-7',
        name: 'Opus 4.7 Relay',
        contextWindow: null,
        price: null,
        enabled: true,
        source: 'custom' as const,
        reasoning: true,
        reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'] as const,
      },
      {
        id: 'claude-opus-5-5',
        name: 'Opus 5.5 Relay',
        contextWindow: null,
        price: null,
        enabled: true,
        source: 'custom' as const,
        reasoning: true,
        reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'] as const,
      },
      {
        id: 'restricted-two-tier',
        name: 'Restricted Two Tier',
        contextWindow: null,
        price: null,
        enabled: true,
        source: 'custom' as const,
        reasoning: true,
        reasoningLevels: ['low', 'medium'] as const,
      },
      {
        id: 'plain-chat',
        name: 'Plain Chat',
        contextWindow: null,
        price: null,
        enabled: true,
        source: 'custom' as const,
        reasoning: false,
      },
    ],
  }

  it('aligns Claude Code buildProviderEffortOption defaults with documented Claude effort defaults', () => {
    // Non-versioned custom provider models default to Claude's documented high effort, not medium.
    expect(buildProviderEffortOption('claude-code', opencodeProvider.models[0], null)?.value).toBe(
      'high',
    )
    // Opus 4.7 with xhigh supported defaults to xhigh; Opus 5.5 defaults to medium.
    expect(buildProviderEffortOption('claude-code', opencodeProvider.models[1], null)?.value).toBe(
      'xhigh',
    )
    expect(buildProviderEffortOption('claude-code', opencodeProvider.models[2], null)?.value).toBe(
      'medium',
    )
    // Restricted levels clamp Claude's default down to the highest supported tier.
    expect(buildProviderEffortOption('claude-code', opencodeProvider.models[3], null)?.value).toBe(
      'medium',
    )
    // Explicit currentValue always overrides the default.
    expect(buildProviderEffortOption('claude-code', opencodeProvider.models[0], 'low')?.value).toBe(
      'low',
    )
    expect(buildProviderEffortOption('claude-code', opencodeProvider.models[4], 'high')).toBeNull()
  })

  it('resolves Hermes effort option id, model effort levels, custom:kettu: knownLevels lookup, and synthetic filters (#8383)', () => {
    expect(providerEffortOptionId('hermes')).toBe('reasoning_effort')

    expect(
      providerModelEffortLevels('hermes', {
        id: 'gemini-4-hydrogen',
        reasoning: true,
      }),
    ).toEqual(['low', 'medium', 'high'])

    expect(
      providerModelEffortLevels('hermes', {
        id: 'gpt-5.2',
        reasoning: true,
        reasoningLevels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      }),
    ).toEqual(['none', 'low', 'medium', 'high', 'xhigh', 'max'])

    expect(
      providerModelEffortLevels('hermes', {
        id: 'plain-model',
        reasoning: false,
        reasoningLevels: ['low', 'high'],
      }),
    ).toEqual([])

    expect(providerModelEffortLevels('hermes', { id: 'unspecified-model' })).toEqual([])

    const built = buildProviderEffortOption(
      'hermes',
      { id: 'gemini-4-hydrogen', reasoning: true },
      'high',
    )
    expect(built).toEqual({
      id: 'reasoning_effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: 'high',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    })

    const cachedPrefixed: Record<string, ConfigOption> = {
      'custom:kettu:gemini-helium': {
        id: 'reasoning_effort',
        name: 'Reasoning effort',
        category: 'thought_level',
        type: 'select',
        value: 'default',
        choices: [
          { value: 'default', name: 'default' },
          { value: 'none', name: 'none' },
          { value: 'low', name: 'low' },
          { value: 'medium', name: 'medium' },
          { value: 'high', name: 'high' },
        ],
      },
    }
    const cachedBare: Record<string, ConfigOption> = {
      'gemini-helium': cachedPrefixed['custom:kettu:gemini-helium']!,
    }
    const geminiProvider = {
      models: [
        {
          id: 'gemini-helium',
          name: 'Gemini Helium',
          contextWindow: 1_000_000,
          reasoning: true,
          price: null,
          enabled: true,
          source: 'preset' as const,
        },
        {
          id: 'gemini-explicit',
          name: 'Gemini Explicit',
          contextWindow: 1_000_000,
          reasoning: true,
          reasoningLevels: ['low', 'high'] as const,
          price: null,
          enabled: true,
          source: 'preset' as const,
        },
        {
          id: 'plain-model',
          name: 'Plain',
          contextWindow: 128_000,
          reasoning: false,
          price: null,
          enabled: true,
          source: 'custom' as const,
        },
      ],
    }

    // Matches cached `custom:kettu:<model>` key when providerView.model is bare.
    const fromPrefixedCache = resolveProviderEffortOption({
      harnessId: 'hermes',
      providerView: { providerId: 'gemini', protocol: 'chat', model: 'gemini-helium' },
      providerRecord: geminiProvider,
      knownLevels: cachedPrefixed,
      fallbackOption: undefined,
      pickedValue: 'high',
    })
    expect(fromPrefixedCache?.id).toBe('reasoning_effort')
    expect(fromPrefixedCache?.value).toBe('high')
    expect(fromPrefixedCache?.choices.map((c) => c.value)).toEqual([
      'default',
      'none',
      'low',
      'medium',
      'high',
    ])

    // Matches bare cached key even if providerView.model carries `custom:kettu:`.
    const fromBareCache = resolveProviderEffortOption({
      harnessId: 'hermes',
      providerView: {
        providerId: 'gemini',
        protocol: 'chat',
        model: 'custom:kettu:gemini-helium',
      },
      providerRecord: geminiProvider,
      knownLevels: cachedBare,
      fallbackOption: undefined,
      pickedValue: 'medium',
    })
    expect(fromBareCache?.id).toBe('reasoning_effort')
    expect(fromBareCache?.value).toBe('medium')

    // Falls back to synthesized Hermes levels when knownLevels has no entry.
    const synthesized = resolveProviderEffortOption({
      harnessId: 'hermes',
      providerView: { providerId: 'gemini', protocol: 'chat', model: 'gemini-helium' },
      providerRecord: geminiProvider,
      knownLevels: undefined,
      fallbackOption: undefined,
      pickedValue: undefined,
    })
    expect(synthesized?.id).toBe('reasoning_effort')
    expect(synthesized?.value).toBe('medium')
    expect(synthesized?.choices.map((c) => c.value)).toEqual(['low', 'medium', 'high'])

    // Explicit reasoningLevels always win over cached knownLevels.
    const explicit = resolveProviderEffortOption({
      harnessId: 'hermes',
      providerView: { providerId: 'gemini', protocol: 'chat', model: 'gemini-explicit' },
      providerRecord: geminiProvider,
      knownLevels: {
        'custom:kettu:gemini-explicit': cachedPrefixed['custom:kettu:gemini-helium']!,
      },
      fallbackOption: undefined,
      pickedValue: 'high',
    })
    expect(explicit?.choices.map((c) => c.value)).toEqual(['low', 'high'])

    // reasoning: false hides effort option.
    expect(
      resolveProviderEffortOption({
        harnessId: 'hermes',
        providerView: { providerId: 'gemini', protocol: 'chat', model: 'plain-model' },
        providerRecord: geminiProvider,
        knownLevels: {
          'custom:kettu:plain-model': cachedPrefixed['custom:kettu:gemini-helium']!,
        },
        fallbackOption: undefined,
        pickedValue: 'high',
      }),
    ).toBeUndefined()

    // Synthetic Kettu model value & choice classifiers.
    expect(isKettuManagedModelValue('kettu_gemini/gemini-4-hydrogen')).toBe(true)
    expect(isKettuManagedModelValue('custom:kettu:gemini-4-hydrogen')).toBe(true)
    expect(isKettuManagedModelValue('custom:kettu')).toBe(true)
    expect(isKettuManagedModelValue('custom:kettu-a1b2c3d4')).toBe(true)
    expect(isKettuManagedModelValue('kettu-model')).toBe(true)
    expect(isKettuManagedModelValue('kimi-code/k3.1-pro')).toBe(false)
    expect(isKettuManagedModelValue('custom:my-gateway:claude-opus-4-6')).toBe(false)
    expect(isKettuManagedModelChoice({ value: 'gemini-4-hydrogen', group: 'kettu' })).toBe(true)
    expect(isKettuManagedModelChoice({ value: 'gemini-4-hydrogen', group: 'OpenRouter' })).toBe(
      false,
    )
  })

  it('resolves Antigravity effort option id, catalog-backed effort levels, and isolated resolveProviderEffortOption (#8546)', () => {
    expect(providerEffortOptionId('antigravity')).toBe('thought_level')

    expect(antigravityCatalogEffortLevels('gemini-4-neon')).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
    ])
    expect(antigravityCatalogEffortLevels('gemini-4-hydrogen')).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
    ])
    expect(antigravityCatalogEffortLevels('gemini-4-carbon')).toEqual(['low', 'medium', 'high'])
    expect(antigravityCatalogEffortLevels('gemini-4-argon')).toEqual(['low', 'medium', 'high'])
    expect(antigravityCatalogEffortLevels('gemini-3.8-flash')).toEqual(['low', 'medium', 'high'])
    // agy's stripped variant catalog is case-sensitive and excludes non-catalog models.
    expect(antigravityCatalogEffortLevels('Gemini-4-Neon')).toEqual([])
    expect(antigravityCatalogEffortLevels('gemini-3.1-pro-preview')).toEqual([])
    expect(antigravityCatalogEffortLevels('gpt-5.2')).toEqual([])
    expect(antigravityCatalogEffortLevels(null)).toEqual([])

    // Normalizes configured reasoningLevels against agy's stripped catalog (dropping unsupported max/none).
    expect(
      providerModelEffortLevels('antigravity', {
        id: 'gemini-4-neon',
        reasoning: true,
        reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      }),
    ).toEqual(['low', 'medium', 'high', 'xhigh'])

    expect(
      providerModelEffortLevels('antigravity', {
        id: 'gemini-4-neon',
        reasoning: true,
        reasoningLevels: ['low', 'high'],
      }),
    ).toEqual(['low', 'high'])

    // Fewer than 2 supported levels cannot form a grouped thought_level option in agy.
    expect(
      providerModelEffortLevels('antigravity', {
        id: 'gemini-4-neon',
        reasoning: true,
        reasoningLevels: ['high'],
      }),
    ).toEqual([])
    expect(
      providerModelEffortLevels('antigravity', {
        id: 'gemini-4-neon',
        reasoning: true,
        reasoningLevels: ['none', 'max'],
      }),
    ).toEqual([])

    // Catalog models without explicit reasoningLevels (including models synced without reasoning flag)
    // expose their full catalog ladder unless reasoning is explicitly disabled.
    expect(
      providerModelEffortLevels('antigravity', {
        id: 'gemini-4-neon',
        reasoning: true,
      }),
    ).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(providerModelEffortLevels('antigravity', { id: 'gemini-4-neon' })).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
    ])
    expect(
      providerModelEffortLevels('antigravity', {
        id: 'gemini-4-neon',
        reasoning: false,
        reasoningLevels: ['low', 'medium', 'high'],
      }),
    ).toEqual([])
    expect(
      providerModelEffortLevels('antigravity', {
        id: 'gemini-4-carbon',
        reasoning: true,
        reasoningLevels: ['low', 'medium', 'high', 'xhigh'],
      }),
    ).toEqual(['low', 'medium', 'high'])

    // Non-catalog models stay bare so agy never sends literal `<id>-<level>` to upstream APIs.
    expect(
      providerModelEffortLevels('antigravity', {
        id: 'gpt-5.2',
        reasoning: true,
        reasoningLevels: ['low', 'medium', 'high', 'xhigh'],
      }),
    ).toEqual([])
    expect(
      providerModelEffortLevels('antigravity', {
        id: 'gemini-3.1-pro-preview',
        reasoning: true,
      }),
    ).toEqual([])
    expect(providerModelEffortLevels('antigravity', null)).toEqual([])

    // buildProviderEffortOption carries down unsupported levels (max -> xhigh) and defaults to medium.
    expect(
      buildProviderEffortOption(
        'antigravity',
        {
          id: 'gemini-4-neon',
          reasoning: true,
          reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        'max',
      ),
    ).toEqual({
      id: 'thought_level',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: 'xhigh',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Xhigh' },
      ],
    })

    const relayProvider = {
      models: [
        {
          id: 'gemini-4-neon',
          name: 'Gemini 4 Neon',
          contextWindow: 1_000_000,
          reasoning: true,
          reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'] as const,
          price: null,
          enabled: true,
          source: 'custom' as const,
        },
        {
          id: 'gemini-4-hydrogen',
          name: 'Gemini 4 Hydrogen',
          contextWindow: 1_000_000,
          reasoning: false,
          price: null,
          enabled: true,
          source: 'custom' as const,
        },
        {
          id: 'claude-opus-5-5',
          name: 'Claude Opus 5.5',
          contextWindow: 200_000,
          reasoning: true,
          price: null,
          enabled: true,
          source: 'custom' as const,
        },
      ],
    }
    const officialCachedLevels: Record<string, ConfigOption> = {
      'claude-opus-5-5': {
        id: 'thought_level',
        name: 'Thinking Level',
        category: 'thought_level',
        type: 'select',
        value: 'high',
        choices: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'max', name: 'Max' },
        ],
      },
    }

    const neonResolved = resolveProviderEffortOption({
      harnessId: 'antigravity',
      providerView: { providerId: 'relay', protocol: 'gemini', model: 'gemini-4-neon' },
      providerRecord: relayProvider,
      knownLevels: officialCachedLevels,
      fallbackOption: undefined,
      pickedValue: 'xhigh',
    })
    expect(neonResolved?.id).toBe('thought_level')
    expect(neonResolved?.value).toBe('xhigh')
    expect(neonResolved?.choices.map((c) => c.value)).toEqual(['low', 'medium', 'high', 'xhigh'])

    // Resolves catalog model even before providerRecord is loaded.
    const adHocNeon = resolveProviderEffortOption({
      harnessId: 'antigravity',
      providerView: { providerId: 'relay', protocol: 'gemini', model: 'gemini-4-neon' },
      providerRecord: undefined,
      knownLevels: undefined,
      fallbackOption: undefined,
      pickedValue: undefined,
    })
    expect(adHocNeon?.value).toBe('medium')
    expect(adHocNeon?.choices.map((c) => c.value)).toEqual(['low', 'medium', 'high', 'xhigh'])

    // reasoning: false hides effort option.
    expect(
      resolveProviderEffortOption({
        harnessId: 'antigravity',
        providerView: { providerId: 'relay', protocol: 'gemini', model: 'gemini-4-hydrogen' },
        providerRecord: relayProvider,
        knownLevels: officialCachedLevels,
        fallbackOption: undefined,
        pickedValue: 'high',
      }),
    ).toBeUndefined()

    // Official cached levels never leak onto non-catalog custom provider models.
    expect(
      resolveProviderEffortOption({
        harnessId: 'antigravity',
        providerView: { providerId: 'relay', protocol: 'gemini', model: 'claude-opus-5-5' },
        providerRecord: relayProvider,
        knownLevels: officialCachedLevels,
        fallbackOption: undefined,
        pickedValue: 'high',
      }),
    ).toBeUndefined()

    // Official Antigravity sessions (`providerView: null`) keep fallbackOption untouched.
    const officialFallback: SelectConfigOption = {
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      value: 'high',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ],
    }
    expect(
      resolveProviderEffortOption({
        harnessId: 'antigravity',
        providerView: null,
        providerRecord: undefined,
        knownLevels: officialCachedLevels,
        fallbackOption: officialFallback,
        pickedValue: undefined,
      }),
    ).toBe(officialFallback)
  })

  it('groups provider-listed Antigravity effort-suffixed models and resolves their thought_level catalog (#12234)', () => {
    const model = (id: string, name: string) => ({
      id,
      name,
      enabled: true,
      contextWindow: null,
      price: null,
      source: 'synced' as const,
    })
    const models = [
      model('omnigravity/gemini-4-neon-high', 'Gemini Neon (High)'),
      model('omnigravity/gemini-4-neon-xhigh', 'Gemini Neon (XHigh)'),
      model('omnigravity/gemini-4-neon-medium', 'Gemini Neon (Medium)'),
      model('omnigravity/gemini-4-neon-low', 'Gemini Neon (Low)'),
      model('omnigravity/gemini-4-helium-high', 'Gemini Helium (High)'),
      model('omnigravity/gemini-4-helium-low', 'Gemini Helium (Low)'),
      model('omnigravity/gemini-4-carbon-high', 'Gemini Carbon (High)'),
      model('omnigravity/claude-opus-5-5', 'Claude Opus'),
    ]

    const grouped = groupAntigravityProviderModels(models)
    expect(
      grouped.map((m) => ({
        id: m.id,
        name: m.name,
        levels: (m as { reasoningLevels?: readonly string[] }).reasoningLevels,
      })),
    ).toEqual([
      {
        id: 'omnigravity/gemini-4-neon-medium',
        name: 'Gemini Neon',
        levels: ['low', 'medium', 'high', 'xhigh'],
      },
      {
        id: 'omnigravity/gemini-4-helium-high',
        name: 'Gemini Helium',
        levels: ['low', 'high'],
      },
      {
        id: 'omnigravity/gemini-4-carbon-high',
        name: 'Gemini Carbon (High)',
        levels: undefined,
      },
      {
        id: 'omnigravity/claude-opus-5-5',
        name: 'Claude Opus',
        levels: undefined,
      },
    ])

    // Keeps the active variant as the representative when a legacy session/favorite names -high.
    const withActive = groupAntigravityProviderModels(models, 'omnigravity/gemini-4-neon-high')
    expect(withActive[0]?.id).toBe('omnigravity/gemini-4-neon-high')
    expect(withActive[0]?.name).toBe('Gemini Neon')

    // Mixing the bare base ID with suffixed variants cancels agy grouping.
    const mixed = [...models, model('omnigravity/gemini-4-neon', 'Gemini Neon')]
    expect(antigravityListedEffortGroup(mixed, 'omnigravity/gemini-4-neon-high')).toBeNull()
    expect(groupAntigravityProviderModels(mixed).map((m) => m.id)).toContain(
      'omnigravity/gemini-4-neon-high',
    )
    expect(groupAntigravityProviderModels(mixed).map((m) => m.id)).toContain(
      'omnigravity/gemini-4-neon-low',
    )

    // resolveProviderEffortOption exposes the grouped thought_level choices and preserves suffixed default.
    const resolved = resolveProviderEffortOption({
      harnessId: 'antigravity',
      providerView: {
        providerId: 'magpie',
        protocol: 'chat',
        model: 'omnigravity/gemini-4-neon-high',
      },
      providerRecord: { models },
      knownLevels: undefined,
      fallbackOption: undefined,
      pickedValue: undefined,
    })
    expect(resolved).toEqual({
      id: 'thought_level',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: 'high',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Xhigh' },
      ],
    })

    // Non-Antigravity harnesses do not collapse provider-listed suffixed models.
    const providerSelection = { models }
    expect(offeredProviderModelsForHarness('claude-code', providerSelection)).toHaveLength(
      models.length,
    )
    expect(offeredProviderModelsForHarness('antigravity', providerSelection)).toHaveLength(4)
  })

  it('exposes thought_level effort selection for custom-provider Goose models before starting (#12113)', () => {
    expect(providerEffortOptionId('goose')).toBe('thought_level')

    expect(
      providerModelEffortLevels('goose', {
        id: 'o3',
        reasoning: true,
      }),
    ).toEqual(['off', 'low', 'medium', 'high', 'max'])

    expect(
      providerModelEffortLevels('goose', {
        id: 'claude-opus-4-6',
        reasoning: true,
        reasoningLevels: ['none', 'low', 'high', 'xhigh'],
      }),
    ).toEqual(['off', 'low', 'high', 'max'])

    expect(
      providerModelEffortLevels('goose', {
        id: 'gpt-4o-mini',
        reasoning: false,
        reasoningLevels: ['low', 'high'],
      }),
    ).toEqual([])

    expect(providerModelEffortLevels('goose', { id: 'unspecified-model' })).toEqual([])

    const built = buildProviderEffortOption('goose', {
      id: 'o3',
      reasoning: true,
    })
    expect(built).toEqual({
      id: 'thought_level',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: 'medium',
      choices: [
        { value: 'off', name: 'Off' },
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'max', name: 'Max' },
      ],
    })

    const magpieProvider = {
      models: [
        {
          id: 'o3',
          name: 'o3',
          contextWindow: null,
          price: null,
          enabled: true,
          source: 'custom' as const,
          reasoning: true,
        },
        {
          id: 'gpt-4o-mini',
          name: 'GPT-4o mini',
          contextWindow: null,
          price: null,
          enabled: true,
          source: 'custom' as const,
          reasoning: false,
        },
      ],
    }

    // Before session start (no sessionConfig, no knownLevels), effort is available and honors picks/memory.
    const preStart = resolveProviderEffortOption({
      harnessId: 'goose',
      providerView: { providerId: 'magpie', protocol: 'chat', model: 'o3' },
      providerRecord: magpieProvider,
      knownLevels: undefined,
      fallbackOption: undefined,
      pickedValue: 'high',
    })
    expect(preStart).toEqual({
      id: 'thought_level',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: 'high',
      choices: [
        { value: 'off', name: 'Off' },
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'max', name: 'Max' },
      ],
    })

    const remembered = resolveProviderEffortOption({
      harnessId: 'goose',
      providerView: { providerId: 'magpie', protocol: 'chat', model: 'o3' },
      providerRecord: magpieProvider,
      knownLevels: undefined,
      fallbackOption: undefined,
      pickedValue: undefined,
      rememberedEfforts: { [encodeProviderModelChoice('magpie', 'o3')]: 'max' },
    })
    expect(remembered?.id).toBe('thought_level')
    expect(remembered?.value).toBe('max')

    // Non-reasoning model hides effort selection.
    expect(
      resolveProviderEffortOption({
        harnessId: 'goose',
        providerView: { providerId: 'magpie', protocol: 'chat', model: 'gpt-4o-mini' },
        providerRecord: magpieProvider,
        knownLevels: undefined,
        fallbackOption: undefined,
        pickedValue: 'high',
      }),
    ).toBeUndefined()

    // Live sessionConfig still takes precedence once the Goose session starts.
    const liveOption: SelectConfigOption = {
      id: 'thinking_effort',
      name: 'Thinking effort',
      category: 'thought_level',
      type: 'select',
      value: 'low',
      choices: [
        { value: 'off', name: 'Off' },
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ],
    }
    expect(
      resolveProviderEffortOption({
        harnessId: 'goose',
        providerView: { providerId: 'magpie', protocol: 'chat', model: 'o3' },
        providerRecord: magpieProvider,
        knownLevels: undefined,
        fallbackOption: undefined,
        pickedValue: 'max',
        sessionConfig: [liveOption],
      }),
    ).toEqual(liveOption)
  })
})
