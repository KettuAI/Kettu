import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactElement, ReactNode } from 'react'
import type { StateCreator } from 'zustand/vanilla'
import { PortRequestError, type PortErrorCode } from '@shared/port-rpc'
import type { HostConnection } from '@shared/remote/hosts'
import type {
  RemoteDesktopBinaryViewerHandle,
  RemoteDesktopEvent,
  RemoteDesktopHostStatus,
  RemoteDesktopNoticeCode,
  RemoteDesktopViewerInbound,
  RemoteDesktopViewerToHostControl,
} from '@shared/remote-desktop'
import {
  attachRemoteDesktopViewer,
  connectRemoteDesktopSession,
  detachRemoteDesktopViewer,
  disconnectAllRemoteDesktopSessions,
  disconnectRemoteDesktopSession,
  getReenterableRemoteDesktopSession,
  isRemoteDesktopSessionAlive,
  pruneRemoteDesktopSessions,
  reconcileRemoteDesktopModifiers,
  reconnectRemoteDesktopSession,
  recordRemoteDesktopWindowClosed,
  releaseRemoteDesktopInputs,
  remoteDesktopRouteCopyKey,
  remoteDesktopSessionKey,
  resetRemoteDesktopSessionsForTest,
  selectRemoteDesktopDisplay,
  sendRemoteDesktopKeyEvent,
  setRemoteDesktopDocumentHidden,
  setRemoteDesktopLastFrame,
  setRemoteDesktopMode,
  takeOverRemoteDesktopSession,
  toggleRemoteDesktopReadOnly,
  useRemoteDesktopSessionsStore,
  type RemoteDesktopCanvasSink,
} from '@renderer/stores/remote-desktop-sessions'
import type {
  ScreenHandover,
  ScreenWindowError,
  ScreenWindowLastFrame,
  ScreenWindowState,
} from '@shared/screen-window'
import { computeRemoteDesktopAvailability } from './remote-desktop-availability'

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

type MockMainView =
  | { kind: 'session'; sessionId: string }
  | { kind: 'remote-desktop'; hostId: string | null; hostName?: string }

let mockMainView: MockMainView = { kind: 'session', sessionId: 'session-1' }
const viewStoreListeners = new Set<() => void>()
const openRemoteDesktopMock = vi.fn<(hostId: string | null, hostName?: string) => void>()
const closeRemoteDesktopMock = vi.fn<(hostId: string | null, canShow: unknown) => void>()
const canShowMock = vi.fn<() => boolean>(() => true)

function setMockMainView(next: MockMainView): void {
  mockMainView = next
  for (const listener of [...viewStoreListeners]) listener()
}

function DropdownMenuItemStub(props: {
  disabled?: boolean
  onClick?: () => void
  children?: ReactNode
}): null {
  void props
  return null
}

function HugeiconsIconStub(props: Record<string, unknown>): null {
  void props
  return null
}

function useMockSyncExternalStore<T>(
  subscribe: (onStoreChange: () => void) => () => void,
  getSnapshot: () => T,
): T {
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
}

vi.mock('react', () => {
  const api = {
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
    ): T => useMockSyncExternalStore(subscribe, getSnapshot),
    useDebugValue: () => {},
  }
  return { ...api, default: api }
})

vi.mock('zustand', async () => {
  const { createStore } = await import('zustand/vanilla')
  const createImpl = <T>(initializer: StateCreator<T, [], []>) => {
    const api = createStore<T>(initializer)
    const useBoundStore = <U = T>(selector: (state: T) => U = (s) => s as unknown as U): U =>
      useMockSyncExternalStore(api.subscribe, () => selector(api.getState()))
    return Object.assign(useBoundStore, api)
  }
  return {
    create: <T>(initializer?: StateCreator<T, [], []>) =>
      initializer ? createImpl(initializer) : createImpl,
  }
})

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
  initReactI18next: {
    type: '3rdParty',
    init: () => {},
  },
}))

vi.mock('@hugeicons/react', () => ({
  HugeiconsIcon: HugeiconsIconStub,
}))

vi.mock('@renderer/app/history', () => ({
  canShow: canShowMock,
}))

vi.mock('@renderer/components/affect/app-shell', () => ({
  Icon: () => null,
}))

vi.mock('@renderer/components/ui/dropdown-menu', () => ({
  DropdownMenuItem: DropdownMenuItemStub,
}))

vi.mock('@renderer/features/settings/controls', () => ({
  SetButton: () => null,
}))

vi.mock('@renderer/features/settings/rows', () => ({
  RowFrame: () => null,
  RowText: () => null,
}))

vi.mock('@renderer/lib/platform', () => ({
  platform: 'darwin',
  isMac: true,
  isWindows: false,
  isLinux: false,
  isWeb: false,
  multiHost: true,
}))

const toastMock = vi.fn()

vi.mock('@renderer/components/ui/toast', () => ({
  toast: (...args: unknown[]) => toastMock(...args),
}))

vi.mock('@renderer/stores/view', () => ({
  openRemoteDesktop: (hostId: string | null, hostName?: string) =>
    openRemoteDesktopMock(hostId, hostName),
  openRemoteDesktopHub: vi.fn(),
  closeRemoteDesktop: (hostId: string | null, canShow: unknown) =>
    closeRemoteDesktopMock(hostId, canShow),
  useViewStore: Object.assign(
    <T>(selector: (state: { main: MockMainView }) => T): T =>
      useMockSyncExternalStore(
        (listener) => {
          viewStoreListeners.add(listener)
          return () => {
            viewStoreListeners.delete(listener)
          }
        },
        () => selector({ main: mockMainView }),
      ),
    {
      getState: () => ({ main: mockMainView }),
    },
  ),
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

const portFailure = (code: PortErrorCode): PortRequestError =>
  new PortRequestError({ code, message: code })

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

  it('caches unsupported status for a host that does not know the request and prevents pre-clear requests from repopulating cache', async () => {
    hostRequestMock.mockRejectedValue(portFailure('unknown_method'))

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

  describe('failed status requests (#9015)', () => {
    const refresh = () => clientModule.refreshRemoteDesktopHostStatus('host-a')
    const watch = () => {
      // The mount's own request fails too, so only the explicit refreshes below decide.
      hostRequestMock.mockRejectedValueOnce(portFailure('timeout'))
      return mountHook(() => clientModule.useRemoteDesktopHostStatus('host-a', true))
    }

    it('keeps the last status when a refresh times out', async () => {
      const ready = makeStatus()
      hostRequestMock.mockResolvedValueOnce(ready)
      await refresh()
      const hook = watch()

      hostRequestMock.mockRejectedValueOnce(portFailure('timeout'))
      await refresh()
      expect(hook.current).toMatchObject({ status: ready, loading: false, unknown: false })

      const next = makeStatus({ viewerCount: 1 })
      hostRequestMock.mockResolvedValueOnce(next)
      await refresh()
      expect(hook.current).toMatchObject({ status: next, loading: false, unknown: false })
      hook.unmount()
    })

    it('is unknown after a first failure, and can be tried again', async () => {
      const hook = watch()
      hostRequestMock.mockRejectedValueOnce(portFailure('timeout'))
      await refresh()
      expect(hook.current).toMatchObject({ status: null, loading: false, unknown: true })

      const retry = createDeferred<RemoteDesktopHostStatus>()
      hostRequestMock.mockReturnValueOnce(retry.promise)
      hook.current.refresh()
      expect(hook.current).toMatchObject({ status: null, loading: true, unknown: false })
      retry.resolve(makeStatus())
      await flushMicrotasks()
      expect(hook.current).toMatchObject({ status: makeStatus(), loading: false, unknown: false })
      hook.unmount()
    })

    it('takes an unavailable service as unsupported only when the host says it has none', async () => {
      const hook = watch()
      let hostInfo: object = {}
      hostRequestMock.mockImplementation((_hostId, method) =>
        method === 'host.info'
          ? Promise.resolve(hostInfo as RemoteDesktopHostStatus)
          : Promise.reject(portFailure('unavailable')),
      )
      await refresh()
      expect(hook.current).toMatchObject({ status: null, unknown: true })

      hostInfo = { remoteDesktop: false }
      await refresh()
      expect(hook.current.status?.supported).toBe(false)
      expect(hook.current.unknown).toBe(false)
      hook.unmount()
    })

    it('keeps the status of a host that goes offline and drops it with the host or its account', async () => {
      const ready = makeStatus()
      const online = { state: 'online', peer: true } as const
      const prune = (connection: HostConnection | null) =>
        clientModule.pruneRemoteDesktopHostStatuses(
          connection ? [{ id: 'host-a', connection }] : [],
        )
      for (const gone of [
        null,
        { state: 'stopped', reason: 'removed' },
        { state: 'stopped', reason: 'other_account' },
        { state: 'offline', relay: 'wrong_account' },
        { state: 'offline', relay: 'signed_out' },
      ] satisfies (HostConnection | null)[]) {
        hostRequestMock.mockResolvedValueOnce(ready)
        await refresh()
        const hook = watch()
        await flushMicrotasks()
        prune({ state: 'offline' })
        prune({ state: 'connecting' })
        prune(online)
        expect(hook.current.status).toEqual(ready)

        // An answer still on its way must not bring the dropped status back.
        const late = createDeferred<RemoteDesktopHostStatus>()
        hostRequestMock.mockReturnValueOnce(late.promise)
        const pending = refresh()
        prune(gone)
        expect(hook.current.status).toBeNull()
        late.resolve(ready)
        await pending
        expect(hook.current).toMatchObject({ status: null, unknown: false })
        hook.unmount()
      }
    })
  })
})

describe('RemoteDesktopMenuItem open/close state and MenuGlyph structure', () => {
  type RequestFn = (...args: unknown[]) => Promise<RemoteDesktopHostStatus>
  let hostRequestMock: ReturnType<typeof vi.fn<RequestFn>>
  let clientModule: typeof import('./remote-desktop-client')
  let entryModule: typeof import('./remote-desktop-entry')
  let glyphModule: typeof import('@renderer/features/shell/glyph')

  beforeEach(async () => {
    resetRemoteDesktopSessionsForTest()
    hostRequestMock = vi.fn<RequestFn>()
    mockMainView = { kind: 'session', sessionId: 'session-1' }
    viewStoreListeners.clear()
    openRemoteDesktopMock.mockReset()
    closeRemoteDesktopMock.mockReset()

    vi.stubGlobal('window', {
      kettu: {
        remoteDesktop: {
          request: vi.fn(),
          onEvent: () => () => {},
        },
        hosts: {
          request: (...args: unknown[]) => hostRequestMock(...args),
          onSession: () => () => {},
        },
      },
    })

    clientModule = await import('./remote-desktop-client')
    entryModule = await import('./remote-desktop-entry')
    glyphModule = await import('@renderer/features/shell/glyph')
    clientModule.clearRemoteDesktopHostStatusCache()
  })

  afterEach(() => {
    clientModule.clearRemoteDesktopHostStatusCache()
    viewStoreListeners.clear()
    vi.unstubAllGlobals()
  })

  function unwrapMenuItem(element: ReactElement | null) {
    expect(element).not.toBeNull()
    const wrapperProps = element!.props as {
      role?: string
      title?: string
      children: ReactElement<{
        disabled?: boolean
        onClick?: () => void
        children: [
          ReactElement,
          ReactElement<{ children: [ReactElement, ReactElement | false | undefined] }>,
        ]
      }>
    }
    expect(element!.type).toBe('div')
    expect(wrapperProps.role).toBe('none')
    const item = wrapperProps.children
    expect(item.type).toBe(DropdownMenuItemStub)
    const [iconEl, textColEl] = item.props.children
    const [titleSpan, reasonSpan] = textColEl.props.children
    return {
      wrapperTitle: wrapperProps.title,
      disabled: item.props.disabled,
      onClick: item.props.onClick,
      iconEl,
      label: (titleSpan.props as { children: string }).children,
      reason: reasonSpan ? (reasonSpan.props as { children: string }).children : null,
    }
  }

  it('renders a direct MenuGlyph (text-icon, 15px, no mr-1.5 wrapper) and toggles open/close actions by view state', async () => {
    hostRequestMock.mockResolvedValue(makeStatus())
    clientModule.prefetchRemoteDesktopHostStatus('host-a')
    await flushMicrotasks()

    const hook = mountHook(() =>
      entryModule.RemoteDesktopMenuItem({
        hostId: 'host-a',
        hostName: 'Work Mac',
        online: true,
      }),
    )

    // Initially closed: renders Open Remote Desktop with a direct MenuGlyph child.
    const closedView = unwrapMenuItem(hook.current as ReactElement | null)
    expect(closedView.disabled).toBe(false)
    expect(closedView.wrapperTitle).toBeUndefined()
    expect(closedView.label).toBe('entry.open')
    expect(closedView.reason).toBeNull()
    expect(closedView.iconEl.type).toBe(glyphModule.MenuGlyph)
    const iconProp = (closedView.iconEl.props as { icon: unknown }).icon
    expect(iconProp).toBeDefined()

    // Verify MenuGlyph resolves directly to HugeiconsIcon with size 15 and `text-icon` color.
    const glyphEl = glyphModule.MenuGlyph(
      closedView.iconEl.props as Parameters<typeof glyphModule.MenuGlyph>[0],
    )
    expect(glyphEl.type).toBe(glyphModule.Glyph)
    const svgEl = glyphModule.Glyph(glyphEl.props as Parameters<typeof glyphModule.Glyph>[0])
    expect(svgEl.type).toBe(HugeiconsIconStub)
    expect(svgEl.props).toMatchObject({
      icon: iconProp,
      size: 15,
      className: 'text-icon',
      color: 'currentColor',
      strokeWidth: 1.9,
    })

    closedView.onClick?.()
    expect(openRemoteDesktopMock).toHaveBeenCalledTimes(1)
    expect(openRemoteDesktopMock).toHaveBeenCalledWith('host-a', 'Work Mac')
    expect(closeRemoteDesktopMock).not.toHaveBeenCalled()

    // Opening a DIFFERENT host leaves host-a in the openable state.
    setMockMainView({ kind: 'remote-desktop', hostId: 'host-b', hostName: 'Lab PC' })
    const otherHostOpen = unwrapMenuItem(hook.current as ReactElement | null)
    expect(otherHostOpen.label).toBe('entry.open')
    expect(otherHostOpen.disabled).toBe(false)

    // Opening host-a switches label to Close remote desktop and invokes closeRemoteDesktop on click.
    setMockMainView({ kind: 'remote-desktop', hostId: 'host-a', hostName: 'Work Mac' })
    const openView = unwrapMenuItem(hook.current as ReactElement | null)
    expect(openView.disabled).toBe(false)
    expect(openView.wrapperTitle).toBeUndefined()
    expect(openView.label).toBe('entry.close')
    expect(openView.reason).toBeNull()
    expect(openView.iconEl.type).toBe(glyphModule.MenuGlyph)

    openView.onClick?.()
    expect(closeRemoteDesktopMock).toHaveBeenCalledTimes(1)
    expect(closeRemoteDesktopMock).toHaveBeenCalledWith('host-a', canShowMock)
    expect(openRemoteDesktopMock).toHaveBeenCalledTimes(1)

    hook.unmount()
  })

  it('keeps Close remote desktop visible and actionable even if the open host goes offline, while still hiding/disabling closed hosts', async () => {
    hostRequestMock.mockResolvedValueOnce(makeStatus({ enabled: false }))
    clientModule.prefetchRemoteDesktopHostStatus('host-disabled')
    await flushMicrotasks()

    const disabledHook = mountHook(() =>
      entryModule.RemoteDesktopMenuItem({
        hostId: 'host-disabled',
        hostName: 'Office PC',
        online: true,
      }),
    )
    const disabledView = unwrapMenuItem(disabledHook.current as ReactElement | null)
    expect(disabledView.disabled).toBe(true)
    expect(disabledView.wrapperTitle).toBe('entry.enableLocalHint')
    expect(disabledView.label).toBe('entry.open')
    expect(disabledView.reason).toBe('entry.enableLocalHint')
    expect(disabledView.iconEl.type).toBe(glyphModule.MenuGlyph)
    disabledView.onClick?.()
    expect(openRemoteDesktopMock).not.toHaveBeenCalled()
    expect(closeRemoteDesktopMock).not.toHaveBeenCalled()
    disabledHook.unmount()

    // Unsupported closed host hides completely.
    hostRequestMock.mockResolvedValueOnce(makeStatus({ supported: false }))
    clientModule.prefetchRemoteDesktopHostStatus('host-headless')
    await flushMicrotasks()
    const unsupportedHook = mountHook(() =>
      entryModule.RemoteDesktopMenuItem({
        hostId: 'host-headless',
        hostName: 'Linux Box',
        online: true,
      }),
    )
    expect(unsupportedHook.current).toBeNull()
    unsupportedHook.unmount()

    // Open host that dropped offline remains visible, enabled, and closeable.
    setMockMainView({ kind: 'remote-desktop', hostId: 'host-dropped', hostName: 'Studio Mac' })
    const offlineOpenHook = mountHook(() =>
      entryModule.RemoteDesktopMenuItem({
        hostId: 'host-dropped',
        hostName: 'Studio Mac',
        online: false,
      }),
    )
    const offlineOpenView = unwrapMenuItem(offlineOpenHook.current as ReactElement | null)
    expect(offlineOpenView.disabled).toBe(false)
    expect(offlineOpenView.wrapperTitle).toBeUndefined()
    expect(offlineOpenView.label).toBe('entry.close')
    expect(offlineOpenView.reason).toBeNull()
    offlineOpenView.onClick?.()
    expect(closeRemoteDesktopMock).toHaveBeenCalledTimes(1)
    expect(closeRemoteDesktopMock).toHaveBeenCalledWith('host-dropped', canShowMock)
    offlineOpenHook.unmount()
  })
})

function createFakeBinaryHandle() {
  const listeners = new Set<(msg: RemoteDesktopViewerInbound) => void>()
  const sent: RemoteDesktopViewerToHostControl[] = []
  let closed = false
  const handle: RemoteDesktopBinaryViewerHandle = {
    send(msg) {
      sent.push(msg)
    },
    onMessage(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    close() {
      closed = true
    },
  }
  return {
    handle,
    sent,
    isClosed: () => closed,
    emit(msg: RemoteDesktopViewerInbound) {
      for (const listener of [...listeners]) listener(msg)
    },
  }
}

const noopCanvasSink: RemoteDesktopCanvasSink = {
  drawFrame: () => {},
  resizeCanvas: () => {},
}

describe('remote-desktop-sessions keep-alive lifecycle', () => {
  let fakeNow = 1_700_000_000_000

  beforeEach(() => {
    vi.useFakeTimers()
    fakeNow = 1_700_000_000_000
  })

  afterEach(() => {
    resetRemoteDesktopSessionsForTest()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('suspends with video.pause on detach, keeps thumbnail, and resumes without reconnecting', () => {
    const opens: ReturnType<typeof createFakeBinaryHandle>[] = []
    resetRemoteDesktopSessionsForTest({
      openBinaryViewer: () => {
        const fake = createFakeBinaryHandle()
        opens.push(fake)
        return fake.handle
      },
      request: vi.fn().mockResolvedValue(makeStatus()),
      subscribe: () => () => {},
      supportsWebCodecs: () => true,
      now: () => fakeNow,
      monotonicMs: () => fakeNow,
      idleSuspendMs: 5 * 60_000,
    })

    attachRemoteDesktopViewer('host-a', 'Amigoer', noopCanvasSink)
    expect(opens).toHaveLength(1)
    const conn = opens[0]!

    conn.emit({ type: 'phase', phase: 'live', routeKind: 'lan-direct' })
    conn.emit({
      type: 'control',
      message: {
        type: 'session.ready',
        viewerId: 'v-1',
        mode: 'control',
        codec: 'h264',
        hardware: true,
        width: 1920,
        height: 1080,
        displays: [],
        activeDisplayIndex: 0,
      },
    })

    const key = remoteDesktopSessionKey('host-a')
    expect(useRemoteDesktopSessionsStore.getState().byKey[key]?.phase).toBe('live')
    expect(getReenterableRemoteDesktopSession()?.hostId).toBe('host-a')

    // Detach (clicking `< Remote Desktop` or switching to a chat session) pauses video and keeps channel warm.
    detachRemoteDesktopViewer('host-a', 'data:image/jpeg;base64,THUMB')
    expect(conn.isClosed()).toBe(false)
    expect(conn.sent).toContainEqual({ type: 'video.pause', paused: true })

    const paused = useRemoteDesktopSessionsStore.getState().byKey[key]!
    expect(paused.phase).toBe('paused')
    expect(paused.attached).toBe(false)
    expect(paused.lastFrameDataUrl).toBe('data:image/jpeg;base64,THUMB')
    expect(paused.pauseExpiresAt).toBe(fakeNow + 5 * 60_000)
    expect(getReenterableRemoteDesktopSession()?.phase).toBe('paused')

    // Re-attaching within the 5-minute keep-alive window resumes immediately without a second connection.
    fakeNow += 2 * 60_000
    vi.advanceTimersByTime(2 * 60_000)
    expect(conn.isClosed()).toBe(false)

    conn.sent.length = 0
    attachRemoteDesktopViewer('host-a', 'Amigoer', noopCanvasSink)
    expect(opens).toHaveLength(1)
    expect(conn.sent).toContainEqual({ type: 'video.pause', paused: false })
    expect(conn.sent).toContainEqual({ type: 'video.requestKeyframe' })

    const resumed = useRemoteDesktopSessionsStore.getState().byKey[key]!
    expect(resumed.phase).toBe('live')
    expect(resumed.attached).toBe(true)
    expect(resumed.pausedAt).toBeNull()
    expect(resumed.pauseExpiresAt).toBeNull()

    // Prior idle timer must be cleared upon resume.
    fakeNow += 10 * 60_000
    vi.advanceTimersByTime(10 * 60_000)
    expect(conn.isClosed()).toBe(false)
    expect(useRemoteDesktopSessionsStore.getState().byKey[key]?.phase).toBe('live')
  })

  it('drops the no-display notice only once the host has a display again (#7940)', () => {
    const fake = createFakeBinaryHandle()
    resetRemoteDesktopSessionsForTest({
      openBinaryViewer: () => fake.handle,
      request: vi.fn().mockResolvedValue(makeStatus()),
      subscribe: () => () => {},
      supportsWebCodecs: () => true,
      now: () => fakeNow,
      monotonicMs: () => fakeNow,
    })
    attachRemoteDesktopViewer('host-a', 'Studio PC', noopCanvasSink)
    fake.emit({ type: 'phase', phase: 'live', routeKind: 'lan-direct' })
    const noticeCode = () =>
      useRemoteDesktopSessionsStore.getState().byKey[remoteDesktopSessionKey('host-a')]?.notice
        ?.code
    const changeDisplays = (count: number): void =>
      fake.emit({
        type: 'control',
        message: {
          type: 'displays.changed',
          displays: Array.from({ length: count }, (_, index) => ({
            id: index + 1,
            index,
            name: `Display ${index + 1}`,
            width: 1920,
            height: 1080,
            scaleFactor: 1,
            primary: index === 0,
          })),
          activeDisplayIndex: 0,
        },
      })

    fake.emit({
      type: 'control',
      message: { type: 'notice', code: 'no_active_display', message: 'No active display' },
    })
    changeDisplays(0)
    expect(noticeCode()).toBe('no_active_display')
    changeDisplays(1)
    expect(noticeCode()).toBeUndefined()

    fake.emit({
      type: 'control',
      message: { type: 'notice', code: 'uipi_blocked', message: 'Blocked' },
    })
    changeDisplays(1)
    expect(noticeCode()).toBe('uipi_blocked')
  })

  it('keeps the display-asleep notice until a picture from after it is drawn (#9249)', async () => {
    const decodes: Deferred<ImageBitmap>[] = []
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(() => {
        const deferred = createDeferred<ImageBitmap>()
        decodes.push(deferred)
        return deferred.promise
      }),
    )
    const opens: ReturnType<typeof createFakeBinaryHandle>[] = []
    resetRemoteDesktopSessionsForTest({
      openBinaryViewer: () => {
        const fake = createFakeBinaryHandle()
        opens.push(fake)
        return fake.handle
      },
      request: vi.fn().mockResolvedValue(makeStatus()),
      subscribe: () => () => {},
      supportsWebCodecs: () => false,
      now: () => fakeNow,
      monotonicMs: () => fakeNow,
    })
    const start = fakeNow
    const noticeCode = () =>
      useRemoteDesktopSessionsStore.getState().byKey[remoteDesktopSessionKey('host-a')]?.notice
        ?.code
    const notify = (code: 'display_asleep' | 'no_active_display'): void =>
      opens.at(-1)!.emit({ type: 'control', message: { type: 'notice', code, message: code } })
    let seq = 0
    /** Delivers a picture now, captured `capturedMs` after the start on the host's own clock. */
    const deliver = (capturedMs: number): void =>
      opens.at(-1)!.emit({
        type: 'video',
        packet: {
          kind: 'jpeg',
          displayIndex: 0,
          cursorIncluded: true,
          hardwareEncoded: false,
          seq: ++seq,
          timestampUs: 50_000_000 + capturedMs * 1000,
          width: 1280,
          height: 720,
          payload: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
        },
      })
    const draw = async (): Promise<void> => {
      decodes
        .shift()!
        .resolve({ width: 1280, height: 720, close: vi.fn() } as unknown as ImageBitmap)
      await flushMicrotasks()
    }

    attachRemoteDesktopViewer('host-a', 'Mac', noopCanvasSink)
    opens[0]!.emit({ type: 'phase', phase: 'live', routeKind: 'lan-direct' })
    deliver(0)
    await draw()

    // One picture is still decoding when the notice comes, and an older one arrives after it.
    fakeNow = start + 100
    deliver(100)
    fakeNow = start + 500
    notify('display_asleep')
    await draw()
    expect(noticeCode()).toBe('display_asleep')
    deliver(200)
    await draw()
    expect(noticeCode()).toBe('display_asleep')

    // A repeated notice counts from its own time; the picture of the woken display ends it.
    fakeNow = start + 5_000
    notify('display_asleep')
    deliver(4_900)
    await draw()
    expect(noticeCode()).toBe('display_asleep')
    fakeNow = start + 6_000
    deliver(6_000)
    expect(noticeCode()).toBe('display_asleep')
    await draw()
    expect(noticeCode()).toBeUndefined()

    // The later of the two display notices holds, each with its own way to end.
    notify('display_asleep')
    notify('no_active_display')
    fakeNow = start + 7_000
    deliver(7_000)
    await draw()
    expect(noticeCode()).toBe('no_active_display')
    notify('display_asleep')
    fakeNow = start + 8_000
    deliver(8_000)
    await draw()
    expect(noticeCode()).toBeUndefined()

    // Capture that starts its clock anew, as for another display, still ends it.
    notify('display_asleep')
    fakeNow = start + 9_000
    deliver(-40_000)
    await draw()
    expect(noticeCode()).toBeUndefined()

    // A new connection starts without the notice.
    notify('display_asleep')
    reconnectRemoteDesktopSession('host-a', 'Mac')
    expect(noticeCode()).toBeUndefined()
  })

  it.each(['binary', 'rpc'] as const)(
    'ends a restriction notice over the %s path and leaves other notices alone (#7827)',
    async (path) => {
      const fake = createFakeBinaryHandle()
      let emitRpc: ((event: RemoteDesktopEvent) => void) | null = null
      resetRemoteDesktopSessionsForTest({
        openBinaryViewer: () => (path === 'binary' ? fake.handle : null),
        request: vi.fn().mockResolvedValue({
          viewerId: 'v-1',
          mode: 'control',
          displays: [],
          activeDisplayIndex: 0,
          codec: 'h264',
          hardwareEncoder: true,
          width: 1920,
          height: 1080,
          activeController: null,
        }),
        subscribe: (_hostId, listener) => {
          emitRpc = listener
          return () => {}
        },
        supportsWebCodecs: () => true,
        now: () => fakeNow,
        monotonicMs: () => fakeNow,
      })
      attachRemoteDesktopViewer('host-a', 'Studio PC', noopCanvasSink)
      await flushMicrotasks()
      if (path === 'binary') fake.emit({ type: 'phase', phase: 'live', routeKind: 'lan-direct' })

      const session = () =>
        useRemoteDesktopSessionsStore.getState().byKey[remoteDesktopSessionKey('host-a')]!
      const after = (code: string, viewerId = 'v-1') => {
        const notice = { code: code as RemoteDesktopNoticeCode, message: '' }
        if (path === 'binary')
          fake.emit({ type: 'control', message: { type: 'notice', ...notice } })
        else emitRpc!({ type: 'remoteDesktop.notice', viewerId, ...notice })
        return session().notice?.code
      }

      expect(after('uipi_blocked')).toBe('uipi_blocked')
      if (path === 'rpc') expect(after('uipi_cleared', 'v-other')).toBe('uipi_blocked')
      expect(after('uipi_cleared')).toBeUndefined()
      expect(after('uipi_cleared')).toBeUndefined()
      expect(after('uipi_blocked')).toBe('uipi_blocked')

      expect(after('permission_lost')).toBe('permission_lost')
      expect(after('uipi_cleared')).toBe('permission_lost')
      expect(after('screen_saver_cleared')).toBe('permission_lost')
      // A newer plugin or host can send a code this version does not know.
      expect(after('something_new')).toBe('permission_lost')

      for (const code of [
        'screen_saver_view_only',
        'screen_saver_protected',
        'screen_saver_active',
      ]) {
        expect(after(code)).toBe(code)
        expect(after('uipi_cleared')).toBe(code)
        expect(after('screen_saver_cleared')).toBeUndefined()
      }
      expect(session().phase).toBe('live')
      expect(fake.isClosed()).toBe(false)
    },
  )

  it('keeps that the computer is locked apart from its other notices (#5790)', async () => {
    const fake = createFakeBinaryHandle()
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 1280, height: 720, close: vi.fn() })),
    )
    resetRemoteDesktopSessionsForTest({
      openBinaryViewer: () => fake.handle,
      request: vi.fn().mockResolvedValue(makeStatus()),
      subscribe: () => () => {},
      supportsWebCodecs: () => false,
      now: () => fakeNow,
      monotonicMs: () => fakeNow,
    })
    const session = () =>
      useRemoteDesktopSessionsStore.getState().byKey[remoteDesktopSessionKey('host-a')]!
    const notify = (code: RemoteDesktopNoticeCode): void =>
      fake.emit({ type: 'control', message: { type: 'notice', code, message: '' } })
    let seq = 0
    const picture = async (): Promise<void> => {
      fake.emit({
        type: 'video',
        packet: {
          kind: 'jpeg',
          displayIndex: 0,
          cursorIncluded: true,
          hardwareEncoded: false,
          seq: ++seq,
          timestampUs: fakeNow * 1000,
          width: 1280,
          height: 720,
          payload: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
        },
      })
      await flushMicrotasks()
    }
    attachRemoteDesktopViewer('host-a', 'Studio PC', noopCanvasSink)
    fake.emit({ type: 'phase', phase: 'live', routeKind: 'lan-direct' })

    notify('screen_locked')
    expect(session().locked).toBe('dark')
    // A picture sent before the lock still arrives.
    fakeNow += 500
    await picture()
    expect(session().locked).toBe('dark')
    // The display sleeps and wakes while the computer stays locked.
    notify('display_asleep')
    expect(session()).toMatchObject({ locked: 'dark', notice: { code: 'display_asleep' } })
    // One that comes later shows the lock screen itself, so it stays in view.
    fakeNow += 5_000
    await picture()
    expect(session()).toMatchObject({ locked: 'pictured', notice: null })
    notify('screen_unlocked')
    expect(session().locked).toBeNull()

    notify('screen_locked')
    reconnectRemoteDesktopSession('host-a', 'Studio PC')
    expect(session().locked).toBeNull()
  })

  it('auto-disconnects a suspended session after the 5-minute idle timeout expires', () => {
    const fake = createFakeBinaryHandle()
    resetRemoteDesktopSessionsForTest({
      openBinaryViewer: () => fake.handle,
      request: vi.fn().mockResolvedValue(makeStatus()),
      subscribe: () => () => {},
      supportsWebCodecs: () => true,
      now: () => fakeNow,
      monotonicMs: () => fakeNow,
      idleSuspendMs: 5 * 60_000,
    })

    attachRemoteDesktopViewer('host-b', 'Studio-Win11', noopCanvasSink)
    fake.emit({ type: 'phase', phase: 'live', routeKind: 'p2p' })
    detachRemoteDesktopViewer('host-b', null)

    expect(fake.isClosed()).toBe(false)
    fakeNow += 5 * 60_000
    vi.advanceTimersByTime(5 * 60_000)

    expect(fake.isClosed()).toBe(true)
    const snap = useRemoteDesktopSessionsStore.getState().byKey['host-b']!
    expect(snap.phase).toBe('closed')
    expect(snap.closedReason).toBe('idle_timeout')
    expect(getReenterableRemoteDesktopSession()).toBeNull()
    expect(snap.lastConnection?.closeReason).toBe('idle_timeout')
  })

  it('aborts half-open connections when detached before reaching live', () => {
    const fake = createFakeBinaryHandle()
    resetRemoteDesktopSessionsForTest({
      openBinaryViewer: () => fake.handle,
      request: vi.fn().mockResolvedValue(makeStatus()),
      subscribe: () => () => {},
      supportsWebCodecs: () => true,
      now: () => fakeNow,
      monotonicMs: () => fakeNow,
      idleSuspendMs: 5 * 60_000,
    })

    attachRemoteDesktopViewer('host-c', 'Office-MBP', noopCanvasSink)
    fake.emit({ type: 'phase', phase: 'p2p', routeKind: 'p2p' })
    detachRemoteDesktopViewer('host-c', null)

    expect(fake.isClosed()).toBe(true)
    expect(useRemoteDesktopSessionsStore.getState().byKey['host-c']?.phase).toBe('closed')
  })

  it('closes cleanly on explicit disconnect and window unload cleanup', () => {
    const handles: ReturnType<typeof createFakeBinaryHandle>[] = []
    resetRemoteDesktopSessionsForTest({
      openBinaryViewer: () => {
        const h = createFakeBinaryHandle()
        handles.push(h)
        return h.handle
      },
      request: vi.fn().mockResolvedValue(makeStatus()),
      subscribe: () => () => {},
      supportsWebCodecs: () => true,
      now: () => fakeNow,
      monotonicMs: () => fakeNow,
      idleSuspendMs: 5 * 60_000,
    })

    attachRemoteDesktopViewer('host-1', 'Mac-1', noopCanvasSink)
    handles[0]!.emit({ type: 'phase', phase: 'live', routeKind: 'lan-direct' })
    detachRemoteDesktopViewer('host-1', null)

    attachRemoteDesktopViewer('host-2', 'Mac-2', noopCanvasSink)
    handles[1]!.emit({ type: 'phase', phase: 'live', routeKind: 'p2p' })

    disconnectRemoteDesktopSession('host-1', 'user')
    expect(handles[0]!.isClosed()).toBe(true)
    expect(handles[1]!.isClosed()).toBe(false)

    disconnectAllRemoteDesktopSessions()
    expect(handles[1]!.isClosed()).toBe(true)
  })

  it('supports initialMode=view, setRemoteDesktopMode switching, and seamless sink handoff via expectedSink (#5904)', async () => {
    const fake = createFakeBinaryHandle()
    const openParams: unknown[] = []
    resetRemoteDesktopSessionsForTest({
      openBinaryViewer: (_hostId, params) => {
        openParams.push(params)
        return fake.handle
      },
      request: vi.fn().mockResolvedValue(makeStatus()),
      subscribe: () => () => {},
      supportsWebCodecs: () => true,
      now: () => fakeNow,
      monotonicMs: () => fakeNow,
      idleSuspendMs: 5 * 60_000,
    })

    const sidePaneSink: RemoteDesktopCanvasSink = { drawFrame: vi.fn(), resizeCanvas: vi.fn() }
    const fullViewerSink: RemoteDesktopCanvasSink = { drawFrame: vi.fn(), resizeCanvas: vi.fn() }

    // 1. Embedded side pane attaches in read-only 'view' mode so it never blocks an active Agent.
    attachRemoteDesktopViewer('host-agent', 'Studio Mac', sidePaneSink, { initialMode: 'view' })
    expect(openParams[0]).toMatchObject({ mode: 'view' })
    fake.emit({ type: 'phase', phase: 'live', routeKind: 'lan-direct' })
    fake.emit({
      type: 'control',
      message: {
        type: 'session.ready',
        viewerId: 'v-side',
        mode: 'view',
        codec: 'h264',
        hardware: true,
        width: 1920,
        height: 1080,
        displays: [],
        activeDisplayIndex: 0,
        activeController: {
          viewerId: 'v-agent',
          deviceId: 'local',
          deviceName: 'Office Mac',
          via: 'local',
          callerKind: 'agent',
          agentName: 'Claude Code',
        },
      },
    })

    // 2. Taking over sends session.takeOver because another controller (Agent) holds the mutex.
    await setRemoteDesktopMode('host-agent', 'control')
    expect(fake.sent).toContainEqual({ type: 'session.takeOver' })
    fake.emit({
      type: 'control',
      message: {
        type: 'mode.changed',
        viewerId: 'v-side',
        mode: 'control',
        activeController: {
          viewerId: 'v-side',
          deviceId: 'local',
          deviceName: 'This computer',
          via: 'local',
        },
      },
    })

    // 3. Handing back drops cleanly to 'view'.
    await setRemoteDesktopMode('host-agent', 'view')
    expect(fake.sent).toContainEqual({ type: 'session.setMode', mode: 'view' })

    // 4. Expanding to full viewer replaces sink; unmounting old side pane with expectedSink must NOT pause!
    const sentBeforeHandoff = fake.sent.length
    attachRemoteDesktopViewer('host-agent', 'Studio Mac', fullViewerSink)
    detachRemoteDesktopViewer('host-agent', null, sidePaneSink)
    const afterHandoff = useRemoteDesktopSessionsStore.getState().byKey['host-agent']
    expect(afterHandoff?.phase).toBe('live')
    expect(afterHandoff?.attached).toBe(true)
    expect(
      fake.sent.slice(sentBeforeHandoff).some((m) => m.type === 'video.pause' && m.paused === true),
    ).toBe(false)

    // Detaching the active full viewer sink pauses normally.
    detachRemoteDesktopViewer('host-agent', null, fullViewerSink)
    expect(useRemoteDesktopSessionsStore.getState().byKey['host-agent']?.phase).toBe('paused')
  })

  describe.each(['view', 'control'] as const)('reconnecting a %s session (#8685)', (mode) => {
    const other = mode === 'view' ? 'control' : 'view'

    function openLiveSession() {
      const opens: ReturnType<typeof createFakeBinaryHandle>[] = []
      const modes: unknown[] = []
      resetRemoteDesktopSessionsForTest({
        openBinaryViewer: (_hostId, params) => {
          const fake = createFakeBinaryHandle()
          opens.push(fake)
          modes.push(params?.mode)
          return fake.handle
        },
        request: vi.fn().mockResolvedValue(makeStatus()),
        subscribe: () => () => {},
        supportsWebCodecs: () => true,
        now: () => fakeNow,
        monotonicMs: () => fakeNow,
        idleSuspendMs: 5 * 60_000,
      })
      // Open in the other mode and switch, so the mode in use differs from the one first asked for.
      attachRemoteDesktopViewer('host-mode', 'Mac', noopCanvasSink, { initialMode: other })
      opens[0]!.emit({ type: 'phase', phase: 'live', routeKind: 'p2p' })
      opens[0]!.emit({
        type: 'control',
        message: { type: 'mode.changed', viewerId: 'v-1', mode, activeController: null },
      })
      return { opens, modes }
    }

    const currentMode = () => useRemoteDesktopSessionsStore.getState().byKey['host-mode']?.mode

    it('keeps the mode on a manual reconnect', () => {
      const { opens, modes } = openLiveSession()
      opens[0]!.emit({ type: 'closed', reason: 'host_disconnected' })
      reconnectRemoteDesktopSession('host-mode', 'Mac')
      expect(modes).toEqual([other, mode])
      expect(currentMode()).toBe(mode)
    })

    it('keeps the mode on every automatic reconnect after a P2P drop', () => {
      const { opens, modes } = openLiveSession()
      for (const [index, delay] of [1_500, 3_000, 6_000].entries()) {
        opens[index]!.emit({ type: 'closed', transportDropped: true, routeKind: 'p2p' })
        vi.advanceTimersByTime(delay)
      }
      expect(modes).toEqual([other, mode, mode, mode])
      expect(currentMode()).toBe(mode)
    })

    it('keeps the mode when a closed session is reopened by a remounted viewer', () => {
      const { opens, modes } = openLiveSession()
      detachRemoteDesktopViewer('host-mode', null)
      opens[0]!.emit({ type: 'closed', reason: 'host_disconnected' })
      attachRemoteDesktopViewer('host-mode', 'Mac', noopCanvasSink)
      expect(modes).toEqual([other, mode])
      expect(currentMode()).toBe(mode)
    })
  })

  describe('recent activity across reconnects (#9016, #9017)', () => {
    function openLiveSession(connectTimeoutMs?: number) {
      const opens: ReturnType<typeof createFakeBinaryHandle>[] = []
      const request = vi.fn().mockResolvedValue(makeStatus())
      resetRemoteDesktopSessionsForTest({
        openBinaryViewer: () => {
          const fake = createFakeBinaryHandle()
          opens.push(fake)
          return fake.handle
        },
        request,
        subscribe: () => () => {},
        supportsWebCodecs: () => true,
        now: () => fakeNow,
        monotonicMs: () => fakeNow,
        idleSuspendMs: 5 * 60_000,
        ...(connectTimeoutMs ? { connectTimeoutMs } : {}),
      })
      attachRemoteDesktopViewer('host-act', 'Mac', noopCanvasSink)
      goLive(opens[0]!)
      return { opens, request }
    }

    const goLive = (fake: ReturnType<typeof createFakeBinaryHandle>) =>
      fake.emit({ type: 'phase', phase: 'live', routeKind: 'p2p' })
    const drop = (fake: ReturnType<typeof createFakeBinaryHandle>) =>
      fake.emit({ type: 'closed', transportDropped: true, routeKind: 'p2p' })
    const lastConn = () =>
      useRemoteDesktopSessionsStore.getState().byKey['host-act']?.lastConnection ?? null

    it('keeps the original start across an automatic reconnect until disconnect', () => {
      const { opens } = openLiveSession()
      const startedAt = fakeNow
      fakeNow += 10_000
      drop(opens[0]!)
      vi.advanceTimersByTime(1_500)
      fakeNow += 1_500
      goLive(opens[1]!)
      expect(lastConn()).toBeNull()

      fakeNow += 5_000
      disconnectRemoteDesktopSession('host-act')
      expect(lastConn()).toMatchObject({ startedAt, endedAt: fakeNow })
    })

    it('keeps the original start when an automatic reconnect falls back to RPC', async () => {
      const { opens, request } = openLiveSession()
      const startedAt = fakeNow
      drop(opens[0]!)
      vi.advanceTimersByTime(1_500)
      fakeNow += 1_500
      request.mockResolvedValue({
        viewerId: 'v-rpc',
        mode: 'control',
        codec: 'h264',
        displays: [],
        activeDisplayIndex: 0,
        activeController: null,
        width: 0,
        height: 0,
      })
      opens[1]!.emit({ type: 'fallback-rpc', routeKind: 'lan-direct' })
      await vi.advanceTimersByTimeAsync(0)
      const session = useRemoteDesktopSessionsStore.getState().byKey['host-act']
      expect(session).toMatchObject({ phase: 'live', viewerId: 'v-rpc', connectedAt: startedAt })
      expect(lastConn()).toBeNull()
    })

    it('records the previous connection when the user reconnects a live session', () => {
      const { opens } = openLiveSession()
      const firstStart = fakeNow
      fakeNow += 10_000
      const endedAt = fakeNow
      reconnectRemoteDesktopSession('host-act', 'Mac')
      expect(lastConn()).toMatchObject({ startedAt: firstStart, endedAt })
      fakeNow += 2_000
      goLive(opens[1]!)
      expect(useRemoteDesktopSessionsStore.getState().byKey['host-act']?.connectedAt).toBe(fakeNow)
    })

    it.each(['error', 'timeout', 'rpc-error'] as const)(
      'records lastConnection when an automatic reconnect ends in %s',
      async (failure) => {
        const { opens, request } = openLiveSession(20_000)
        const startedAt = fakeNow
        drop(opens[0]!)
        vi.advanceTimersByTime(1_500)
        fakeNow += 3_000
        if (failure === 'error') {
          opens[1]!.emit({ type: 'error', error: { code: 'unavailable', message: 'Failed' } })
        } else if (failure === 'timeout') {
          vi.advanceTimersByTime(20_000)
        } else {
          request.mockRejectedValue(new Error('Failed'))
          opens[1]!.emit({ type: 'fallback-rpc', routeKind: 'lan-direct' })
          await vi.advanceTimersByTimeAsync(0)
        }
        expect(useRemoteDesktopSessionsStore.getState().byKey['host-act']?.phase).toBe('error')
        expect(lastConn()).toMatchObject({ startedAt, endedAt: fakeNow })
      },
    )

    it('starts the duration of a manual reconnect when it goes live', () => {
      const { opens } = openLiveSession()
      fakeNow += 10_000
      disconnectRemoteDesktopSession('host-act')
      fakeNow += 60_000
      reconnectRemoteDesktopSession('host-act', 'Mac')
      fakeNow += 2_000
      goLive(opens[1]!)
      const startedAt = fakeNow
      fakeNow += 5_000
      disconnectRemoteDesktopSession('host-act')
      expect(lastConn()).toMatchObject({ startedAt, endedAt: fakeNow })
    })

    it('preserves the previous lastConnection when a reopened session is cancelled before live', () => {
      openLiveSession()
      fakeNow += 8_000
      disconnectRemoteDesktopSession('host-act')
      const before = lastConn()
      expect(before).not.toBeNull()
      attachRemoteDesktopViewer('host-act', 'Mac', noopCanvasSink)
      detachRemoteDesktopViewer('host-act')
      expect(lastConn()).toEqual(before)
    })
  })

  it('tracks viewer keys and emits key-ups plus input.releaseAll on blur, visibility hide, display switch, mode switch, and disconnect', async () => {
    const fake = createFakeBinaryHandle()
    resetRemoteDesktopSessionsForTest({
      openBinaryViewer: () => fake.handle,
      request: vi.fn().mockResolvedValue(makeStatus()),
      subscribe: () => () => {},
      supportsWebCodecs: () => true,
      now: () => fakeNow,
      monotonicMs: () => fakeNow,
      idleSuspendMs: 5 * 60_000,
    })

    attachRemoteDesktopViewer('host-win', 'Win11 PC', noopCanvasSink)
    fake.emit({ type: 'phase', phase: 'live', routeKind: 'lan-direct' })
    fake.emit({
      type: 'control',
      message: {
        type: 'session.ready',
        viewerId: 'v-win',
        mode: 'control',
        codec: 'h264',
        hardware: true,
        width: 1920,
        height: 1080,
        displays: [],
        activeDisplayIndex: 0,
      },
    })

    const baseKey = {
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
    }

    // 1. Uncaptured standalone ControlLeft / MetaLeft never send key-down to the host.
    fake.sent.length = 0
    expect(
      sendRemoteDesktopKeyEvent(
        'host-win',
        'down',
        { ...baseKey, code: 'ControlLeft', ctrlKey: true },
        { captureShortcuts: false },
      ),
    ).toBe(false)
    expect(
      sendRemoteDesktopKeyEvent(
        'host-win',
        'down',
        { ...baseKey, code: 'MetaLeft', metaKey: true },
        { captureShortcuts: false },
      ),
    ).toBe(false)
    expect(fake.sent).toEqual([])

    // 2. Captured MetaLeft + ShiftLeft -> explicit blur/capture-toggle release emits key-ups in
    // reverse order followed by input.releaseAll.
    expect(
      sendRemoteDesktopKeyEvent(
        'host-win',
        'down',
        { ...baseKey, code: 'MetaLeft', metaKey: true },
        { captureShortcuts: true },
      ),
    ).toBe(true)
    expect(
      sendRemoteDesktopKeyEvent(
        'host-win',
        'down',
        { ...baseKey, code: 'ShiftLeft', metaKey: true, shiftKey: true },
        { captureShortcuts: true },
      ),
    ).toBe(true)
    fake.sent.length = 0
    releaseRemoteDesktopInputs('host-win')
    expect(fake.sent).toEqual([
      { type: 'input', event: { kind: 'key', code: 'ShiftLeft', action: 'up', modifiers: [] } },
      { type: 'input', event: { kind: 'key', code: 'MetaLeft', action: 'up', modifiers: [] } },
      { type: 'input.releaseAll' },
    ])

    // 3. Pointer modifier reconciliation heals a missed modifier keyup on click.
    sendRemoteDesktopKeyEvent(
      'host-win',
      'down',
      { ...baseKey, code: 'AltLeft', altKey: true },
      { captureShortcuts: true },
    )
    fake.sent.length = 0
    reconcileRemoteDesktopModifiers('host-win', baseKey)
    expect(fake.sent).toEqual([
      { type: 'input', event: { kind: 'key', code: 'AltLeft', action: 'up', modifiers: [] } },
    ])

    // 4. Document hidden releases tracked keys + input.releaseAll before video.pause(true).
    sendRemoteDesktopKeyEvent(
      'host-win',
      'down',
      { ...baseKey, code: 'ShiftLeft', shiftKey: true },
      { captureShortcuts: false },
    )
    fake.sent.length = 0
    setRemoteDesktopDocumentHidden('host-win', true)
    expect(fake.sent).toEqual([
      { type: 'input', event: { kind: 'key', code: 'ShiftLeft', action: 'up', modifiers: [] } },
      { type: 'input.releaseAll' },
      { type: 'video.pause', paused: true },
    ])
    setRemoteDesktopDocumentHidden('host-win', false)

    // 5. Display switch releases held keys before session.selectDisplay.
    sendRemoteDesktopKeyEvent(
      'host-win',
      'down',
      { ...baseKey, code: 'KeyD' },
      { captureShortcuts: false },
    )
    fake.sent.length = 0
    await selectRemoteDesktopDisplay('host-win', 1)
    expect(fake.sent).toEqual([
      { type: 'input', event: { kind: 'key', code: 'KeyD', action: 'up', modifiers: [] } },
      { type: 'input.releaseAll' },
      { type: 'session.selectDisplay', displayIndex: 1 },
    ])

    // 6. Switching to read-only ('view') releases held keys before session.setMode('view'), and
    // once in 'view' mode releaseRemoteDesktopInputs is a silent no-op.
    sendRemoteDesktopKeyEvent(
      'host-win',
      'down',
      { ...baseKey, code: 'KeyA' },
      { captureShortcuts: false },
    )
    fake.sent.length = 0
    await toggleRemoteDesktopReadOnly('host-win')
    expect(fake.sent).toEqual([
      { type: 'input', event: { kind: 'key', code: 'KeyA', action: 'up', modifiers: [] } },
      { type: 'input.releaseAll' },
      { type: 'session.setMode', mode: 'view' },
    ])
    fake.emit({
      type: 'control',
      message: {
        type: 'mode.changed',
        viewerId: 'v-win',
        mode: 'view',
        activeController: null,
      },
    })
    fake.sent.length = 0
    releaseRemoteDesktopInputs('host-win')
    expect(fake.sent).toEqual([])

    // 7. Re-enter control mode and verify disconnect releases held keys + input.releaseAll before close.
    await setRemoteDesktopMode('host-win', 'control')
    fake.emit({
      type: 'control',
      message: {
        type: 'mode.changed',
        viewerId: 'v-win',
        mode: 'control',
        activeController: {
          viewerId: 'v-win',
          deviceId: 'local',
          deviceName: 'Mac',
          via: 'direct',
        },
      },
    })
    sendRemoteDesktopKeyEvent(
      'host-win',
      'down',
      { ...baseKey, code: 'ControlLeft', ctrlKey: true },
      { captureShortcuts: true },
    )
    fake.sent.length = 0
    disconnectRemoteDesktopSession('host-win', 'user')
    expect(fake.sent).toEqual([
      { type: 'input', event: { kind: 'key', code: 'ControlLeft', action: 'up', modifiers: [] } },
      { type: 'input.releaseAll' },
    ])
    expect(fake.isClosed()).toBe(true)
  })

  it('ignores stale JPEG decode callbacks and resets jpegBusy across reconnects (#6928)', async () => {
    const decodeQueue: Deferred<ImageBitmap>[] = []
    const createImageBitmapMock = vi.fn(() => {
      const deferred = createDeferred<ImageBitmap>()
      decodeQueue.push(deferred)
      return deferred.promise
    })
    vi.stubGlobal('createImageBitmap', createImageBitmapMock)

    const opens: ReturnType<typeof createFakeBinaryHandle>[] = []
    resetRemoteDesktopSessionsForTest({
      openBinaryViewer: () => {
        const fake = createFakeBinaryHandle()
        opens.push(fake)
        return fake.handle
      },
      request: vi.fn().mockResolvedValue(makeStatus()),
      subscribe: () => () => {},
      supportsWebCodecs: () => false,
      now: () => fakeNow,
      monotonicMs: () => fakeNow,
      idleSuspendMs: 5 * 60_000,
    })

    const drawFrame = vi.fn()
    const sink: RemoteDesktopCanvasSink = { drawFrame, resizeCanvas: vi.fn() }
    attachRemoteDesktopViewer('host-jpeg', 'Mac', sink)
    const conn1 = opens[0]!
    conn1.emit({ type: 'phase', phase: 'live', routeKind: 'lan-direct' })

    const makeJpegPacket = (seq: number) => ({
      type: 'video' as const,
      packet: {
        kind: 'jpeg' as const,
        displayIndex: 0,
        cursorIncluded: true,
        hardwareEncoded: false,
        seq,
        timestampUs: seq * 16_667,
        width: 1280,
        height: 720,
        payload: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      },
    })

    // Start decoding JPEG seq 1 on connection 1.
    conn1.emit(makeJpegPacket(1))
    expect(createImageBitmapMock).toHaveBeenCalledTimes(1)

    // Reconnect before seq 1 finishes decoding.
    reconnectRemoteDesktopSession('host-jpeg', 'Mac')
    const conn2 = opens[1]!
    conn2.emit({ type: 'phase', phase: 'live', routeKind: 'lan-direct' })

    // jpegBusy must be reset so connection 2's first JPEG frame is decoded instead of dropped.
    conn2.emit(makeJpegPacket(10))
    expect(createImageBitmapMock).toHaveBeenCalledTimes(2)
    expect(useRemoteDesktopSessionsStore.getState().byKey['host-jpeg']?.droppedFrames).toBe(0)

    // Stale bitmap from connection 1 resolves: must close without drawing, recording metrics,
    // sending decode ack on conn2, or clearing conn2's jpegBusy flag.
    const staleBitmap = { width: 640, height: 480, close: vi.fn() } as unknown as ImageBitmap
    conn2.sent.length = 0
    decodeQueue[0]!.resolve(staleBitmap)
    await flushMicrotasks()

    expect(staleBitmap.close).toHaveBeenCalledTimes(1)
    expect(drawFrame).not.toHaveBeenCalled()
    expect(useRemoteDesktopSessionsStore.getState().byKey['host-jpeg']?.hasFirstFrame).toBe(false)
    expect(conn2.sent.some((m) => m.type === 'video.ack' && m.seq === 1)).toBe(false)

    // Connection 2 is still decoding seq 10, so seq 11 must be dropped because jpegBusy stayed true.
    conn2.emit(makeJpegPacket(11))
    expect(createImageBitmapMock).toHaveBeenCalledTimes(2)
    expect(useRemoteDesktopSessionsStore.getState().byKey['host-jpeg']?.droppedFrames).toBe(1)

    // Connection 2's seq 10 finishes: draws, updates metrics, sends decode ack, and clears jpegBusy.
    const freshBitmap = { width: 1280, height: 720, close: vi.fn() } as unknown as ImageBitmap
    fakeNow += 12
    decodeQueue[1]!.resolve(freshBitmap)
    await flushMicrotasks()

    expect(drawFrame).toHaveBeenCalledTimes(1)
    expect(drawFrame).toHaveBeenCalledWith(freshBitmap, 1280, 720)
    expect(freshBitmap.close).toHaveBeenCalledTimes(1)
    const snap = useRemoteDesktopSessionsStore.getState().byKey['host-jpeg']!
    expect(snap.hasFirstFrame).toBe(true)
    expect(snap.resolution).toEqual({ width: 1280, height: 720 })
    expect(conn2.sent).toContainEqual({ type: 'video.ack', seq: 10, decodeMs: 12 })

    // Next frame on connection 2 decodes normally now that jpegBusy is false again.
    conn2.emit(makeJpegPacket(12))
    expect(createImageBitmapMock).toHaveBeenCalledTimes(3)
  })

  it('drops stale legacy control RPC responses after reconnect (#6928)', async () => {
    const setModeDeferred = createDeferred<{ mode: 'view' | 'control'; activeController: null }>()
    const takeOverDeferred = createDeferred<{
      mode: 'control'
      activeController: {
        viewerId: string
        deviceId: string
        deviceName: string
        via: 'direct'
      }
    }>()
    const toggleDeferred = createDeferred<{ mode: 'view' | 'control'; activeController: null }>()
    const selectDisplayDeferred = createDeferred<{
      activeDisplayIndex: number
      display: {
        id: number
        index: number
        name: string
        width: number
        height: number
        scaleFactor: number
        primary: boolean
      }
    }>()

    let openCount = 0
    let setModeCallCount = 0
    const requestMock = vi.fn((_hostId: string | null, method: string) => {
      if (method === 'remoteDesktop.status') return Promise.resolve(makeStatus())
      if (method === 'remoteDesktop.close') return Promise.resolve({ ok: true })
      if (method === 'remoteDesktop.open') {
        openCount += 1
        return Promise.resolve({
          viewerId: openCount === 1 ? 'v-old' : 'v-new',
          mode: 'control',
          displays: [
            {
              id: 1,
              index: 0,
              name: 'Primary',
              width: 1920,
              height: 1080,
              scaleFactor: 2,
              primary: true,
            },
            {
              id: 2,
              index: 1,
              name: 'Secondary',
              width: 1920,
              height: 1080,
              scaleFactor: 2,
              primary: false,
            },
          ],
          activeDisplayIndex: 0,
          codec: 'h264',
          hardwareEncoder: true,
          width: 1920,
          height: 1080,
          activeController: {
            viewerId: openCount === 1 ? 'v-old' : 'v-new',
            deviceId: 'local',
            deviceName: 'Mac',
            via: 'direct',
          },
        })
      }
      if (method === 'remoteDesktop.setMode') {
        setModeCallCount += 1
        return setModeCallCount === 1 ? setModeDeferred.promise : toggleDeferred.promise
      }
      if (method === 'remoteDesktop.takeOver') return takeOverDeferred.promise
      if (method === 'remoteDesktop.selectDisplay') return selectDisplayDeferred.promise
      return Promise.resolve({ ok: true })
    })

    resetRemoteDesktopSessionsForTest({
      openBinaryViewer: () => null,
      request: requestMock as never,
      subscribe: () => () => {},
      supportsWebCodecs: () => true,
      now: () => fakeNow,
      monotonicMs: () => fakeNow,
      idleSuspendMs: 5 * 60_000,
    })

    attachRemoteDesktopViewer('host-rpc', 'Legacy Host', noopCanvasSink)
    await flushMicrotasks()
    expect(useRemoteDesktopSessionsStore.getState().byKey['host-rpc']?.viewerId).toBe('v-old')

    // Start all 4 legacy RPCs on v-old (without awaiting them yet).
    const pSetMode = setRemoteDesktopMode('host-rpc', 'view')
    const pTakeOver = takeOverRemoteDesktopSession('host-rpc')
    const pToggle = toggleRemoteDesktopReadOnly('host-rpc')
    const pSelectDisplay = selectRemoteDesktopDisplay('host-rpc', 1)

    // Reconnect before any of the 4 RPCs settle; new session has viewerId 'v-new', mode 'control', display 0.
    reconnectRemoteDesktopSession('host-rpc', 'Legacy Host')
    await flushMicrotasks()
    const afterReconnect = useRemoteDesktopSessionsStore.getState().byKey['host-rpc']!
    expect(afterReconnect.viewerId).toBe('v-new')
    expect(afterReconnect.mode).toBe('control')
    expect(afterReconnect.activeDisplayIndex).toBe(0)

    // Resolve all stale responses with conflicting values from the old epoch.
    setModeDeferred.resolve({ mode: 'view', activeController: null })
    takeOverDeferred.resolve({
      mode: 'control',
      activeController: {
        viewerId: 'v-old',
        deviceId: 'old-device',
        deviceName: 'Old Mac',
        via: 'direct',
      },
    })
    toggleDeferred.resolve({ mode: 'view', activeController: null })
    selectDisplayDeferred.resolve({
      activeDisplayIndex: 1,
      display: {
        id: 2,
        index: 1,
        name: 'Secondary',
        width: 1920,
        height: 1080,
        scaleFactor: 2,
        primary: false,
      },
    })
    await Promise.all([pSetMode, pTakeOver, pToggle, pSelectDisplay])

    const finalSnap = useRemoteDesktopSessionsStore.getState().byKey['host-rpc']!
    expect(finalSnap.viewerId).toBe('v-new')
    expect(finalSnap.mode).toBe('control')
    expect(finalSnap.activeController?.viewerId).toBe('v-new')
    expect(finalSnap.activeDisplayIndex).toBe(0)
  })

  it('transitions a stuck connecting or p2p session to error after connect timeout and allows reconnect (#6929)', () => {
    const opens: ReturnType<typeof createFakeBinaryHandle>[] = []
    resetRemoteDesktopSessionsForTest({
      openBinaryViewer: () => {
        const fake = createFakeBinaryHandle()
        opens.push(fake)
        return fake.handle
      },
      request: vi.fn().mockResolvedValue(makeStatus()),
      subscribe: () => () => {},
      supportsWebCodecs: () => true,
      now: () => fakeNow,
      monotonicMs: () => fakeNow,
      idleSuspendMs: 5 * 60_000,
    })

    // 1. Stuck in 'connecting' (e.g., port never arrives): times out after 30s and closes handle.
    attachRemoteDesktopViewer('host-timeout', 'Stuck Host', noopCanvasSink)
    const conn1 = opens[0]!
    expect(useRemoteDesktopSessionsStore.getState().byKey['host-timeout']?.phase).toBe('connecting')

    vi.advanceTimersByTime(29_999)
    expect(useRemoteDesktopSessionsStore.getState().byKey['host-timeout']?.phase).toBe('connecting')
    expect(conn1.isClosed()).toBe(false)

    vi.advanceTimersByTime(1)
    const timedOut = useRemoteDesktopSessionsStore.getState().byKey['host-timeout']!
    expect(timedOut.phase).toBe('error')
    expect(timedOut.viewerError?.code).toBe('timeout')
    expect(conn1.isClosed()).toBe(true)

    // Late messages on the timed-out handle are ignored.
    conn1.emit({ type: 'phase', phase: 'live', routeKind: 'lan-direct' })
    expect(useRemoteDesktopSessionsStore.getState().byKey['host-timeout']?.phase).toBe('error')

    // 2. Reconnecting succeeds and reaching 'live' clears the connect timeout.
    reconnectRemoteDesktopSession('host-timeout', 'Stuck Host')
    const conn2 = opens[1]!
    conn2.emit({ type: 'phase', phase: 'p2p', routeKind: 'p2p' })
    conn2.emit({ type: 'phase', phase: 'live', routeKind: 'p2p' })
    vi.advanceTimersByTime(60_000)
    expect(useRemoteDesktopSessionsStore.getState().byKey['host-timeout']?.phase).toBe('live')
    expect(conn2.isClosed()).toBe(false)
  })

  it('unsubscribes legacy status events when remoteDesktop.open fails (#7118)', async () => {
    const subs: {
      listener: (event: RemoteDesktopEvent) => void
      unsub: ReturnType<typeof vi.fn>
    }[] = []
    const openDeferreds: Deferred<unknown>[] = []
    const requestMock = vi.fn((_hostId: string | null, method: string) => {
      if (method === 'remoteDesktop.status') return Promise.resolve(makeStatus())
      if (method === 'remoteDesktop.close') return Promise.resolve({ ok: true })
      if (method === 'remoteDesktop.open') {
        const deferred = createDeferred<unknown>()
        openDeferreds.push(deferred)
        return deferred.promise
      }
      return Promise.resolve({ ok: true })
    })

    resetRemoteDesktopSessionsForTest({
      openBinaryViewer: () => null,
      request: requestMock as never,
      subscribe: (_hostId, listener) => {
        const unsub = vi.fn()
        subs.push({ listener, unsub })
        return unsub
      },
      supportsWebCodecs: () => true,
      now: () => fakeNow,
      monotonicMs: () => fakeNow,
      idleSuspendMs: 5 * 60_000,
    })

    // 1. Failed open on current epoch unsubscribes and stops status updates from mutating the errored entry.
    attachRemoteDesktopViewer('host-legacy-fail', 'Legacy Fail', noopCanvasSink)
    expect(subs).toHaveLength(1)
    expect(subs[0]!.unsub).not.toHaveBeenCalled()

    openDeferreds[0]!.reject(Object.assign(new Error('Permission denied'), { code: 'denied' }))
    await flushMicrotasks()

    expect(subs[0]!.unsub).toHaveBeenCalledTimes(1)
    const errored = useRemoteDesktopSessionsStore.getState().byKey['host-legacy-fail']!
    expect(errored.phase).toBe('error')
    expect(errored.viewerError).toEqual({ code: 'denied', message: 'Permission denied' })

    subs[0]!.listener({
      type: 'remoteDesktop.status',
      status: makeStatus({
        activeController: {
          viewerId: 'other-viewer',
          deviceId: 'other',
          deviceName: 'Other Mac',
          via: 'direct',
        },
        agentOperator: { sessionId: 'sess-1', agentName: 'Claude Code' },
        displays: [
          {
            id: 1,
            index: 0,
            name: 'Primary',
            width: 1920,
            height: 1080,
            scaleFactor: 2,
            primary: true,
          },
        ],
      }),
    })

    const afterStatus = useRemoteDesktopSessionsStore.getState().byKey['host-legacy-fail']!
    expect(afterStatus.phase).toBe('error')
    expect(afterStatus.activeController).toBeNull()
    expect(afterStatus.agentOperator).toBeNull()
    expect(afterStatus.displays).toEqual([])

    // 2. A stale open rejection from an earlier epoch must not unsubscribe the newer epoch's listener.
    attachRemoteDesktopViewer('host-legacy-race', 'Legacy Race', noopCanvasSink)
    expect(subs).toHaveLength(2)
    reconnectRemoteDesktopSession('host-legacy-race', 'Legacy Race')
    expect(subs).toHaveLength(3)
    expect(subs[1]!.unsub).toHaveBeenCalledTimes(1)
    expect(subs[2]!.unsub).not.toHaveBeenCalled()

    openDeferreds[2]!.resolve({
      viewerId: 'v-live',
      mode: 'control',
      displays: [],
      activeDisplayIndex: 0,
      codec: 'h264',
      hardwareEncoder: true,
      width: 1920,
      height: 1080,
      activeController: null,
    })
    openDeferreds[1]!.reject(new Error('Stale open failed'))
    await flushMicrotasks()

    expect(subs[2]!.unsub).not.toHaveBeenCalled()
    expect(useRemoteDesktopSessionsStore.getState().byKey['host-legacy-race']?.phase).toBe('live')
    subs[2]!.listener({
      type: 'remoteDesktop.status',
      status: makeStatus({
        agentOperator: { sessionId: 'sess-live', agentName: 'Codex' },
      }),
    })
    expect(
      useRemoteDesktopSessionsStore.getState().byKey['host-legacy-race']?.agentOperator,
    ).toEqual({ sessionId: 'sess-live', agentName: 'Codex' })
  })
})

describe('computeRemoteDesktopAvailability conditional sidebar visibility', () => {
  it('stays hidden when this computer is off and no paired one has a screen to share', () => {
    const result = computeRemoteDesktopAvailability({
      localAllowed: false,
      cachedStatuses: {
        self: makeStatus({ installed: false }),
        'linux-daemon': makeStatus({ supported: false, installed: false }),
      },
      sessions: {},
    })
    expect(result.available).toBe(false)
    expect(result.liveCount).toBe(0)
    expect(result.pausedCount).toBe(0)
    expect(result.agentCount).toBe(0)
  })

  it('appears when only this computer may be controlled', () => {
    const result = computeRemoteDesktopAvailability({
      localAllowed: true,
      cachedStatuses: {},
      sessions: {},
    })
    expect(result.available).toBe(true)
    expect(result.localAllowed).toBe(true)
    expect(result.anyRemoteSupported).toBe(false)
  })

  it('appears when a paired computer has a screen to share, on or off', () => {
    const result = computeRemoteDesktopAvailability({
      localAllowed: false,
      cachedStatuses: {
        'host-win': makeStatus({
          supported: true,
          enabled: false,
          agentOperator: { sessionId: 's-1', agentName: 'Claude Code' },
        }),
      },
      sessions: {},
    })
    expect(result.available).toBe(true)
    expect(result.localAllowed).toBe(false)
    expect(result.anyRemoteSupported).toBe(true)
    expect(result.agentCount).toBe(1)
  })
})

describe('last-frame memory lifecycle, hub connect, and card-to-window handover', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    resetRemoteDesktopSessionsForTest()
  })

  afterEach(() => {
    resetRemoteDesktopSessionsForTest()
    vi.useRealTimers()
  })

  it('captures and preserves lastFrameDataUrl on disconnect and clears it when host pairing is removed', () => {
    const fake = createFakeBinaryHandle()
    let now = 1_700_000_000_000
    resetRemoteDesktopSessionsForTest({
      openBinaryViewer: () => fake.handle,
      request: vi.fn().mockResolvedValue(makeStatus()),
      subscribe: () => () => {},
      supportsWebCodecs: () => true,
      now: () => now,
      monotonicMs: () => now,
      idleSuspendMs: 5 * 60_000,
    })

    const sink: RemoteDesktopCanvasSink = {
      drawFrame: () => {},
      resizeCanvas: () => {},
      captureThumbnail: () => 'data:image/jpeg;base64,FINALFRAME',
    }
    attachRemoteDesktopViewer('host-thumb', 'Studio Mac', sink)
    fake.emit({ type: 'phase', phase: 'live', routeKind: 'lan-direct' })
    now += 34_000
    disconnectRemoteDesktopSession('host-thumb', 'user')

    const afterDisconnect = useRemoteDesktopSessionsStore.getState().byKey['host-thumb']!
    expect(afterDisconnect.phase).toBe('closed')
    expect(afterDisconnect.lastFrameDataUrl).toBe('data:image/jpeg;base64,FINALFRAME')
    expect(afterDisconnect.lastConnection).toMatchObject({
      startedAt: 1_700_000_000_000,
      endedAt: 1_700_000_034_000,
      routeKind: 'lan-direct',
    })

    // Removing the paired computer purges its session and in-memory thumbnail.
    pruneRemoteDesktopSessions([])
    expect(useRemoteDesktopSessionsStore.getState().byKey['host-thumb']).toBeUndefined()
  })

  it('connects from a hub card, cancels cleanly, and reuses the live session on viewer attach', () => {
    const opens: ReturnType<typeof createFakeBinaryHandle>[] = []
    const now = 1_700_000_000_000
    resetRemoteDesktopSessionsForTest({
      openBinaryViewer: () => {
        const h = createFakeBinaryHandle()
        opens.push(h)
        return h.handle
      },
      request: vi.fn().mockResolvedValue(makeStatus()),
      subscribe: () => () => {},
      supportsWebCodecs: () => true,
      now: () => now,
      monotonicMs: () => now,
      idleSuspendMs: 5 * 60_000,
    })

    connectRemoteDesktopSession('host-card', 'Office PC', { intent: 'page' })
    expect(useRemoteDesktopSessionsStore.getState().byKey['host-card']?.phase).toBe('connecting')
    disconnectRemoteDesktopSession('host-card', 'user')
    expect(opens[0]!.isClosed()).toBe(true)
    expect(useRemoteDesktopSessionsStore.getState().byKey['host-card']?.lastConnection).toBeNull()

    connectRemoteDesktopSession('host-card', 'Office PC', { intent: 'page' })
    opens[1]!.emit({ type: 'phase', phase: 'live', routeKind: 'p2p' })
    expect(useRemoteDesktopSessionsStore.getState().byKey['host-card']?.phase).toBe('live')

    attachRemoteDesktopViewer('host-card', 'Office PC', noopCanvasSink)
    expect(opens).toHaveLength(2)
    expect(opens[1]!.sent).toContainEqual({ type: 'video.requestKeyframe' })
  })

  it('opens a standalone window straight from a hub card, preserves handover order, and handles failures without blank windows', async () => {
    const hooks: {
      onChanged?: (windows: ScreenWindowState[]) => void
      onOpenFailed?: (event: { hostId: string; error: ScreenWindowError }) => void
      onLastFrame?: (frame: ScreenWindowLastFrame) => void
    } = {}
    const openSpy = vi.fn<(handover: ScreenHandover) => void>()
    const closeSpy = vi.fn<(hostId: string) => void>()
    const focusSpy = vi.fn<(hostId: string) => void>()

    const screenWindowsApi = {
      list: vi.fn().mockResolvedValue([]),
      onChanged: (listener: (windows: ScreenWindowState[]) => void) => {
        hooks.onChanged = listener
        return () => {}
      },
      onOpenFailed: (listener: (event: { hostId: string; error: ScreenWindowError }) => void) => {
        hooks.onOpenFailed = listener
        return () => {}
      },
      onLastFrame: (listener: (frame: ScreenWindowLastFrame) => void) => {
        hooks.onLastFrame = listener
        return () => {}
      },
      open: openSpy,
      focus: focusSpy,
      askBack: vi.fn(),
      close: closeSpy,
    }
    vi.stubGlobal('window', { kettu: { screenWindows: screenWindowsApi } })

    const screenWindows = await import('@renderer/stores/screen-windows')
    const { useScreenWindowsStore } = await import('@renderer/stores/screen-window-list')
    screenWindows.resetScreenWindowsForTest()
    screenWindows.initScreenWindows()

    const opens: ReturnType<typeof createFakeBinaryHandle>[] = []
    let now = 1_700_000_000_000
    resetRemoteDesktopSessionsForTest({
      openBinaryViewer: () => {
        const h = createFakeBinaryHandle()
        opens.push(h)
        return h.handle
      },
      request: vi.fn().mockResolvedValue(makeStatus()),
      subscribe: () => () => {},
      supportsWebCodecs: () => true,
      now: () => now,
      monotonicMs: () => now,
      idleSuspendMs: 5 * 60_000,
    })

    try {
      // 1. Direct open from idle card: connects first, opens deferred window, keeps main connected until taken.
      screenWindows.openScreenInOwnWindow('host-w1', 'Studio Mac', 'lan-direct')
      expect(useScreenWindowsStore.getState().opening['host-w1']).toBe(true)
      expect(openSpy).not.toHaveBeenCalled()

      opens[0]!.emit({ type: 'phase', phase: 'live', routeKind: 'lan-direct' })
      expect(openSpy).toHaveBeenCalledWith({
        hostId: 'host-w1',
        hostName: 'Studio Mac',
        mode: 'control',
        quality: 'auto',
        routeKind: 'lan-direct',
        deferShow: true,
      })
      // Main-window connection stays alive until the new window reports taken (prevents premature host lock).
      expect(opens[0]!.isClosed()).toBe(false)

      hooks.onChanged?.([{ hostId: 'host-w1', hostName: 'Studio Mac', taken: false }])
      expect(opens[0]!.isClosed()).toBe(false)

      hooks.onChanged?.([{ hostId: 'host-w1', hostName: 'Studio Mac', taken: true }])
      expect(opens[0]!.isClosed()).toBe(true)
      expect(useScreenWindowsStore.getState().opening['host-w1']).toBeUndefined()

      // Window closes and sends its last rendered frame back in memory.
      now += 45_000
      hooks.onLastFrame?.({ hostId: 'host-w1', dataUrl: 'data:image/jpeg;base64,WINFRAME' })
      hooks.onChanged?.([])
      const closedSnap = useRemoteDesktopSessionsStore.getState().byKey['host-w1']!
      expect(closedSnap.lastFrameDataUrl).toBe('data:image/jpeg;base64,WINFRAME')
      expect(closedSnap.lastConnection).toMatchObject({ endedAt: now, routeKind: 'lan-direct' })

      // 2. Direct open from a paused card hands over the existing warm connection only once taken.
      openSpy.mockClear()
      attachRemoteDesktopViewer('host-wp', 'Paused Mac', noopCanvasSink)
      opens[1]!.emit({ type: 'phase', phase: 'live', routeKind: 'p2p' })
      detachRemoteDesktopViewer('host-wp', 'data:image/jpeg;base64,PAUSED')
      expect(useRemoteDesktopSessionsStore.getState().byKey['host-wp']?.phase).toBe('paused')
      screenWindows.openScreenInOwnWindow('host-wp', 'Paused Mac', 'p2p')
      expect(openSpy).toHaveBeenCalledWith({
        hostId: 'host-wp',
        hostName: 'Paused Mac',
        mode: 'control',
        quality: 'auto',
        routeKind: 'p2p',
        deferShow: true,
      })
      expect(opens[1]!.isClosed()).toBe(false)
      hooks.onChanged?.([{ hostId: 'host-wp', hostName: 'Paused Mac', taken: true }])
      expect(opens[1]!.isClosed()).toBe(true)
      hooks.onChanged?.([])

      // 3. Card-to-window failure before connecting never opens a window and surfaces the error on the card.
      openSpy.mockClear()
      screenWindows.openScreenInOwnWindow('host-w2', 'Den PC', 'p2p')
      expect(useScreenWindowsStore.getState().opening['host-w2']).toBe(true)
      opens[2]!.emit({
        type: 'error',
        error: {
          code: 'restricted',
          message: 'P2P failed',
          officialRelayRestricted: true,
          p2pReason: 'symmetric_nat',
        },
      })
      expect(openSpy).not.toHaveBeenCalled()
      expect(useScreenWindowsStore.getState().opening['host-w2']).toBeUndefined()
      expect(useRemoteDesktopSessionsStore.getState().byKey['host-w2']?.phase).toBe('error')

      // 4. Deferred window failing before `taken` closes the hidden window, drops main connect, and shows card error.
      openSpy.mockClear()
      screenWindows.openScreenInOwnWindow('host-w3', 'Lab Mac', 'p2p')
      opens[3]!.emit({ type: 'phase', phase: 'live', routeKind: 'p2p' })
      expect(openSpy).toHaveBeenCalledTimes(1)
      hooks.onOpenFailed?.({
        hostId: 'host-w3',
        error: { code: 'unavailable', message: 'Window could not connect' },
      })
      expect(opens[3]!.isClosed()).toBe(true)
      expect(useScreenWindowsStore.getState().opening['host-w3']).toBeUndefined()
      expect(useRemoteDesktopSessionsStore.getState().byKey['host-w3']?.viewerError?.message).toBe(
        'Window could not connect',
      )

      // 5. Cancelling mid-flight aborts connect and clears opening state.
      screenWindows.openScreenInOwnWindow('host-w4', 'Air', 'lan-direct')
      expect(useScreenWindowsStore.getState().opening['host-w4']).toBe(true)
      screenWindows.cancelOpenScreenInOwnWindow('host-w4')
      expect(opens[4]!.isClosed()).toBe(true)
      expect(useScreenWindowsStore.getState().opening['host-w4']).toBeUndefined()

      // 6. Updating last frame directly stores in memory without changing phase.
      setRemoteDesktopLastFrame('host-w4', 'Air', 'data:image/jpeg;base64,MEMONLY')
      expect(useRemoteDesktopSessionsStore.getState().byKey['host-w4']?.lastFrameDataUrl).toBe(
        'data:image/jpeg;base64,MEMONLY',
      )
    } finally {
      screenWindows.resetScreenWindowsForTest()
      vi.unstubAllGlobals()
    }
  })

  it('keeps a paused session alive with countdown and shows a warning toast when opening in its own window fails', async () => {
    toastMock.mockClear()
    const hooks: {
      onChanged: ((windows: ScreenWindowState[]) => void) | null
      onOpenFailed: ((event: { hostId: string; error: ScreenWindowError }) => void) | null
      onLastFrame: ((frame: ScreenWindowLastFrame) => void) | null
    } = { onChanged: null, onOpenFailed: null, onLastFrame: null }
    const openSpy = vi.fn<(handover: ScreenHandover) => void>()

    vi.stubGlobal('window', {
      kettu: {
        screenWindows: {
          list: vi.fn().mockResolvedValue([]),
          onChanged: (listener: (windows: ScreenWindowState[]) => void) => {
            hooks.onChanged = listener
            return () => {}
          },
          onOpenFailed: (
            listener: (event: { hostId: string; error: ScreenWindowError }) => void,
          ) => {
            hooks.onOpenFailed = listener
            return () => {}
          },
          onLastFrame: (listener: (frame: ScreenWindowLastFrame) => void) => {
            hooks.onLastFrame = listener
            return () => {}
          },
          open: openSpy,
          focus: vi.fn(),
          askBack: vi.fn(),
          close: vi.fn(),
        },
      },
    })

    const screenWindows = await import('@renderer/stores/screen-windows')
    const { useScreenWindowsStore } = await import('@renderer/stores/screen-window-list')
    screenWindows.resetScreenWindowsForTest()
    screenWindows.initScreenWindows()

    const opens: ReturnType<typeof createFakeBinaryHandle>[] = []
    const now = 1_700_000_000_000
    resetRemoteDesktopSessionsForTest({
      openBinaryViewer: () => {
        const h = createFakeBinaryHandle()
        opens.push(h)
        return h.handle
      },
      request: vi.fn().mockResolvedValue(makeStatus()),
      subscribe: () => () => {},
      supportsWebCodecs: () => true,
      now: () => now,
      monotonicMs: () => now,
      idleSuspendMs: 5 * 60_000,
    })

    try {
      attachRemoteDesktopViewer('host-pf', 'Studio Mac', noopCanvasSink)
      opens[0]!.emit({ type: 'phase', phase: 'live', routeKind: 'lan-direct' })
      detachRemoteDesktopViewer('host-pf', 'data:image/jpeg;base64,PAUSED')
      const beforeFail = useRemoteDesktopSessionsStore.getState().byKey['host-pf']!
      expect(beforeFail.phase).toBe('paused')
      expect(beforeFail.pauseExpiresAt).toBe(now + 5 * 60_000)

      screenWindows.openScreenInOwnWindow('host-pf', 'Studio Mac', 'lan-direct')
      expect(useScreenWindowsStore.getState().opening['host-pf']).toBe(true)
      expect(openSpy).toHaveBeenCalledTimes(1)

      hooks.onOpenFailed?.({
        hostId: 'host-pf',
        error: { code: 'unavailable', message: 'Standalone window timed out' },
      })

      const afterFail = useRemoteDesktopSessionsStore.getState().byKey['host-pf']!
      expect(useScreenWindowsStore.getState().opening['host-pf']).toBeUndefined()
      expect(afterFail.phase).toBe('paused')
      expect(afterFail.pauseExpiresAt).toBe(now + 5 * 60_000)
      expect(afterFail.viewerError).toBeNull()
      expect(opens[0]!.isClosed()).toBe(false)
      const avail = computeRemoteDesktopAvailability({
        localAllowed: false,
        cachedStatuses: {},
        sessions: useRemoteDesktopSessionsStore.getState().byKey,
      })
      expect(avail.pausedCount).toBe(1)
      expect(toastMock).toHaveBeenCalledWith('Standalone window timed out', undefined, {
        tone: 'warning',
      })
    } finally {
      screenWindows.resetScreenWindowsForTest()
      vi.unstubAllGlobals()
    }
  })

  it('keeps an existing paused or live session alive and shows a warning toast when opening in its own window has no own lane', async () => {
    toastMock.mockClear()
    const openSpy = vi.fn<(handover: ScreenHandover) => void>()

    vi.stubGlobal('window', {
      kettu: {
        screenWindows: {
          list: vi.fn().mockResolvedValue([]),
          onChanged: () => () => {},
          onOpenFailed: () => () => {},
          onLastFrame: () => () => {},
          open: openSpy,
          focus: vi.fn(),
          askBack: vi.fn(),
          close: vi.fn(),
        },
      },
    })

    const screenWindows = await import('@renderer/stores/screen-windows')
    screenWindows.resetScreenWindowsForTest()
    screenWindows.initScreenWindows()

    const now = 1_700_000_000_000
    resetRemoteDesktopSessionsForTest({
      openBinaryViewer: () => null,
      request: vi.fn().mockImplementation(async (_hostId: string | null, method: string) => {
        if (method === 'remoteDesktop.open') {
          return {
            viewerId: 'v-rpc-1',
            mode: 'control',
            codec: 'jpeg',
            displays: [],
            activeDisplayIndex: 0,
            activeController: null,
            width: 1280,
            height: 720,
          }
        }
        return makeStatus()
      }),
      subscribe: () => () => {},
      supportsWebCodecs: () => true,
      now: () => now,
      monotonicMs: () => now,
      idleSuspendMs: 5 * 60_000,
    })

    try {
      // Live session without ownLane (RPC fallback)
      attachRemoteDesktopViewer('host-nolane', 'Legacy Mac', noopCanvasSink)
      await Promise.resolve()
      await Promise.resolve()
      const liveSnap = useRemoteDesktopSessionsStore.getState().byKey['host-nolane']!
      expect(liveSnap.phase).toBe('live')
      expect(liveSnap.ownLane).toBe(false)

      screenWindows.openScreenInOwnWindow('host-nolane', 'Legacy Mac', 'direct')
      expect(openSpy).not.toHaveBeenCalled()
      expect(useRemoteDesktopSessionsStore.getState().byKey['host-nolane']?.phase).toBe('live')
      expect(useRemoteDesktopSessionsStore.getState().byKey['host-nolane']?.viewerError).toBeNull()
      expect(toastMock).toHaveBeenCalledTimes(1)

      // Paused session without ownLane
      toastMock.mockClear()
      detachRemoteDesktopViewer('host-nolane', 'data:image/jpeg;base64,RPC')
      expect(useRemoteDesktopSessionsStore.getState().byKey['host-nolane']?.phase).toBe('paused')

      screenWindows.openScreenInOwnWindow('host-nolane', 'Legacy Mac', 'direct')
      expect(openSpy).not.toHaveBeenCalled()
      const pausedAfter = useRemoteDesktopSessionsStore.getState().byKey['host-nolane']!
      expect(pausedAfter.phase).toBe('paused')
      expect(pausedAfter.pauseExpiresAt).toBe(now + 5 * 60_000)
      expect(pausedAfter.viewerError).toBeNull()
      expect(toastMock).toHaveBeenCalledTimes(1)
    } finally {
      screenWindows.resetScreenWindowsForTest()
      vi.unstubAllGlobals()
    }
  })

  it('keeps non-connecting metadata entries closed after a main-window reload while a standalone window stays open', async () => {
    const hooks: {
      onChanged: ((windows: ScreenWindowState[]) => void) | null
      onLastFrame: ((frame: ScreenWindowLastFrame) => void) | null
    } = { onChanged: null, onLastFrame: null }

    vi.stubGlobal('window', {
      kettu: {
        screenWindows: {
          // Simulates main window reloading while a standalone window is already open and taken.
          list: vi
            .fn()
            .mockResolvedValue([{ hostId: 'host-rel', hostName: 'Studio Mac', taken: true }]),
          onChanged: (listener: (windows: ScreenWindowState[]) => void) => {
            hooks.onChanged = listener
            return () => {}
          },
          onOpenFailed: () => () => {},
          onLastFrame: (listener: (frame: ScreenWindowLastFrame) => void) => {
            hooks.onLastFrame = listener
            return () => {}
          },
          open: vi.fn(),
          focus: vi.fn(),
          askBack: vi.fn(),
          close: vi.fn(),
        },
      },
    })

    const screenWindows = await import('@renderer/stores/screen-windows')
    screenWindows.resetScreenWindowsForTest()

    let now = 1_700_000_000_000
    resetRemoteDesktopSessionsForTest({
      openBinaryViewer: () => createFakeBinaryHandle().handle,
      request: vi.fn().mockResolvedValue(makeStatus()),
      subscribe: () => () => {},
      supportsWebCodecs: () => true,
      now: () => now,
      monotonicMs: () => now,
      idleSuspendMs: 5 * 60_000,
    })

    try {
      // Session pool is completely empty after reload.
      screenWindows.initScreenWindows()
      await Promise.resolve()
      await Promise.resolve()

      // Standalone window sends a last frame to the empty main-window pool.
      hooks.onLastFrame?.({ hostId: 'host-rel', dataUrl: 'data:image/jpeg;base64,RELOAD' })
      const afterFrame = useRemoteDesktopSessionsStore.getState().byKey['host-rel']!
      expect(afterFrame.phase).toBe('closed')
      expect(isRemoteDesktopSessionAlive(afterFrame.phase)).toBe(false)
      expect(afterFrame.lastFrameDataUrl).toBe('data:image/jpeg;base64,RELOAD')
      expect(
        computeRemoteDesktopAvailability({
          localAllowed: false,
          cachedStatuses: {},
          sessions: useRemoteDesktopSessionsStore.getState().byKey,
          ownWindows: 1,
        }).liveCount,
      ).toBe(1)

      // Standalone window closes: card must stay idle (not stuck in connecting) and sidebar count drops to 0.
      now += 20_000
      hooks.onChanged?.([])
      const afterClose = useRemoteDesktopSessionsStore.getState().byKey['host-rel']!
      expect(afterClose.phase).toBe('closed')
      expect(isRemoteDesktopSessionAlive(afterClose.phase)).toBe(false)
      expect(afterClose.lastFrameDataUrl).toBe('data:image/jpeg;base64,RELOAD')
      expect(afterClose.lastConnection).toMatchObject({ endedAt: now })
      expect(
        computeRemoteDesktopAvailability({
          localAllowed: false,
          cachedStatuses: {},
          sessions: useRemoteDesktopSessionsStore.getState().byKey,
          ownWindows: 0,
        }),
      ).toMatchObject({ liveCount: 0, pausedCount: 0 })

      // Directly recording a closed window into an empty pool also stays closed, never connecting.
      recordRemoteDesktopWindowClosed('host-rel-2', 'Office PC', now - 10_000, 'p2p')
      const directClosed = useRemoteDesktopSessionsStore.getState().byKey['host-rel-2']!
      expect(directClosed.phase).toBe('closed')
      expect(isRemoteDesktopSessionAlive(directClosed.phase)).toBe(false)
    } finally {
      screenWindows.resetScreenWindowsForTest()
      vi.unstubAllGlobals()
    }
  })

  it('tracks opening state during moveScreenOut handover, ignores duplicate clicks, and clears on failure or takeover', async () => {
    toastMock.mockClear()
    const hooks: {
      onChanged: ((windows: ScreenWindowState[]) => void) | null
      onOpenFailed: ((event: { hostId: string; error: ScreenWindowError }) => void) | null
    } = { onChanged: null, onOpenFailed: null }
    const openSpy = vi.fn<(handover: ScreenHandover) => void>()

    vi.stubGlobal('window', {
      kettu: {
        screenWindows: {
          list: vi.fn().mockResolvedValue([]),
          onChanged: (listener: (windows: ScreenWindowState[]) => void) => {
            hooks.onChanged = listener
            return () => {}
          },
          onOpenFailed: (
            listener: (event: { hostId: string; error: ScreenWindowError }) => void,
          ) => {
            hooks.onOpenFailed = listener
            return () => {}
          },
          onLastFrame: () => () => {},
          open: openSpy,
          focus: vi.fn(),
          askBack: vi.fn(),
          close: vi.fn(),
        },
      },
    })

    const screenWindows = await import('@renderer/stores/screen-windows')
    const { useScreenWindowsStore } = await import('@renderer/stores/screen-window-list')
    screenWindows.resetScreenWindowsForTest()
    screenWindows.initScreenWindows()

    const opens: ReturnType<typeof createFakeBinaryHandle>[] = []
    const now = 1_700_000_000_000
    resetRemoteDesktopSessionsForTest({
      openBinaryViewer: () => {
        const h = createFakeBinaryHandle()
        opens.push(h)
        return h.handle
      },
      request: vi.fn().mockResolvedValue(makeStatus()),
      subscribe: () => () => {},
      supportsWebCodecs: () => true,
      now: () => now,
      monotonicMs: () => now,
      idleSuspendMs: 5 * 60_000,
    })

    try {
      attachRemoteDesktopViewer('host-mv', 'Studio Mac', noopCanvasSink)
      opens[0]!.emit({ type: 'phase', phase: 'live', routeKind: 'lan-direct' })

      // Clicking Move enters opening state and ignores duplicate clicks while handing over.
      screenWindows.moveScreenOut('host-mv')
      screenWindows.moveScreenOut('host-mv')
      expect(useScreenWindowsStore.getState().opening['host-mv']).toBe(true)
      expect(openSpy).toHaveBeenCalledTimes(1)

      // Failure clears opening state, keeps live viewer connected, and shows toast.
      hooks.onOpenFailed?.({
        hostId: 'host-mv',
        error: { code: 'unavailable', message: 'Move failed' },
      })
      expect(useScreenWindowsStore.getState().opening['host-mv']).toBeUndefined()
      expect(useRemoteDesktopSessionsStore.getState().byKey['host-mv']?.phase).toBe('live')
      expect(opens[0]!.isClosed()).toBe(false)
      expect(toastMock).toHaveBeenCalledWith('Move failed', undefined, { tone: 'warning' })

      // Retry succeeds: opening clears and main disconnects once taken.
      screenWindows.moveScreenOut('host-mv')
      expect(useScreenWindowsStore.getState().opening['host-mv']).toBe(true)
      expect(openSpy).toHaveBeenCalledTimes(2)
      hooks.onChanged?.([{ hostId: 'host-mv', hostName: 'Studio Mac', taken: true }])
      expect(useScreenWindowsStore.getState().opening['host-mv']).toBeUndefined()
      expect(opens[0]!.isClosed()).toBe(true)
    } finally {
      screenWindows.resetScreenWindowsForTest()
      vi.unstubAllGlobals()
    }
  })

  it('maps relay routes to Quality relay only when confirmed to carry video, using generic Relay as fallback', () => {
    // Uncertain / fallback relay (e.g. Web host card before live, or viewer connecting/errored over sponsor relay)
    expect(remoteDesktopRouteCopyKey('relay', false)).toBe('viewer.route.relay')
    // Confirmed video-carrying relay (live or paused Remote Desktop session accepted over relay)
    expect(remoteDesktopRouteCopyKey('relay', true)).toBe('viewer.route.qualityRelay')
    // Non-relay routes keep their own route keys regardless of confirmation flag
    expect(remoteDesktopRouteCopyKey('p2p', false)).toBe('viewer.route.p2p')
    expect(remoteDesktopRouteCopyKey('p2p', true)).toBe('viewer.route.p2p')
    expect(remoteDesktopRouteCopyKey('lan-direct', false)).toBe('viewer.route.lan-direct')
    expect(remoteDesktopRouteCopyKey('direct', false)).toBe('viewer.route.direct')
    expect(remoteDesktopRouteCopyKey('own-relay', false)).toBe('viewer.route.own-relay')
    expect(remoteDesktopRouteCopyKey('ssh', false)).toBe('viewer.route.ssh')
    expect(remoteDesktopRouteCopyKey('local', false)).toBe('viewer.route.local')
  })
})

it('retries screen window loads and caches success', async ({ onTestFinished }) => {
  const path = '@renderer/stores/screen-windows'
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  onTestFinished(() => {
    vi.doUnmock(path)
    vi.unstubAllGlobals()
    log.mockRestore()
  })
  const list = async () => []
  const screenWindows = { list, onChanged: vi.fn(), onOpenFailed: vi.fn(), onLastFrame: vi.fn() }
  vi.stubGlobal('window', { kettu: { screenWindows } })
  const screens = await import('@renderer/stores/screen-windows-init')
  screens.initScreenWindows()
  const host = { hostId: 'h', hostName: 'PC' }
  const handover: ScreenHandover = { ...host, mode: 'view', quality: 'auto', routeKind: null }
  const mod = { receiveScreenWindows: vi.fn(), takeScreenBack: vi.fn() }
  const load = vi.fn(async () => mod)
  vi.doMock(path, load.mockRejectedValueOnce(new Error('offline')))
  screens.queueScreenHandover(handover)
  screenWindows.onChanged.mock.calls[0][0]([{ ...host, taken: true }])
  await vi.dynamicImportSettled()
  expect(log).toHaveBeenCalledTimes(1)
  expect(mod.receiveScreenWindows).toHaveBeenCalledExactlyOnceWith([{ ...host, taken: true }])

  vi.doMock(path, load) // Reset Vitest's module cache so another import would call the factory.
  screens.queueScreenHandover(handover)
  await vi.dynamicImportSettled()
  expect(load).toHaveBeenCalledTimes(2)
  expect(mod.takeScreenBack).toHaveBeenCalledExactlyOnceWith(handover)
})
