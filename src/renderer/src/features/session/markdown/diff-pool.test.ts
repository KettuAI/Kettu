import type { RenderDiffResult, RenderFileResult } from '@pierre/diffs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CodeThemes } from './code-themes'
import type { DiffsPoolLike, DiffsPoolStats } from './diff-pool'

type ThemeListener = (
  state: { codeThemes: CodeThemes },
  previous: { codeThemes: CodeThemes },
) => void

const mockState = vi.hoisted(() => {
  const themeListeners = new Set<ThemeListener>()
  let currentThemes: CodeThemes = { light: 'kettu-light', dark: 'kettu-dark' }
  const createdPools: FakePool[] = []
  let activeSingleton: FakePool | null = null

  return {
    themeListeners,
    getCurrentThemes: () => currentThemes,
    setCurrentThemes: (next: CodeThemes) => {
      const prev = currentThemes
      currentThemes = next
      for (const listener of themeListeners) {
        listener({ codeThemes: next }, { codeThemes: prev })
      }
    },
    createdPools,
    getActiveSingleton: () => activeSingleton,
    setActiveSingleton: (pool: FakePool | null) => {
      activeSingleton = pool
    },
    registerCustomTheme: vi.fn(),
    disposeHighlighter: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    getOrCreateWorkerPoolSingleton: vi.fn(),
    terminateWorkerPoolSingleton: vi.fn(),
  }
})

class FakePool implements DiffsPoolLike {
  stats: DiffsPoolStats = {
    activeTasks: 0,
    busyWorkers: 0,
    queuedTasks: 0,
    themeSubscribers: 0,
    fileCacheSize: 0,
    diffCacheSize: 0,
  }
  readonly diffCache = new Map<string, RenderDiffResult>()
  readonly fileCache = new Map<string, RenderFileResult>()
  readonly statSubscribers = new Set<
    (stats: Pick<DiffsPoolStats, 'fileCacheSize' | 'diffCacheSize'>) => unknown
  >()
  terminated = false
  setRenderOptionsCalls: CodeThemes[] = []
  setRenderOptionsImpl: (options: { theme: CodeThemes }) => Promise<void> = () => Promise.resolve()

  getStats(): DiffsPoolStats {
    return {
      ...this.stats,
      fileCacheSize: this.fileCache.size,
      diffCacheSize: this.diffCache.size,
    }
  }

  setRenderOptions(options: { theme: CodeThemes }): Promise<void> {
    this.setRenderOptionsCalls.push(options.theme)
    return this.setRenderOptionsImpl(options)
  }

  subscribeToStatChanges(
    callback: (stats: Pick<DiffsPoolStats, 'fileCacheSize' | 'diffCacheSize'>) => unknown,
  ): () => void {
    this.statSubscribers.add(callback)
    callback({ fileCacheSize: this.fileCache.size, diffCacheSize: this.diffCache.size })
    return () => {
      this.statSubscribers.delete(callback)
    }
  }

  emitStats(): void {
    const snapshot = { fileCacheSize: this.fileCache.size, diffCacheSize: this.diffCache.size }
    for (const cb of this.statSubscribers) cb(snapshot)
  }

  inspectCaches() {
    return {
      fileCache: this.fileCache,
      diffCache: this.diffCache,
    }
  }

  evictFileFromCache(cacheKey: string): boolean {
    return this.fileCache.delete(cacheKey)
  }

  evictDiffFromCache(cacheKey: string): boolean {
    return this.diffCache.delete(cacheKey)
  }

  terminate(): void {
    this.terminated = true
    this.diffCache.clear()
    this.fileCache.clear()
  }
}

vi.mock('@pierre/diffs', () => ({
  registerCustomTheme: mockState.registerCustomTheme,
  disposeHighlighter: mockState.disposeHighlighter,
}))

vi.mock('@pierre/diffs/worker', () => ({
  getOrCreateWorkerPoolSingleton: mockState.getOrCreateWorkerPoolSingleton,
  terminateWorkerPoolSingleton: mockState.terminateWorkerPoolSingleton,
}))

vi.mock('@pierre/diffs/worker/worker-portable.js?worker', () => ({
  default: class MockDiffsWorker {},
}))

vi.mock('@renderer/lib/platform', () => ({
  isWeb: false,
}))

vi.mock('@renderer/stores/themes', () => ({
  useThemesStore: {
    getState: () => ({ codeThemes: mockState.getCurrentThemes() }),
    subscribe: (listener: ThemeListener) => {
      mockState.themeListeners.add(listener)
      return () => {
        mockState.themeListeners.delete(listener)
      }
    },
  },
}))

import {
  _diffsPoolForTests,
  acquireDiffsPool,
  createDiffsPoolController,
  DIFF_POOL_IDLE_TIMEOUT_MS,
  enforceAstCacheByteBudget,
  estimateAstResultBytes,
  getDiffsPool,
  releaseDiffsPool,
} from './diff-pool'

function makeHastLine(text: string): Record<string, unknown> {
  return {
    type: 'element',
    tagName: 'span',
    properties: { 'data-line': 1, className: ['line'] },
    children: [
      {
        type: 'element',
        tagName: 'span',
        properties: { style: 'color:#abb2bf' },
        children: [{ type: 'text', value: text }],
      },
    ],
  }
}

function makeDiffCacheEntry(lineCount: number, charsPerLine = 40): RenderDiffResult {
  const payload = 'x'.repeat(charsPerLine)
  const additionLines = Array.from({ length: lineCount }, () => makeHastLine(payload))
  const deletionLines = Array.from({ length: lineCount }, () => makeHastLine(payload))
  return {
    result: {
      code: { deletionLines, additionLines },
      themeStyles: ':host{}',
      baseThemeType: 'dark',
    },
    options: {
      theme: { light: 'kettu-light', dark: 'kettu-dark' },
      useTokenTransformer: false,
      lineDiffType: 'word',
      maxLineDiffLength: 1000,
      tokenizeMaxLineLength: 1000,
    },
  } as unknown as RenderDiffResult
}

function makeFileCacheEntry(lineCount: number, charsPerLine = 40): RenderFileResult {
  const payload = 'y'.repeat(charsPerLine)
  const code = Array.from({ length: lineCount }, () => makeHastLine(payload))
  return {
    result: {
      code,
      themeStyles: ':host{}',
      baseThemeType: 'dark',
    },
    options: {
      theme: { light: 'kettu-light', dark: 'kettu-dark' },
      useTokenTransformer: false,
      tokenizeMaxLineLength: 1000,
    },
  } as unknown as RenderFileResult
}

function makeDeferredDiffCacheEntry(
  lineCount: number,
  onGetterInvoked: () => void,
): RenderDiffResult {
  const createDeferredLines = () => {
    const lines = new Array<unknown>(lineCount)
    for (let i = 0; i < lineCount; i++) {
      Object.defineProperty(lines, i, {
        configurable: true,
        enumerable: true,
        get() {
          onGetterInvoked()
          return makeHastLine('decoded-unexpectedly')
        },
      })
    }
    return lines
  }
  return {
    result: {
      code: {
        deletionLines: createDeferredLines(),
        additionLines: createDeferredLines(),
      },
      themeStyles: ':host{}',
      baseThemeType: 'dark',
    },
    options: {
      theme: { light: 'kettu-light', dark: 'kettu-dark' },
      useTokenTransformer: false,
      lineDiffType: 'word',
      maxLineDiffLength: 1000,
      tokenizeMaxLineLength: 1000,
    },
  } as unknown as RenderDiffResult
}

describe('diff-pool lifecycle and AST byte budget', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mockState.createdPools.length = 0
    mockState.setActiveSingleton(null)
    mockState.themeListeners.clear()
    mockState.setCurrentThemes({ light: 'kettu-light', dark: 'kettu-dark' })
    mockState.registerCustomTheme.mockClear()
    mockState.disposeHighlighter.mockReset().mockResolvedValue(undefined)
    mockState.getOrCreateWorkerPoolSingleton.mockReset().mockImplementation(() => {
      if (!mockState.getActiveSingleton()) {
        const next = new FakePool()
        mockState.createdPools.push(next)
        mockState.setActiveSingleton(next)
      }
      return mockState.getActiveSingleton()
    })
    mockState.terminateWorkerPoolSingleton.mockReset().mockImplementation(() => {
      const current = mockState.getActiveSingleton()
      if (!current) return
      current.terminate()
      mockState.setActiveSingleton(null)
    })
    _diffsPoolForTests.reset()
  })

  afterEach(() => {
    _diffsPoolForTests.reset()
    vi.useRealTimers()
  })

  it('keeps pool alive across 2 concurrent consumers and reclaims only after the 2nd closes and idles', () => {
    const first = acquireDiffsPool()
    const second = acquireDiffsPool()

    expect(first.pool).toBe(second.pool)
    expect(first.generation).toBe(1)
    expect(_diffsPoolForTests.getState()).toMatchObject({
      activeConsumers: 2,
      hasPool: true,
      hasIdleTimer: false,
    })

    // Closing one of two active diff views must not schedule teardown.
    releaseDiffsPool()
    expect(_diffsPoolForTests.getState()).toMatchObject({
      activeConsumers: 1,
      hasPool: true,
      hasIdleTimer: false,
    })

    vi.advanceTimersByTime(DIFF_POOL_IDLE_TIMEOUT_MS * 3)
    expect(mockState.terminateWorkerPoolSingleton).not.toHaveBeenCalled()
    expect(mockState.disposeHighlighter).not.toHaveBeenCalled()

    // Closing the second (last) diff view schedules idle teardown.
    releaseDiffsPool()
    expect(_diffsPoolForTests.getState()).toMatchObject({
      activeConsumers: 0,
      hasPool: true,
      hasIdleTimer: true,
    })

    // Still alive just before the grace timeout expires.
    vi.advanceTimersByTime(DIFF_POOL_IDLE_TIMEOUT_MS - 1)
    expect(mockState.terminateWorkerPoolSingleton).not.toHaveBeenCalled()
    expect(_diffsPoolForTests.getState().hasPool).toBe(true)

    // Reclaimed once the idle timeout expires.
    vi.advanceTimersByTime(1)
    expect(mockState.terminateWorkerPoolSingleton).toHaveBeenCalledTimes(1)
    expect(mockState.disposeHighlighter).toHaveBeenCalledTimes(1)
    expect(mockState.createdPools[0]!.terminated).toBe(true)
    expect(_diffsPoolForTests.getState()).toMatchObject({
      activeConsumers: 0,
      hasPool: false,
      hasIdleTimer: false,
    })

    // Re-opening a diff after teardown lazily creates a brand-new pool without re-registering themes.
    const third = acquireDiffsPool()
    expect(third.pool).not.toBe(first.pool)
    expect(third.generation).toBe(2)
    expect(mockState.createdPools).toHaveLength(2)
    expect(mockState.registerCustomTheme).toHaveBeenCalledTimes(2)
    releaseDiffsPool()
  })

  it('cancels pending teardown and reuses warm pool when remounting before idle timeout', () => {
    const first = acquireDiffsPool()
    releaseDiffsPool()

    vi.advanceTimersByTime(Math.floor(DIFF_POOL_IDLE_TIMEOUT_MS / 2))
    const remounted = acquireDiffsPool()

    expect(remounted.pool).toBe(first.pool)
    expect(remounted.generation).toBe(1)
    expect(_diffsPoolForTests.getState()).toMatchObject({
      activeConsumers: 1,
      hasPool: true,
      hasIdleTimer: false,
    })

    // Advancing far past the original timeout does not tear down the reused pool.
    vi.advanceTimersByTime(DIFF_POOL_IDLE_TIMEOUT_MS * 2)
    expect(mockState.terminateWorkerPoolSingleton).not.toHaveBeenCalled()
    expect(mockState.createdPools).toHaveLength(1)
    releaseDiffsPool()
  })

  it('handles React StrictMode double mount/unmount cleanly without premature teardown', () => {
    // StrictMode render -> commit acquire -> simulated cleanup release -> simulated remount acquire.
    const renderedPool = getDiffsPool()
    const mount1 = acquireDiffsPool()
    releaseDiffsPool()
    const mount2 = acquireDiffsPool()

    expect(mount1.pool).toBe(renderedPool)
    expect(mount2.pool).toBe(renderedPool)
    expect(mount2.generation).toBe(1)
    expect(mockState.terminateWorkerPoolSingleton).not.toHaveBeenCalled()
    expect(_diffsPoolForTests.getState()).toMatchObject({
      activeConsumers: 1,
      hasPool: true,
      hasIdleTimer: false,
    })

    vi.advanceTimersByTime(DIFF_POOL_IDLE_TIMEOUT_MS * 2)
    expect(mockState.terminateWorkerPoolSingleton).not.toHaveBeenCalled()

    // Final unmount cleans up after the grace period; stray extra release never goes negative.
    releaseDiffsPool()
    releaseDiffsPool()
    expect(_diffsPoolForTests.getState().activeConsumers).toBe(0)
    vi.advanceTimersByTime(DIFF_POOL_IDLE_TIMEOUT_MS)
    expect(mockState.terminateWorkerPoolSingleton).toHaveBeenCalledTimes(1)
  })

  it('pushes back imminent idle cleanup on render and cleans up abandoned renders', () => {
    const first = acquireDiffsPool()
    releaseDiffsPool()

    // 1ms before idle teardown, a new render calls getDiffsPool() (peekOrCreate).
    vi.advanceTimersByTime(DIFF_POOL_IDLE_TIMEOUT_MS - 1)
    const peeked = getDiffsPool()
    expect(peeked).toBe(first.pool)

    // Original expiry passes safely while commit catches up.
    vi.advanceTimersByTime(100)
    expect(mockState.terminateWorkerPoolSingleton).not.toHaveBeenCalled()
    expect(_diffsPoolForTests.getState().hasPool).toBe(true)

    // If that concurrent render is abandoned (never acquires), the pool is still reclaimed.
    vi.advanceTimersByTime(DIFF_POOL_IDLE_TIMEOUT_MS)
    expect(mockState.terminateWorkerPoolSingleton).toHaveBeenCalledTimes(1)
    expect(_diffsPoolForTests.getState().hasPool).toBe(false)
  })

  it('defers teardown while highlight tasks, theme subscribers, or theme updates are in flight', async () => {
    const pools: FakePool[] = []
    let activePool: FakePool | null = null
    let themeListener: ((next: CodeThemes, prev: CodeThemes) => void) | null = null
    const terminatePool = vi.fn(() => {
      activePool?.terminate()
      activePool = null
    })
    const dispose = vi.fn(() => Promise.resolve())

    const controller = createDiffsPoolController<FakePool>({
      createPool: () => {
        const next = new FakePool()
        pools.push(next)
        activePool = next
        return next
      },
      terminatePool,
      disposeHighlighter: dispose,
      subscribeThemes: (listener) => {
        themeListener = listener
        return () => {
          themeListener = null
        }
      },
      idleTimeoutMs: 1000,
    })

    const { pool } = controller.acquire()
    pool.stats.activeTasks = 1
    controller.release()

    // Active worker task blocks teardown and reschedules.
    vi.advanceTimersByTime(1000)
    expect(terminatePool).not.toHaveBeenCalled()
    expect(controller.getState().hasIdleTimer).toBe(true)

    // Queued task also blocks teardown.
    pool.stats.activeTasks = 0
    pool.stats.queuedTasks = 1
    vi.advanceTimersByTime(1000)
    expect(terminatePool).not.toHaveBeenCalled()

    // Attached FileDiff theme subscriber blocks teardown.
    pool.stats.queuedTasks = 0
    pool.stats.themeSubscribers = 1
    vi.advanceTimersByTime(1000)
    expect(terminatePool).not.toHaveBeenCalled()

    // Pending setRenderOptions theme update blocks teardown until settled.
    pool.stats.themeSubscribers = 0
    let resolveTheme!: () => void
    pool.setRenderOptionsImpl = () =>
      new Promise<void>((resolve) => {
        resolveTheme = resolve
      })
    themeListener!({ light: 'github-light', dark: 'github-dark' }, { light: 'a', dark: 'b' })
    expect(controller.getState().pendingThemeUpdates).toBe(1)

    vi.advanceTimersByTime(1000)
    expect(terminatePool).not.toHaveBeenCalled()

    resolveTheme()
    await Promise.resolve()
    await Promise.resolve()
    expect(controller.getState().pendingThemeUpdates).toBe(0)

    // Once all work is quiescent, the next idle grace check reclaims cleanly.
    vi.advanceTimersByTime(1000)
    expect(terminatePool).toHaveBeenCalledTimes(1)
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(controller.getState().hasPool).toBe(false)

    // Theme changes while reclaimed are no-ops and do not revive the pool.
    themeListener!(
      { light: 'min-light', dark: 'min-dark' },
      { light: 'github-light', dark: 'github-dark' },
    )
    expect(pools).toHaveLength(1)
    expect(controller.getState().hasPool).toBe(false)

    controller.reset()
  })

  it('defers once for an orphaned busy worker and reclaims on the next grace check if permanently stuck', () => {
    let activePool: FakePool | null = null
    const terminatePool = vi.fn(() => {
      activePool?.terminate()
      activePool = null
    })
    const controller = createDiffsPoolController<FakePool>({
      createPool: () => {
        activePool = new FakePool()
        return activePool
      },
      terminatePool,
      disposeHighlighter: () => Promise.resolve(),
      subscribeThemes: () => () => {},
      idleTimeoutMs: 1000,
    })

    const { pool } = controller.acquire()
    pool.stats.busyWorkers = 1
    controller.release()

    // First timeout defers cleanly in case a cancelled worker is finishing up.
    vi.advanceTimersByTime(1000)
    expect(terminatePool).not.toHaveBeenCalled()
    expect(controller.getState().hasIdleTimer).toBe(true)

    // Second consecutive timeout with zero active/queued tasks/subscribers reclaims the hung worker.
    vi.advanceTimersByTime(1000)
    expect(terminatePool).toHaveBeenCalledTimes(1)
    expect(controller.getState().hasPool).toBe(false)
    controller.reset()
  })

  it('enforces AST cache byte budget by evicting oversized diffs first and LRU entries next', () => {
    const pool = new FakePool()
    const small1 = makeDiffCacheEntry(10, 40)
    const small2 = makeDiffCacheEntry(10, 40)
    const small3 = makeDiffCacheEntry(10, 40)
    const huge = makeDiffCacheEntry(400, 120)

    const smallBytes = estimateAstResultBytes('small-1', small1)
    const hugeBytes = estimateAstResultBytes('huge', huge)
    expect(hugeBytes).toBeGreaterThan(smallBytes * 10)

    // Budget holds ~2.5 small entries: small1 + small2 fit, huge exceeds budget alone.
    const maxBytes = Math.floor(smallBytes * 2.5)
    pool.diffCache.set('small-1', small1)
    pool.diffCache.set('small-2', small2)
    pool.diffCache.set('huge', huge)

    const firstPass = enforceAstCacheByteBudget(pool, maxBytes)
    expect(firstPass.evictedDiffKeys).toEqual(['huge'])
    expect([...pool.diffCache.keys()]).toEqual(['small-1', 'small-2'])
    expect(firstPass.totalBytes).toBeLessThanOrEqual(maxBytes)

    // Adding a 3rd small entry pushes total over budget -> evicts oldest ('small-1'), keeps newest two.
    pool.diffCache.set('small-3', small3)
    const secondPass = enforceAstCacheByteBudget(pool, maxBytes)
    expect(secondPass.evictedDiffKeys).toEqual(['small-1'])
    expect([...pool.diffCache.keys()]).toEqual(['small-2', 'small-3'])
    expect(secondPass.totalBytes).toBeLessThanOrEqual(maxBytes)
  })

  it('balances combined byte budget across diffCache and fileCache', () => {
    const pool = new FakePool()
    const diff1 = makeDiffCacheEntry(20, 40)
    const diff2 = makeDiffCacheEntry(20, 40)
    const file1 = makeFileCacheEntry(40, 40)
    const file2 = makeFileCacheEntry(40, 40)

    const diffBytes = estimateAstResultBytes('d1', diff1)
    const fileBytes = estimateAstResultBytes('f1', file1)
    const maxBytes = diffBytes + fileBytes

    pool.diffCache.set('d1', diff1)
    pool.diffCache.set('d2', diff2)
    pool.fileCache.set('f1', file1)
    pool.fileCache.set('f2', file2)

    const result = enforceAstCacheByteBudget(pool, maxBytes)
    expect(result.evictedDiffKeys).toEqual(['d1'])
    expect(result.evictedFileKeys).toEqual(['f1'])
    expect([...pool.diffCache.keys()]).toEqual(['d2'])
    expect([...pool.fileCache.keys()]).toEqual(['f2'])
    expect(result.totalBytes).toBeLessThanOrEqual(maxBytes)
  })

  it('estimates deferred HAST line getters without invoking them and enforces budget on stat updates', () => {
    const getterSpy = vi.fn()
    const deferredSmall = makeDeferredDiffCacheEntry(20, getterSpy)
    const deferredLarge = makeDeferredDiffCacheEntry(200, getterSpy)

    const smallBytes = estimateAstResultBytes('def-small', deferredSmall)
    const largeBytes = estimateAstResultBytes('def-large', deferredLarge)
    expect(getterSpy).not.toHaveBeenCalled()
    expect(largeBytes).toBeGreaterThan(smallBytes * 5)

    let activePool: FakePool | null = null
    const controller = createDiffsPoolController<FakePool>({
      createPool: () => {
        activePool = new FakePool()
        return activePool
      },
      terminatePool: () => {
        activePool?.terminate()
        activePool = null
      },
      disposeHighlighter: () => Promise.resolve(),
      subscribeThemes: () => () => {},
      idleTimeoutMs: 1000,
      maxAstCacheBytes: Math.floor(smallBytes * 2),
    })

    const { pool } = controller.acquire()
    pool.diffCache.set('def-small', deferredSmall)
    pool.diffCache.set('def-large', deferredLarge)
    pool.emitStats()

    // Oversized deferred entry was evicted on stat broadcast without decoding any line.
    expect([...pool.diffCache.keys()]).toEqual(['def-small'])
    expect(getterSpy).not.toHaveBeenCalled()
    controller.reset()
  })

  it('propagates theme store updates to the active singleton pool', () => {
    const { pool } = acquireDiffsPool()
    const fakePool = pool as unknown as FakePool
    const nextThemes: CodeThemes = { light: 'github-light', dark: 'github-dark' }

    mockState.setCurrentThemes(nextThemes)
    expect(fakePool.setRenderOptionsCalls).toEqual([nextThemes])
    releaseDiffsPool()
  })
})
