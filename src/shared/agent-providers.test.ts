import { describe, expect, it } from 'vitest'
import {
  classifyProviderSwitch,
  isProviderConversionEnabled,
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
