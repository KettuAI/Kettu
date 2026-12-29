import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react'
import {
  disposeHighlighter,
  registerCustomTheme,
  type RenderDiffResult,
  type RenderFileResult,
} from '@pierre/diffs'
import {
  getOrCreateWorkerPoolSingleton,
  terminateWorkerPoolSingleton,
  type WorkerPoolManager,
  type WorkerStats,
} from '@pierre/diffs/worker'
// The self-contained build: worker.js's own chunks import it back, which the dev server serves
// under another URL, so each worker ran a second, uninitialized copy that failed every request.
import DiffsWorker from '@pierre/diffs/worker/worker-portable.js?worker'
import { THEME_MODES } from '@shared/themes'
import { isWeb } from '@renderer/lib/platform'
import { recordWorkerTask } from '@renderer/lib/perf-spans'
import { followCustomCodeThemes } from '@renderer/lib/theme-code-registry'
import { useThemesStore } from '@renderer/stores/themes'
import { KETTU_CODE_THEMES, kettuCodeTheme, type CodeThemes } from './code-themes'

/** Grace period before reclaiming an idle diff pool after the last diff consumer unmounts. */
export const DIFF_POOL_IDLE_TIMEOUT_MS = 90_000

/** Entry count caps passed to WorkerPoolManager's AST LRU caches. */
export const DESKTOP_AST_CACHE_MAX_ENTRIES = 50
export const WEB_AST_CACHE_MAX_ENTRIES = 20

/** Combined estimated byte budgets for WorkerPoolManager's file + diff AST caches. */
export const DESKTOP_AST_CACHE_MAX_BYTES = 16 * 1024 * 1024
export const WEB_AST_CACHE_MAX_BYTES = 6 * 1024 * 1024

// Conservative memory constants for estimating cached HAST line arrays without decoding deferred rows.
const ENTRY_OVERHEAD_BYTES = 256
const ARRAY_OVERHEAD_BYTES = 64
const ARRAY_SLOT_BYTES = 8
const DEFERRED_LINE_ESTIMATE_BYTES = 256
const TEXT_NODE_OVERHEAD_BYTES = 48
const ELEMENT_NODE_OVERHEAD_BYTES = 96
const PROPERTY_OVERHEAD_BYTES = 32
const FALLBACK_OBJECT_BYTES = 64
const MAX_EXACT_LINES = 2048
const MAX_NODES_PER_LINE = 512

// If a cancelled worker hangs without reporting an error while zero tasks/subscribers remain, allow
// one extra idle grace window before reclaiming the pool so resources cannot leak indefinitely.
const MAX_ORPHANED_BUSY_DEFERS = 1

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

export interface AstCacheLike<V> {
  readonly size: number
  forEach(callback: (value: V, key: string) => void): void
}

export type DiffsPoolStats = Pick<
  WorkerStats,
  | 'activeTasks'
  | 'busyWorkers'
  | 'queuedTasks'
  | 'themeSubscribers'
  | 'fileCacheSize'
  | 'diffCacheSize'
>

export interface DiffsPoolLike {
  getStats(): DiffsPoolStats
  setRenderOptions(options: { theme: CodeThemes }): Promise<void>
  subscribeToStatChanges(
    callback: (
      stats: Pick<WorkerStats, 'fileCacheSize' | 'diffCacheSize'> &
        Partial<Pick<WorkerStats, 'activeTasks' | 'queuedTasks'>>,
    ) => unknown,
  ): () => void
  inspectCaches(): {
    fileCache: AstCacheLike<RenderFileResult>
    diffCache: AstCacheLike<RenderDiffResult>
  }
  evictFileFromCache(cacheKey: string): boolean
  evictDiffFromCache(cacheKey: string): boolean
}

export interface DiffsPoolHandle<TPool extends DiffsPoolLike = WorkerPoolManager> {
  readonly pool: TPool
  readonly generation: number
}

export interface AstCacheBudgetResult {
  totalBytes: number
  evictedDiffKeys: string[]
  evictedFileKeys: string[]
}

export interface DiffsPoolControllerState {
  activeConsumers: number
  hasPool: boolean
  generation: number
  hasIdleTimer: boolean
  pendingThemeUpdates: number
}

export interface DiffsPoolControllerOptions<TPool extends DiffsPoolLike> {
  createPool: () => TPool
  terminatePool: () => void
  disposeHighlighter: () => Promise<void>
  subscribeThemes: (listener: (next: CodeThemes, previous: CodeThemes) => void) => () => void
  idleTimeoutMs?: number
  maxAstCacheBytes?: number
  onThemeError?: (error: unknown) => void
  onDisposeError?: (error: unknown) => void
}

export interface DiffsPoolController<TPool extends DiffsPoolLike = WorkerPoolManager> {
  peekOrCreate(): DiffsPoolHandle<TPool>
  acquire(): DiffsPoolHandle<TPool>
  release(): void
  enforceBudget(): AstCacheBudgetResult
  subscribe(listener: () => void): () => void
  getSnapshot(): DiffsPoolHandle<TPool> | null
  getState(): DiffsPoolControllerState
  reset(): void
}

const astResultBytesMemo = new WeakMap<object, number>()

function estimatePropertyValueBytes(value: unknown): number {
  if (typeof value === 'string') return value.length * 2
  if (Array.isArray(value)) {
    let bytes = ARRAY_OVERHEAD_BYTES + value.length * ARRAY_SLOT_BYTES
    for (let i = 0; i < value.length; i++) {
      const item = value[i]
      bytes += typeof item === 'string' ? item.length * 2 : 16
    }
    return bytes
  }
  return 16
}

function estimateHastNodeBytes(node: unknown, budget: { remaining: number }): number {
  if (budget.remaining <= 0 || node === null || typeof node !== 'object') return 0
  budget.remaining -= 1

  const record = node as {
    type?: unknown
    value?: unknown
    tagName?: unknown
    properties?: unknown
    children?: unknown
  }

  if (record.type === 'text' || record.type === 'raw' || record.type === 'comment') {
    const valueLen = typeof record.value === 'string' ? record.value.length : 0
    return TEXT_NODE_OVERHEAD_BYTES + valueLen * 2
  }

  if (record.type === 'element') {
    let bytes =
      ELEMENT_NODE_OVERHEAD_BYTES +
      (typeof record.tagName === 'string' ? record.tagName.length * 2 : 0)

    if (record.properties && typeof record.properties === 'object') {
      for (const [key, value] of Object.entries(record.properties as Record<string, unknown>)) {
        bytes += PROPERTY_OVERHEAD_BYTES + key.length * 2 + estimatePropertyValueBytes(value)
      }
    }

    if (Array.isArray(record.children)) {
      const children = record.children
      bytes += ARRAY_OVERHEAD_BYTES + children.length * ARRAY_SLOT_BYTES
      let visited = 0
      let childrenBytes = 0
      for (let i = 0; i < children.length; i++) {
        if (budget.remaining <= 0) break
        childrenBytes += estimateHastNodeBytes(children[i], budget)
        visited += 1
      }
      if (visited > 0 && visited < children.length) {
        childrenBytes = Math.round((childrenBytes / visited) * children.length)
      }
      bytes += childrenBytes
    }
    return bytes
  }

  return FALLBACK_OBJECT_BYTES
}

function estimateLineSlotBytes(lines: readonly unknown[], index: number): number {
  const desc = Object.getOwnPropertyDescriptor(lines, index)
  if (!desc) return 0
  // Worker-decoded HAST lines use non-retaining getters; never invoke them while sizing caches.
  if (typeof desc.get === 'function') return DEFERRED_LINE_ESTIMATE_BYTES
  return estimateHastNodeBytes(desc.value, { remaining: MAX_NODES_PER_LINE })
}

function estimateLineArrayBytes(lines: readonly unknown[] | undefined): number {
  if (!Array.isArray(lines)) return 0
  const len = lines.length
  const base = ARRAY_OVERHEAD_BYTES + len * ARRAY_SLOT_BYTES
  if (len === 0) return base

  if (len <= MAX_EXACT_LINES) {
    let total = base
    for (let i = 0; i < len; i++) {
      total += estimateLineSlotBytes(lines, i)
    }
    return total
  }

  let sampled = 0
  for (let sample = 0; sample < MAX_EXACT_LINES; sample++) {
    const index = Math.floor((sample * len) / MAX_EXACT_LINES)
    sampled += estimateLineSlotBytes(lines, index)
  }
  return base + Math.round((sampled / MAX_EXACT_LINES) * len)
}

/**
 * Estimates memory footprint in bytes of a cached diff or file highlight result without decoding
 * lazy/deferred HAST line getters. Memoized per result object via WeakMap.
 */
export function estimateAstResultBytes(
  cacheKey: string,
  entry: RenderDiffResult | RenderFileResult,
): number {
  const result = entry?.result
  let bodyBytes = 0
  if (result && typeof result === 'object') {
    const cached = astResultBytesMemo.get(result)
    if (cached !== undefined) {
      bodyBytes = cached
    } else {
      const stylesBytes = typeof result.themeStyles === 'string' ? result.themeStyles.length * 2 : 0
      const code = result.code as
        | unknown[]
        | { deletionLines?: readonly unknown[]; additionLines?: readonly unknown[] }
        | undefined
      const codeBytes = Array.isArray(code)
        ? estimateLineArrayBytes(code)
        : code && typeof code === 'object'
          ? estimateLineArrayBytes(code.deletionLines) + estimateLineArrayBytes(code.additionLines)
          : 0
      bodyBytes = stylesBytes + codeBytes
      astResultBytesMemo.set(result, bodyBytes)
    }
  }
  return ENTRY_OVERHEAD_BYTES + cacheKey.length * 2 + bodyBytes
}

/**
 * Enforces a combined byte budget across WorkerPoolManager's `diffCache` and `fileCache`.
 * Oversized single entries (> maxBytes) are evicted first so one huge diff does not wipe out
 * smaller cached entries; remaining overflow is evicted oldest-first (LRU order).
 */
export function enforceAstCacheByteBudget(
  pool: Pick<DiffsPoolLike, 'inspectCaches' | 'evictDiffFromCache' | 'evictFileFromCache'>,
  maxBytes: number,
): AstCacheBudgetResult {
  const { diffCache, fileCache } = pool.inspectCaches()
  if (diffCache.size === 0 && fileCache.size === 0) {
    return { totalBytes: 0, evictedDiffKeys: [], evictedFileKeys: [] }
  }

  const evictedDiffKeys: string[] = []
  const evictedFileKeys: string[] = []
  const keptDiffs: Array<{ key: string; bytes: number }> = []
  const keptFiles: Array<{ key: string; bytes: number }> = []
  let diffBytes = 0
  let fileBytes = 0

  diffCache.forEach((entry, key) => {
    const bytes = estimateAstResultBytes(key, entry)
    if (bytes > maxBytes) {
      if (pool.evictDiffFromCache(key)) evictedDiffKeys.push(key)
      return
    }
    keptDiffs.push({ key, bytes })
    diffBytes += bytes
  })

  fileCache.forEach((entry, key) => {
    const bytes = estimateAstResultBytes(key, entry)
    if (bytes > maxBytes) {
      if (pool.evictFileFromCache(key)) evictedFileKeys.push(key)
      return
    }
    keptFiles.push({ key, bytes })
    fileBytes += bytes
  })

  let totalBytes = diffBytes + fileBytes
  let diffIdx = 0
  let fileIdx = 0

  while (totalBytes > maxBytes && (diffIdx < keptDiffs.length || fileIdx < keptFiles.length)) {
    const hasDiff = diffIdx < keptDiffs.length
    const hasFile = fileIdx < keptFiles.length
    if (hasDiff && (!hasFile || diffBytes >= fileBytes)) {
      const candidate = keptDiffs[diffIdx++]!
      if (pool.evictDiffFromCache(candidate.key)) evictedDiffKeys.push(candidate.key)
      diffBytes -= candidate.bytes
      totalBytes -= candidate.bytes
    } else if (hasFile) {
      const candidate = keptFiles[fileIdx++]!
      if (pool.evictFileFromCache(candidate.key)) evictedFileKeys.push(candidate.key)
      fileBytes -= candidate.bytes
      totalBytes -= candidate.bytes
    }
  }

  return {
    totalBytes: Math.max(0, totalBytes),
    evictedDiffKeys,
    evictedFileKeys,
  }
}

interface ActivePoolEntry<TPool extends DiffsPoolLike> {
  readonly handle: DiffsPoolHandle<TPool>
  readonly unsubscribeStats: () => void
  pendingThemeUpdates: number
  orphanedBusyDefers: number
}

/**
 * Ref-counted lifecycle controller for the shared diff worker pool. Keeps warm workers across
 * rapid diff switches and React StrictMode remounts, enforces an AST cache byte budget, and
 * reclaims idle workers + shared highlighter once all consumers unmount and remain idle.
 */
export function createDiffsPoolController<TPool extends DiffsPoolLike>(
  options: DiffsPoolControllerOptions<TPool>,
): DiffsPoolController<TPool> {
  const idleTimeoutMs = options.idleTimeoutMs ?? DIFF_POOL_IDLE_TIMEOUT_MS
  const maxAstCacheBytes =
    options.maxAstCacheBytes ?? (isWeb ? WEB_AST_CACHE_MAX_BYTES : DESKTOP_AST_CACHE_MAX_BYTES)
  const onThemeError =
    options.onThemeError ??
    ((error: unknown) => console.warn('Diffs could not take the theme', error))
  const onDisposeError =
    options.onDisposeError ??
    ((error: unknown) => console.warn('Diffs highlighter could not be disposed', error))

  let activeEntry: ActivePoolEntry<TPool> | null = null
  let activeConsumers = 0
  let generation = 0
  let notifiedGeneration = 0
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let unsubscribeThemes: (() => void) | null = null
  const listeners = new Set<() => void>()

  function notifyListeners(): void {
    for (const listener of listeners) listener()
  }

  function cancelIdleCleanup(): void {
    if (idleTimer !== null) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
  }

  function reclaimPool(entry: ActivePoolEntry<TPool>): void {
    if (activeEntry !== entry) return
    cancelIdleCleanup()
    activeEntry = null
    notifiedGeneration = -1
    entry.unsubscribeStats()
    options.terminatePool()
    void options.disposeHighlighter().catch(onDisposeError)
    notifyListeners()
  }

  function tryReclaimIdlePool(): void {
    idleTimer = null
    const entry = activeEntry
    if (!entry || activeConsumers > 0) return

    const stats = entry.handle.pool.getStats()
    const hasActiveWork =
      entry.pendingThemeUpdates > 0 ||
      stats.themeSubscribers > 0 ||
      stats.activeTasks > 0 ||
      stats.queuedTasks > 0

    if (hasActiveWork) {
      entry.orphanedBusyDefers = 0
      scheduleIdleCleanup()
      return
    }

    if (stats.busyWorkers > 0 && entry.orphanedBusyDefers < MAX_ORPHANED_BUSY_DEFERS) {
      entry.orphanedBusyDefers += 1
      scheduleIdleCleanup()
      return
    }

    reclaimPool(entry)
  }

  function scheduleIdleCleanup(): void {
    cancelIdleCleanup()
    if (!activeEntry || activeConsumers > 0) return
    idleTimer = setTimeout(tryReclaimIdlePool, idleTimeoutMs)
  }

  function ensureThemeSubscription(): void {
    if (unsubscribeThemes) return
    unsubscribeThemes = options.subscribeThemes((next, previous) => {
      if (next === previous || !activeEntry) return
      const target = activeEntry
      target.pendingThemeUpdates += 1
      target.handle.pool
        .setRenderOptions({ theme: next })
        .catch((error: unknown) => {
          if (activeEntry === target) onThemeError(error)
        })
        .finally(() => {
          target.pendingThemeUpdates = Math.max(0, target.pendingThemeUpdates - 1)
          if (activeEntry === target && activeConsumers === 0 && idleTimer === null) {
            scheduleIdleCleanup()
          }
        })
    })
  }

  function ensurePool(): ActivePoolEntry<TPool> {
    if (activeEntry) return activeEntry
    const pool = options.createPool()
    generation += 1
    const handle: DiffsPoolHandle<TPool> = { pool, generation }
    let busyStartedAt = 0
    let queuedStartedAt = 0
    let lastActiveTasks = 0
    const unsubscribeStats = pool.subscribeToStatChanges((stats) => {
      if (activeEntry?.handle !== handle) return
      const activeTasks = stats.activeTasks
      const queuedTasks = stats.queuedTasks
      if (typeof activeTasks === 'number' && typeof queuedTasks === 'number') {
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
        if (queuedTasks > 0 && queuedStartedAt === 0) queuedStartedAt = now
        if (activeTasks > 0 && busyStartedAt === 0) busyStartedAt = now
        if (activeTasks < lastActiveTasks && busyStartedAt > 0) {
          const finished = lastActiveTasks - activeTasks
          const execMs = Math.max(0, now - busyStartedAt)
          const queueMs = queuedStartedAt > 0 ? Math.max(0, now - queuedStartedAt) : 0
          for (let i = 0; i < finished; i++) recordWorkerTask('diff', queueMs, execMs)
        }
        if (activeTasks === 0) busyStartedAt = 0
        if (queuedTasks === 0) queuedStartedAt = 0
        lastActiveTasks = activeTasks
      }
      if (stats.diffCacheSize === 0 && stats.fileCacheSize === 0) return
      enforceAstCacheByteBudget(pool, maxAstCacheBytes)
    })
    activeEntry = {
      handle,
      unsubscribeStats,
      pendingThemeUpdates: 0,
      orphanedBusyDefers: 0,
    }
    ensureThemeSubscription()
    return activeEntry
  }

  return {
    peekOrCreate(): DiffsPoolHandle<TPool> {
      const entry = ensurePool()
      // Push back (or arm) idle reclamation while activeConsumers is 0 so an imminent timer cannot
      // terminate the pool between render and commit, and abandoned concurrent renders still clean up.
      if (activeConsumers === 0) {
        scheduleIdleCleanup()
      }
      return entry.handle
    },

    acquire(): DiffsPoolHandle<TPool> {
      cancelIdleCleanup()
      const entry = ensurePool()
      activeConsumers += 1
      entry.orphanedBusyDefers = 0
      if (entry.handle.generation !== notifiedGeneration) {
        notifiedGeneration = entry.handle.generation
        notifyListeners()
      }
      return entry.handle
    },

    release(): void {
      if (activeConsumers <= 0) return
      activeConsumers -= 1
      if (activeConsumers === 0 && activeEntry !== null) {
        scheduleIdleCleanup()
      }
    },

    enforceBudget(): AstCacheBudgetResult {
      if (!activeEntry) {
        return { totalBytes: 0, evictedDiffKeys: [], evictedFileKeys: [] }
      }
      return enforceAstCacheByteBudget(activeEntry.handle.pool, maxAstCacheBytes)
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    getSnapshot(): DiffsPoolHandle<TPool> | null {
      return activeEntry?.handle ?? null
    },

    getState(): DiffsPoolControllerState {
      return {
        activeConsumers,
        hasPool: activeEntry !== null,
        generation,
        hasIdleTimer: idleTimer !== null,
        pendingThemeUpdates: activeEntry?.pendingThemeUpdates ?? 0,
      }
    },

    reset(): void {
      cancelIdleCleanup()
      if (activeEntry) {
        activeEntry.unsubscribeStats()
        activeEntry = null
        options.terminatePool()
        void options.disposeHighlighter().catch(onDisposeError)
      }
      if (unsubscribeThemes) {
        unsubscribeThemes()
        unsubscribeThemes = null
      }
      activeConsumers = 0
      generation = 0
      notifiedGeneration = 0
      listeners.clear()
    },
  }
}

let unfollowThemes: (() => void) | null = null

function registerThemesOnce(): void {
  if (unfollowThemes) return
  for (const mode of THEME_MODES) {
    registerCustomTheme(KETTU_CODE_THEMES[mode], () => Promise.resolve(kettuCodeTheme(mode)))
  }
  unfollowThemes = followCustomCodeThemes((id, registration) =>
    registerCustomTheme(id, () => Promise.resolve(registration)),
  )
}

function createSingletonPool(): WorkerPoolManager {
  registerThemesOnce()
  const concurrency =
    typeof navigator !== 'undefined' && navigator.hardwareConcurrency
      ? navigator.hardwareConcurrency
      : 4
  return getOrCreateWorkerPoolSingleton({
    poolOptions: {
      workerFactory: () => new DiffsWorker(),
      poolSize: isWeb ? 1 : Math.min(2, Math.max(1, concurrency - 2)),
      totalASTLRUCacheSize: isWeb ? WEB_AST_CACHE_MAX_ENTRIES : DESKTOP_AST_CACHE_MAX_ENTRIES,
    },
    highlighterOptions: {
      theme: useThemesStore.getState().codeThemes,
      preferredHighlighter: 'shiki-js',
    },
  })
}

const defaultController = createDiffsPoolController<WorkerPoolManager>({
  createPool: createSingletonPool,
  terminatePool: terminateWorkerPoolSingleton,
  disposeHighlighter,
  subscribeThemes: (listener) =>
    useThemesStore.subscribe((state, previous) => {
      listener(state.codeThemes, previous.codeThemes)
    }),
})

/**
 * Shared diff worker pool, created lazily when the first diff mounts so sessions without open
 * diffs never spawn Shiki workers. Web keeps a single worker and smaller AST limits to bound
 * browser tab memory.
 */
export function getDiffsPool(): WorkerPoolManager {
  return defaultController.peekOrCreate().pool
}

/** Acquires a ref-counted lease on the shared diff worker pool, cancelling any pending teardown. */
export function acquireDiffsPool(): DiffsPoolHandle {
  return defaultController.acquire()
}

/** Releases a ref-counted lease on the shared diff worker pool, scheduling idle teardown at zero. */
export function releaseDiffsPool(): void {
  defaultController.release()
}

/**
 * Ref-counted React hook for components rendering `@pierre/diffs` views. Lazily provides the shared
 * worker pool on first render, retains it while mounted (surviving StrictMode double mount/unmount),
 * and schedules idle cleanup once the last mounted diff view closes.
 */
export function useDiffsPool(): DiffsPoolHandle {
  const [initialHandle] = useState<DiffsPoolHandle>(() => defaultController.peekOrCreate())
  const liveHandle = useSyncExternalStore(
    defaultController.subscribe,
    defaultController.getSnapshot,
    defaultController.getSnapshot,
  )

  useIsomorphicLayoutEffect(() => {
    defaultController.acquire()
    let released = false
    return () => {
      if (released) return
      released = true
      defaultController.release()
    }
  }, [])

  return liveHandle ?? initialHandle
}

/** Test-only handle for inspecting and resetting the module singleton controller. */
export const _diffsPoolForTests = {
  getState: () => defaultController.getState(),
  enforceBudget: () => defaultController.enforceBudget(),
  reset: () => {
    defaultController.reset()
    unfollowThemes?.()
    unfollowThemes = null
  },
}
