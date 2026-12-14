import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RemoteDesktopEvent, RemoteDesktopHostStatus } from '@shared/remote-desktop'

interface EffectSlot {
  deps: readonly unknown[] | undefined
  create: () => void | (() => void)
  cleanup?: (() => void) | void
}

interface CallbackSlot {
  deps: readonly unknown[] | undefined
  fn: unknown
}

interface ExternalStoreSlot {
  subscribe: (onStoreChange: () => void) => () => void
  unsubscribe?: () => void
  snapshot: unknown
}

interface HookInstance {
  cursor: number
  callbacks: (CallbackSlot | undefined)[]
  effects: (EffectSlot | undefined)[]
  pendingEffects: number[]
  stores: (ExternalStoreSlot | undefined)[]
  mounted: boolean
  renderCount: number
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
  inst.renderCount += 1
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
    callbacks: [],
    effects: [],
    pendingEffects: [],
    stores: [],
    mounted: true,
    renderCount: 0,
    renderFn,
    lastResult: undefined,
  }
  runRender<T>(inst)
  return {
    get current(): T {
      return inst.lastResult as T
    },
    get renderCount(): number {
      return inst.renderCount
    },
    rerender(nextRender?: () => T): T {
      if (nextRender) inst.renderFn = nextRender
      return runRender<T>(inst)
    },
    unmount(): void {
      inst.mounted = false
      for (const slot of inst.stores) slot?.unsubscribe?.()
      inst.stores.length = 0
      for (const slot of inst.effects) {
        if (typeof slot?.cleanup === 'function') slot.cleanup()
      }
      inst.effects.length = 0
    },
  }
}

vi.mock('react', () => ({
  useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T => {
    const inst = activeInstance!
    const idx = inst.cursor++
    const prev = inst.callbacks[idx]
    if (!prev || depsChanged(prev.deps, deps)) {
      inst.callbacks[idx] = { deps, fn }
    }
    return inst.callbacks[idx]!.fn as T
  },
  useEffect: (create: () => void | (() => void), deps?: readonly unknown[]) => {
    const inst = activeInstance!
    const idx = inst.cursor++
    const prev = inst.effects[idx]
    if (!prev || depsChanged(prev.deps, deps)) {
      inst.effects[idx] = { deps, create, cleanup: prev?.cleanup }
      inst.pendingEffects.push(idx)
    }
  },
  useSyncExternalStore: <T>(
    subscribe: (onStoreChange: () => void) => () => void,
    getSnapshot: () => T,
  ): T => {
    const inst = activeInstance!
    const idx = inst.cursor++
    const snapshot = getSnapshot()
    const prev = inst.stores[idx]
    if (!prev || prev.subscribe !== subscribe) {
      prev?.unsubscribe?.()
      const slot: ExternalStoreSlot = { subscribe, snapshot }
      slot.unsubscribe = subscribe(() => {
        if (!inst.mounted) return
        const nextSnapshot = getSnapshot()
        if (!Object.is(slot.snapshot, nextSnapshot)) {
          slot.snapshot = nextSnapshot
          runRender(inst)
        }
      })
      inst.stores[idx] = slot
    } else {
      prev.snapshot = snapshot
    }
    return snapshot
  },
}))

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

function makeStatus(overrides: Partial<RemoteDesktopHostStatus> = {}): RemoteDesktopHostStatus {
  return {
    supported: true,
    installed: true,
    enabled: true,
    permissions: { screenRecording: true, accessibility: true },
    permissionsReady: true,
    hardwareEncoder: true,
    displays: [],
    activeController: null,
    viewerCount: 0,
    agentOperator: null,
    ...overrides,
  }
}

describe('remote-desktop-client status cache, prefetch, and live sync', () => {
  type RequestFn = (...args: unknown[]) => Promise<RemoteDesktopHostStatus>
  let localRequestMock: ReturnType<typeof vi.fn<RequestFn>>
  let hostRequestMock: ReturnType<typeof vi.fn<RequestFn>>
  let localListeners: Set<(event: RemoteDesktopEvent) => void>
  let hostSessionListeners: Set<(hostId: string, change: { kind: string; event?: unknown }) => void>
  let clientModule: typeof import('./remote-desktop-client')

  beforeEach(async () => {
    localRequestMock = vi.fn<RequestFn>()
    hostRequestMock = vi.fn<RequestFn>()
    localListeners = new Set()
    hostSessionListeners = new Set()

    vi.stubGlobal('window', {
      kettu: {
        remoteDesktop: {
          request: (...args: unknown[]) => localRequestMock(...args),
          onEvent: (listener: (event: RemoteDesktopEvent) => void) => {
            localListeners.add(listener)
            return () => {
              localListeners.delete(listener)
            }
          },
        },
        hosts: {
          request: (...args: unknown[]) => hostRequestMock(...args),
          onSession: (
            listener: (hostId: string, change: { kind: string; event?: unknown }) => void,
          ) => {
            hostSessionListeners.add(listener)
            return () => {
              hostSessionListeners.delete(listener)
            }
          },
        },
      },
    })

    clientModule = await import('./remote-desktop-client')
    clientModule.clearRemoteDesktopHostStatusCache()
  })

  afterEach(() => {
    clientModule.clearRemoteDesktopHostStatusCache()
    vi.unstubAllGlobals()
  })

  it('deduplicates concurrent prefetch and mount RPCs and reads cached status synchronously on open', async () => {
    const firstRpc = createDeferred<RemoteDesktopHostStatus>()
    hostRequestMock.mockReturnValueOnce(firstRpc.promise)

    // Hover/focus prefetches remoteDesktop.status before the menu opens.
    clientModule.prefetchRemoteDesktopHostStatus('host-a')
    clientModule.prefetchRemoteDesktopHostStatus('host-a')
    expect(hostRequestMock).toHaveBeenCalledTimes(1)
    expect(hostRequestMock).toHaveBeenCalledWith('host-a', 'remoteDesktop.status', {})

    // Opening the menu while prefetch is still in flight shares the same RPC.
    const hook1 = mountHook(() => clientModule.useRemoteDesktopHostStatus('host-a', true))
    expect(hostRequestMock).toHaveBeenCalledTimes(1)
    expect(hook1.current.status).toBeNull()
    expect(hook1.current.loading).toBe(true)

    const readyStatus = makeStatus()
    firstRpc.resolve(readyStatus)
    await flushMicrotasks()

    expect(hook1.current.status).toEqual(readyStatus)
    expect(hook1.current.loading).toBe(false)
    hook1.unmount()

    // Reopening the menu reads cached status synchronously (no loading flash) while refreshing
    // in the background.
    const refreshRpc = createDeferred<RemoteDesktopHostStatus>()
    hostRequestMock.mockReturnValueOnce(refreshRpc.promise)

    const hook2 = mountHook(() => clientModule.useRemoteDesktopHostStatus('host-a', true))
    expect(hook2.current.status).toEqual(readyStatus)
    expect(hook2.current.loading).toBe(false)
    expect(hostRequestMock).toHaveBeenCalledTimes(2)
    const rendersBeforeRefresh = hook2.renderCount

    // Identical background refresh settles without triggering a redundant re-render.
    refreshRpc.resolve(makeStatus())
    await flushMicrotasks()
    expect(hook2.renderCount).toBe(rendersBeforeRefresh)
    expect(hook2.current.status).toEqual(readyStatus)

    hook2.unmount()
  })

  it('keeps local host ("self") and paired hosts isolated and updates when background refresh changes', async () => {
    const selfStatus = makeStatus({ enabled: false })
    const remoteStatus = makeStatus({ permissionsReady: false })
    const updatedRemoteStatus = makeStatus({ permissionsReady: true })

    localRequestMock.mockResolvedValueOnce(selfStatus)
    hostRequestMock.mockResolvedValueOnce(remoteStatus).mockResolvedValueOnce(updatedRemoteStatus)

    clientModule.prefetchRemoteDesktopHostStatus(null)
    clientModule.prefetchRemoteDesktopHostStatus('host-b')
    await flushMicrotasks()

    const selfHook = mountHook(() => clientModule.useRemoteDesktopHostStatus(null, true))
    const remoteHook = mountHook(() => clientModule.useRemoteDesktopHostStatus('host-b', true))

    // Both synchronously start from their respective cached entries.
    expect(selfHook.current.status).toEqual(selfStatus)
    expect(selfHook.current.loading).toBe(false)
    expect(remoteHook.current.status).toEqual(remoteStatus)
    expect(remoteHook.current.loading).toBe(false)

    // Background refresh updates host-b without disturbing self.
    localRequestMock.mockResolvedValueOnce(selfStatus)
    await flushMicrotasks()
    expect(remoteHook.current.status).toEqual(updatedRemoteStatus)
    expect(selfHook.current.status).toEqual(selfStatus)

    selfHook.unmount()
    remoteHook.unmount()
  })

  it('syncs live remoteDesktop.status events across multiple subscribers and ignores stale RPC responses', async () => {
    const slowRpc = createDeferred<RemoteDesktopHostStatus>()
    hostRequestMock.mockReturnValueOnce(slowRpc.promise)

    const h1 = mountHook(() => clientModule.useRemoteDesktopHostStatus('host-live', true))
    const h2 = mountHook(() => clientModule.useRemoteDesktopHostStatus('host-live', true))

    // Two mounted subscribers share one RPC and one underlying live event subscription.
    expect(hostRequestMock).toHaveBeenCalledTimes(1)
    expect(hostSessionListeners.size).toBe(1)

    const liveStatus = makeStatus({ viewerCount: 2, enabled: true })
    for (const listener of hostSessionListeners) {
      listener('host-live', {
        kind: 'event',
        event: { type: 'remoteDesktop.status', status: liveStatus },
      })
    }

    expect(h1.current.status).toEqual(liveStatus)
    expect(h2.current.status).toEqual(liveStatus)
    expect(h1.current.loading).toBe(false)
    expect(h2.current.loading).toBe(false)

    // The earlier in-flight RPC resolves with older state and must not overwrite the newer live event.
    slowRpc.resolve(makeStatus({ viewerCount: 0, enabled: false }))
    await flushMicrotasks()

    expect(h1.current.status).toEqual(liveStatus)
    expect(h2.current.status).toEqual(liveStatus)

    h1.unmount()
    expect(hostSessionListeners.size).toBe(1)
    h2.unmount()
    expect(hostSessionListeners.size).toBe(0)
  })

  it('supports forced refresh and drops older in-flight responses', async () => {
    const rpc1 = createDeferred<RemoteDesktopHostStatus>()
    const rpc2 = createDeferred<RemoteDesktopHostStatus>()
    hostRequestMock.mockReturnValueOnce(rpc1.promise).mockReturnValueOnce(rpc2.promise)

    const hook = mountHook(() => clientModule.useRemoteDesktopHostStatus('host-refresh', true))
    expect(hostRequestMock).toHaveBeenCalledTimes(1)

    hook.current.refresh()
    expect(hostRequestMock).toHaveBeenCalledTimes(2)

    const freshStatus = makeStatus({ enabled: true, viewerCount: 1 })
    rpc2.resolve(freshStatus)
    await flushMicrotasks()
    expect(hook.current.status).toEqual(freshStatus)

    // Older RPC resolving later cannot overwrite the forced refresh result.
    rpc1.resolve(makeStatus({ enabled: false, viewerCount: 0 }))
    await flushMicrotasks()
    expect(hook.current.status).toEqual(freshStatus)

    hook.unmount()
  })

  it('handles offline (enabled === false) cleanly without leaking stale ready state or sending RPCs', async () => {
    const readyStatus = makeStatus()
    hostRequestMock.mockResolvedValueOnce(readyStatus)

    clientModule.prefetchRemoteDesktopHostStatus('host-offline')
    await flushMicrotasks()

    // While offline, the hook must report null status and loading: false without making RPC calls.
    let online = false
    const hook = mountHook(() => clientModule.useRemoteDesktopHostStatus('host-offline', online))
    expect(hook.current.status).toBeNull()
    expect(hook.current.loading).toBe(false)
    expect(hostRequestMock).toHaveBeenCalledTimes(1)
    expect(hostSessionListeners.size).toBe(0)

    // Calling refresh while offline is a no-op.
    hook.current.refresh()
    expect(hostRequestMock).toHaveBeenCalledTimes(1)

    // When the host comes back online, cached status is immediately available and refreshes in background.
    const reconnectedStatus = makeStatus({ enabled: false })
    hostRequestMock.mockResolvedValueOnce(reconnectedStatus)
    online = true
    hook.rerender()
    expect(hook.current.status).toEqual(readyStatus)
    expect(hook.current.loading).toBe(false)
    expect(hostRequestMock).toHaveBeenCalledTimes(2)

    await flushMicrotasks()
    expect(hook.current.status).toEqual(reconnectedStatus)

    // Dropping offline again immediately hides cached ready status.
    online = false
    hook.rerender()
    expect(hook.current.status).toBeNull()
    expect(hook.current.loading).toBe(false)
    expect(hostSessionListeners.size).toBe(0)

    hook.unmount()
  })

  it('caches unsupported status on RPC failure and prevents pre-clear requests from repopulating cache', async () => {
    hostRequestMock.mockRejectedValueOnce(new Error('Method not found'))

    clientModule.prefetchRemoteDesktopHostStatus('host-headless')
    await flushMicrotasks()

    const hook = mountHook(() => clientModule.useRemoteDesktopHostStatus('host-headless', true))
    expect(hook.current.status?.supported).toBe(false)
    expect(hook.current.loading).toBe(false)
    hook.unmount()

    // Clearing while an in-flight request is pending drops its late resolution.
    const staleRpc = createDeferred<RemoteDesktopHostStatus>()
    hostRequestMock.mockReturnValueOnce(staleRpc.promise)
    clientModule.prefetchRemoteDesktopHostStatus('host-clear')
    clientModule.clearRemoteDesktopHostStatusCache('host-clear')
    staleRpc.resolve(makeStatus())
    await flushMicrotasks()

    const nextRpc = createDeferred<RemoteDesktopHostStatus>()
    hostRequestMock.mockReturnValueOnce(nextRpc.promise)
    const afterClear = mountHook(() => clientModule.useRemoteDesktopHostStatus('host-clear', true))
    expect(afterClear.current.status).toBeNull()
    expect(afterClear.current.loading).toBe(true)
    afterClear.unmount()
  })
})
