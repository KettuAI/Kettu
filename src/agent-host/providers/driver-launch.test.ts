// The model API a session of Cline or ZCode starts with: the endpoint, key and headers it is
// handed in memory or in a private file, and the auth scheme and headers the provider declared.

import { describe, expect, it } from 'vitest'
import { resolveProviderRoute } from '@shared/agent-providers'
import type { ModelProvider } from '@shared/providers'
import type { HarnessId } from '@shared/thread'
import { buildSessionProviderLaunch } from './adapters'

const KEY = 'sk-test-key-0123456789'

function provider(overrides: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id: 'example',
    name: 'Example',
    icon: 'custom',
    kind: 'custom',
    presetId: null,
    followPresetUpdates: false,
    endpoints: { chat: 'https://api.example.com/v1' },
    authKind: 'bearer',
    headers: {},
    isLocal: false,
    key: { set: true, last4: '6789' },
    currency: null,
    balanceSpec: null,
    balance: null,
    budget: null,
    models: [
      {
        id: 'model-a',
        name: 'Model A',
        contextWindow: 200_000,
        maxOutputTokens: 16_000,
        reasoning: true,
        price: null,
        enabled: true,
        source: 'custom',
      },
      { id: 'model-b', contextWindow: null, price: null, enabled: true, source: 'custom' },
      { id: 'model-off', contextWindow: null, price: null, enabled: false, source: 'custom' },
    ],
    status: { state: 'connected', checkedAt: 1, latencyMs: 10, error: null },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as ModelProvider
}

function launch(
  harnessId: HarnessId,
  protocol: 'chat' | 'responses' | 'anthropic' | 'gemini',
  baseUrl: string,
  overrides: Partial<ModelProvider> = {},
  apiKey: string | null = KEY,
) {
  return buildSessionProviderLaunch({
    harnessId,
    provider: provider(overrides),
    binding: { providerId: 'example', mainModel: 'model-a' },
    protocol,
    model: 'model-a',
    baseUrl,
    apiKey,
  })
}

describe('Cline on a model API', () => {
  it('maps each protocol to the SDK provider and the address its client joins its path to', () => {
    const chat = launch('cline', 'chat', 'https://api.example.com/v1').clineProvider
    expect(chat).toMatchObject({
      providerId: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      apiKey: KEY,
      model: 'model-a',
    })
    expect(launch('cline', 'responses', 'https://api.example.com/v1').clineProvider).toMatchObject({
      providerId: 'openai-native',
      baseUrl: 'https://api.example.com/v1',
    })
    // Its Anthropic client joins `/messages` to the address, so the version has to be in it.
    expect(launch('cline', 'anthropic', 'https://api.example.com').clineProvider).toMatchObject({
      providerId: 'anthropic',
      baseUrl: 'https://api.example.com/v1',
    })
    expect(
      launch('cline', 'gemini', 'https://api.example.com/v1beta/').clineProvider,
    ).toMatchObject({ providerId: 'gemini', baseUrl: 'https://api.example.com/v1beta' })
  })

  it('offers the enabled models with what the provider knows of them, in memory only', () => {
    const spec = launch('cline', 'chat', 'https://api.example.com/v1')

    expect(spec.env).toEqual({})
    expect(spec.files).toBeUndefined()
    expect(spec.clineProvider?.models).toEqual([
      {
        id: 'model-a',
        name: 'Model A',
        contextWindow: 200_000,
        maxTokens: 16_000,
        reasoning: true,
        images: true,
      },
      { id: 'model-b', name: 'model-b', reasoning: false, images: true },
    ])
  })

  it('sends the provider’s auth scheme and headers as declared', () => {
    const headers = { 'X-Team': 'blue' }
    const xKey = launch('cline', 'chat', 'https://api.example.com/v1', {
      authKind: 'x-api-key',
      headers,
    }).clineProvider
    expect(xKey?.headers).toEqual({ 'X-Team': 'blue', 'x-api-key': KEY })
    const bearerOnAnthropic = launch('cline', 'anthropic', 'https://api.example.com/v1', {
      authKind: 'bearer',
    }).clineProvider
    expect(bearerOnAnthropic?.headers).toEqual({ Authorization: `Bearer ${KEY}` })
    // A header the provider names itself is kept as it is.
    const named = launch('cline', 'chat', 'https://api.example.com/v1', {
      authKind: 'x-api-key',
      headers: { 'X-Api-Key': 'mine' },
    }).clineProvider
    expect(named?.headers).toEqual({ 'X-Api-Key': 'mine' })
  })

  it('hands the SDK a placeholder for a provider with no key, which it refuses to start without', () => {
    const spec = launch(
      'cline',
      'chat',
      'http://127.0.0.1:9/v1',
      { authKind: 'none', isLocal: true },
      null,
    )
    expect(spec.clineProvider?.apiKey).toBe('local-no-key')
    expect(spec.clineProvider?.headers).toEqual({})
  })

  it('takes every protocol directly', () => {
    const endpoints = {
      chat: 'https://a.example/v1',
      responses: 'https://a.example/v1',
      anthropic: 'https://a.example',
      gemini: 'https://a.example/v1beta',
    }
    for (const only of ['chat', 'responses', 'anthropic', 'gemini'] as const) {
      expect(
        resolveProviderRoute('cline', {
          endpoints: { [only]: endpoints[only] },
          headers: { A: 'b' },
        }),
      ).toEqual({ kind: 'direct', protocol: only })
    }
  })
})

describe('ZCode on a model API', () => {
  it('names the wire protocol of its provider file and keeps the key in the file’s payload only', () => {
    for (const [protocol, api] of [
      ['chat', 'openai-chat-completions'],
      ['responses', 'openai-responses'],
      ['anthropic', 'anthropic-messages'],
    ] as const) {
      const spec = launch('zcode', protocol, 'https://api.example.com/v1')
      expect(spec.zcodeProvider).toMatchObject({
        api,
        baseUrl: 'https://api.example.com/v1',
        apiKey: KEY,
        model: 'model-a',
      })
      expect(JSON.stringify({ ...spec, zcodeProvider: undefined })).not.toContain(KEY)
    }
  })

  it('lists the enabled models, and adds an x-api-key header ZCode would not send itself', () => {
    const spec = launch('zcode', 'chat', 'https://api.example.com/v1', {
      authKind: 'x-api-key',
      headers: { 'X-Team': 'blue' },
    })
    expect(spec.zcodeProvider?.models).toEqual([
      { id: 'model-a', name: 'Model A' },
      { id: 'model-b', name: 'model-b' },
    ])
    expect(spec.zcodeProvider?.headers).toEqual({ 'X-Team': 'blue', 'x-api-key': KEY })
    // On the Anthropic protocol it sends the key as `x-api-key` itself.
    const anthropic = launch('zcode', 'anthropic', 'https://api.example.com/v1', {
      authKind: 'x-api-key',
    })
    expect(anthropic.zcodeProvider?.headers).toEqual({})
  })

  it('has no Gemini endpoint, so a Gemini provider reaches it through the bridge', () => {
    expect(() => launch('zcode', 'gemini', 'https://api.example.com/v1beta')).toThrow()
    const route = resolveProviderRoute('zcode', {
      endpoints: { gemini: 'https://api.example.com/v1beta' },
    })
    expect(route).toMatchObject({ kind: 'convert', agentProtocol: 'chat' })
  })
})
