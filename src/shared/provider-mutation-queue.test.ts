import { describe, expect, it } from 'vitest'
import type { AgentProvidersConfig } from './agent-providers'
import {
  HostMutationQueue,
  applyAgentOfficialDisabled,
  applyAgentProviderBindingPatch,
  applyAgentProviderToggle,
  applyProviderModelAdd,
  applyProviderModelDelete,
  applyProviderModelToggle,
  applyProviderModelUpsert,
  applyProviderModelsBatchInvert,
  applyProviderModelsBatchSet,
  applyProviderPatchOptimistic,
  mergeAgentProviderSelections,
  planAgentProviderToggleRpc,
} from './provider-mutation-queue'
import type { ModelProvider, ProviderModel } from './providers'

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeModel(overrides: Partial<ProviderModel> & { id: string }): ProviderModel {
  return {
    contextWindow: 128_000,
    price: null,
    enabled: false,
    source: 'preset',
    ...overrides,
  }
}

function makeProvider(overrides: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id: 'prov-1',
    name: 'Provider One',
    icon: 'custom',
    kind: 'custom',
    presetId: null,
    followPresetUpdates: false,
    isLocal: false,
    endpoints: { chat: 'https://api.example.com/v1' },
    authKind: 'bearer',
    headers: {},
    key: { set: true, last4: '1234' },
    currency: null,
    balanceSpec: null,
    balance: null,
    budget: null,
    status: { state: 'connected', checkedAt: 1, latencyMs: 10, error: null },
    models: [
      makeModel({ id: 'model-a', enabled: false }),
      makeModel({ id: 'model-b', enabled: false }),
      makeModel({ id: 'model-c', enabled: true }),
    ],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

describe('HostMutationQueue for agent provider bindings', () => {
  it('preserves both Provider A and Provider B when toggled on rapidly over a slow remote network', async () => {
    const store = new Map<string, AgentProvidersConfig>([['claude-code', { bindings: [] }]])
    const pendingHistory: Readonly<Record<string, number>>[] = []
    const queue = new HostMutationQueue<AgentProvidersConfig>({
      getBaseline: (_host, agentId) => store.get(agentId) ?? { bindings: [] },
      onStateChange: (_host, agentId, next) => {
        store.set(agentId, next)
      },
      onPendingChange: (_host, _agentId, counts) => {
        pendingHistory.push(counts)
      },
    })

    const rpcCalls: {
      plan: ReturnType<typeof planAgentProviderToggleRpc>
      deferred: Deferred<AgentProvidersConfig>
    }[] = []

    const toggle = (providerId: string, enabled: boolean) =>
      queue.enqueue('remote-host', 'claude-code', {
        itemKey: providerId,
        initialBaseline: { bindings: [] },
        applyOptimistic: (base) => applyAgentProviderToggle(base, providerId, enabled),
        execute: (base) => {
          const plan = planAgentProviderToggleRpc(base ?? { bindings: [] }, providerId, enabled)
          const deferred = createDeferred<AgentProvidersConfig>()
          rpcCalls.push({ plan, deferred })
          return deferred.promise
        },
      })

    const first = toggle('prov-a', true)
    const second = toggle('prov-b', true)

    // Optimistic state shows both bindings immediately, while only the first RPC is in flight.
    expect(store.get('claude-code')?.bindings.map((b) => b.providerId)).toEqual([
      'prov-a',
      'prov-b',
    ])
    expect(queue.pendingCounts('remote-host', 'claude-code')).toEqual({ 'prov-a': 1, 'prov-b': 1 })
    expect(rpcCalls).toHaveLength(1)
    expect(rpcCalls[0]!.plan).toEqual({
      kind: 'setSelected',
      selections: [{ providerId: 'prov-a' }],
    })

    // First RPC settles on the slow remote host; second RPC now builds from [prov-a].
    rpcCalls[0]!.deferred.resolve({ bindings: [{ providerId: 'prov-a', mainModel: 'm-a' }] })
    await first

    expect(rpcCalls).toHaveLength(2)
    expect(rpcCalls[1]!.plan).toEqual({
      kind: 'setSelected',
      selections: [
        {
          providerId: 'prov-a',
          mainModel: 'm-a',
          fastModel: null,
          subagentModel: null,
          contextWindow: null,
        },
        { providerId: 'prov-b' },
      ],
    })
    // Provider B stays optimistically on without flickering while its RPC is in flight.
    expect(store.get('claude-code')?.bindings.map((b) => b.providerId)).toEqual([
      'prov-a',
      'prov-b',
    ])
    expect(queue.pendingCounts('remote-host', 'claude-code')).toEqual({ 'prov-b': 1 })

    rpcCalls[1]!.deferred.resolve({
      bindings: [
        { providerId: 'prov-a', mainModel: 'm-a' },
        { providerId: 'prov-b', mainModel: 'm-b' },
      ],
    })
    await second

    expect(store.get('claude-code')?.bindings.map((b) => b.providerId)).toEqual([
      'prov-a',
      'prov-b',
    ])
    expect(queue.pendingCounts('remote-host', 'claude-code')).toEqual({})
    expect(pendingHistory[pendingHistory.length - 1]).toEqual({})
  })

  it('handles rapid alternating enable and disable toggles without stale overwrites', async () => {
    const store = new Map<string, AgentProvidersConfig>([
      ['claude-code', { bindings: [{ providerId: 'prov-a' }] }],
    ])
    const queue = new HostMutationQueue<AgentProvidersConfig>({
      getBaseline: (_host, agentId) => store.get(agentId) ?? { bindings: [] },
      onStateChange: (_host, agentId, next) => {
        store.set(agentId, next)
      },
    })

    const plans: ReturnType<typeof planAgentProviderToggleRpc>[] = []
    const gates: Deferred<void>[] = []
    let serverConfig: AgentProvidersConfig = { bindings: [{ providerId: 'prov-a' }] }

    const toggle = (providerId: string, enabled: boolean) =>
      queue.enqueue('remote-host', 'claude-code', {
        itemKey: providerId,
        applyOptimistic: (base) => applyAgentProviderToggle(base, providerId, enabled),
        execute: async (base) => {
          const plan = planAgentProviderToggleRpc(base ?? { bindings: [] }, providerId, enabled)
          plans.push(plan)
          const gate = createDeferred<void>()
          gates.push(gate)
          await gate.promise
          if (plan.kind === 'disconnect') {
            serverConfig = {
              bindings: serverConfig.bindings.filter((b) => b.providerId !== plan.providerId),
            }
          } else if (plan.kind === 'setSelected') {
            serverConfig = {
              bindings: plan.selections.map((s) => ({ providerId: s.providerId })),
            }
          } else {
            serverConfig = {
              bindings: serverConfig.bindings.map((b) =>
                b.providerId === plan.binding.providerId ? { ...b, convert: true } : b,
              ),
            }
          }
          return serverConfig
        },
      })

    // Rapid sequence: disable A -> enable B -> re-enable A -> disable B.
    const p1 = toggle('prov-a', false)
    const p2 = toggle('prov-b', true)
    const p3 = toggle('prov-a', true)
    const p4 = toggle('prov-b', false)

    expect(store.get('claude-code')?.bindings.map((b) => b.providerId)).toEqual(['prov-a'])

    for (let i = 0; i < 4; i++) {
      // Wait a microtask so the next queued step registers its gate.
      await Promise.resolve()
      gates[i]!.resolve(undefined)
      await Promise.resolve()
    }
    await Promise.all([p1, p2, p3, p4])

    expect(plans).toEqual([
      { kind: 'disconnect', providerId: 'prov-a' },
      { kind: 'setSelected', selections: [{ providerId: 'prov-b' }] },
      {
        kind: 'setSelected',
        selections: [
          {
            providerId: 'prov-b',
            fastModel: null,
            subagentModel: null,
            contextWindow: null,
          },
          { providerId: 'prov-a' },
        ],
      },
      { kind: 'disconnect', providerId: 'prov-b' },
    ])
    expect(store.get('claude-code')?.bindings.map((b) => b.providerId)).toEqual(['prov-a'])
  })

  it('rolls back only the failed provider toggle when the first RPC fails and the second succeeds', async () => {
    const store = new Map<string, AgentProvidersConfig>([['claude-code', { bindings: [] }]])
    const queue = new HostMutationQueue<AgentProvidersConfig>({
      getBaseline: (_host, agentId) => store.get(agentId) ?? { bindings: [] },
      onStateChange: (_host, agentId, next) => {
        store.set(agentId, next)
      },
    })

    const calls: Deferred<AgentProvidersConfig>[] = []
    const sentPlans: ReturnType<typeof planAgentProviderToggleRpc>[] = []

    const toggle = (providerId: string, enabled: boolean) =>
      queue.enqueue('remote-host', 'claude-code', {
        itemKey: providerId,
        applyOptimistic: (base) => applyAgentProviderToggle(base, providerId, enabled),
        execute: (base) => {
          sentPlans.push(planAgentProviderToggleRpc(base ?? { bindings: [] }, providerId, enabled))
          const d = createDeferred<AgentProvidersConfig>()
          calls.push(d)
          return d.promise
        },
      })

    const pA = toggle('prov-a', true)
    const pB = toggle('prov-b', true)

    expect(store.get('claude-code')?.bindings.map((b) => b.providerId)).toEqual([
      'prov-a',
      'prov-b',
    ])

    // First RPC (prov-a) fails.
    calls[0]!.reject(new Error('Provider A rejected'))
    await expect(pA).rejects.toThrow('Provider A rejected')

    // Only prov-a is rolled back; prov-b stays projected and executes against the clean [] baseline.
    expect(store.get('claude-code')?.bindings.map((b) => b.providerId)).toEqual(['prov-b'])
    expect(sentPlans[1]).toEqual({
      kind: 'setSelected',
      selections: [{ providerId: 'prov-b' }],
    })

    calls[1]!.resolve({ bindings: [{ providerId: 'prov-b' }] })
    await pB

    expect(store.get('claude-code')?.bindings.map((b) => b.providerId)).toEqual(['prov-b'])
  })

  it('preserves the first succeeded provider toggle when the second RPC fails', async () => {
    const store = new Map<string, AgentProvidersConfig>([['claude-code', { bindings: [] }]])
    const queue = new HostMutationQueue<AgentProvidersConfig>({
      getBaseline: (_host, agentId) => store.get(agentId) ?? { bindings: [] },
      onStateChange: (_host, agentId, next) => {
        store.set(agentId, next)
      },
    })

    const calls: Deferred<AgentProvidersConfig>[] = []

    const toggle = (providerId: string, enabled: boolean) =>
      queue.enqueue('remote-host', 'claude-code', {
        itemKey: providerId,
        applyOptimistic: (base) => applyAgentProviderToggle(base, providerId, enabled),
        execute: () => {
          const d = createDeferred<AgentProvidersConfig>()
          calls.push(d)
          return d.promise
        },
      })

    const pA = toggle('prov-a', true)
    const pB = toggle('prov-b', true)

    calls[0]!.resolve({ bindings: [{ providerId: 'prov-a' }] })
    await pA

    calls[1]!.reject(new Error('Provider B failed'))
    await expect(pB).rejects.toThrow('Provider B failed')

    expect(store.get('claude-code')?.bindings.map((b) => b.providerId)).toEqual(['prov-a'])
  })

  it('rejects stale out-of-order single-item and host-wide agent config reads', async () => {
    const store = new Map<string, AgentProvidersConfig>([['claude-code', { bindings: [] }]])
    const queue = new HostMutationQueue<AgentProvidersConfig>({
      getBaseline: (_host, agentId) => store.get(agentId) ?? { bindings: [] },
      onStateChange: (_host, agentId, next) => {
        store.set(agentId, next)
      },
    })

    // Start a host-wide listAll read and a single-item get read before mutations.
    const bulkBefore = queue.beginHostRead('remote-host')
    const singleBefore = queue.beginRead('remote-host', 'claude-code')

    const d1 = createDeferred<AgentProvidersConfig>()
    const p1 = queue.enqueue('remote-host', 'claude-code', {
      applyOptimistic: (base) => applyAgentProviderToggle(base, 'prov-a', true),
      execute: () => d1.promise,
    })

    // Mid-flight event triggers another get read that resolves with [prov-a] later.
    const singleMid = queue.beginRead('remote-host', 'claude-code')
    d1.resolve({ bindings: [{ providerId: 'prov-a' }] })
    await p1

    const d2 = createDeferred<AgentProvidersConfig>()
    const p2 = queue.enqueue('remote-host', 'claude-code', {
      applyOptimistic: (base) => applyAgentProviderToggle(base, 'prov-b', true),
      execute: () => d2.promise,
    })
    d2.resolve({ bindings: [{ providerId: 'prov-a' }, { providerId: 'prov-b' }] })
    await p2

    // Earlier reads arrive out of order after both toggles committed: none may revert state.
    expect(queue.applyRead('remote-host', 'claude-code', singleBefore, { bindings: [] })).toBe(
      false,
    )
    expect(
      queue.applyRead('remote-host', 'claude-code', singleMid, {
        bindings: [{ providerId: 'prov-a' }],
      }),
    ).toBe(false)
    const mergedBulk = queue.mergeHostReadMap(
      'remote-host',
      bulkBefore,
      { 'claude-code': store.get('claude-code') },
      {
        'claude-code': { bindings: [] },
        codex: { bindings: [{ providerId: 'prov-c' }] },
      },
    )
    expect(mergedBulk).toEqual({
      'claude-code': { bindings: [{ providerId: 'prov-a' }, { providerId: 'prov-b' }] },
      codex: { bindings: [{ providerId: 'prov-c' }] },
    })

    // Out-of-order idle reads: read #2 arrives before read #1, so read #1 is rejected.
    const idleRead1 = queue.beginRead('remote-host', 'claude-code')
    const idleRead2 = queue.beginRead('remote-host', 'claude-code')
    expect(
      queue.applyRead('remote-host', 'claude-code', idleRead2, {
        bindings: [{ providerId: 'prov-a' }, { providerId: 'prov-b' }, { providerId: 'prov-c' }],
      }),
    ).toBe(true)
    expect(
      queue.applyRead('remote-host', 'claude-code', idleRead1, {
        bindings: [{ providerId: 'prov-a' }],
      }),
    ).toBe(false)
    expect(store.get('claude-code')?.bindings.map((b) => b.providerId)).toEqual([
      'prov-a',
      'prov-b',
      'prov-c',
    ])
  })

  it('orders single-item get against host-wide listAll in both directions', () => {
    const store: Partial<Record<string, AgentProvidersConfig>> = {
      'claude-code': { bindings: [] },
    }
    const queue = new HostMutationQueue<AgentProvidersConfig>({
      getBaseline: (_host, agentId) => store[agentId] ?? { bindings: [] },
      onStateChange: (_host, agentId, next) => {
        store[agentId] = next
      },
    })

    // Case 1: listAll starts first, get finishes first, listAll returns stale snapshot later.
    const bulk1 = queue.beginHostRead('h1')
    const get1 = queue.beginRead('h1', 'claude-code')
    expect(
      queue.applyRead('h1', 'claude-code', get1, { bindings: [{ providerId: 'prov-new' }] }),
    ).toBe(true)
    const merged1 = queue.mergeHostReadMap('h1', bulk1, store, {
      'claude-code': { bindings: [] },
    })
    expect(merged1?.['claude-code']?.bindings.map((b) => b.providerId)).toEqual(['prov-new'])

    // Case 2: get starts first, listAll finishes first, stale get returns later.
    const get2 = queue.beginRead('h1', 'claude-code')
    const bulk2 = queue.beginHostRead('h1')
    const merged2 = queue.mergeHostReadMap('h1', bulk2, store, {
      'claude-code': { bindings: [{ providerId: 'prov-newer' }] },
    })
    expect(merged2?.['claude-code']?.bindings.map((b) => b.providerId)).toEqual(['prov-newer'])
    expect(
      queue.applyRead('h1', 'claude-code', get2, { bindings: [{ providerId: 'prov-stale' }] }),
    ).toBe(false)
  })
})

describe('HostMutationQueue for provider model switches', () => {
  it('preserves rapid consecutive Model A and Model B toggles and batch invert', async () => {
    let current = makeProvider()
    const queue = new HostMutationQueue<ModelProvider>({
      getBaseline: () => current,
      onStateChange: (_host, _id, next) => {
        current = next
      },
    })

    const sentPayloads: ProviderModel[][] = []
    const gates: Deferred<ModelProvider>[] = []

    const mutateModels = (transform: (models: readonly ProviderModel[]) => ProviderModel[]) =>
      queue.enqueue('remote-host', current.id, {
        initialBaseline: current,
        applyOptimistic: (base) => ({ ...base, models: transform(base.models) }),
        execute: (base) => {
          const nextModels = transform(base!.models)
          sentPayloads.push(nextModels)
          const d = createDeferred<ModelProvider>()
          gates.push(d)
          return d.promise
        },
      })

    const pA = mutateModels((m) => applyProviderModelToggle(m, 'model-a', true))
    const pB = mutateModels((m) => applyProviderModelToggle(m, 'model-b', true))
    const pInvert = mutateModels((m) => applyProviderModelsBatchInvert(m, ['model-a', 'model-c']))

    // Optimistic UI reflects all 3 queued transforms: a=false (on->inverted), b=true, c=false.
    expect(current.models.map((m) => [m.id, m.enabled])).toEqual([
      ['model-a', false],
      ['model-b', true],
      ['model-c', false],
    ])
    expect(sentPayloads).toHaveLength(1)
    expect(sentPayloads[0]!.map((m) => [m.id, m.enabled])).toEqual([
      ['model-a', true],
      ['model-b', false],
      ['model-c', true],
    ])

    gates[0]!.resolve({ ...current, models: sentPayloads[0]! })
    await pA

    expect(sentPayloads).toHaveLength(2)
    expect(sentPayloads[1]!.map((m) => [m.id, m.enabled])).toEqual([
      ['model-a', true],
      ['model-b', true],
      ['model-c', true],
    ])

    gates[1]!.resolve({ ...current, models: sentPayloads[1]! })
    await pB

    expect(sentPayloads).toHaveLength(3)
    expect(sentPayloads[2]!.map((m) => [m.id, m.enabled])).toEqual([
      ['model-a', false],
      ['model-b', true],
      ['model-c', false],
    ])

    gates[2]!.resolve({ ...current, models: sentPayloads[2]! })
    await pInvert

    expect(current.models.map((m) => [m.id, m.enabled])).toEqual([
      ['model-a', false],
      ['model-b', true],
      ['model-c', false],
    ])
  })

  it('keeps the succeeded model toggle intact when another queued model toggle fails', async () => {
    let current = makeProvider()
    const queue = new HostMutationQueue<ModelProvider>({
      getBaseline: () => current,
      onStateChange: (_host, _id, next) => {
        current = next
      },
    })

    const calls: Deferred<ModelProvider>[] = []
    const sentPayloads: ProviderModel[][] = []

    const toggleModel = (modelId: string, enabled: boolean) =>
      queue.enqueue('remote-host', current.id, {
        initialBaseline: current,
        applyOptimistic: (base) => ({
          ...base,
          models: applyProviderModelToggle(base.models, modelId, enabled),
        }),
        execute: (base) => {
          const nextModels = applyProviderModelToggle(base!.models, modelId, enabled)
          sentPayloads.push(nextModels)
          const d = createDeferred<ModelProvider>()
          calls.push(d)
          return d.promise
        },
      })

    // First toggle fails, second succeeds -> only first rolls back.
    const p1 = toggleModel('model-a', true)
    const p2 = toggleModel('model-b', true)

    calls[0]!.reject(new Error('Disk full'))
    await expect(p1).rejects.toThrow('Disk full')

    // model-a reverted to false; model-b stays optimistically true and commits on clean baseline.
    expect(current.models.map((m) => [m.id, m.enabled])).toEqual([
      ['model-a', false],
      ['model-b', true],
      ['model-c', true],
    ])
    expect(sentPayloads[1]!.map((m) => [m.id, m.enabled])).toEqual([
      ['model-a', false],
      ['model-b', true],
      ['model-c', true],
    ])

    calls[1]!.resolve({ ...current, models: sentPayloads[1]! })
    await p2

    // Next: third succeeds, fourth fails -> third remains saved.
    const p3 = toggleModel('model-a', true)
    const p4 = toggleModel('model-c', false)

    calls[2]!.resolve({ ...current, models: sentPayloads[2]! })
    await p3

    calls[3]!.reject(new Error('Network error'))
    await expect(p4).rejects.toThrow('Network error')

    expect(current.models.map((m) => [m.id, m.enabled])).toEqual([
      ['model-a', true],
      ['model-b', true],
      ['model-c', true],
    ])
  })

  it('protects mutated providers against stale providers.list reads across dual consumers', async () => {
    let libraryList = [makeProvider({ id: 'prov-1' }), makeProvider({ id: 'prov-2', name: 'Two' })]
    let agentList = [makeProvider({ id: 'prov-1' }), makeProvider({ id: 'prov-2', name: 'Two' })]

    const queue = new HostMutationQueue<ModelProvider>({
      getBaseline: (_host, id) => libraryList.find((p) => p.id === id),
      onStateChange: (_host, _id, next) => {
        libraryList = libraryList.map((p) => (p.id === next.id ? next : p))
        agentList = agentList.map((p) => (p.id === next.id ? next : p))
      },
    })

    // Both stores start providers.list reads before prov-1 is toggled.
    const libraryRead = queue.beginHostRead('remote-host', 'providers')
    const agentRead = queue.beginHostRead('remote-host', 'agent-providers')

    const rpc = createDeferred<ModelProvider>()
    const toggle = queue.enqueue('remote-host', 'prov-1', {
      applyOptimistic: (base) => ({
        ...base,
        models: applyProviderModelToggle(base.models, 'model-a', true),
      }),
      execute: () => rpc.promise,
    })

    rpc.resolve({
      ...libraryList[0]!,
      models: applyProviderModelToggle(libraryList[0]!.models, 'model-a', true),
    })
    await toggle

    // Stale providers.list responses return with prov-1 still having model-a=false and prov-2 renamed.
    const stalePayload = [
      makeProvider({ id: 'prov-1' }),
      makeProvider({ id: 'prov-2', name: 'Two Updated' }),
    ]
    const mergedAgent = queue.mergeHostReadList(
      'remote-host',
      agentRead,
      agentList,
      stalePayload,
      (p) => p.id,
    )
    const mergedLibrary = queue.mergeHostReadList(
      'remote-host',
      libraryRead,
      libraryList,
      stalePayload,
      (p) => p.id,
    )

    // Both independent consumers still update prov-2 while protecting prov-1 from stale rollback.
    expect(mergedAgent).not.toBeNull()
    expect(mergedLibrary).not.toBeNull()
    expect(mergedAgent![0]!.models.find((m) => m.id === 'model-a')?.enabled).toBe(true)
    expect(mergedAgent![1]!.name).toBe('Two Updated')
    expect(mergedLibrary![0]!.models.find((m) => m.id === 'model-a')?.enabled).toBe(true)
    expect(mergedLibrary![1]!.name).toBe('Two Updated')
  })

  it('rejects host list reads invalidated by provider create or remove and does not resurrect removed items', async () => {
    let list = [makeProvider({ id: 'prov-1' })]
    const queue = new HostMutationQueue<ModelProvider>({
      getBaseline: (_host, id) => list.find((p) => p.id === id),
      onStateChange: (_host, _id, next) => {
        list = list.some((p) => p.id === next.id)
          ? list.map((p) => (p.id === next.id ? next : p))
          : [...list, next]
      },
    })

    const readBeforeRemove = queue.beginHostRead('h1', 'providers')
    const rpc = createDeferred<ModelProvider>()
    const inFlightUpdate = queue.enqueue('h1', 'prov-1', {
      applyOptimistic: (base) => ({
        ...base,
        models: applyProviderModelToggle(base.models, 'model-a', true),
      }),
      execute: () => rpc.promise,
    })

    // Provider is removed while the model toggle is in flight.
    queue.recordHostItemRemoved('h1', 'prov-1')
    list = []

    // Late resolution of the old toggle does not resurrect prov-1.
    rpc.resolve(makeProvider({ id: 'prov-1' }))
    await inFlightUpdate
    expect(list).toEqual([])

    // Stale list read started before removal is discarded.
    expect(
      queue.mergeHostReadList(
        'h1',
        readBeforeRemove,
        list,
        [makeProvider({ id: 'prov-1' })],
        (p) => p.id,
      ),
    ).toBeNull()
  })
})

describe('pure state transform helpers', () => {
  it('plans updateBinding when enabling an already-bound provider and merge preserves existing bindings', () => {
    const cfg: AgentProvidersConfig = {
      bindings: [{ providerId: 'prov-a', mainModel: 'm-a', convert: false }],
    }
    expect(planAgentProviderToggleRpc(cfg, 'prov-a', true)).toEqual({
      kind: 'updateBinding',
      binding: { providerId: 'prov-a', convert: true },
    })

    const merged = mergeAgentProviderSelections(
      [{ providerId: 'prov-a', mainModel: 'm-a' }, { providerId: 'prov-b' }],
      [{ providerId: 'prov-c' }],
    )
    expect(merged.map((s) => s.providerId)).toEqual(['prov-a', 'prov-b', 'prov-c'])
  })

  it('projects binding patches, officialDisabled, and model helpers cleanly', () => {
    const cfg: AgentProvidersConfig = {
      bindings: [
        { providerId: 'prov-a', terminal: { enabled: true, backedUp: true } },
        { providerId: 'prov-b' },
      ],
    }
    const patched = applyAgentProviderBindingPatch(cfg, 'prov-b', {
      fastModel: 'fast-1',
      terminal: { enabled: true },
    })
    expect(patched.bindings[0]!.terminal?.enabled).toBe(false)
    expect(patched.bindings[1]!.terminal?.enabled).toBe(true)
    expect(patched.bindings[1]!.fastModel).toBe('fast-1')

    // A provider the agent does not use stays off.
    expect(applyAgentProviderBindingPatch(cfg, 'prov-c', { contextWindow: 1000 })).toBe(cfg)

    const disabledOfficial = applyAgentOfficialDisabled(patched, true)
    expect(disabledOfficial.officialDisabled).toBe(true)
    expect(applyAgentOfficialDisabled(disabledOfficial, false).officialDisabled).toBeUndefined()

    const models = [
      makeModel({ id: 'm1', enabled: false, isNew: true }),
      makeModel({ id: 'm2', enabled: true }),
    ]
    const batched = applyProviderModelsBatchSet(models, ['m1', 'm2'], true)
    expect(batched.map((m) => [m.id, m.enabled, m.isNew, m.userModified])).toEqual([
      ['m1', true, undefined, true],
      ['m2', true, undefined, true],
    ])
    const upserted = applyProviderModelUpsert(batched, makeModel({ id: 'm3', enabled: false }))
    expect(upserted.map((m) => m.id)).toEqual(['m1', 'm2', 'm3'])
    expect(applyProviderModelDelete(upserted, 'm2').map((m) => m.id)).toEqual(['m1', 'm3'])

    // Adding never replaces, and compares ids as written (#9767).
    const added = applyProviderModelAdd(upserted, makeModel({ id: 'M3', name: 'New' }))
    expect(added.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'M3'])
    expect(applyProviderModelAdd(added, makeModel({ id: 'm3', name: 'Over' }))).toEqual(added)

    const optimisticProvider = applyProviderPatchOptimistic(makeProvider(), {
      followPresetUpdates: true,
    })
    expect(optimisticProvider.followPresetUpdates).toBe(true)
  })

  it('settles all queued mutations even when post-success or rollback callbacks throw', async () => {
    let latest = 'v0'
    let throwOnNextStateChange = false
    let throwOnNextPendingChange = false
    const executed: string[] = []
    const queue = new HostMutationQueue<string>({
      getBaseline: () => latest,
      onStateChange: (_host, _id, next) => {
        if (throwOnNextStateChange) {
          throwOnNextStateChange = false
          throw new Error('projection listener boom')
        }
        latest = next
      },
      onPendingChange: () => {
        if (throwOnNextPendingChange) {
          throwOnNextPendingChange = false
          throw new Error('pending listener boom')
        }
      },
    })

    const firstGate = createDeferred<string>()
    const p1 = queue.enqueue('local', 'prov-1', {
      execute: () => {
        executed.push('first')
        return firstGate.promise
      },
    })
    const p2 = queue.enqueue('local', 'prov-1', {
      execute: async (base) => {
        executed.push(`second:${base}`)
        return 'v2'
      },
    })

    throwOnNextStateChange = true
    firstGate.resolve('v1')
    await expect(p1).resolves.toBe('v1')
    await expect(p2).resolves.toBe('v2')
    expect(latest).toBe('v2')
    expect(executed).toEqual(['first', 'second:v1'])

    // Callback failure during error rollback also settles the failed head and runs the next task.
    const failGate = createDeferred<string>()
    const p3 = queue.enqueue('local', 'prov-1', {
      execute: () => {
        executed.push('third')
        return failGate.promise
      },
    })
    const p4 = queue.enqueue('local', 'prov-1', {
      execute: async (base) => {
        executed.push(`fourth:${base}`)
        return 'v4'
      },
    })

    throwOnNextPendingChange = true
    failGate.reject(new Error('rpc failed'))
    await expect(p3).rejects.toThrow('rpc failed')
    await expect(p4).resolves.toBe('v4')
    expect(latest).toBe('v4')
    expect(executed).toEqual(['first', 'second:v1', 'third', 'fourth:v2'])

    // Callback failure during enqueue still starts draining and settles the mutation.
    throwOnNextStateChange = true
    const p5 = queue.enqueue('local', 'prov-1', {
      execute: async (base) => {
        executed.push(`fifth:${base}`)
        return 'v5'
      },
    })
    await expect(p5).resolves.toBe('v5')
    expect(latest).toBe('v5')
    expect(executed).toEqual(['first', 'second:v1', 'third', 'fourth:v2', 'fifth:v4'])
  })
})
