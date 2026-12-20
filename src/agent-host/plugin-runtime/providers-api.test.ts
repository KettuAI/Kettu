import { describe, expect, it } from 'vitest'
import type { ModelProvider } from '@shared/providers'
import { missingPermission } from './call'
import { providersCalls } from './providers-api'

function makeProvider(overrides: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id: 'local-gw',
    name: 'Local Gateway',
    icon: 'local',
    kind: 'local',
    presetId: null,
    isLocal: true,
    endpoints: {
      anthropic: 'http://127.0.0.1:8317',
      chat: 'http://127.0.0.1:8317/v1',
    },
    authKind: 'bearer',
    headers: { 'X-Internal-Secret': 'do-not-leak-header' },
    key: { set: true, last4: '9999' },
    currency: 'USD',
    balanceSpec: { reader: 'custom', url: 'https://secret.example/bal' },
    quotaSpec: { mode: 'auto' },
    balance: null,
    followPresetUpdates: false,
    budget: null,
    models: [
      {
        id: 'claude-sonnet-4-6',
        name: 'Claude Sonnet 4.6',
        enabled: true,
        source: 'synced',
        contextWindow: null,
        price: null,
      },
      {
        id: 'disabled-model',
        name: 'Disabled',
        enabled: false,
        source: 'synced',
        contextWindow: null,
        price: null,
      },
    ],
    status: { state: 'connected', checkedAt: 1_770_000_000_000, latencyMs: 12, error: null },
    createdAt: 1_770_000_000_000,
    updatedAt: 1_770_000_000_000,
    ...overrides,
  }
}

describe('providers.list plugin API', () => {
  it('enforces providers.read permission', () => {
    const calls = providersCalls({ list: () => [] })
    const entry = calls['providers.list']!
    expect(entry.permission).toBe('providers.read')
    expect(missingPermission(entry.permission, [])).toBe('providers.read')
    expect(missingPermission(entry.permission, ['usage.read'])).toBe('providers.read')
    expect(missingPermission(entry.permission, ['providers.read'])).toBeNull()
  })

  it('returns only sanitized provider metadata and never leaks keys, headers, or balances', async () => {
    const provider = makeProvider()
    const calls = providersCalls({ list: () => [provider] })
    const result = await calls['providers.list']!.run(
      { pluginId: 'p1', permissions: ['providers.read'] },
      [],
    )

    expect(result).toEqual([
      {
        id: 'local-gw',
        name: 'Local Gateway',
        kind: 'local',
        presetId: null,
        isLocal: true,
        endpoints: {
          anthropic: 'http://127.0.0.1:8317',
          chat: 'http://127.0.0.1:8317/v1',
        },
        models: ['claude-sonnet-4-6'],
      },
    ])

    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('do-not-leak-header')
    expect(serialized).not.toContain('9999')
    expect(serialized).not.toContain('secret.example')
    expect(serialized).not.toContain('disabled-model')
  })
})
