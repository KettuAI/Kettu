import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  RAW_FOLDED,
  resolveRequestRawView,
  type ModelRequestRaw,
  type ModelRequestsPage,
  type RequestTurn,
} from '@shared/model-requests'

interface EffectSlot {
  deps: readonly unknown[] | undefined
  create: () => void | (() => void)
  cleanup?: (() => void) | void
}

interface StagedEffect {
  idx: number
  deps: readonly unknown[] | undefined
  create: () => void | (() => void)
}

interface HookInstance {
  cursor: number
  states: { value: unknown }[]
  refs: { current: unknown }[]
  callbacks: { deps: readonly unknown[] | undefined; fn: unknown }[]
  effects: (EffectSlot | undefined)[]
  stagedEffects: StagedEffect[]
  pendingEffects: number[]
  rendering: boolean
  renderDirty: boolean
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

function runRender<T>(inst: HookInstance, flushEffects = true): T {
  const prev = activeInstance
  activeInstance = inst
  inst.rendering = true
  try {
    let passes = 0
    do {
      inst.renderDirty = false
      inst.cursor = 0
      inst.stagedEffects.length = 0
      inst.lastResult = inst.renderFn()
      passes += 1
      if (passes > 25) throw new Error('Too many render-phase state updates')
    } while (inst.renderDirty)
  } finally {
    inst.rendering = false
    activeInstance = prev
  }

  for (const staged of inst.stagedEffects) {
    const existing = inst.effects[staged.idx]
    if (!existing || depsChanged(existing.deps, staged.deps)) {
      inst.effects[staged.idx] = {
        deps: staged.deps,
        create: staged.create,
        cleanup: existing?.cleanup,
      }
      inst.pendingEffects.push(staged.idx)
    }
  }
  inst.stagedEffects.length = 0

  if (flushEffects) flushInstance(inst)
  return inst.lastResult as T
}

function mountHook<T>(renderFn: () => T) {
  const inst: HookInstance = {
    cursor: 0,
    states: [],
    refs: [],
    callbacks: [],
    effects: [],
    stagedEffects: [],
    pendingEffects: [],
    rendering: false,
    renderDirty: false,
    mounted: true,
    renderFn,
    lastResult: undefined,
  }
  runRender<T>(inst)
  return {
    get current(): T {
      return inst.lastResult as T
    },
    rerender(nextRender?: () => T, options?: { flushEffects?: boolean }): T {
      if (nextRender) inst.renderFn = nextRender
      return runRender<T>(inst, options?.flushEffects ?? true)
    },
    flushEffects(): void {
      flushInstance(inst)
    },
    unmount(): void {
      inst.mounted = false
      for (const slot of inst.effects) {
        if (typeof slot?.cleanup === 'function') slot.cleanup()
      }
      inst.effects.length = 0
      inst.pendingEffects.length = 0
    },
  }
}

vi.mock('react', () => {
  const api = {
    useState: <T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] => {
      const inst = activeInstance!
      const idx = inst.cursor++
      let slot = inst.states[idx]
      if (!slot) {
        slot = {
          value: typeof initial === 'function' ? (initial as () => T)() : initial,
        }
        inst.states[idx] = slot
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const nextVal =
          typeof next === 'function' ? (next as (prev: T) => T)(slot.value as T) : next
        if (Object.is(slot.value, nextVal)) return
        slot.value = nextVal
        if (inst.rendering) {
          inst.renderDirty = true
        } else if (inst.mounted) {
          runRender(inst)
        }
      }
      return [slot.value as T, setState]
    },
    useRef: <T>(initial: T): { current: T } => {
      const inst = activeInstance!
      const idx = inst.cursor++
      let slot = inst.refs[idx]
      if (!slot) {
        slot = { current: initial }
        inst.refs[idx] = slot
      }
      return slot as { current: T }
    },
    useCallback: <T>(fn: T, deps?: readonly unknown[]): T => {
      const inst = activeInstance!
      const idx = inst.cursor++
      const prev = inst.callbacks[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        inst.callbacks[idx] = { deps, fn }
        return fn
      }
      return prev.fn as T
    },
    useEffect: (create: () => void | (() => void), deps?: readonly unknown[]) => {
      const inst = activeInstance!
      const idx = inst.cursor++
      inst.stagedEffects.push({ idx, deps, create })
    },
  }
  return { ...api, default: api }
})

const hostMock = vi.fn()

vi.mock('@renderer/features/session/use-thread', () => ({
  useSessionView: () => undefined,
}))

vi.mock('@renderer/lib/host', () => ({
  host: (...args: unknown[]) => hostMock(...args),
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

import { useModelRequests, useOlderInView, useRequestRaw } from './use-model-requests'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

const FOLDED_PREVIEW: ModelRequestRaw = {
  records: [{ id: 'req-1', body: { [RAW_FOLDED]: 12_288 } }],
  folded: true,
}

const FULL_RESULT: ModelRequestRaw = {
  records: [{ id: 'req-1', body: 'complete un-folded JSON payload' }],
  folded: false,
}

describe('useRequestRaw regressions (#7094)', () => {
  beforeEach(() => {
    hostMock.mockReset()
  })

  it('preserves the folded preview and exposes fullError with in-place retry when full read fails, then recovers on retry', async () => {
    let fullAttempt = 0
    hostMock.mockImplementation(
      (method: string, params: { sessionId: string; raw: string; full?: boolean }) => {
        expect(method).toBe('sessions.modelRequestRaw')
        expect(params.sessionId).toBe('s-1')
        expect(params.raw).toBe('req-1')
        if (params.full) {
          fullAttempt += 1
          if (fullAttempt === 1) return Promise.reject(new Error('Host stream timeout'))
          return Promise.resolve(FULL_RESULT)
        }
        return Promise.resolve(FOLDED_PREVIEW)
      },
    )

    const hook = mountHook(() => useRequestRaw('s-1', 'req-1'))
    await flushMicrotasks()

    expect(hook.current.value).toEqual(FOLDED_PREVIEW)
    expect(hook.current.error).toBeNull()
    expect(hook.current.fullError).toBeNull()
    expect(hook.current.loadingFull).toBe(false)
    expect(resolveRequestRawView(hook.current)).toEqual({
      kind: 'preview',
      value: FOLDED_PREVIEW,
      fullAction: 'show',
      fullError: null,
    })

    // Click "Show in full": full read fails -> preview remains, error stays null, retry is offered.
    hook.current.showFull()
    await flushMicrotasks()

    expect(hook.current.value).toEqual(FOLDED_PREVIEW)
    expect(hook.current.error).toBeNull()
    expect(hook.current.fullError).toBe('Host stream timeout')
    expect(hook.current.loadingFull).toBe(false)
    expect(resolveRequestRawView(hook.current)).toEqual({
      kind: 'preview',
      value: FOLDED_PREVIEW,
      fullAction: 'retry',
      fullError: 'Host stream timeout',
    })

    // Click in-place Retry -> clears fullError immediately, then replaces preview with full payload.
    hook.current.showFull()
    expect(hook.current.loadingFull).toBe(true)
    expect(hook.current.fullError).toBeNull()
    expect(hook.current.value).toEqual(FOLDED_PREVIEW)
    expect(resolveRequestRawView(hook.current)).toEqual({
      kind: 'preview',
      value: FOLDED_PREVIEW,
      fullAction: 'loading',
      fullError: null,
    })

    await flushMicrotasks()

    expect(fullAttempt).toBe(2)
    expect(hook.current.value).toEqual(FULL_RESULT)
    expect(hook.current.error).toBeNull()
    expect(hook.current.fullError).toBeNull()
    expect(hook.current.loadingFull).toBe(false)
    expect(resolveRequestRawView(hook.current)).toEqual({
      kind: 'preview',
      value: FULL_RESULT,
      fullAction: null,
      fullError: null,
    })

    hook.unmount()
  })

  it('survives repeated full-load failures with updated error messages and deduplicates concurrent clicks', async () => {
    const firstFull = deferred<ModelRequestRaw>()
    const secondFull = deferred<ModelRequestRaw>()
    let fullCalls = 0

    hostMock.mockImplementation((_method: string, params: { full?: boolean }) => {
      if (!params.full) return Promise.resolve(FOLDED_PREVIEW)
      fullCalls += 1
      if (fullCalls === 1) return firstFull.promise
      if (fullCalls === 2) return secondFull.promise
      return Promise.resolve(FULL_RESULT)
    })

    const hook = mountHook(() => useRequestRaw('s-1', 'req-1'))
    await flushMicrotasks()

    // Rapid double click issues only one full request while loadingFull is true.
    hook.current.showFull()
    hook.current.showFull()
    expect(fullCalls).toBe(1)
    expect(hook.current.loadingFull).toBe(true)

    firstFull.reject(new Error('Temporary I/O error'))
    await flushMicrotasks()
    expect(hook.current.value).toEqual(FOLDED_PREVIEW)
    expect(hook.current.fullError).toBe('Temporary I/O error')
    expect(hook.current.loadingFull).toBe(false)

    // Second attempt also fails with a different message; preview still stays intact.
    hook.current.showFull()
    expect(fullCalls).toBe(2)
    expect(hook.current.fullError).toBeNull()
    expect(hook.current.loadingFull).toBe(true)

    secondFull.reject(new Error('These records are too large to show'))
    await flushMicrotasks()
    expect(hook.current.value).toEqual(FOLDED_PREVIEW)
    expect(hook.current.error).toBeNull()
    expect(hook.current.fullError).toBe('These records are too large to show')
    expect(hook.current.loadingFull).toBe(false)

    // Third attempt succeeds.
    hook.current.showFull()
    await flushMicrotasks()
    expect(fullCalls).toBe(3)
    expect(hook.current.value).toEqual(FULL_RESULT)
    expect(hook.current.fullError).toBeNull()

    hook.unmount()
  })

  it('still surfaces initial preview read failures on error when no preview has been loaded', async () => {
    hostMock.mockRejectedValue(new Error('This session has no session file to read'))

    const hook = mountHook(() => useRequestRaw('s-1', 'req-1'))
    await flushMicrotasks()

    expect(hook.current.value).toBeNull()
    expect(hook.current.error).toBe('This session has no session file to read')
    expect(hook.current.fullError).toBeNull()
    expect(hook.current.loadingFull).toBe(false)
    expect(resolveRequestRawView(hook.current)).toEqual({
      kind: 'error',
      error: 'This session has no session file to read',
    })

    hook.unmount()
  })

  it('resets state across raw/session switches and ignores stale in-flight full settlements', async () => {
    const req1Full = deferred<ModelRequestRaw>()
    const req2Preview = deferred<ModelRequestRaw>()
    const req2Result: ModelRequestRaw = {
      records: [{ id: 'req-2', body: { [RAW_FOLDED]: 4096 } }],
      folded: true,
    }

    hostMock.mockImplementation((_method: string, params: { raw: string; full?: boolean }) => {
      if (params.raw === 'req-1' && !params.full) return Promise.resolve(FOLDED_PREVIEW)
      if (params.raw === 'req-1' && params.full) return req1Full.promise
      if (params.raw === 'req-2' && !params.full) return req2Preview.promise
      return Promise.resolve(FULL_RESULT)
    })

    let currentRaw: string | null = 'req-1'
    const hook = mountHook(() => useRequestRaw('s-1', currentRaw))
    await flushMicrotasks()
    expect(hook.current.value).toEqual(FOLDED_PREVIEW)

    // Start full expansion for req-1, then switch to req-2 before it settles.
    hook.current.showFull()
    expect(hook.current.loadingFull).toBe(true)

    currentRaw = 'req-2'
    hook.rerender(undefined, { flushEffects: false })
    expect(hook.current.value).toBeNull()
    expect(hook.current.error).toBeNull()
    expect(hook.current.fullError).toBeNull()
    expect(hook.current.loadingFull).toBe(false)

    hook.flushEffects()

    // Late rejection from req-1 must not pollute req-2.
    req1Full.reject(new Error('stale req-1 failure'))
    await flushMicrotasks()
    expect(hook.current.fullError).toBeNull()
    expect(hook.current.error).toBeNull()
    expect(hook.current.loadingFull).toBe(false)

    // req-2 loads cleanly and can still run its own showFull().
    req2Preview.resolve(req2Result)
    await flushMicrotasks()
    expect(hook.current.value).toEqual(req2Result)

    // Switching back to req-1 after req-2 starts fresh without stale state.
    currentRaw = 'req-1'
    hook.rerender(undefined, { flushEffects: false })
    expect(hook.current.value).toBeNull()
    expect(hook.current.fullError).toBeNull()
    hook.flushEffects()
    await flushMicrotasks()
    expect(hook.current.value).toEqual(FOLDED_PREVIEW)
    expect(hook.current.fullError).toBeNull()

    // Null raw makes no host requests and showFull is a no-op.
    const callsBeforeNull = hostMock.mock.calls.length
    currentRaw = null
    hook.rerender()
    hook.current.showFull()
    await flushMicrotasks()
    expect(hostMock.mock.calls.length).toBe(callsBeforeNull)
    expect(hook.current.value).toBeNull()
    expect(hook.current.error).toBeNull()
    expect(hook.current.fullError).toBeNull()

    hook.unmount()
  })

  it('ignores late full-load settlement after unmount', async () => {
    const slowFull = deferred<ModelRequestRaw>()
    hostMock.mockImplementation((_method: string, params: { full?: boolean }) =>
      params.full ? slowFull.promise : Promise.resolve(FOLDED_PREVIEW),
    )

    const hook = mountHook(() => useRequestRaw('s-1', 'req-1'))
    await flushMicrotasks()

    hook.current.showFull()
    hook.unmount()

    slowFull.reject(new Error('cancelled after unmount'))
    await flushMicrotasks()
    expect(hook.current.fullError).toBeNull()
  })
})

describe('useRequestRaw copy (#9369)', () => {
  const writeText = vi.fn<(text: string) => Promise<void>>()
  const wholeText = JSON.stringify(FULL_RESULT.records, null, 2)
  /** Serves the folded preview, and each whole read from `whole` in order. */
  function serve(...whole: Promise<ModelRequestRaw>[]): () => number {
    let reads = 0
    hostMock.mockImplementation((_method: string, params: { full?: boolean }) =>
      params.full ? whole[reads++] : Promise.resolve(FOLDED_PREVIEW),
    )
    return () => reads
  }
  async function open() {
    const hook = mountHook(() => useRequestRaw('s-1', 'req-1'))
    await flushMicrotasks()
    return hook
  }

  beforeEach(() => {
    vi.useFakeTimers()
    hostMock.mockReset()
    writeText.mockReset().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('reports a failed read, and copies once retried', async () => {
    const failed = deferred<ModelRequestRaw>()
    const reads = serve(failed.promise, Promise.resolve(FULL_RESULT))
    const hook = await open()
    hook.current.copy()
    hook.current.copy()
    expect(hook.current).toMatchObject({ copying: true, copied: false })
    failed.reject(new Error('Host stream timeout'))
    await flushMicrotasks()
    expect(reads()).toBe(1)
    expect(writeText).not.toHaveBeenCalled()
    expect(hook.current).toMatchObject({
      copying: false,
      copied: false,
      copyError: { kind: 'read', error: 'Host stream timeout' },
      fullError: null,
      value: FOLDED_PREVIEW,
    })

    hook.current.copy()
    expect(hook.current).toMatchObject({ copying: true, copyError: null })
    await flushMicrotasks()
    expect(writeText.mock.calls).toEqual([[wholeText]])
    expect(hook.current).toMatchObject({ copying: false, copied: true, value: FOLDED_PREVIEW })
    vi.advanceTimersByTime(1500)
    expect(hook.current.copied).toBe(false)
    hook.unmount()
  })

  it('reports a failed clipboard write apart, and retries it without reading again', async () => {
    const reads = serve(Promise.resolve(FULL_RESULT))
    writeText.mockRejectedValueOnce(new Error('Document is not focused'))
    const hook = await open()
    hook.current.copy()
    await flushMicrotasks()
    expect(hook.current).toMatchObject({ copied: false, copyError: { kind: 'write' } })

    hook.current.copy()
    await flushMicrotasks()
    expect(reads()).toBe(1)
    expect(hook.current).toMatchObject({ copied: true, copyError: null })
    hook.unmount()
  })

  it('shares one read with showing the full text', async () => {
    const slow = deferred<ModelRequestRaw>()
    const reads = serve(slow.promise)
    const hook = await open()
    hook.current.copy()
    hook.current.showFull()
    expect(hook.current).toMatchObject({ copying: true, loadingFull: true })
    slow.resolve(FULL_RESULT)
    await flushMicrotasks()
    expect(reads()).toBe(1)
    expect(hook.current).toMatchObject({ copied: true, loadingFull: false, value: FULL_RESULT })
    hook.unmount()
  })

  it('copies nothing once the card has closed', async () => {
    const slow = deferred<ModelRequestRaw>()
    serve(slow.promise)
    const hook = await open()
    hook.current.copy()
    hook.unmount()
    slow.resolve(FULL_RESULT)
    await flushMicrotasks()
    expect(writeText).not.toHaveBeenCalled()
  })
})

describe('useModelRequests whole answers (#9364)', () => {
  const answer = (ids: string[], more: Partial<ModelRequestsPage> = {}): ModelRequestsPage => ({
    source: 'acp',
    turns: ids.map((id) => ({ id, index: null, prompt: id, startedAt: null, requests: [] })),
    before: null,
    ...more,
  })
  function serve(...answers: (ModelRequestsPage | Promise<ModelRequestsPage>)[]): void {
    hostMock.mockImplementation((method: string) =>
      Promise.resolve(method === 'sessions.modelRequests' ? answers.shift() : null),
    )
  }
  const ids = (state: { turns: RequestTurn[] }) => state.turns.map((t) => t.id)

  beforeEach(() => {
    hostMock.mockReset()
  })

  it('replaces the turns with what the source still holds', async () => {
    serve(answer(['t1', 't2'], { whole: true }), answer(['t2', 't3'], { whole: true }))
    const hook = mountHook(() => useModelRequests('s-1'))
    await flushMicrotasks()
    hook.current.retry()
    await flushMicrotasks()
    expect(ids(hook.current)).toEqual(['t2', 't3'])
    hook.unmount()
  })

  it('merges answers that do not say they are whole, as from an older host', async () => {
    serve(answer(['t1', 't2']), answer(['t2', 't3']))
    const hook = mountHook(() => useModelRequests('s-1'))
    await flushMicrotasks()
    hook.current.retry()
    await flushMicrotasks()
    expect(ids(hook.current)).toEqual(['t1', 't2', 't3'])
    hook.unmount()
  })

  it('keeps the latest answer when an earlier one arrives after it', async () => {
    const slow = deferred<ModelRequestsPage>()
    serve(slow.promise, answer(['t2'], { whole: true }))
    const hook = mountHook(() => useModelRequests('s-1'))
    hook.current.retry()
    await flushMicrotasks()
    slow.resolve(answer(['t1'], { whole: true }))
    await flushMicrotasks()
    expect(ids(hook.current)).toEqual(['t2'])
    hook.unmount()
  })

  it('takes the pages of a source that follows a whole answer', async () => {
    serve(
      answer(['turn-1'], { whole: true }),
      answer(['step-1'], { source: 'antigravity', before: 'c1' }),
      answer(['step-0'], { source: 'antigravity' }),
    )
    const hook = mountHook(() => useModelRequests('s-1'))
    await flushMicrotasks()
    hook.current.retry()
    await flushMicrotasks()
    expect(ids(hook.current)).toEqual(['step-1'])
    expect(hook.current.more).toBe(true)
    hook.current.loadOlder()
    await flushMicrotasks()
    expect(ids(hook.current)).toEqual(['step-0', 'step-1'])
    hook.unmount()
  })
})

describe('useModelRequests paging (#6668)', () => {
  const turn = (id: string): RequestTurn => ({
    id,
    index: null,
    prompt: id,
    startedAt: null,
    requests: [],
  })
  const page = (id: string, before: string | null): ModelRequestsPage => ({
    source: 'pi',
    turns: [turn(id)],
    before,
  })
  /** Answers the newest reads and the older ones from their own queues, in order. */
  function serve(newest: unknown[], older: unknown[]): string[] {
    const asked: string[] = []
    hostMock.mockImplementation((method: string, params: { before?: string }) => {
      if (method !== 'sessions.modelRequests') return Promise.resolve(null)
      if (params.before !== undefined) asked.push(params.before)
      const next = (params.before === undefined ? newest : older).shift()
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next)
    })
    return asked
  }

  beforeEach(() => {
    hostMock.mockReset()
  })

  it('takes the cursor from the first real page, and keeps it on later reads', async () => {
    const asked = serve(
      [null, page('t3', 'c3'), null, page('t4', 'c4')],
      [page('t2', 'c2'), page('t1', null)],
    )
    const hook = mountHook(() => useModelRequests('s-1'))
    await flushMicrotasks()
    expect(hook.current.available).toBe(false)

    hook.current.retry()
    await flushMicrotasks()
    expect(hook.current.more).toBe(true)
    hook.current.loadOlder()
    await flushMicrotasks()

    hook.current.retry()
    await flushMicrotasks()
    hook.current.retry()
    await flushMicrotasks()
    hook.current.loadOlder()
    await flushMicrotasks()
    expect(asked).toEqual(['c3', 'c2'])
    expect(hook.current.turns.map((t) => t.id)).toEqual(['t1', 't2', 't3', 't4'])
    expect(hook.current.more).toBe(false)
    hook.unmount()
  })

  it('keeps the rows and the cursor when an older page fails, apart from the newest error', async () => {
    const asked = serve(
      [page('t2', 'c2'), page('t2', 'c2'), new Error('newest')],
      [new Error('older'), page('t1', null)],
    )
    const hook = mountHook(() => useModelRequests('s-1'))
    await flushMicrotasks()
    hook.current.loadOlder()
    await flushMicrotasks()
    expect(hook.current).toMatchObject({ olderFailed: true, error: null, more: true })
    expect(hook.current.turns.map((t) => t.id)).toEqual(['t2'])

    // Reading the newest page again, well or not, leaves the older page's failure alone.
    hook.current.retry()
    await flushMicrotasks()
    expect(hook.current).toMatchObject({ olderFailed: true, error: null })
    hook.current.retry()
    await flushMicrotasks()
    expect(hook.current).toMatchObject({ olderFailed: true, error: 'newest' })

    hook.current.loadOlder()
    expect(hook.current).toMatchObject({ olderFailed: false, loadingOlder: true })
    await flushMicrotasks()
    expect(asked).toEqual(['c2', 'c2'])
    expect(hook.current).toMatchObject({ olderFailed: false, error: 'newest', more: false })
    expect(hook.current.turns.map((t) => t.id)).toEqual(['t1', 't2'])
    hook.unmount()
  })
})

describe('useOlderInView (#9130)', () => {
  const TURNS_PER_PAGE = 3
  const page = (n: number, before: string | null): ModelRequestsPage => ({
    source: 'pi',
    turns: Array.from({ length: TURNS_PER_PAGE }, (_, i) => ({
      id: `${n}-${i}`,
      index: null,
      prompt: '',
      startedAt: null,
      requests: [],
    })),
    before,
  })

  /** Whether the end of the list is in view, as the observers see it. */
  let inView = (): boolean => true
  const observers = new Set<FakeIntersectionObserver>()

  /** Reports where a target is once it is observed, then only when that changes. */
  class FakeIntersectionObserver {
    private seen: boolean | null = null
    constructor(private readonly callback: (entries: { isIntersecting: boolean }[]) => void) {}
    observe(): void {
      observers.add(this)
    }
    disconnect(): void {
      observers.delete(this)
    }
    frame(): void {
      const now = inView()
      if (now === this.seen) return
      this.seen = now
      this.callback([{ isIntersecting: now }])
    }
  }

  async function frames(count = 20): Promise<void> {
    for (let i = 0; i < count; i++) {
      for (const observer of [...observers]) observer.frame()
      await flushMicrotasks()
    }
  }

  /** Serves the newest page, then `older` by its cursor; returns the cursors asked for. */
  function serve(older: (before: string) => Promise<ModelRequestsPage | null>): string[] {
    const asked: string[] = []
    hostMock.mockImplementation((method: string, params: { before?: string }) => {
      if (method !== 'sessions.modelRequests') return Promise.resolve(null)
      if (params.before === undefined) return Promise.resolve(page(9, '8'))
      asked.push(params.before)
      return older(params.before)
    })
    return asked
  }

  const element = { current: {} as Element }
  const mountList = () =>
    mountHook(() => {
      const data = useModelRequests('s-1')
      useOlderInView(element, element, data)
      return data
    })

  beforeEach(() => {
    hostMock.mockReset()
    observers.clear()
    inView = () => true
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })
  it('reads a short list on, one page at a time, until none remain', async () => {
    let reading = 0
    const asked = serve(async (before) => {
      expect(++reading).toBe(1)
      await Promise.resolve()
      reading--
      const n = Number(before)
      return page(n, n > 1 ? String(n - 1) : null)
    })
    const hook = mountList()
    await flushMicrotasks()
    await frames()
    expect(asked).toEqual(['8', '7', '6', '5', '4', '3', '2', '1'])
    expect(hook.current).toMatchObject({ more: false, loadingOlder: false, olderFailed: false })
    expect(hook.current.turns).toHaveLength(9 * TURNS_PER_PAGE)
    expect(observers.size).toBe(0)
    hook.unmount()
  })

  it('stops once the list is full, and reads on when its end shows again', async () => {
    const asked = serve((before) => Promise.resolve(page(Number(before), String(+before - 1))))
    let room = 3 * TURNS_PER_PAGE
    const hook = mountList()
    inView = () => hook.current.turns.length < room
    await flushMicrotasks()
    await frames()
    expect(asked).toEqual(['8', '7'])
    expect(hook.current).toMatchObject({ more: true, loadingOlder: false })

    room += 1
    await frames()
    expect(asked).toEqual(['8', '7', '6'])
    hook.unmount()
  })

  it('stops at a failed page until it is retried', async () => {
    let failing = true
    const asked = serve((before) =>
      failing ? Promise.reject(new Error('older')) : Promise.resolve(page(+before, null)),
    )
    const hook = mountList()
    await flushMicrotasks()
    await frames()
    expect(asked).toEqual(['8'])
    expect(hook.current).toMatchObject({ olderFailed: true, more: true })

    failing = false
    hook.current.loadOlder()
    await frames()
    expect(asked).toEqual(['8', '8'])
    expect(hook.current).toMatchObject({ olderFailed: false, more: false })
    hook.unmount()
  })

  it('stops at a page that adds nothing', async () => {
    const asked = serve(() => Promise.resolve(page(9, '8')))
    const hook = mountList()
    await flushMicrotasks()
    await frames()
    expect(asked).toEqual(['8'])
    expect(hook.current).toMatchObject({ olderFailed: true, more: true, loadingOlder: false })
    expect(hook.current.turns).toHaveLength(TURNS_PER_PAGE)
    hook.unmount()
  })

  it('reads no more once the pane has gone', async () => {
    const slow = deferred<ModelRequestsPage>()
    const asked = serve(() => slow.promise)
    const hook = mountList()
    await flushMicrotasks()
    await frames(1)
    hook.unmount()
    slow.resolve(page(8, '7'))
    await frames()
    expect(asked).toEqual(['8'])
    expect(observers.size).toBe(0)
    expect(hook.current.turns).toHaveLength(TURNS_PER_PAGE)
  })
})
