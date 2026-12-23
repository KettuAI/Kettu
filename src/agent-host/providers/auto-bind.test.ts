import { describe, expect, it } from 'vitest'
import type { ModelProvider } from '@shared/providers'
import type { AgentId } from '@shared/thread'
import { ProviderAutoBind, type DecidedProviders } from './auto-bind'

function provider(id: string, overrides: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id,
    name: id,
    icon: 'custom',
    kind: 'custom',
    presetId: null,
    followPresetUpdates: false,
    isLocal: false,
    endpoints: { anthropic: `https://${id}.example.com`, chat: `https://${id}.example.com/v1` },
    authKind: 'bearer',
    headers: {},
    key: { set: true, last4: '1234' },
    currency: null,
    balanceSpec: null,
    balance: null,
    budget: null,
    status: { state: 'connected', checkedAt: null, latencyMs: null, error: null },
    models: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function setup(
  options: {
    providers?: ModelProvider[]
    bound?: Partial<Record<AgentId, string[]>>
    decided?: DecidedProviders | null
  } = {},
) {
  const state = {
    agents: ['claude-code', 'codex'] as AgentId[],
    providers: options.providers ?? [],
    bound: { ...options.bound } as Partial<Record<AgentId, string[]>>,
    decided: options.decided === undefined ? ({} as DecidedProviders) : options.decided,
    keysLoaded: true,
    told: [] as string[],
  }
  const autoBind = new ProviderAutoBind({
    agentIds: () => state.agents,
    harnessOf: (agentId) => (agentId === 'codex' ? 'codex' : 'claude-code'),
    keysLoaded: () => state.keysLoaded,
    providers: () => state.providers,
    boundTo: (agentId) => state.bound[agentId] ?? [],
    bind: async (agentId, ids) => {
      state.bound[agentId] = [...(state.bound[agentId] ?? []), ...ids]
    },
    decided: () => state.decided,
    saveDecided: (decided) => {
      state.decided = decided
    },
    turnedOn: async (ids) => {
      state.told.push(...ids)
    },
    log: (message) => {
      throw new Error(message)
    },
  })
  return { state, autoBind }
}

describe('ProviderAutoBind', () => {
  it('leaves a provider of a plugin off until the user turns it on for an agent', async () => {
    const added = provider('p0123456789ab-main')
    const { state, autoBind } = setup({ providers: [added, provider('glm')] })
    await autoBind.start()
    expect(state.bound).toEqual({ 'claude-code': ['glm'], codex: ['glm'] })
    state.bound.codex = ['glm', added.id]
    await autoBind.decide('codex')
    await autoBind.reconcile()
    expect(state.bound).toEqual({ 'claude-code': ['glm'], codex: ['glm', added.id] })
  })

  it('gives an added provider to every agent, and to an agent added later', async () => {
    const { state, autoBind } = setup()
    await autoBind.start()
    state.providers = [provider('glm')]
    await autoBind.reconcile()
    expect(state.bound).toEqual({ 'claude-code': ['glm'], codex: ['glm'] })
    expect(state.told).toEqual([])

    state.agents = [...state.agents, 'claude-code~work' as AgentId]
    await autoBind.reconcile()
    expect(state.bound['claude-code~work' as AgentId]).toEqual(['glm'])
  })

  it('never turns on again what the user turned off for an agent', async () => {
    const { state, autoBind } = setup({ providers: [provider('glm')] })
    await autoBind.start()
    await autoBind.decide('codex')
    state.bound.codex = []
    state.providers = [provider('glm'), provider('kimi')]
    await autoBind.reconcile()
    expect(state.bound).toEqual({ 'claude-code': ['glm', 'kimi'], codex: ['kimi'] })
  })

  it('waits for a key, and for the user to confirm one entered for another address', async () => {
    const { state, autoBind } = setup({
      providers: [
        provider('no-key', { key: { set: false, last4: null } }),
        provider('held', { key: { set: true, last4: '1234', unconfirmed: true } }),
        provider('local', {
          isLocal: true,
          authKind: 'none',
          key: { set: false, last4: null },
        }),
      ],
    })
    await autoBind.start()
    expect(state.bound.codex).toEqual(['local'])
    state.providers = [provider('no-key')]
    await autoBind.reconcile()
    expect(state.bound.codex).toEqual(['local', 'no-key'])
  })

  it('does nothing before the files and the saved keys are read', async () => {
    const { state, autoBind } = setup({ providers: [provider('glm')], decided: null })
    await autoBind.reconcile()
    state.keysLoaded = false
    await autoBind.start()
    expect(state.bound).toEqual({})
    expect(state.decided).toBeNull()
  })

  it('on the first start after an update, turns on only what no agent used and says so', async () => {
    const { state, autoBind } = setup({
      providers: [provider('used'), provider('unused')],
      bound: { 'claude-code': ['used'] },
      decided: null,
    })
    await autoBind.start()
    expect(state.bound).toEqual({ 'claude-code': ['used', 'unused'], codex: ['unused'] })
    expect(state.told).toEqual(['unused'])
    await autoBind.reconcile()
    expect(state.bound.codex).toEqual(['unused'])
  })

  it('keeps the choice under the new id when a provider moves', async () => {
    const { state, autoBind } = setup({ providers: [provider('old')] })
    await autoBind.start()
    state.bound = {}
    state.providers = [provider('new')]
    autoBind.moved('old', 'new')
    await autoBind.reconcile()
    expect(state.bound).toEqual({})
    autoBind.removed('new')
    expect(state.decided).toEqual({ 'claude-code': [], codex: [] })
  })
})
