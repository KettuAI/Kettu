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
    listComplete?: boolean
  } = {},
) {
  const state = {
    agents: ['claude-code', 'codex'] as AgentId[],
    providers: options.providers ?? [],
    bound: { ...options.bound } as Partial<Record<AgentId, string[]>>,
    decided: options.decided === undefined ? ({} as DecidedProviders) : options.decided,
    keysLoaded: true,
    listComplete: options.listComplete ?? true,
    told: [] as string[],
    logged: [] as string[],
    /** Runs while an agent is being given its providers. */
    binding: (() => Promise.resolve()) as (agentId: AgentId) => Promise<void>,
  }
  const rebind = (change: (ids: string[]) => string[]) => {
    for (const [id, ids] of Object.entries(state.bound))
      state.bound[id as AgentId] = change(ids ?? [])
  }
  const autoBind = new ProviderAutoBind({
    agentIds: () => state.agents,
    harnessOf: (agentId) => (agentId === 'codex' ? 'codex' : 'claude-code'),
    keysLoaded: () => state.keysLoaded,
    providers: () => state.providers,
    listComplete: () => state.listComplete,
    trustList: () => {
      state.listComplete = true
    },
    allBound: () => Object.values(state.bound).flatMap((ids) => ids ?? []),
    unbind: async (providerId) => rebind((ids) => ids.filter((id) => id !== providerId)),
    boundTo: (agentId) => state.bound[agentId] ?? [],
    bind: async (agentId, ids) => {
      await state.binding(agentId)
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
      state.logged.push(message)
    },
  })
  /** As the library and the agents' settings do it: the library announces the change at once. */
  const move = (from: string, to: string, updates: (() => Promise<void> | void)[] = []) =>
    autoBind.moved(
      from,
      to,
      async () => {
        state.providers = state.providers.map((each) => (each.id === from ? provider(to) : each))
        void autoBind.reconcile()
      },
      [...updates, () => rebind((ids) => ids.map((id) => (id === from ? to : id)))],
    )
  const remove = (id: string) => {
    state.providers = state.providers.filter((each) => each.id !== id)
    void autoBind.reconcile()
    return autoBind.removed(id)
  }
  return { state, autoBind, move, remove }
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

  it('leaves a provider that is switched off alone until it is on again (#10041)', async () => {
    for (const decided of [null, {}]) {
      const { state, autoBind } = setup({
        providers: [provider('off', { disabled: true }), provider('glm')],
        decided,
      })
      await autoBind.start()
      expect(state.bound).toEqual({ 'claude-code': ['glm'], codex: ['glm'] })
      expect(state.told).not.toContain('off')

      state.providers = [provider('off'), provider('glm')]
      await autoBind.reconcile()
      expect(state.bound).toEqual({ 'claude-code': ['glm', 'off'], codex: ['glm', 'off'] })

      // Switching it off later takes nothing away.
      state.providers = [provider('off', { disabled: true }), provider('glm')]
      await autoBind.reconcile()
      expect(state.bound.codex).toEqual(['glm', 'off'])
    }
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

  it('keeps each choice under the new id when a provider moves', async () => {
    const { state, autoBind, move, remove } = setup({ providers: [provider('old')] })
    await autoBind.start()
    state.bound.codex = []
    await move('old', 'new')
    await autoBind.reconcile()
    expect(state.bound).toEqual({ 'claude-code': ['new'], codex: [] })
    expect(state.decided).toEqual({ 'claude-code': ['new'], codex: ['new'] })
    await remove('new')
    expect(state.bound).toEqual({ 'claude-code': [], codex: [] })
    expect(state.decided).toEqual({ 'claude-code': [], codex: [] })
  })

  it('goes on after a step of a move fails, and after the move itself does', async () => {
    const { state, autoBind, move } = setup({ providers: [provider('old')] })
    await autoBind.start()
    await move('old', 'new', [() => Promise.reject(new Error('disk full'))])
    expect(state.bound).toEqual({ 'claude-code': ['new'], codex: ['new'] })
    expect(state.logged).toEqual(['Could not update what uses provider old: disk full'])

    const refused = autoBind.moved('new', 'x', () => Promise.reject(new Error('taken')), [])
    await expect(refused).rejects.toThrow('taken')
    expect(state.decided).toEqual({ 'claude-code': ['new'], codex: ['new'] })
    state.providers = [provider('new'), provider('glm')]
    await autoBind.reconcile()
    expect(state.bound.codex).toEqual(['new', 'glm'])
  })

  it.each(['claude-code', 'codex'] as const)(
    'leaves nothing of a provider removed while %s is given it',
    async (during) => {
      const { state, autoBind, remove } = setup({ providers: [provider('gone'), provider('glm')] })
      let removal: Promise<void> | undefined
      state.binding = async (agentId) => {
        if (agentId === during) removal ??= remove('gone')
        await Promise.resolve()
      }
      await autoBind.start()
      await removal
      await autoBind.reconcile()
      expect(state.bound).toEqual({ 'claude-code': ['glm'], codex: ['glm'] })
      expect(state.decided).toEqual({ 'claude-code': ['glm'], codex: ['glm'] })
    },
  )

  it('gives a provider moved while the agents are given it to each of them once', async () => {
    const { state, autoBind, move } = setup({ providers: [provider('old')] })
    let moving: Promise<void> | undefined
    state.binding = async () => {
      moving ??= move('old', 'new')
      await Promise.resolve()
    }
    await autoBind.start()
    await moving
    await autoBind.reconcile()
    expect(state.bound).toEqual({ 'claude-code': ['new'], codex: ['new'] })
  })

  it('drops what is bound to a provider that is gone, only when the list was read', async () => {
    const plugin = 'p0123456789ab-main'
    const bound = { 'claude-code': ['gone', 'glm', plugin] }
    const read = setup({ providers: [provider('glm')], bound })
    await read.autoBind.start()
    expect(read.state.bound['claude-code']).toEqual(['glm', plugin])

    const unread = setup({ bound, listComplete: false })
    await unread.autoBind.start()
    expect(unread.state.bound).toEqual(bound)
    expect(unread.state.listComplete).toBe(false)

    // Nothing to lose, as on the first start: from now on the list is all there is.
    const first = setup({ listComplete: false })
    await first.autoBind.start()
    expect(first.state.listComplete).toBe(true)
  })
})
