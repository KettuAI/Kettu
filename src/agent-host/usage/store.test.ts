import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SourceStats, UsageDbStatus } from './db'
import { UsageManager } from './manager'
import type { UsageReply, UsageRequest } from './protocol'
import { UsageStore, type UsageWorker } from './store'

interface FakeWorkerController {
  worker: UsageWorker
  requests: UsageRequest[]
  terminated: boolean
  emitReady(status?: UsageDbStatus): void
  emitExit(error?: Error | null): void
  finishClose(): void
}

function createFakeWorker(options: {
  holdClose: boolean
  stats: SourceStats[]
}): FakeWorkerController {
  let onMessage: ((reply: UsageReply) => void) | null = null
  let onExit: ((error: Error | null) => void) | null = null
  let pendingCloseId: number | null = null
  let exited = false
  const requests: UsageRequest[] = []

  const ctrl: FakeWorkerController = {
    requests,
    terminated: false,
    emitReady(status = 'ok') {
      onMessage?.({ type: 'ready', status })
    },
    emitExit(error = null) {
      if (exited) return
      exited = true
      onExit?.(error)
    },
    finishClose() {
      if (pendingCloseId !== null) {
        const id = pendingCloseId
        pendingCloseId = null
        onMessage?.({ type: 'result', id, value: null })
      }
    },
    worker: {
      postMessage(request) {
        requests.push(request)
        if (request.op === 'close') {
          if (options.holdClose) {
            pendingCloseId = request.id
          } else {
            queueMicrotask(() => onMessage?.({ type: 'result', id: request.id, value: null }))
          }
          return
        }
        queueMicrotask(() => {
          if (request.op === 'projects') {
            onMessage?.({ type: 'result', id: request.id, value: ['/repo/a'] })
          } else if (request.op === 'stats') {
            onMessage?.({ type: 'result', id: request.id, value: options.stats })
          } else if (request.op === 'scan') {
            onMessage?.({
              type: 'result',
              id: request.id,
              value: { cancelled: false, results: [] },
            })
          } else if (request.op === 'write') {
            onMessage?.({ type: 'result', id: request.id, value: request.rows.length })
          } else {
            onMessage?.({ type: 'result', id: request.id, value: null })
          }
        })
      },
      onMessage(listener) {
        onMessage = listener
      },
      onExit(listener) {
        onExit = listener
      },
      async terminate() {
        ctrl.terminated = true
        ctrl.emitExit(null)
      },
    },
  }
  return ctrl
}

function createStore(
  idleTimeoutMs?: number,
  holdFirstClose = false,
  stats: SourceStats[] = [],
): {
  store: UsageStore
  created: FakeWorkerController[]
  statuses: string[]
} {
  const created: FakeWorkerController[] = []
  const statuses: string[] = []
  const store = new UsageStore({
    file: '/tmp/usage.db',
    idleTimeoutMs,
    createWorker: () => {
      const fake = createFakeWorker({ holdClose: holdFirstClose && created.length === 0, stats })
      created.push(fake)
      queueMicrotask(() => fake.emitReady())
      return fake.worker
    },
    log: () => {},
    onChanged: () => {},
    onProgress: () => {},
    onStatus: (status) => statuses.push(status),
  })
  return { store, created, statuses }
}

function createManager(store: UsageStore, fromComputer: boolean): UsageManager {
  return new UsageManager({
    store,
    readers: [{ agentId: 'codex', locations: () => [], scan: async () => false }],
    fromComputer,
    platform: 'win32',
    home: '/home',
    env: async () => ({}),
    isScratch: () => false,
    log: () => {},
    changed: () => {},
    status: () => {},
    timings: { enableWatcher: false, intervalMs: 10_000 },
  })
}

afterEach(() => {
  vi.useRealTimers()
})

describe('UsageStore idle shutdown and on-demand respawn', () => {
  it('closes an unused store without opening it', async () => {
    const { store, created } = createStore()
    await store.close()
    expect(await store.ready).toBe('unavailable')
    await expect(store.stats()).rejects.toThrow('closed')
    expect(created).toHaveLength(0)
  })

  it.each([false, true])(
    'defers startup until an enabled scan or a request (fromComputer=%s)',
    async (fromComputer) => {
      vi.useFakeTimers()
      const { store, created: workers } = createStore()
      const manager = createManager(store, fromComputer)
      try {
        manager.start()
        await manager.shrinkMemory()
        await vi.advanceTimersByTimeAsync(7_999)
        expect(workers).toHaveLength(0)
        await vi.advanceTimersByTimeAsync(2_001)
        if (fromComputer) {
          expect(workers[0]?.requests.filter((r) => r.op === 'scan')).toHaveLength(2)
          return
        }
        expect(workers).toHaveLength(0)
        await Promise.all([store.write([]), store.stats(), store.projects()])
        expect(workers).toHaveLength(1)
        expect(workers[0]?.requests.map((r) => r.op)).toEqual(['write', 'stats', 'projects'])
      } finally {
        await manager.close()
      }
    },
  )

  it('loads historical rows once on the first external status read with scans off', async () => {
    vi.useFakeTimers()
    const { store, created } = createStore(100, false, [
      { source: 'kettu', agentId: 'codex', first: 1000, last: 2000, rows: 2 },
      { source: 'log', agentId: 'codex', first: 500, last: 2500, rows: 7 },
    ])
    const manager = createManager(store, false)
    try {
      manager.start()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(manager.status().recordSince).toBeNull()
      expect(created).toHaveLength(0)
      const [first, concurrent] = await Promise.all([manager.readStatus(), manager.readStatus()])
      expect(first).toMatchObject({ recordSince: 1000, logs: [{ agentId: 'codex', rows: 7 }] })
      expect(concurrent).toEqual(first)
      expect(created[0]?.requests.map((request) => request.op)).toEqual(['stats'])
      await vi.advanceTimersByTimeAsync(100)
      expect(store.workerActive).toBe(false)
      expect(await manager.readStatus()).toEqual(first)
      expect(created).toHaveLength(1)
    } finally {
      await manager.close()
    }
  })

  it('reports unavailable after a failed first stats read and retries on the next status request', async () => {
    const { store, created } = createStore(100, false, [
      { source: 'kettu', agentId: 'codex', first: 500, last: 1000, rows: 2 },
      { source: 'log', agentId: 'codex', first: 200, last: 700, rows: 4 },
    ])
    const manager = createManager(store, false)
    try {
      manager.start()
      const first = manager.readStatus()
      created[0]!.emitExit(new Error('Interrupted stats read'))
      expect((await first).unavailable).toBe(true)
      expect(manager.status().unavailable).toBe(true)
      expect(await manager.readStatus()).toMatchObject({
        unavailable: false,
        recordSince: 500,
        logs: [{ agentId: 'codex', rows: 4 }],
      })
      expect(created[1]?.requests.map((request) => request.op)).toEqual(['stats'])
    } finally {
      await manager.close()
    }
  })

  it('restores manager statistics when an unavailable database reopens after idle retirement', async () => {
    vi.useFakeTimers()
    const failed = createFakeWorker({ holdClose: false, stats: [] })
    const recovered = createFakeWorker({
      holdClose: false,
      stats: [
        { source: 'kettu', agentId: 'codex', first: 1200, last: 1800, rows: 2 },
        { source: 'log', agentId: 'codex', first: 900, last: 2400, rows: 5 },
      ],
    })
    const store = new UsageStore({
      file: '/tmp/usage.db',
      idleTimeoutMs: 100,
      createWorker: () => (failed.terminated ? recovered.worker : failed.worker),
      log: () => {},
      onChanged: () => {},
      onProgress: () => {},
      onStatus: (status) => manager.storeStatus(status),
    })
    const manager = createManager(store, false)
    try {
      manager.start()
      const ready = store.ready
      failed.emitReady('unavailable')
      expect(await ready).toBe('unavailable')
      expect((await manager.readStatus()).unavailable).toBe(true)
      await vi.advanceTimersByTimeAsync(100)
      expect(failed.terminated).toBe(true)
      expect(store.workerActive).toBe(false)

      const request = store.projects()
      recovered.emitReady('ok')
      await request
      expect(await manager.readStatus()).toMatchObject({
        unavailable: false,
        recordSince: 1200,
        logs: [{ agentId: 'codex', rows: 5 }],
      })
    } finally {
      await manager.close()
    }
  })

  it('terminates the worker after idle timeout and respawns a single worker for concurrent requests', async () => {
    vi.useFakeTimers()
    const { store, created, statuses } = createStore(120_000)

    try {
      expect(created).toHaveLength(0)
      await store.shrinkMemory()
      await store.cancel()
      expect(store.workerActive).toBe(false)
      expect(await store.ready).toBe('ok')
      expect(created).toHaveLength(1)
      expect(store.workerActive).toBe(true)

      // Shrink mid-way through idle window sends shrinkMemory without extending the idle deadline.
      await vi.advanceTimersByTimeAsync(60_000)
      await store.shrinkMemory()
      expect(created[0]!.requests.some((r) => r.op === 'shrinkMemory')).toBe(true)
      expect(store.workerActive).toBe(true)

      // Remaining 60 s (120 s total since last real activity) -> graceful close + terminate.
      await vi.advanceTimersByTimeAsync(60_000)
      expect(created[0]!.requests.some((r) => r.op === 'close')).toBe(true)
      expect(created[0]!.terminated).toBe(true)
      expect(store.workerActive).toBe(false)
      expect(statuses).toEqual([])

      // shrinkMemory and cancel while idle do NOT wake the worker.
      await store.shrinkMemory()
      await store.cancel()
      expect(await store.ready).toBe('ok')
      expect(created).toHaveLength(1)
      expect(store.workerActive).toBe(false)

      // Concurrent requests after idle shutdown share ONE newly spawned worker with zero drops.
      const [p1, p2, p3] = await Promise.all([store.projects(), store.stats(), store.projects()])
      expect(p1).toEqual(['/repo/a'])
      expect(p2).toEqual([])
      expect(p3).toEqual(['/repo/a'])
      expect(created).toHaveLength(2)
      expect(store.workerActive).toBe(true)
      expect(statuses).toEqual([])
    } finally {
      await store.close()
    }
  })

  it('queues concurrent requests arriving mid-suspend until the retiring worker terminates', async () => {
    vi.useFakeTimers()
    const { store, created } = createStore(60_000, true)

    try {
      await store.ready
      expect(created).toHaveLength(1)

      // Idle timer fires; worker 0 is holding `op: 'close'` open.
      await vi.advanceTimersByTimeAsync(60_000)
      expect(created[0]!.requests.some((r) => r.op === 'close')).toBe(true)
      expect(created[0]!.terminated).toBe(false)

      // Two requests arrive before worker 0 finishes closing.
      const reqA = store.projects()
      const reqB = store.stats()
      await Promise.resolve()
      // Must wait for worker 0 to finish closing before spawning worker 1.
      expect(created).toHaveLength(1)

      created[0]!.finishClose()
      const [resA, resB] = await Promise.all([reqA, reqB])
      expect(resA).toEqual(['/repo/a'])
      expect(resB).toEqual([])
      expect(created[0]!.terminated).toBe(true)
      expect(created).toHaveLength(2)
    } finally {
      await store.close()
    }
  })
})
