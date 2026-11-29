import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand/vanilla'
import type { PluginLinkResult, PluginRefSource } from '@shared/plugin-refs'

const hostAtMock = vi.fn()

vi.mock('@renderer/lib/host', () => ({
  hostAt: (...args: unknown[]) => hostAtMock(...args),
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

// Minimal React hook harness to run `useLinkCard` and `usePluginRefs` under Vitest's node env.
interface EffectSlot {
  deps: readonly unknown[] | undefined
  create: () => void | (() => void)
  cleanup?: (() => void) | void
}
interface SubSlot {
  subscribe: (listener: () => void) => () => void
  unsubscribe?: () => void
}
interface HookInstance {
  cursor: number
  slots: unknown[]
  effects: (EffectSlot | undefined)[]
  pendingEffects: number[]
  subs: Map<number, SubSlot>
  mounted: boolean
  renderFn: () => unknown
  lastResult: unknown
}

let activeInstance: HookInstance | null = null

function depsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (!prev || !next || prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return true
  return false
}

function flushInstance(inst: HookInstance): void {
  const queue = inst.pendingEffects.splice(0)
  for (const idx of queue) {
    const slot = inst.effects[idx]
    if (!slot) continue
    if (typeof slot.cleanup === 'function') slot.cleanup()
    slot.cleanup = slot.create()
  }
}

function runRender<T>(inst: HookInstance): T {
  inst.cursor = 0
  const prev = activeInstance
  activeInstance = inst
  try {
    inst.lastResult = inst.renderFn()
  } finally {
    activeInstance = prev
  }
  flushInstance(inst)
  return inst.lastResult as T
}

function mountHook<T>(renderFn: () => T) {
  const inst: HookInstance = {
    cursor: 0,
    slots: [],
    effects: [],
    pendingEffects: [],
    subs: new Map(),
    mounted: true,
    renderFn,
    lastResult: undefined,
  }
  runRender<T>(inst)
  return {
    get current(): T {
      return inst.lastResult as T
    },
    rerender(nextRender?: () => T): T {
      if (nextRender) inst.renderFn = nextRender
      return runRender<T>(inst)
    },
    unmount(): void {
      inst.mounted = false
      for (const sub of inst.subs.values()) sub.unsubscribe?.()
      inst.subs.clear()
      for (const slot of inst.effects) {
        if (typeof slot?.cleanup === 'function') slot.cleanup()
      }
      inst.effects.length = 0
    },
  }
}

vi.mock('zustand', async () => {
  const { createStore } = await vi.importActual<typeof import('zustand/vanilla')>('zustand/vanilla')
  return {
    create:
      <T>() =>
      (initializer: StateCreator<T>) => {
        const store = createStore<T>()(initializer)
        const useBound = <U>(selector: (state: T) => U): U => {
          const inst = activeInstance!
          const idx = inst.cursor++
          if (!inst.subs.has(idx)) {
            const slot: SubSlot = { subscribe: store.subscribe }
            slot.unsubscribe = store.subscribe(() => {
              if (inst.mounted) runRender(inst)
            })
            inst.subs.set(idx, slot)
          }
          return selector(store.getState())
        }
        return Object.assign(useBound, store)
      },
  }
})

vi.mock('react', () => ({
  useEffect: (create: () => void | (() => void), deps?: readonly unknown[]) => {
    const inst = activeInstance!
    const idx = inst.cursor++
    const prev = inst.effects[idx]
    if (!prev || depsChanged(prev.deps, deps)) {
      inst.effects[idx] = { deps, create, cleanup: prev?.cleanup }
      inst.pendingEffects.push(idx)
    }
  },
}))

const sourceOf = (pluginId: string, host: string, revision?: string): PluginRefSource => ({
  pluginId,
  name: pluginId,
  title: pluginId,
  icon: null,
  mentions: [],
  links: [{ id: 'item', patterns: [`https://${host}/items/{id}`] }],
  tools: [],
  ...(revision !== undefined ? { revision } : {}),
})

const flushMicrotasks = async () => {
  await Promise.resolve()
  await Promise.resolve()
}

describe('plugin-refs store hot reload and failure recovery', () => {
  beforeEach(() => {
    vi.resetModules()
    hostAtMock.mockReset()
  })

  afterEach(() => {
    hostAtMock.mockReset()
  })

  it('invalidates only changed plugins when revision advances, preserving unrelated ready cards', async () => {
    const mod = await import('./plugin-refs')
    const urlA = 'https://a.example.com/items/1'
    const urlB = 'https://b.example.com/items/2'
    const srcA1 = sourceOf('paaaaaaaaaaaa', 'a.example.com', 'v-1:100')
    const srcA2 = sourceOf('paaaaaaaaaaaa', 'a.example.com', 'v-1:101')
    const srcB1 = sourceOf('pbbbbbbbbbbbb', 'b.example.com', 'v-1:100')

    let refsResponse: PluginRefSource[] = [srcA1, srcB1]
    let cardACalls = 0
    let cardBCalls = 0
    hostAtMock.mockImplementation(
      async (_hostId: string | null, method: string, params: unknown) => {
        if (method === 'plugins.refs') return { plugins: refsResponse }
        if (method === 'plugins.linkCard') {
          const { pluginId } = params as { pluginId: string }
          if (pluginId === srcA1.pluginId) {
            cardACalls++
            return {
              ok: true,
              card: { title: `Card A #${cardACalls}` },
            } satisfies PluginLinkResult
          }
          cardBCalls++
          return {
            ok: true,
            card: { title: `Card B #${cardBCalls}` },
          } satisfies PluginLinkResult
        }
        throw new Error(`Unexpected method: ${method}`)
      },
    )

    await mod.loadPluginRefs(null)
    const hookA = mountHook(() => mod.useLinkCard(null, mod.useLinkMatch(null, urlA), urlA, true))
    const hookB = mountHook(() => mod.useLinkCard(null, mod.useLinkMatch(null, urlB), urlB, true))
    await flushMicrotasks()

    expect(hookA.current).toEqual({ status: 'ready', card: { title: 'Card A #1' } })
    expect(hookB.current).toEqual({ status: 'ready', card: { title: 'Card B #1' } })
    expect(cardACalls).toBe(1)
    expect(cardBCalls).toBe(1)

    // Plugin A changes its revision (same link pattern); Plugin B stays unchanged.
    refsResponse = [srcA2, srcB1]
    await mod.loadPluginRefs(null, { retryFailed: true })
    await flushMicrotasks()

    expect(hookA.current).toEqual({ status: 'ready', card: { title: 'Card A #2' } })
    expect(hookB.current).toEqual({ status: 'ready', card: { title: 'Card B #1' } })
    expect(cardACalls).toBe(2)
    expect(cardBCalls).toBe(1)

    hookA.unmount()
    hookB.unmount()
  })

  it('retries failed cards on retryFailed even when an older host omits revision', async () => {
    const mod = await import('./plugin-refs')
    const url = 'https://legacy.example.com/items/7'
    const legacy = sourceOf('plegacy000001', 'legacy.example.com')

    let attempt = 0
    hostAtMock.mockImplementation(async (_hostId: string | null, method: string) => {
      if (method === 'plugins.refs') return { plugins: [legacy] }
      if (method === 'plugins.linkCard') {
        attempt++
        if (attempt === 1) {
          return {
            ok: false,
            error: { code: 'failed', detail: 'Missing credentials' },
          } satisfies PluginLinkResult
        }
        return { ok: true, card: { title: 'Recovered card' } } satisfies PluginLinkResult
      }
      throw new Error(`Unexpected method: ${method}`)
    })

    await mod.loadPluginRefs(null)
    const hook = mountHook(() => mod.useLinkCard(null, mod.useLinkMatch(null, url), url, true))
    await flushMicrotasks()
    expect(hook.current).toEqual({
      status: 'failed',
      error: { code: 'failed', detail: 'Missing credentials' },
    })

    // Without retryFailed, identical declarations stay cached and do not loop.
    await mod.loadPluginRefs(null)
    await flushMicrotasks()
    expect(attempt).toBe(1)

    // With retryFailed (as on plugins.changed or host reconnect), failed cards clear and re-fetch.
    await mod.loadPluginRefs(null, { retryFailed: true })
    await flushMicrotasks()
    expect(attempt).toBe(2)
    expect(hook.current).toEqual({ status: 'ready', card: { title: 'Recovered card' } })

    hook.unmount()
  })

  it('discards stale in-flight lookup failures after the plugin revision changes', async () => {
    const mod = await import('./plugin-refs')
    const url = 'https://race.example.com/items/9'
    const src1 = sourceOf('prace00000001', 'race.example.com', 'v-1:1')
    const src2 = sourceOf('prace00000001', 'race.example.com', 'v-1:2')

    let refsResponse: PluginRefSource[] = [src1]
    let resolveFirst!: (result: PluginLinkResult) => void
    let call = 0
    hostAtMock.mockImplementation((_hostId: string | null, method: string) => {
      if (method === 'plugins.refs') return Promise.resolve({ plugins: refsResponse })
      if (method === 'plugins.linkCard') {
        call++
        if (call === 1) {
          return new Promise<PluginLinkResult>((resolve) => {
            resolveFirst = resolve
          })
        }
        return Promise.resolve({ ok: true, card: { title: 'Fresh v2' } } satisfies PluginLinkResult)
      }
      throw new Error(`Unexpected method: ${method}`)
    })

    await mod.loadPluginRefs(null)
    const hook = mountHook(() => mod.useLinkCard(null, mod.useLinkMatch(null, url), url, true))
    expect(hook.current).toEqual({ status: 'loading' })
    expect(call).toBe(1)

    // Revision advances while call #1 is still in flight.
    refsResponse = [src2]
    await mod.loadPluginRefs(null, { retryFailed: true })
    await flushMicrotasks()
    expect(call).toBe(2)
    expect(hook.current).toEqual({ status: 'ready', card: { title: 'Fresh v2' } })

    // Late failure from call #1 must not overwrite the fresh v2 card.
    resolveFirst({ ok: false, error: { code: 'not_found' } })
    await flushMicrotasks()
    expect(hook.current).toEqual({ status: 'ready', card: { title: 'Fresh v2' } })

    hook.unmount()
  })

  it('queues a follow-up loadPluginRefs pass when triggered while a read is already in flight', async () => {
    const mod = await import('./plugin-refs')
    const src1 = sourceOf('pqueue0000001', 'queue.example.com', 'v-1:1')
    const src2 = sourceOf('pqueue0000001', 'queue.example.com', 'v-1:2')
    let releaseFirst!: (value: { plugins: PluginRefSource[] }) => void
    let reads = 0
    hostAtMock.mockImplementation((_hostId: string | null, method: string) => {
      if (method !== 'plugins.refs') throw new Error(`Unexpected method: ${method}`)
      reads++
      if (reads === 1) {
        return new Promise((resolve) => {
          releaseFirst = resolve
        })
      }
      return Promise.resolve({ plugins: [src2] })
    })

    const first = mod.loadPluginRefs('remote-1')
    const second = mod.loadPluginRefs('remote-1', { retryFailed: true })
    releaseFirst({ plugins: [src1] })
    await Promise.all([first, second])
    await flushMicrotasks()

    expect(reads).toBe(2)
    expect(mod.usePluginRefsStore.getState().byHost['remote-1']).toEqual([src2])
  })
})
