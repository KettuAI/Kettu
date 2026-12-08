import { describe, expect, it } from 'vitest'
import { isLoopbackUrl } from './providers'
import {
  checkHarnessProviderCompatibility,
  classifyProviderSwitch,
  decodeProviderModelChoice,
  encodeProviderModelChoice,
  formatContextTokens,
  formatProviderBalance,
  hasNativeHarnessEndpoint,
  supportsModelProviders,
} from './agent-providers'

describe('agent-providers compatibility rules', () => {
  it('prefers native protocol matches and falls back to gateway translation across OpenAI and Anthropic', () => {
    expect(supportsModelProviders('claude-code')).toBe(true)
    expect(supportsModelProviders('codex')).toBe(true)
    expect(supportsModelProviders('opencode')).toBe(true)
    expect(supportsModelProviders('pi')).toBe(true)

    expect(
      checkHarnessProviderCompatibility('claude-code', {
        anthropic: 'https://api.deepseek.com/anthropic',
        chat: 'https://api.deepseek.com/v1',
      }),
    ).toEqual({
      compatible: true,
      protocol: 'anthropic',
      translated: false,
      upstreamProtocol: 'anthropic',
    })

    // OpenAI Chat/Responses-only providers work on Claude Code via gateway translation.
    expect(
      checkHarnessProviderCompatibility('claude-code', {
        chat: 'http://127.0.0.1:3425/v1',
      }),
    ).toEqual({
      compatible: true,
      protocol: 'anthropic',
      translated: true,
      upstreamProtocol: 'chat',
    })
    expect(hasNativeHarnessEndpoint('claude-code', { chat: 'http://127.0.0.1:3425/v1' })).toBeNull()

    expect(
      checkHarnessProviderCompatibility('claude-code', {
        responses: 'https://gateway.internal/v1',
      }),
    ).toEqual({
      compatible: true,
      protocol: 'anthropic',
      translated: true,
      upstreamProtocol: 'responses',
    })

    // Chat-only and Anthropic-only providers work on Codex via gateway translation.
    expect(
      checkHarnessProviderCompatibility('codex', {
        chat: 'https://api.deepseek.com/v1',
      }),
    ).toEqual({
      compatible: true,
      protocol: 'responses',
      translated: true,
      upstreamProtocol: 'chat',
    })

    expect(
      checkHarnessProviderCompatibility('codex', {
        chat: 'https://api.example.com/v1',
        responses: 'https://api.example.com/v1',
      }),
    ).toEqual({
      compatible: true,
      protocol: 'responses',
      translated: false,
      upstreamProtocol: 'responses',
    })
    expect(
      hasNativeHarnessEndpoint('codex', {
        chat: 'https://api.example.com/v1',
        responses: 'https://api.example.com/v1',
      }),
    ).toBe('responses')

    expect(
      checkHarnessProviderCompatibility('opencode', {
        chat: 'https://api.example.com/v1',
      }),
    ).toEqual({
      compatible: true,
      protocol: 'chat',
      translated: false,
      upstreamProtocol: 'chat',
    })

    // Providers with no configured endpoints remain incompatible.
    expect(checkHarnessProviderCompatibility('claude-code', {})).toEqual({
      compatible: false,
      availableProtocols: [],
      supportedProtocols: ['anthropic'],
    })
  })

  it('classifies session provider switches between in-place, same-protocol and handoff', () => {
    // New session with no turns yet always switches in place.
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

    // Same provider switch stays in place.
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
        next: {
          kind: 'provider',
          providerId: 'deepseek',
          protocol: 'anthropic',
          model: 'deepseek-chat',
        },
      }),
    ).toEqual({ kind: 'in-place' })

    // Same-protocol switch without reasoning signature conflict applies next turn.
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
        next: { kind: 'provider', providerId: 'kimi', protocol: 'anthropic', model: 'kimi-k2' },
        currentHasReasoning: false,
      }),
    ).toEqual({ kind: 'same-protocol' })

    // Switching away from a reasoning model to a different provider on Claude Code hands off.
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
        next: { kind: 'provider', providerId: 'kimi', protocol: 'anthropic', model: 'kimi-k2' },
        currentHasReasoning: true,
      }),
    ).toEqual({ kind: 'handoff', reason: 'thinking-format' })

    // Cross-protocol switch always falls back to agent handoff.
    expect(
      classifyProviderSwitch({
        harnessId: 'opencode',
        hasTurns: true,
        current: { kind: 'provider', providerId: 'a', protocol: 'anthropic', model: 'm1' },
        next: { kind: 'provider', providerId: 'b', protocol: 'chat', model: 'm2' },
      }),
    ).toEqual({ kind: 'handoff', reason: 'protocol' })

    // Crossing official subscription boundary on Claude Code / Codex hands off.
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
  })

  it('encodes/decodes provider model values and detects loopback URLs', () => {
    const encoded = encodeProviderModelChoice('deep seek/1', 'deepseek/deepseek-v4')
    expect(decodeProviderModelChoice(encoded)).toEqual({
      providerId: 'deep seek/1',
      modelId: 'deepseek/deepseek-v4',
    })
    expect(decodeProviderModelChoice('plain-model')).toBeNull()

    expect(isLoopbackUrl('http://127.0.0.1:3425')).toBe(true)
    expect(isLoopbackUrl('http://localhost:8080/v1')).toBe(true)
    expect(isLoopbackUrl('https://api.deepseek.com/anthropic')).toBe(false)

    expect(formatContextTokens(128_000)).toBe('128K')
    expect(formatContextTokens(1_000_000)).toBe('1M')
    expect(
      formatProviderBalance({
        total: 82.4,
        currency: 'CNY',
        fetchedAt: 1,
        error: null,
      }),
    ).toBe('¥82.40')
    expect(
      formatProviderBalance({
        total: 12.5,
        currency: 'USD',
        fetchedAt: 1,
        error: null,
      }),
    ).toBe('$12.50')
  })
})
