// Unit tests for #13487: plugin settings `type: "model"` capability filtering for `models.ask`.

import { describe, expect, it } from 'vitest'
import type { ModelProvider } from '@shared/providers'
import {
  allowAgentModelsInPluginSetting,
  isModelAskReadyProvider,
  isPluginModelChoiceSupported,
  modelAskOfferedProviders,
} from './plugin-model-ask'

function provider(overrides: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id: 'openai',
    name: 'OpenAI',
    icon: 'openai',
    kind: 'custom',
    presetId: null,
    followPresetUpdates: false,
    endpoints: { chat: 'https://api.example.com/v1' },
    authKind: 'bearer',
    headers: {},
    isLocal: false,
    key: { set: true, last4: '1234' },
    currency: null,
    balanceSpec: null,
    balance: null,
    budget: null,
    models: [
      {
        id: 'gpt-5-mini',
        name: 'GPT-5 Mini',
        contextWindow: null,
        price: null,
        enabled: true,
        source: 'custom',
      },
    ],
    status: { state: 'connected', checkedAt: 1, latencyMs: 1, error: null },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

describe('plugin model setting models.ask capability filtering (#13487)', () => {
  it('disallows session-only agent models unless the plugin requests sessions.start without models.ask', () => {
    expect(allowAgentModelsInPluginSetting(undefined)).toBe(false)
    expect(allowAgentModelsInPluginSetting([])).toBe(false)
    expect(allowAgentModelsInPluginSetting(['models.ask'])).toBe(false)
    expect(allowAgentModelsInPluginSetting(['models.ask', 'providers.read'])).toBe(false)
    expect(allowAgentModelsInPluginSetting(['models.ask', 'sessions.start'])).toBe(false)
    expect(allowAgentModelsInPluginSetting(['sessions.start'])).toBe(true)
  })

  it('filters out disabled, unconfirmed, keyless non-local providers and non-chat models', () => {
    const readyKeyed = provider({
      id: 'ready',
      models: [
        {
          id: 'gpt-5-mini',
          name: 'GPT-5 Mini',
          contextWindow: null,
          price: null,
          enabled: true,
          source: 'custom',
        },
        {
          id: 'text-embedding-3-large',
          name: 'Embedding',
          contextWindow: null,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
    })
    const localNoKey = provider({
      id: 'local',
      isLocal: true,
      key: { set: false, last4: null },
    })
    const keylessNone = provider({
      id: 'auth-none',
      authKind: 'none',
      key: { set: false, last4: null },
    })
    const disabled = provider({ id: 'disabled', disabled: true })
    const unconfirmed = provider({
      id: 'unconfirmed',
      key: { set: true, last4: '1234', unconfirmed: true },
    })
    const missingKey = provider({ id: 'no-key', key: { set: false, last4: null } })

    expect(isModelAskReadyProvider(readyKeyed)).toBe(true)
    expect(isModelAskReadyProvider(localNoKey)).toBe(true)
    expect(isModelAskReadyProvider(keylessNone)).toBe(true)
    expect(isModelAskReadyProvider(disabled)).toBe(false)
    expect(isModelAskReadyProvider(unconfirmed)).toBe(false)
    expect(isModelAskReadyProvider(missingKey)).toBe(false)

    const offered = modelAskOfferedProviders([
      readyKeyed,
      localNoKey,
      keylessNone,
      disabled,
      unconfirmed,
      missingKey,
    ])
    expect(offered.map((entry) => entry.provider.id)).toEqual(['ready', 'local', 'auth-none'])
    expect(offered[0]!.models.map((m) => m.id)).toEqual(['gpt-5-mini'])
  })

  it('flags saved session-only agent choices and unready/removed providers as unsupported for models.ask', () => {
    const providers = [provider({ id: 'ready' }), provider({ id: 'disabled', disabled: true })]

    expect(isPluginModelChoiceSupported(null, { providers, allowAgents: false })).toBe(true)
    expect(
      isPluginModelChoiceSupported(
        { agent: 'antigravity', model: 'gemini-helium' },
        { providers, allowAgents: false },
      ),
    ).toBe(false)
    expect(
      isPluginModelChoiceSupported(
        { agent: 'codex', model: 'gpt-5-codex' },
        { providers, allowAgents: false },
      ),
    ).toBe(false)
    expect(
      isPluginModelChoiceSupported(
        { provider: 'disabled', model: 'gpt-5-mini' },
        { providers, allowAgents: false },
      ),
    ).toBe(false)
    expect(
      isPluginModelChoiceSupported(
        { provider: 'ready', model: 'gpt-5-mini' },
        { providers, allowAgents: false },
      ),
    ).toBe(true)
    expect(
      isPluginModelChoiceSupported(
        { agent: 'antigravity', model: 'gemini-helium' },
        { providers, allowAgents: true },
      ),
    ).toBe(true)
  })
})
