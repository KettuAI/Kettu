import { describe, expect, it } from 'vitest'
import type {
  MemoryBackendId,
  MemoryProvidersConfig,
  MemoryProvidersUpdate,
  PluginMemoryBackendInfo,
} from './memory'
import {
  applyMemoryProvidersPatch,
  buildDefaultProviderChange,
  buildLayerOverrideChange,
  buildResetLayerProviderChange,
  cloneMemoryProvidersConfig,
  MemoryProvidersQueue,
  memoryProvidersEqual,
} from './memory-providers'
import { BUILTIN_MEMORY_CAPABILITIES, pluginMemoryBackendId } from './plugin-memory'

const BACKEND_A = pluginMemoryBackendId('p0123456789ab', 'mem0')
const BACKEND_B = pluginMemoryBackendId('p111111111111', 'zep')
const BACKEND_C = pluginMemoryBackendId('p222222222222', 'global-only')
const MISSING_A = pluginMemoryBackendId('p333333333333', 'missing-a')

function makeBackend(
  id: `plugin:${string}:${string}`,
  name: string,
  layers: ('global' | 'project' | 'bot')[] = ['global', 'project', 'bot'],
): PluginMemoryBackendInfo {
  const [, pluginId, backendId] = id.split(':')
  return {
    id,
    pluginId: pluginId!,
    backendId: backendId!,
    name,
    layers,
    capabilities: { ...BUILTIN_MEMORY_CAPABILITIES },
    state: 'ready',
  }
}

const BACKENDS: readonly PluginMemoryBackendInfo[] = [
  makeBackend(BACKEND_A, 'Mem0'),
  makeBackend(BACKEND_B, 'Zep'),
  makeBackend(BACKEND_C, 'GlobalOnly', ['global']),
]

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('memory-providers pure patch builders', () => {
  it('merges incremental patches without clobbering untouched fields', () => {
    const base: MemoryProvidersConfig = {
      defaultBackend: BACKEND_A,
      layerOverrides: { global: BACKEND_B, project: 'builtin' },
    }
    expect(applyMemoryProvidersPatch(base, { defaultBackend: 'builtin' })).toEqual({
      defaultBackend: 'builtin',
      layerOverrides: { global: BACKEND_B, project: 'builtin' },
    })
    expect(
      applyMemoryProvidersPatch(base, {
        layerOverrides: { global: undefined, bot: BACKEND_A },
      }),
    ).toEqual({
      defaultBackend: BACKEND_A,
      layerOverrides: { global: BACKEND_B, project: 'builtin', bot: BACKEND_A },
    })
    expect(
      applyMemoryProvidersPatch(base, {
        layerOverrides: { global: null, project: null },
      }),
    ).toEqual({ defaultBackend: BACKEND_A })
  })

  it('builds minimal patches alongside legacy full fallback payloads', () => {
    const start: MemoryProvidersConfig = {
      defaultBackend: 'builtin',
      layerOverrides: { project: BACKEND_A },
    }

    const defaultChange = buildDefaultProviderChange(start, BACKEND_B, BACKENDS)
    expect(defaultChange.patch).toEqual({ defaultBackend: BACKEND_B })
    expect(defaultChange.next).toEqual({
      defaultBackend: BACKEND_B,
      layerOverrides: { project: BACKEND_A },
    })
    expect(defaultChange.request).toEqual({
      defaultBackend: BACKEND_B,
      layerOverrides: { project: BACKEND_A },
      patch: { defaultBackend: BACKEND_B },
    })
    expect(defaultChange.meta).toBeNull()

    const partialChange = buildDefaultProviderChange(start, BACKEND_C, BACKENDS)
    expect(partialChange.patch).toEqual({ layerOverrides: { global: BACKEND_C } })
    expect(partialChange.next).toEqual({
      defaultBackend: 'builtin',
      layerOverrides: { global: BACKEND_C, project: BACKEND_A },
    })
    expect(partialChange.meta?.layers).toEqual(['global'])

    const layerChange = buildLayerOverrideChange(start, 'global', BACKEND_B)
    expect(layerChange.patch).toEqual({ layerOverrides: { global: BACKEND_B } })
    expect(layerChange.next).toEqual({
      defaultBackend: 'builtin',
      layerOverrides: { global: BACKEND_B, project: BACKEND_A },
    })

    const clearLayer = buildLayerOverrideChange(start, 'project', null)
    expect(clearLayer.patch).toEqual({ layerOverrides: { project: null } })
    expect(clearLayer.next).toEqual({ defaultBackend: 'builtin' })
    expect(clearLayer.request).toEqual({
      defaultBackend: 'builtin',
      patch: { layerOverrides: { project: null } },
    })
  })

  it('builds minimal reset patches and collapses cleanly when all layers become built-in', () => {
    const resetOne = buildResetLayerProviderChange(
      { defaultBackend: 'builtin', layerOverrides: { global: MISSING_A, project: BACKEND_B } },
      'global',
      BACKENDS,
    )
    expect(resetOne.patch).toEqual({ layerOverrides: { global: null } })
    expect(resetOne.next).toEqual({
      defaultBackend: 'builtin',
      layerOverrides: { project: BACKEND_B },
    })

    const resetLastOverrideWithBuiltinDefault = buildResetLayerProviderChange(
      { defaultBackend: 'builtin', layerOverrides: { global: MISSING_A } },
      'global',
      BACKENDS,
    )
    expect(resetLastOverrideWithBuiltinDefault.patch).toEqual({ layerOverrides: { global: null } })
    expect(resetLastOverrideWithBuiltinDefault.next).toEqual({ defaultBackend: 'builtin' })

    const pinSingleLayer = buildResetLayerProviderChange(
      { defaultBackend: MISSING_A },
      'global',
      BACKENDS,
    )
    expect(pinSingleLayer.patch).toEqual({ layerOverrides: { global: 'builtin' } })
    expect(pinSingleLayer.next).toEqual({
      defaultBackend: MISSING_A,
      layerOverrides: { global: 'builtin' },
    })

    const collapseAll = buildResetLayerProviderChange(
      { defaultBackend: MISSING_A, layerOverrides: { global: 'builtin', project: 'builtin' } },
      'bot',
      BACKENDS,
    )
    expect(collapseAll.patch).toEqual({
      defaultBackend: 'builtin',
      layerOverrides: { global: null, project: null, bot: null },
    })
    expect(collapseAll.next).toEqual({ defaultBackend: 'builtin' })
  })
})

describe('MemoryProvidersQueue (#6873)', () => {
  it('serializes rapid default provider and per-layer edits against latest confirmed config without overwriting either', async () => {
    const queue = new MemoryProvidersQueue()
    const initialToken = queue.beginOverviewRead()
    expect(queue.completeOverviewRead({ defaultBackend: 'builtin' }, initialToken)).toBe('applied')

    const sent: MemoryProvidersUpdate[] = []
    const firstRpc = deferred<MemoryProvidersConfig>()
    const secondRpc = deferred<MemoryProvidersConfig>()
    let callCount = 0

    // Simulates a legacy host that ignores `patch` and replaces with the top-level fields:
    // because the queue plans request 2 against request 1's response, BOTH old and new hosts
    // preserve both edits.
    const submit = (request: MemoryProvidersUpdate): Promise<MemoryProvidersConfig> => {
      sent.push(request)
      callCount++
      return callCount === 1 ? firstRpc.promise : secondRpc.promise
    }

    const p1 = queue.enqueue({
      targets: ['default'],
      plan: (base) => buildDefaultProviderChange(base, BACKEND_A, BACKENDS),
      submit,
    })
    const p2 = queue.enqueue({
      targets: ['layer:global'],
      plan: (base) => buildLayerOverrideChange(base, 'global', BACKEND_B),
      submit,
    })

    // Only the first request is in flight while both changes are visible optimistically.
    expect(sent).toHaveLength(1)
    expect(sent[0]).toEqual({
      defaultBackend: BACKEND_A,
      patch: { defaultBackend: BACKEND_A },
    })
    expect(queue.getSnapshot().busy).toBe(true)
    expect([...queue.getSnapshot().busyTargets].sort()).toEqual(['default', 'layer:global'])
    expect(queue.getSnapshot().effective).toEqual({
      defaultBackend: BACKEND_A,
      layerOverrides: { global: BACKEND_B },
    })

    // Host confirms default change (and also carries an external project override set elsewhere).
    firstRpc.resolve({
      defaultBackend: BACKEND_A,
      layerOverrides: { project: BACKEND_A },
    })
    const res1 = await p1
    expect(res1.providers).toEqual({
      defaultBackend: BACKEND_A,
      layerOverrides: { project: BACKEND_A },
    })

    // Second request is now dispatched using the latest confirmed config as base.
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual({
      defaultBackend: BACKEND_A,
      layerOverrides: { global: BACKEND_B, project: BACKEND_A },
      patch: { layerOverrides: { global: BACKEND_B } },
    })
    expect([...queue.getSnapshot().busyTargets]).toEqual(['layer:global'])

    secondRpc.resolve({
      defaultBackend: BACKEND_A,
      layerOverrides: { global: BACKEND_B, project: BACKEND_A },
    })
    const res2 = await p2
    expect(res2.providers).toEqual({
      defaultBackend: BACKEND_A,
      layerOverrides: { global: BACKEND_B, project: BACKEND_A },
    })
    expect(queue.getSnapshot().busy).toBe(false)
    expect(queue.getSnapshot().busyTargets.size).toBe(0)
    expect(queue.getSnapshot().effective).toEqual({
      defaultBackend: BACKEND_A,
      layerOverrides: { global: BACKEND_B, project: BACKEND_A },
    })
  })

  it('preserves consecutive edits across distinct layers (global, project, bot)', async () => {
    const queue = new MemoryProvidersQueue()
    let hostState: MemoryProvidersConfig = { defaultBackend: 'builtin' }
    const sent: MemoryProvidersUpdate[] = []

    // Simulate a legacy full-replace host to prove client serialization preserves all layers even
    // without server patch support.
    const submitLegacyHost = async (
      request: MemoryProvidersUpdate,
    ): Promise<MemoryProvidersConfig> => {
      sent.push(request)
      if (!('defaultBackend' in request)) throw new Error('Legacy host requires defaultBackend')
      hostState = cloneMemoryProvidersConfig({
        defaultBackend: request.defaultBackend,
        layerOverrides: request.layerOverrides,
      })
      return cloneMemoryProvidersConfig(hostState)
    }

    const [r1, r2, r3] = await Promise.all([
      queue.enqueue({
        targets: ['layer:global'],
        fallbackBase: hostState,
        plan: (base) => buildLayerOverrideChange(base, 'global', BACKEND_A),
        submit: submitLegacyHost,
      }),
      queue.enqueue({
        targets: ['layer:project'],
        fallbackBase: hostState,
        plan: (base) => buildLayerOverrideChange(base, 'project', BACKEND_B),
        submit: submitLegacyHost,
      }),
      queue.enqueue({
        targets: ['layer:bot'],
        fallbackBase: hostState,
        plan: (base) => buildLayerOverrideChange(base, 'bot', BACKEND_A),
        submit: submitLegacyHost,
      }),
    ])

    expect(sent).toHaveLength(3)
    expect(r1.providers).toEqual({
      defaultBackend: 'builtin',
      layerOverrides: { global: BACKEND_A },
    })
    expect(r2.providers).toEqual({
      defaultBackend: 'builtin',
      layerOverrides: { global: BACKEND_A, project: BACKEND_B },
    })
    expect(r3.providers).toEqual({
      defaultBackend: 'builtin',
      layerOverrides: { global: BACKEND_A, project: BACKEND_B, bot: BACKEND_A },
    })
    expect(hostState).toEqual({
      defaultBackend: 'builtin',
      layerOverrides: { global: BACKEND_A, project: BACKEND_B, bot: BACKEND_A },
    })
  })

  it('rolls back only a failed first mutation while letting a queued independent edit succeed', async () => {
    const queue = new MemoryProvidersQueue()
    const token = queue.beginOverviewRead()
    queue.completeOverviewRead({ defaultBackend: 'builtin' }, token)

    const firstRpc = deferred<MemoryProvidersConfig>()
    const secondRpc = deferred<MemoryProvidersConfig>()
    const sent: MemoryProvidersUpdate[] = []

    const p1 = queue.enqueue({
      targets: ['default'],
      plan: (base) => buildDefaultProviderChange(base, MISSING_A, BACKENDS),
      submit: (req) => {
        sent.push(req)
        return firstRpc.promise
      },
    })
    const p2 = queue.enqueue({
      targets: ['layer:global'],
      plan: (base) => buildLayerOverrideChange(base, 'global', BACKEND_A),
      submit: (req) => {
        sent.push(req)
        return secondRpc.promise
      },
    })

    firstRpc.reject(new Error('backend missing'))
    await expect(p1).rejects.toThrow('backend missing')

    // Default rolled back to builtin; global override stays pending and runs against builtin base.
    expect(queue.getSnapshot().effective).toEqual({
      defaultBackend: 'builtin',
      layerOverrides: { global: BACKEND_A },
    })
    expect([...queue.getSnapshot().busyTargets]).toEqual(['layer:global'])
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual({
      defaultBackend: 'builtin',
      layerOverrides: { global: BACKEND_A },
      patch: { layerOverrides: { global: BACKEND_A } },
    })

    secondRpc.resolve({
      defaultBackend: 'builtin',
      layerOverrides: { global: BACKEND_A },
    })
    const res2 = await p2
    expect(res2.providers).toEqual({
      defaultBackend: 'builtin',
      layerOverrides: { global: BACKEND_A },
    })
    expect(queue.getSnapshot().effective).toEqual({
      defaultBackend: 'builtin',
      layerOverrides: { global: BACKEND_A },
    })
  })

  it('keeps an already saved mutation intact when a subsequent queued edit fails', async () => {
    const queue = new MemoryProvidersQueue()
    const token = queue.beginOverviewRead()
    queue.completeOverviewRead({ defaultBackend: 'builtin' }, token)

    const firstRpc = deferred<MemoryProvidersConfig>()
    const secondRpc = deferred<MemoryProvidersConfig>()

    const p1 = queue.enqueue({
      targets: ['default'],
      plan: (base) => buildDefaultProviderChange(base, BACKEND_A, BACKENDS),
      submit: () => firstRpc.promise,
    })
    const p2 = queue.enqueue({
      targets: ['layer:project'],
      plan: (base) => buildLayerOverrideChange(base, 'project', BACKEND_C),
      submit: () => secondRpc.promise,
    })

    firstRpc.resolve({ defaultBackend: BACKEND_A })
    await p1

    secondRpc.reject(new Error('unsupported layer'))
    await expect(p2).rejects.toThrow('unsupported layer')

    // The first saved defaultBackend MUST remain intact after the second mutation fails.
    expect(queue.getSnapshot().busy).toBe(false)
    expect(queue.getSnapshot().confirmed).toEqual({ defaultBackend: BACKEND_A })
    expect(queue.getSnapshot().effective).toEqual({ defaultBackend: BACKEND_A })
  })

  it('guards confirmed mutations against stale overview reads and reconciles cleanly', async () => {
    const queue = new MemoryProvidersQueue()
    const staleOverviewToken = queue.beginOverviewRead()

    await queue.enqueue({
      targets: ['default'],
      fallbackBase: { defaultBackend: 'builtin' },
      plan: (base) => buildDefaultProviderChange(base, BACKEND_A, BACKENDS),
      submit: async () => ({ defaultBackend: BACKEND_A }),
    })

    // An overview started before the mutation settles disagrees with confirmed -> marked stale.
    expect(queue.completeOverviewRead({ defaultBackend: 'builtin' }, staleOverviewToken)).toBe(
      'stale',
    )
    expect(queue.getSnapshot().effective).toEqual({ defaultBackend: BACKEND_A })

    // A matching overview clears confirmed cleanly.
    const catchingUpToken = { generation: staleOverviewToken.generation, wasBusy: true }
    expect(queue.completeOverviewRead({ defaultBackend: BACKEND_A }, catchingUpToken)).toBe(
      'applied',
    )
    expect(queue.getSnapshot().confirmed).toBeNull()
    expect(queue.getSnapshot().effective).toEqual({ defaultBackend: BACKEND_A })

    // A fresh overview from another client updates state immediately.
    const freshToken = queue.beginOverviewRead()
    expect(
      queue.completeOverviewRead(
        { defaultBackend: BACKEND_B, layerOverrides: { bot: BACKEND_A } },
        freshToken,
      ),
    ).toBe('applied')
    expect(queue.getSnapshot().effective).toEqual({
      defaultBackend: BACKEND_B,
      layerOverrides: { bot: BACKEND_A },
    })

    // An overview arriving while a sole failing mutation is in flight still updates external fallback.
    const midFlightRpc = deferred<MemoryProvidersConfig>()
    const inFlightToken = queue.beginOverviewRead()
    const failing = queue.enqueue({
      targets: ['default'],
      plan: (base) => buildDefaultProviderChange(base, BACKEND_A as MemoryBackendId, BACKENDS),
      submit: () => midFlightRpc.promise,
    })
    expect(queue.completeOverviewRead({ defaultBackend: 'builtin' }, inFlightToken)).toBe(
      'deferred',
    )
    midFlightRpc.reject(new Error('network'))
    await expect(failing).rejects.toThrow('network')
    expect(
      memoryProvidersEqual(queue.getSnapshot().effective!, { defaultBackend: 'builtin' }),
    ).toBe(true)
  })
})
