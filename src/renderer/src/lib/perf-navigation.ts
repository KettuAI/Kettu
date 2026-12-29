// Lazily loaded renderer business span watchers and L1 5-second aggregators:
// - `session.switch`: 3-stage breakdown (rpcMs / applyMs / paintMs) + cacheHit / entryCount
// - `view.switch`: page/view transition latency through double-rAF paint
// - `patch`: per-frame streaming patch apply cost and seq-gap refetch counts
// - `worker`: code-highlight and diff worker queue/exec latency and cache hits
// Loaded only from `perf-monitor.ts` off the startup critical path.

import { PERF_THRESHOLDS, type RendererPerfRecord } from '@shared/perf'
import { setPerfSpanBridge } from '@renderer/lib/perf-spans'
import { useThreadsStore } from '@renderer/stores/threads'
import { placeOf, useViewStore } from '@renderer/stores/view'

export interface PerfSpanSink {
  emit(record: RendererPerfRecord): void
  isSampling(): boolean
  currentView(): string
}

interface SnapshotTiming {
  at: number
  rpcMs: number
  applyMs: number
}

interface WorkerBucket {
  winStart: number
  count: number
  cacheHits: number
  queueMaxMs: number
  execMaxMs: number
  totalExecMs: number
  samples: number[]
}

const MAX_WORKER_SAMPLES = 64
const MAX_SNAPSHOT_TIMINGS = 16
const SWITCH_TIMEOUT_MS = 15_000

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

function percentile(values: readonly number[], ratio: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1))
  return sorted[index]!
}

function doubleRaf(callback: () => void): () => void {
  if (typeof requestAnimationFrame !== 'function') {
    const id = setTimeout(callback, 0)
    return () => clearTimeout(id)
  }
  let cancelled = false
  let innerId: number | null = null
  const outerId = requestAnimationFrame(() => {
    if (cancelled) return
    innerId = requestAnimationFrame(() => {
      if (!cancelled) callback()
    })
  })
  return () => {
    cancelled = true
    cancelAnimationFrame(outerId)
    if (innerId !== null) cancelAnimationFrame(innerId)
  }
}

function isKeptSessionMounted(sessionId: string): boolean {
  if (typeof document === 'undefined') return false
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return Boolean(
      document.querySelector(`[data-kept-slot] [data-thread-body="${CSS.escape(sessionId)}"]`),
    )
  }
  const nodes = document.querySelectorAll('[data-kept-slot] [data-thread-body]')
  for (const node of nodes) {
    if (node.getAttribute('data-thread-body') === sessionId) return true
  }
  return false
}

export interface PerfSpanRuntime {
  flush(): void
  stop(): void
}

/**
 * Installs the renderer span bridge and watches `useViewStore` / `useThreadsStore` for
 * `session.switch` and `view.switch` timings.
 */
export function startPerfSpans(sink: PerfSpanSink): PerfSpanRuntime {
  const snapshotTimings = new Map<string, SnapshotTiming>()

  let patchTimer: ReturnType<typeof setTimeout> | null = null
  let patchWinStart = 0
  let patchBatches = 0
  let patchTotalPatches = 0
  let patchTotalApplyMs = 0
  let patchMaxApplyMs = 0
  let patchMaxBatch = 0
  let patchRefetches = 0

  const workerBuckets = new Map<string, WorkerBucket>()
  let workerTimer: ReturnType<typeof setTimeout> | null = null

  const flushPatchWindow = (): void => {
    if (patchTimer !== null) {
      clearTimeout(patchTimer)
      patchTimer = null
    }
    if (patchBatches === 0) return
    const winMs = Math.max(1, Math.round(nowMs() - patchWinStart))
    sink.emit({
      cat: 'patch',
      at: Date.now(),
      winMs,
      batches: patchBatches,
      patches: patchTotalPatches,
      totalApplyMs: Math.round(patchTotalApplyMs),
      maxApplyMs: Math.round(patchMaxApplyMs),
      maxBatch: patchMaxBatch,
      refetchCount: patchRefetches,
      view: sink.currentView(),
    })
    patchBatches = 0
    patchTotalPatches = 0
    patchTotalApplyMs = 0
    patchMaxApplyMs = 0
    patchMaxBatch = 0
    patchRefetches = 0
  }

  const flushWorkerWindows = (): void => {
    if (workerTimer !== null) {
      clearTimeout(workerTimer)
      workerTimer = null
    }
    if (workerBuckets.size === 0) return
    const now = nowMs()
    const view = sink.currentView()
    for (const [kind, bucket] of workerBuckets) {
      if (bucket.count === 0 && bucket.cacheHits === 0) continue
      const winMs = Math.max(1, Math.round(now - bucket.winStart))
      sink.emit({
        cat: 'worker',
        at: Date.now(),
        winMs,
        kind,
        count: bucket.count,
        queueMaxMs: Math.round(bucket.queueMaxMs),
        execP95Ms: Math.round(percentile(bucket.samples, 0.95)),
        execMaxMs: Math.round(bucket.execMaxMs),
        totalExecMs: Math.round(bucket.totalExecMs),
        ...(bucket.cacheHits > 0 ? { cacheHits: bucket.cacheHits } : {}),
        view,
      })
    }
    workerBuckets.clear()
  }

  const flush = (): void => {
    flushPatchWindow()
    flushWorkerWindows()
  }

  setPerfSpanBridge({
    noteSnapshotTiming(sessionId, rpcMs, applyMs) {
      snapshotTimings.set(sessionId, {
        at: nowMs(),
        rpcMs: Math.max(0, rpcMs),
        applyMs: Math.max(0, applyMs),
      })
      if (snapshotTimings.size > MAX_SNAPSHOT_TIMINGS) {
        const oldestKey = snapshotTimings.keys().next().value
        if (oldestKey !== undefined) snapshotTimings.delete(oldestKey)
      }
    },

    recordPatchFlush(batchList, applyMs, refetchCount) {
      const batches = batchList.length
      if (batches <= 0) return
      let patches = 0
      let maxBatch = 0
      for (const batch of batchList) {
        const len = batch.patches.length
        patches += len
        if (len > maxBatch) maxBatch = len
      }
      const ms = Math.max(0, applyMs)
      if (!sink.isSampling()) {
        if (ms >= PERF_THRESHOLDS.slowPatchApplyMs) {
          sink.emit({
            cat: 'patch',
            at: Date.now(),
            winMs: 0,
            batches,
            patches,
            totalApplyMs: Math.round(ms),
            maxApplyMs: Math.round(ms),
            maxBatch,
            refetchCount,
            view: sink.currentView(),
          })
        }
        return
      }
      if (patchBatches === 0) patchWinStart = nowMs()
      patchBatches += batches
      patchTotalPatches += patches
      patchTotalApplyMs += ms
      if (ms > patchMaxApplyMs) patchMaxApplyMs = ms
      if (maxBatch > patchMaxBatch) patchMaxBatch = maxBatch
      patchRefetches += refetchCount
      if (patchTimer === null) {
        patchTimer = setTimeout(flushPatchWindow, PERF_THRESHOLDS.windowMs)
      }
    },

    recordWorkerTask(kind, queueMs, execMs, cacheHit = false) {
      const q = Math.max(0, queueMs)
      const e = Math.max(0, execMs)
      if (!sink.isSampling()) {
        if (!cacheHit && q + e >= PERF_THRESHOLDS.slowWorkerTaskMs) {
          sink.emit({
            cat: 'worker',
            at: Date.now(),
            winMs: 0,
            kind,
            count: 1,
            queueMaxMs: Math.round(q),
            execP95Ms: Math.round(e),
            execMaxMs: Math.round(e),
            totalExecMs: Math.round(e),
            view: sink.currentView(),
          })
        }
        return
      }
      let bucket = workerBuckets.get(kind)
      if (!bucket) {
        bucket = {
          winStart: nowMs(),
          count: 0,
          cacheHits: 0,
          queueMaxMs: 0,
          execMaxMs: 0,
          totalExecMs: 0,
          samples: [],
        }
        workerBuckets.set(kind, bucket)
      }
      if (cacheHit) {
        bucket.cacheHits++
      } else {
        bucket.count++
        bucket.totalExecMs += e
        if (q > bucket.queueMaxMs) bucket.queueMaxMs = q
        if (e > bucket.execMaxMs) bucket.execMaxMs = e
        if (bucket.samples.length < MAX_WORKER_SAMPLES) {
          bucket.samples.push(e)
        } else {
          bucket.samples[bucket.count % MAX_WORKER_SAMPLES] = e
        }
      }
      if (workerTimer === null) {
        workerTimer = setTimeout(flushWorkerWindows, PERF_THRESHOLDS.windowMs)
      }
    },
  })

  let prevPlace = placeOf(useViewStore.getState())
  let cancelSessionSwitch: (() => void) | null = null
  let cancelViewSwitch: (() => void) | null = null

  const startSessionSwitch = (sessionId: string): void => {
    cancelSessionSwitch?.()
    cancelSessionSwitch = null

    const startedAt = nowMs()
    const initialReplica = useThreadsStore.getState().replicas[sessionId]
    const cacheHit =
      initialReplica?.status === 'ready'
        ? isKeptSessionMounted(sessionId)
          ? 'kept-slot'
          : 'replica'
        : 'miss'

    let done = false
    let unsubThreads: (() => void) | null = null
    let cancelPaint: (() => void) | null = null
    let timeoutId: ReturnType<typeof setTimeout> | null = null

    const cleanup = (): void => {
      done = true
      unsubThreads?.()
      unsubThreads = null
      cancelPaint?.()
      cancelPaint = null
      if (timeoutId !== null) {
        clearTimeout(timeoutId)
        timeoutId = null
      }
    }
    cancelSessionSwitch = cleanup

    const finishOnReady = (readyAt: number): void => {
      if (done) return
      unsubThreads?.()
      unsubThreads = null
      const replica = useThreadsStore.getState().replicas[sessionId]
      const timing = snapshotTimings.get(sessionId)
      const freshTiming = timing && timing.at >= startedAt - 50 ? timing : null
      const waitMs = Math.max(0, readyAt - startedAt)
      const applyMs = freshTiming ? Math.min(waitMs, freshTiming.applyMs) : 0
      const rpcMs =
        cacheHit !== 'miss'
          ? 0
          : freshTiming
            ? Math.min(waitMs, freshTiming.rpcMs)
            : Math.max(0, waitMs - applyMs)
      const entryCount = replica?.state?.order.length ?? 0
      const status = replica?.state?.session.status
      const streaming = status === 'running' || status === 'awaiting_permission'

      cancelPaint = doubleRaf(() => {
        if (done) return
        const paintDoneAt = nowMs()
        const totalMs = Math.max(0, paintDoneAt - startedAt)
        const paintMs = Math.max(0, paintDoneAt - readyAt)
        cleanup()
        if (!sink.isSampling() && totalMs < PERF_THRESHOLDS.slowSessionSwitchMs) return
        sink.emit({
          cat: 'span',
          at: Date.now(),
          name: 'session.switch',
          totalMs: Math.round(totalMs),
          rpcMs: Math.round(rpcMs),
          applyMs: Math.round(applyMs),
          paintMs: Math.round(paintMs),
          cacheHit,
          count: entryCount,
          streaming,
          view: 'session',
        })
      })
    }

    if (cacheHit !== 'miss') {
      finishOnReady(startedAt)
      return
    }

    timeoutId = setTimeout(cleanup, SWITCH_TIMEOUT_MS)
    unsubThreads = useThreadsStore.subscribe((state) => {
      const rep = state.replicas[sessionId]
      if (rep?.status === 'ready') {
        finishOnReady(nowMs())
      } else if (rep?.status === 'error') {
        cleanup()
      }
    })
  }

  const startViewSwitch = (fromView: string, toView: string): void => {
    cancelViewSwitch?.()
    cancelViewSwitch = null
    const startedAt = nowMs()
    cancelViewSwitch = doubleRaf(() => {
      cancelViewSwitch = null
      const totalMs = Math.max(0, nowMs() - startedAt)
      if (!sink.isSampling() && totalMs < PERF_THRESHOLDS.slowViewSwitchMs) return
      sink.emit({
        cat: 'span',
        at: Date.now(),
        name: 'view.switch',
        totalMs: Math.round(totalMs),
        paintMs: Math.round(totalMs),
        fromView,
        view: toView,
      })
    })
  }

  const unsubView = useViewStore.subscribe((state) => {
    const next = placeOf(state)
    const prev = prevPlace
    prevPlace = next
    if (next.kind === 'session') {
      const nextSid = 'sessionId' in next ? next.sessionId : null
      const prevSid = prev.kind === 'session' && 'sessionId' in prev ? prev.sessionId : null
      if (typeof nextSid === 'string' && nextSid !== prevSid) {
        startSessionSwitch(nextSid)
      }
    } else if (next.kind !== prev.kind) {
      startViewSwitch(prev.kind, next.kind)
    }
  })

  return {
    flush,
    stop() {
      unsubView()
      cancelSessionSwitch?.()
      cancelViewSwitch?.()
      flush()
      setPerfSpanBridge(null)
    },
  }
}
