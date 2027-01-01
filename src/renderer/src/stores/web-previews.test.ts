import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand/vanilla'
import type { PluginLinkCard, WebLinkPreviewResult } from '@shared/plugin-refs'

const hostAtMock = vi.fn()
const sessionHostMock = vi.fn<(sessionId: string) => string | null>(() => null)

vi.mock('@renderer/lib/host', () => ({
  hostAt: (...args: unknown[]) => hostAtMock(...args),
  sessionHost: (sessionId: string) => sessionHostMock(sessionId),
}))

vi.mock('@renderer/features/session/media/grants', () => ({
  SessionIdContext: { _currentValue: 's1' },
}))

interface EffectSlot {
  deps: readonly unknown[] | undefined
  create: () => void | (() => void)
  cleanup?: (() => void) | void
}

interface SubSlot {
  unsubscribe?: () => void
}

interface HookInstance {
  cursor: number
  states: unknown[]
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
    states: [],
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
            const slot: SubSlot = {}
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

const mockEffect = (create: () => void | (() => void), deps?: readonly unknown[]) => {
  const inst = activeInstance!
  const idx = inst.cursor++
  const prev = inst.effects[idx]
  if (!prev || depsChanged(prev.deps, deps)) {
    inst.effects[idx] = { deps, create, cleanup: prev?.cleanup }
    inst.pendingEffects.push(idx)
  }
}

vi.mock('react', () => ({
  useContext: (ctx: { _currentValue?: unknown }) => ctx._currentValue ?? null,
  useState: <T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] => {
    const inst = activeInstance!
    const idx = inst.cursor++
    if (!(idx in inst.states)) {
      inst.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial
    }
    const setState = (next: T | ((prev: T) => T)) => {
      const prev = inst.states[idx] as T
      const value = typeof next === 'function' ? (next as (prev: T) => T)(prev) : next
      if (Object.is(prev, value)) return
      inst.states[idx] = value
      if (inst.mounted) runRender(inst)
    }
    return [inst.states[idx] as T, setState]
  },
  useEffect: (create: () => void | (() => void), deps?: readonly unknown[]) =>
    mockEffect(create, deps),
  useLayoutEffect: (create: () => void | (() => void), deps?: readonly unknown[]) =>
    mockEffect(create, deps),
}))

interface FakeObserver {
  callback: IntersectionObserverCallback
  observed: Set<Element>
  disconnected: boolean
}

const observers: FakeObserver[] = []

const intersectingEntry = (target: Element): IntersectionObserverEntry =>
  ({ target, isIntersecting: true }) as unknown as IntersectionObserverEntry

const flushMicrotasks = async () => {
  await Promise.resolve()
  await Promise.resolve()
}

const sampleCard = (title: string): PluginLinkCard => ({
  template: 'summary',
  label: 'example.com',
  title,
  body: 'Page summary',
  icon: 'globe',
  footer: { text: 'Example' },
})

describe('web link previews toggle and zero-fetch guarantee (#3283)', () => {
  beforeEach(() => {
    vi.resetModules()
    hostAtMock.mockReset()
    sessionHostMock.mockReset().mockReturnValue(null)
    observers.length = 0

    class FakeIntersectionObserver {
      readonly observed = new Set<Element>()
      disconnected = false
      constructor(readonly callback: IntersectionObserverCallback) {
        observers.push(this)
      }
      observe(target: Element) {
        this.observed.add(target)
      }
      unobserve(target: Element) {
        this.observed.delete(target)
      }
      disconnect() {
        this.disconnected = true
        this.observed.clear()
      }
    }

    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('fetches previews by default when a link scrolls into view', async () => {
    const { DEFAULT_SETTINGS } = await import('@shared/settings')
    const { useSettingsStore } = await import('./settings-store')
    const { useWebPreview } = await import('@renderer/features/session/markdown/use-plugin-link')

    expect(DEFAULT_SETTINGS.thread.webLinkPreviews).toBe(true)
    expect(useSettingsStore.getState().settings.thread.webLinkPreviews).toBe(true)

    const url = 'https://example.com/articles/1?utm_source=test'
    const card = sampleCard('Example Article')
    hostAtMock.mockResolvedValue({ ok: true, card } satisfies WebLinkPreviewResult)

    const el = {} as HTMLElement
    const anchor = { current: el }
    const hook = mountHook(() => useWebPreview(url, anchor, true, false))

    // Not on screen yet: no request issued.
    expect(observers).toHaveLength(1)
    expect(hostAtMock).not.toHaveBeenCalled()
    expect(hook.current?.card).toBeNull()

    // Scroll into view -> triggers exactly one links.preview request.
    observers[0]!.callback([intersectingEntry(el)], observers[0] as unknown as IntersectionObserver)
    await flushMicrotasks()

    expect(hostAtMock).toHaveBeenCalledTimes(1)
    expect(hostAtMock).toHaveBeenCalledWith(null, 'links.preview', { url })
    expect(hook.current?.card).toEqual(card)

    hook.unmount()
  })

  it('issues zero links.preview requests and skips IntersectionObserver when disabled', async () => {
    const { DEFAULT_SETTINGS } = await import('@shared/settings')
    const { useSettingsStore } = await import('./settings-store')
    const { useWebPreviewState } = await import('./web-previews')
    const { useWebPreview } = await import('@renderer/features/session/markdown/use-plugin-link')

    useSettingsStore.setState({
      settings: {
        ...structuredClone(DEFAULT_SETTINGS),
        thread: { ...DEFAULT_SETTINGS.thread, webLinkPreviews: false },
      },
    })

    const url = 'https://example.com/private/token?secret=123'
    const el = {} as HTMLElement
    const anchor = { current: el }

    // Even if a caller passes enabled=true, useWebPreviewState still blocks all fetches.
    const directHook = mountHook(() => useWebPreviewState(null, url, true, true))
    const linkHook = mountHook(() => useWebPreview(url, anchor, false, false))
    await flushMicrotasks()

    expect(observers).toHaveLength(0)
    expect(hostAtMock).not.toHaveBeenCalled()
    expect(directHook.current).toBeUndefined()
    expect(linkHook.current?.card).toBeNull()

    directHook.unmount()
    linkHook.unmount()
  })

  it('hides cached previews immediately when turned off and resumes fetching when turned back on', async () => {
    const { DEFAULT_SETTINGS } = await import('@shared/settings')
    const { useSettingsStore } = await import('./settings-store')
    const { useWebPreview } = await import('@renderer/features/session/markdown/use-plugin-link')

    const url1 = 'https://example.com/first'
    const url2 = 'https://example.com/second'
    const card1 = sampleCard('First Page')
    const card2 = sampleCard('Second Page')

    hostAtMock.mockImplementation(
      async (_hostId: string | null, method: string, params: unknown) => {
        if (method !== 'links.preview') throw new Error(`Unexpected method: ${method}`)
        const { url } = params as { url: string }
        return { ok: true, card: url === url1 ? card1 : card2 } satisfies WebLinkPreviewResult
      },
    )

    const el1 = {} as HTMLElement
    const anchor1 = { current: el1 }
    const hook1 = mountHook(() => {
      const enabled = useSettingsStore((s) => s.settings.thread.webLinkPreviews)
      return useWebPreview(url1, anchor1, enabled, false)
    })

    observers[0]!.callback(
      [intersectingEntry(el1)],
      observers[0] as unknown as IntersectionObserver,
    )
    await flushMicrotasks()
    expect(hook1.current?.card).toEqual(card1)
    expect(hostAtMock).toHaveBeenCalledTimes(1)

    // Turn off: existing cached preview disappears immediately.
    useSettingsStore.setState({
      settings: {
        ...structuredClone(DEFAULT_SETTINGS),
        thread: { ...DEFAULT_SETTINGS.thread, webLinkPreviews: false },
      },
    })
    expect(hook1.current?.card).toBeNull()

    // Mounting a second link while disabled creates no observer and sends zero requests.
    const el2 = {} as HTMLElement
    const anchor2 = { current: el2 }
    const hook2 = mountHook(() => {
      const enabled = useSettingsStore((s) => s.settings.thread.webLinkPreviews)
      return useWebPreview(url2, anchor2, enabled, false)
    })
    await flushMicrotasks()
    expect(observers).toHaveLength(1)
    expect(hostAtMock).toHaveBeenCalledTimes(1)
    expect(hook2.current?.card).toBeNull()

    // Turn back on: first link restores from cache without refetching; second observes and fetches.
    useSettingsStore.setState({
      settings: {
        ...structuredClone(DEFAULT_SETTINGS),
        thread: { ...DEFAULT_SETTINGS.thread, webLinkPreviews: true },
      },
    })
    expect(hook1.current?.card).toEqual(card1)
    expect(observers).toHaveLength(2)

    observers[1]!.callback(
      [intersectingEntry(el2)],
      observers[1] as unknown as IntersectionObserver,
    )
    await flushMicrotasks()

    expect(hostAtMock).toHaveBeenCalledTimes(2)
    expect(hostAtMock).toHaveBeenLastCalledWith(null, 'links.preview', { url: url2 })
    expect(hook2.current?.card).toEqual(card2)

    hook1.unmount()
    hook2.unmount()
  })

  it('shares one IntersectionObserver across listeners and disconnects on last release', async () => {
    const { useOnScreen } = await import('@renderer/features/session/markdown/use-plugin-link')

    const elShared = {} as HTMLElement
    const elOther = {} as HTMLElement

    // Multiple listeners on the same element plus a second element share one observer.
    const hookA = mountHook(() => useOnScreen({ current: elShared }, true))
    const hookB = mountHook(() => useOnScreen({ current: elShared }, true))
    const hookC = mountHook(() => useOnScreen({ current: elShared }, true))
    const hookD = mountHook(() => useOnScreen({ current: elOther }, true))

    expect(observers).toHaveLength(1)
    const io = observers[0]!
    expect(io.disconnected).toBe(false)
    expect(io.observed.has(elShared)).toBe(true)
    expect(io.observed.has(elOther)).toBe(true)
    expect(io.observed.size).toBe(2)

    // Releasing one listener on elShared keeps elShared observed for the remaining listeners.
    hookA.unmount()
    expect(io.observed.has(elShared)).toBe(true)
    expect(io.disconnected).toBe(false)

    // Intersecting elShared notifies every remaining listener on it and unobserves elShared only.
    io.callback([intersectingEntry(elShared)], io as unknown as IntersectionObserver)
    expect(hookB.current).toBe(true)
    expect(hookC.current).toBe(true)
    expect(hookD.current).toBe(false)
    expect(io.observed.has(elShared)).toBe(false)
    expect(io.observed.has(elOther)).toBe(true)
    expect(io.disconnected).toBe(false)

    // Releasing the last observed element unobserves and disconnects the shared observer.
    hookD.unmount()
    expect(io.observed.size).toBe(0)
    expect(io.disconnected).toBe(true)

    // Mounting again after disconnect creates a fresh observer.
    const hookE = mountHook(() => useOnScreen({ current: elOther }, true))
    expect(observers).toHaveLength(2)
    expect(observers[1]!.observed.has(elOther)).toBe(true)

    hookB.unmount()
    hookC.unmount()
    hookE.unmount()
    expect(observers[1]!.disconnected).toBe(true)
  })
})
