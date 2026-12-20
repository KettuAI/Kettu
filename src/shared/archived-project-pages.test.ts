import { describe, expect, it } from 'vitest'
import type {
  ArchivedSessionItem,
  ArchivedSessionsPage,
  HostParams,
  SessionSummary,
} from './agent-host'
import {
  ARCHIVED_PROJECT_MAX_PAGES,
  ARCHIVED_PROJECT_PAGE_SIZE,
  buildArchivedProjectDesiredKey,
  createArchivedProjectPagination,
  loadArchivedProjectItems,
  mergeArchivedProjectBatch,
  pruneArchivedProjectState,
  resolveArchivedProjectSessionCount,
} from './archived-project-pages'

function makeItem(index: number, projectPath = '/work/huge-project'): ArchivedSessionItem {
  const archivedAt = 1_700_000_000_000 - index * 1000
  const id = `sess-${String(index).padStart(5, '0')}`
  const summary: SessionSummary = {
    id,
    agentId: 'claude-code',
    projectPath,
    scratch: false,
    title: `Session ${index}`,
    status: 'closed',
    attention: 'none',
    permissionCount: 0,
    createdAt: archivedAt - 60_000,
    updatedAt: archivedAt,
    parentId: null,
    origin: 'user',
    routine: null,
    description: null,
    missing: false,
    branch: null,
    pr: null,
    cache: null,
    model: null,
    pinnedAt: null,
    archivedAt,
    acpSessionId: null,
  }
  return {
    summary,
    parentTitle: null,
    subSessionCount: 0,
  }
}

function makeDataset(count: number, projectPath = '/work/huge-project'): ArchivedSessionItem[] {
  return Array.from({ length: count }, (_, i) => makeItem(i, projectPath))
}

/**
 * Simulates the host's keyset-cursor pagination (`sortAt:id`) for `sessions.listArchived`.
 */
function serveCursorPage(
  items: readonly ArchivedSessionItem[],
  params: HostParams<'sessions.listArchived'>,
): ArchivedSessionsPage {
  const limit = params.limit ?? ARCHIVED_PROJECT_PAGE_SIZE
  let start = 0
  if (params.cursor) {
    const sep = params.cursor.indexOf(':')
    const cursorId = sep >= 0 ? params.cursor.slice(sep + 1) : params.cursor
    const idx = items.findIndex((item) => item.summary.id === cursorId)
    start = idx >= 0 ? idx + 1 : items.length
  }
  const pageItems = items.slice(start, start + limit)
  const hasMore = start + limit < items.length
  const last = pageItems.at(-1)
  const nextCursor = hasMore && last ? `${last.summary.archivedAt ?? 0}:${last.summary.id}` : null
  return {
    items: pageItems,
    nextCursor,
    total: items.length,
    totalArchived: items.length,
    projectFacets: [],
    agentFacets: [],
  }
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 40; i++) {
    await Promise.resolve()
  }
}

const formatError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

describe('archived-project-pages', () => {
  describe('loadArchivedProjectItems', () => {
    it('preserves nextCursor and hasMore when a project exceeds 2,000 archived sessions and loads remaining pages without duplicates', async () => {
      const dataset = makeDataset(2_350)
      const calls: Array<HostParams<'sessions.listArchived'>> = []
      const fetchPage = async (params: HostParams<'sessions.listArchived'>) => {
        calls.push(params)
        return serveCursorPage(dataset, params)
      }

      // Initial batch stops after 10 pages (2,000 sessions) and retains nextCursor.
      const first = await loadArchivedProjectItems({
        projectPath: '/work/huge-project',
        fetchPage,
        cancelled: () => false,
        formatError,
      })

      expect(first.status).toBe('loaded')
      if (first.status !== 'loaded') return
      expect(calls).toHaveLength(ARCHIVED_PROJECT_MAX_PAGES)
      expect(first.items).toHaveLength(ARCHIVED_PROJECT_MAX_PAGES * ARCHIVED_PROJECT_PAGE_SIZE)
      expect(first.hasMore).toBe(true)
      expect(first.nextCursor).not.toBeNull()
      expect(first.total).toBe(2_350)

      // Subsequent batch resumes from first.nextCursor and exhausts the remaining 350 items.
      const second = await loadArchivedProjectItems({
        projectPath: '/work/huge-project',
        cursor: first.nextCursor,
        fetchPage,
        cancelled: () => false,
        formatError,
      })

      expect(second.status).toBe('loaded')
      if (second.status !== 'loaded') return
      expect(calls).toHaveLength(12)
      expect(calls[10]?.cursor).toBe(first.nextCursor)
      expect(second.items).toHaveLength(350)
      expect(second.hasMore).toBe(false)
      expect(second.nextCursor).toBeNull()
      expect(second.total).toBe(2_350)

      const state1 = mergeArchivedProjectBatch(undefined, first)
      expect(state1.hasMore).toBe(true)
      expect(state1.nextCursor).toBe(first.nextCursor)
      expect(state1.items).toHaveLength(2_000)

      const state2 = mergeArchivedProjectBatch(state1, second)
      expect(state2.hasMore).toBe(false)
      expect(state2.nextCursor).toBeNull()
      expect(state2.total).toBe(2_350)
      expect(state2.items).toHaveLength(2_350)
      expect(new Set(state2.items.map((item) => item.summary.id)).size).toBe(2_350)
      expect(state2.items.map((item) => item.summary.id)).toEqual(
        dataset.map((item) => item.summary.id),
      )
    })

    it('clears hasMore and nextCursor when a project has exactly 2,000 archived sessions', async () => {
      const dataset = makeDataset(2_000)
      const result = await loadArchivedProjectItems({
        projectPath: '/work/exact-2000',
        fetchPage: async (params) => serveCursorPage(dataset, params),
        cancelled: () => false,
        formatError,
      })

      expect(result.status).toBe('loaded')
      if (result.status !== 'loaded') return
      expect(result.items).toHaveLength(2_000)
      expect(result.nextCursor).toBeNull()
      expect(result.hasMore).toBe(false)
      expect(result.total).toBe(2_000)
    })

    it('supports multiple consecutive Load more batches until exhausted (> 4,000 sessions)', async () => {
      const dataset = makeDataset(4_300)
      const fetchPage = async (params: HostParams<'sessions.listArchived'>) =>
        serveCursorPage(dataset, params)

      let state = undefined
      let cursor: string | null = null
      let batches = 0
      do {
        const batch = await loadArchivedProjectItems({
          projectPath: '/work/huge-project',
          cursor,
          fetchPage,
          cancelled: () => false,
          formatError,
        })
        expect(batch.status).toBe('loaded')
        if (batch.status !== 'loaded') return
        state = mergeArchivedProjectBatch(state, batch)
        cursor = state.nextCursor
        batches += 1
      } while (state.hasMore)

      expect(batches).toBe(3)
      expect(state.items).toHaveLength(4_300)
      expect(state.hasMore).toBe(false)
      expect(state.nextCursor).toBeNull()
      expect(state.total).toBe(4_300)
    })

    it('deduplicates overlapping session ids within a batch and across merged batches', async () => {
      const items = makeDataset(6)
      const pages: ArchivedSessionsPage[] = [
        {
          items: [items[0]!, items[1]!, items[1]!],
          nextCursor: 'c1',
          total: 6,
          totalArchived: 6,
          projectFacets: [],
          agentFacets: [],
        },
        {
          items: [items[1]!, items[2]!, items[3]!],
          nextCursor: 'c2',
          total: 6,
          totalArchived: 6,
          projectFacets: [],
          agentFacets: [],
        },
        {
          // Overlaps with items[3] from batch 1 at cursor boundary.
          items: [items[3]!, items[4]!, items[5]!],
          nextCursor: null,
          total: 6,
          totalArchived: 6,
          projectFacets: [],
          agentFacets: [],
        },
      ]
      let index = 0
      const batch1 = await loadArchivedProjectItems({
        projectPath: '/work/dup',
        maxPages: 2,
        pageSize: 3,
        fetchPage: async () => pages[index++]!,
        cancelled: () => false,
        formatError,
      })
      expect(batch1.status).toBe('loaded')
      if (batch1.status !== 'loaded') return
      expect(batch1.items.map((item) => item.summary.id)).toEqual([
        items[0]!.summary.id,
        items[1]!.summary.id,
        items[2]!.summary.id,
        items[3]!.summary.id,
      ])
      expect(batch1.nextCursor).toBe('c2')
      expect(batch1.hasMore).toBe(true)

      const batch2 = await loadArchivedProjectItems({
        projectPath: '/work/dup',
        cursor: batch1.nextCursor,
        maxPages: 2,
        pageSize: 3,
        fetchPage: async () => pages[index++]!,
        cancelled: () => false,
        formatError,
      })
      expect(batch2.status).toBe('loaded')
      if (batch2.status !== 'loaded') return
      const merged = mergeArchivedProjectBatch(mergeArchivedProjectBatch(undefined, batch1), batch2)
      expect(merged.items.map((item) => item.summary.id)).toEqual(
        items.map((item) => item.summary.id),
      )
      expect(merged.hasMore).toBe(false)
      expect(merged.nextCursor).toBeNull()
    })

    it('breaks safely if a host returns a non-advancing or empty cursor', async () => {
      const items = makeDataset(2)
      let calls = 0
      const stuck = await loadArchivedProjectItems({
        projectPath: '/work/stuck',
        cursor: 'c-same',
        fetchPage: async () => {
          calls += 1
          return {
            items,
            nextCursor: 'c-same',
            total: 10,
            totalArchived: 10,
            projectFacets: [],
            agentFacets: [],
          }
        },
        cancelled: () => false,
        formatError,
      })

      expect(calls).toBe(1)
      expect(stuck.status).toBe('loaded')
      if (stuck.status !== 'loaded') return
      expect(stuck.nextCursor).toBeNull()
      expect(stuck.hasMore).toBe(false)

      const emptyCursor = await loadArchivedProjectItems({
        projectPath: '/work/empty-cursor',
        fetchPage: async () => ({
          items,
          nextCursor: '',
          total: 2,
          totalArchived: 2,
          projectFacets: [],
          agentFacets: [],
        }),
        cancelled: () => false,
        formatError,
      })
      expect(emptyCursor.status).toBe('loaded')
      if (emptyCursor.status !== 'loaded') return
      expect(emptyCursor.nextCursor).toBeNull()
      expect(emptyCursor.hasMore).toBe(false)
    })

    it('returns cancelled immediately when cancelled before or mid-batch and on rejected fetch', async () => {
      let calls = 0
      const preCancelled = await loadArchivedProjectItems({
        projectPath: '/work/cancel',
        fetchPage: async () => {
          calls += 1
          return serveCursorPage(makeDataset(5), {})
        },
        cancelled: () => true,
        formatError,
      })
      expect(preCancelled).toEqual({ status: 'cancelled' })
      expect(calls).toBe(0)

      let isCancelled = false
      const dataset = makeDataset(500)
      const midCancelled = await loadArchivedProjectItems({
        projectPath: '/work/cancel',
        fetchPage: async (params) => {
          calls += 1
          const page = serveCursorPage(dataset, params)
          if (calls === 1) isCancelled = true
          return page
        },
        cancelled: () => isCancelled,
        formatError,
      })
      expect(midCancelled).toEqual({ status: 'cancelled' })
      expect(calls).toBe(1)

      let rejectCancelled = false
      const errAfterCancel = await loadArchivedProjectItems({
        projectPath: '/work/cancel',
        fetchPage: async () => {
          rejectCancelled = true
          throw new Error('disconnected')
        },
        cancelled: () => rejectCancelled,
        formatError,
      })
      expect(errAfterCancel).toEqual({ status: 'cancelled' })
    })

    it('returns formatted error when a page fetch rejects', async () => {
      const result = await loadArchivedProjectItems({
        projectPath: '/work/err',
        fetchPage: async () => {
          throw new Error('RPC timeout')
        },
        cancelled: () => false,
        formatError,
      })
      expect(result).toEqual({ status: 'error', error: 'RPC timeout' })
    })
  })

  describe('pruneArchivedProjectState', () => {
    it('prunes removed ids and adjusts total without dropping below remaining loaded items', () => {
      const items = makeDataset(4)
      const state = {
        items,
        nextCursor: 'c1',
        hasMore: true,
        total: 10,
      }
      const unchanged = pruneArchivedProjectState(state, new Set(['missing']))
      expect(unchanged).toBe(state)

      const pruned = pruneArchivedProjectState(
        state,
        new Set([items[0]!.summary.id, items[2]!.summary.id]),
      )
      expect(pruned.items.map((item) => item.summary.id)).toEqual([
        items[1]!.summary.id,
        items[3]!.summary.id,
      ])
      expect(pruned.total).toBe(8)
      expect(pruned.hasMore).toBe(true)
      expect(pruned.nextCursor).toBe('c1')

      const floorClamped = pruneArchivedProjectState(
        { items, nextCursor: null, hasMore: false, total: 2 },
        new Set([items[0]!.summary.id]),
      )
      expect(floorClamped.items).toHaveLength(3)
      expect(floorClamped.total).toBe(3)
    })
  })

  describe('resolveArchivedProjectSessionCount', () => {
    it('keeps accurate total when partially loaded instead of truncating to 2,000', () => {
      // Before expand: active own + server stats top-level count.
      expect(
        resolveArchivedProjectSessionCount({
          displayedCount: 5,
          activeOwnTopLevelCount: 5,
          statsTopLevelCount: 2_500,
          loadedItemCount: null,
          loadedTotal: null,
          hasMore: false,
        }),
      ).toBe(2_505)

      // Partially loaded (2,000 of 2,500 archived + 5 active): keeps 2,505.
      expect(
        resolveArchivedProjectSessionCount({
          displayedCount: 2_005,
          activeOwnTopLevelCount: 5,
          statsTopLevelCount: 2_500,
          loadedItemCount: 2_000,
          loadedTotal: 2_500,
          hasMore: true,
        }),
      ).toBe(2_505)

      // Partially loaded when stats are stale or missing: falls back to loadedTotal remaining.
      expect(
        resolveArchivedProjectSessionCount({
          displayedCount: 2_000,
          activeOwnTopLevelCount: 0,
          statsTopLevelCount: 0,
          loadedItemCount: 2_000,
          loadedTotal: 2_500,
          hasMore: true,
        }),
      ).toBe(2_500)

      // Fully loaded (`hasMore === false`): uses exact displayedCount.
      expect(
        resolveArchivedProjectSessionCount({
          displayedCount: 2_505,
          activeOwnTopLevelCount: 5,
          statsTopLevelCount: 2_500,
          loadedItemCount: 2_500,
          loadedTotal: 2_500,
          hasMore: false,
        }),
      ).toBe(2_505)
    })
  })

  describe('createArchivedProjectPagination', () => {
    it('loads initial 2,000 sessions, retains nextCursor, appends subsequent pages via loadMore, and clears hasMore when exhausted', async () => {
      const path = '/work/huge-project'
      const dataset = makeDataset(2_450, path)
      const calls: Array<{ hostId: string | null; params: HostParams<'sessions.listArchived'> }> =
        []
      const pendingMore = createDeferred<ArchivedSessionsPage>()
      let holdNextMore = false

      const controller = createArchivedProjectPagination({
        initialHostId: null,
        fetchPage: async (hostId, params) => {
          calls.push({ hostId, params })
          if (holdNextMore) {
            holdNextMore = false
            return pendingMore.promise
          }
          return serveCursorPage(dataset, params)
        },
        formatError,
      })

      controller.sync({
        hostId: null,
        hostKey: '',
        supportsLazy: true,
        away: false,
        statsVersion: 1,
        expandedProjects: new Set([path]),
      })
      await flushMicrotasks()

      const afterInitial = controller.getState()
      const loaded1 = afterInitial.loadedByProject.get(path)
      expect(loaded1).toBeDefined()
      expect(loaded1?.items).toHaveLength(2_000)
      expect(loaded1?.hasMore).toBe(true)
      expect(loaded1?.nextCursor).not.toBeNull()
      expect(loaded1?.total).toBe(2_450)
      expect(afterInitial.settledKeys.get(path)).toBe(buildArchivedProjectDesiredKey('', 1, 0))
      expect(afterInitial.loadingMore.has(path)).toBe(false)
      expect(calls).toHaveLength(10)

      // Trigger loadMore and hold its first page to verify loadingMore state + duplicate click guard.
      holdNextMore = true
      controller.loadMore(path)
      expect(controller.getState().loadingMore.has(path)).toBe(true)

      // Duplicate loadMore call while in-flight is a strict no-op.
      controller.loadMore(path)
      expect(calls).toHaveLength(11)

      pendingMore.resolve(
        serveCursorPage(dataset, { projectPath: path, cursor: loaded1!.nextCursor!, limit: 200 }),
      )
      await flushMicrotasks()

      const afterMore = controller.getState()
      const loaded2 = afterMore.loadedByProject.get(path)
      expect(afterMore.loadingMore.has(path)).toBe(false)
      expect(loaded2?.items).toHaveLength(2_450)
      expect(loaded2?.hasMore).toBe(false)
      expect(loaded2?.nextCursor).toBeNull()
      expect(loaded2?.total).toBe(2_450)
      expect(new Set(loaded2?.items.map((item) => item.summary.id)).size).toBe(2_450)
      expect(calls).toHaveLength(13)

      // Calling loadMore after cursor is exhausted does nothing.
      controller.loadMore(path)
      expect(calls).toHaveLength(13)
    })

    it('preserves loaded items and nextCursor on loadMore error and resumes from nextCursor on retry', async () => {
      const path = '/work/retry-more'
      const dataset = makeDataset(2_250, path)
      let failNextMore = false
      const cursorsSeen: Array<string | undefined> = []

      const controller = createArchivedProjectPagination({
        initialHostId: null,
        fetchPage: async (_hostId, params) => {
          cursorsSeen.push(params.cursor)
          if (failNextMore) {
            failNextMore = false
            throw new Error('transient network error')
          }
          return serveCursorPage(dataset, params)
        },
        formatError,
      })

      controller.sync({
        hostId: null,
        hostKey: '',
        supportsLazy: true,
        away: false,
        statsVersion: 1,
        expandedProjects: new Set([path]),
      })
      await flushMicrotasks()

      const savedCursor = controller.getState().loadedByProject.get(path)?.nextCursor
      expect(savedCursor).not.toBeNull()

      // First loadMore fails: existing 2,000 items & nextCursor stay intact, error kind is 'more'.
      failNextMore = true
      controller.loadMore(path)
      await flushMicrotasks()

      const errored = controller.getState()
      expect(errored.loadingMore.has(path)).toBe(false)
      expect(errored.errors.get(path)).toEqual({
        kind: 'more',
        message: 'transient network error',
      })
      expect(errored.loadedByProject.get(path)?.items).toHaveLength(2_000)
      expect(errored.loadedByProject.get(path)?.nextCursor).toBe(savedCursor)
      expect(errored.loadedByProject.get(path)?.hasMore).toBe(true)

      // Retrying resumes from savedCursor without restarting from page 1.
      controller.retry(path)
      await flushMicrotasks()

      const recovered = controller.getState()
      expect(recovered.errors.has(path)).toBe(false)
      expect(recovered.loadedByProject.get(path)?.items).toHaveLength(2_250)
      expect(recovered.loadedByProject.get(path)?.hasMore).toBe(false)
      expect(recovered.loadedByProject.get(path)?.nextCursor).toBeNull()
      // Last two requests resumed from savedCursor and then its successor cursor.
      expect(cursorsSeen[10]).toBe(savedCursor)
      expect(cursorsSeen[11]).toBe(savedCursor)
    })

    it('handles initial load error and retries from page 1', async () => {
      const path = '/work/retry-initial'
      const dataset = makeDataset(5, path)
      let failInitial = true

      const controller = createArchivedProjectPagination({
        initialHostId: null,
        fetchPage: async (_hostId, params) => {
          if (failInitial) {
            failInitial = false
            throw new Error('initial fetch failed')
          }
          return serveCursorPage(dataset, params)
        },
        formatError,
      })

      controller.sync({
        hostId: null,
        hostKey: '',
        supportsLazy: true,
        away: false,
        statsVersion: 1,
        expandedProjects: new Set([path]),
      })
      await flushMicrotasks()

      expect(controller.getState().errors.get(path)).toEqual({
        kind: 'initial',
        message: 'initial fetch failed',
      })
      expect(controller.getState().loadedByProject.has(path)).toBe(false)

      controller.retry(path)
      await flushMicrotasks()

      expect(controller.getState().errors.has(path)).toBe(false)
      expect(controller.getState().loadedByProject.get(path)?.items).toHaveLength(5)
      expect(controller.getState().retryCounts.get(path)).toBe(1)
    })

    it('cancels in-flight loadMore on collapse, host switch, offline transition, or statsVersion bump without clobbering siblings', async () => {
      const pathA = '/work/proj-a'
      const pathB = '/work/proj-b'
      const datasetA = makeDataset(2_200, pathA)
      const datasetB = makeDataset(2_200, pathB)
      const deferredMoreA = createDeferred<ArchivedSessionsPage>()
      let holdMoreA = false

      const controller = createArchivedProjectPagination({
        initialHostId: null,
        fetchPage: async (_hostId, params) => {
          if (params.projectPath === pathA) {
            if (holdMoreA && params.cursor) {
              holdMoreA = false
              return deferredMoreA.promise
            }
            return serveCursorPage(datasetA, params)
          }
          return serveCursorPage(datasetB, params)
        },
        formatError,
      })

      // Expand both A and B.
      controller.sync({
        hostId: null,
        hostKey: '',
        supportsLazy: true,
        away: false,
        statsVersion: 1,
        expandedProjects: new Set([pathA, pathB]),
      })
      await flushMicrotasks()
      expect(controller.getState().loadedByProject.get(pathA)?.items).toHaveLength(2_000)
      expect(controller.getState().loadedByProject.get(pathB)?.items).toHaveLength(2_000)

      // Start loadMore on A, then collapse A while in-flight; B stays unaffected.
      holdMoreA = true
      controller.loadMore(pathA)
      expect(controller.getState().loadingMore.has(pathA)).toBe(true)

      controller.sync({
        hostId: null,
        hostKey: '',
        supportsLazy: true,
        away: false,
        statsVersion: 1,
        expandedProjects: new Set([pathB]),
      })
      expect(controller.getState().loadingMore.has(pathA)).toBe(false)

      // Late resolution of cancelled loadMore for A must be ignored.
      deferredMoreA.resolve(
        serveCursorPage(datasetA, {
          projectPath: pathA,
          cursor: controller.getState().loadedByProject.get(pathA)!.nextCursor!,
          limit: 200,
        }),
      )
      await flushMicrotasks()
      expect(controller.getState().loadedByProject.get(pathA)?.items).toHaveLength(2_000)
      expect(controller.getState().loadedByProject.get(pathA)?.hasMore).toBe(true)

      // Load more on B succeeds independently.
      controller.loadMore(pathB)
      await flushMicrotasks()
      expect(controller.getState().loadedByProject.get(pathB)?.items).toHaveLength(2_200)
      expect(controller.getState().loadedByProject.get(pathB)?.hasMore).toBe(false)

      // Bumping statsVersion while A is re-expanded refreshes A cleanly from page 1.
      controller.sync({
        hostId: null,
        hostKey: '',
        supportsLazy: true,
        away: false,
        statsVersion: 2,
        expandedProjects: new Set([pathA]),
      })
      await flushMicrotasks()
      expect(controller.getState().loadedByProject.get(pathA)?.items).toHaveLength(2_000)
      expect(controller.getState().settledKeys.get(pathA)).toBe(
        buildArchivedProjectDesiredKey('', 2, 0),
      )

      // Going offline cancels in-flight loadMore while keeping loaded items, and host switch resets all.
      const deferredOffline = createDeferred<ArchivedSessionsPage>()
      let offlineMorePromise = false
      const controller2 = createArchivedProjectPagination({
        initialHostId: 'host-1',
        fetchPage: async (_hostId, params) => {
          if (offlineMorePromise && params.cursor) {
            offlineMorePromise = false
            return deferredOffline.promise
          }
          return serveCursorPage(datasetA, params)
        },
        formatError,
      })
      controller2.sync({
        hostId: 'host-1',
        hostKey: 'host-1',
        supportsLazy: true,
        away: false,
        statsVersion: 1,
        expandedProjects: new Set([pathA]),
      })
      await flushMicrotasks()

      offlineMorePromise = true
      controller2.loadMore(pathA)
      expect(controller2.getState().loadingMore.has(pathA)).toBe(true)

      controller2.sync({
        hostId: 'host-1',
        hostKey: 'host-1',
        supportsLazy: true,
        away: true,
        statsVersion: 1,
        expandedProjects: new Set([pathA]),
      })
      expect(controller2.getState().loadingMore.has(pathA)).toBe(false)
      expect(controller2.getState().loadedByProject.get(pathA)?.items).toHaveLength(2_000)

      deferredOffline.resolve(
        serveCursorPage(datasetA, {
          projectPath: pathA,
          cursor: controller2.getState().loadedByProject.get(pathA)!.nextCursor!,
          limit: 200,
        }),
      )
      await flushMicrotasks()
      expect(controller2.getState().loadedByProject.get(pathA)?.items).toHaveLength(2_000)

      // Switching hosts resets caches completely.
      controller2.sync({
        hostId: 'host-2',
        hostKey: 'host-2',
        supportsLazy: true,
        away: false,
        statsVersion: 1,
        expandedProjects: new Set(),
      })
      expect(controller2.getState().hostId).toBe('host-2')
      expect(controller2.getState().loadedByProject.size).toBe(0)
    })

    it('clears stale errors on reconnect and prunes deleted session ids from loaded states', async () => {
      const pathA = '/work/err-initial'
      const pathB = '/work/err-more'
      const datasetA = makeDataset(10, pathA)
      const datasetB = makeDataset(2_100, pathB)
      let failA = true
      let failBMore = false

      const controller = createArchivedProjectPagination({
        initialHostId: 'remote-1',
        fetchPage: async (_hostId, params) => {
          if (params.projectPath === pathA) {
            if (failA) {
              failA = false
              throw new Error('offline burst')
            }
            return serveCursorPage(datasetA, params)
          }
          if (failBMore) {
            failBMore = false
            throw new Error('more failed')
          }
          return serveCursorPage(datasetB, params)
        },
        formatError,
      })

      controller.sync({
        hostId: 'remote-1',
        hostKey: 'remote-1',
        supportsLazy: true,
        away: false,
        statsVersion: 1,
        expandedProjects: new Set([pathA, pathB]),
      })
      await flushMicrotasks()

      failBMore = true
      controller.loadMore(pathB)
      await flushMicrotasks()

      expect(controller.getState().errors.get(pathA)?.kind).toBe('initial')
      expect(controller.getState().errors.get(pathB)?.kind).toBe('more')

      // Go offline then come back online: A auto-retries initial load, B clears error and keeps its 2,000 items.
      controller.sync({
        hostId: 'remote-1',
        hostKey: 'remote-1',
        supportsLazy: true,
        away: true,
        statsVersion: 1,
        expandedProjects: new Set([pathA, pathB]),
      })
      controller.sync({
        hostId: 'remote-1',
        hostKey: 'remote-1',
        supportsLazy: true,
        away: false,
        statsVersion: 1,
        expandedProjects: new Set([pathA, pathB]),
      })
      await flushMicrotasks()

      expect(controller.getState().errors.size).toBe(0)
      expect(controller.getState().loadedByProject.get(pathA)?.items).toHaveLength(10)
      expect(controller.getState().loadedByProject.get(pathB)?.items).toHaveLength(2_000)
      expect(controller.getState().loadedByProject.get(pathB)?.hasMore).toBe(true)

      // Prune a deleted session id from A and B.
      controller.pruneIds([datasetA[0]!.summary.id, datasetB[0]!.summary.id])
      expect(controller.getState().loadedByProject.get(pathA)?.items).toHaveLength(9)
      expect(controller.getState().loadedByProject.get(pathA)?.total).toBe(9)
      expect(controller.getState().loadedByProject.get(pathB)?.items).toHaveLength(1_999)
      expect(controller.getState().loadedByProject.get(pathB)?.total).toBe(2_099)
    })
  })
})
