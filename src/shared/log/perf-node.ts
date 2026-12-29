// Local-only Node process performance monitor, windowed aggregator, and in-flight operation ring.
// Zero timers and zero observers run while L1 performance sampling is off.

import {
  monitorEventLoopDelay,
  performance,
  PerformanceObserver,
  type EventLoopUtilization,
} from 'node:perf_hooks'

type EventLoopHistogram = ReturnType<typeof monitorEventLoopDelay>
import { PERF_THRESHOLDS } from '../perf'
import { onPerfSamplingChanged, perfSampling, writePerfRecord } from './process-log'

const MB = 1024 * 1024
const IDLE_SAMPLE_MS = 30_000
const MAX_SAMPLES_PER_KEY = 64
const DEFAULT_MAX_KEYS = 15

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function roundInt(value: number): number {
  return Math.max(0, Math.round(value))
}

function percentile(values: readonly number[], ratio: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * ratio))
  return sorted[index]!
}

export interface NodePerfMonitorOptions {
  /** Process log target (`perf-<name>.log`), e.g. `main` or `agent-host`. */
  name: string
  /** Sampling window while active (default 5000 ms). */
  intervalMs?: number
  /** Returns true when the process is hidden and idle so sampling backs off or skips. */
  isIdle?: () => boolean
  /** Optional extra numeric fields appended to each `proc` window sample. */
  extra?: () => Record<string, unknown> | undefined
  /** Called once whenever L1 sampling turns on (e.g. to emit an environment/scale baseline). */
  onSamplingStart?: () => void
}

export interface NodePerfMonitorHandle {
  /** Emits a single snapshot immediately if L1 sampling is active. */
  sampleNow(): void
  /** Permanently stops monitoring and removes listeners. */
  stop(): void
}

/**
 * Monitors a Node process's event-loop lag, ELU, memory, and GC pauses only while L1 performance
 * sampling is enabled. When sampling is off, zero timers and zero observers stay active.
 */
export function startNodePerfMonitor(options: NodePerfMonitorOptions): NodePerfMonitorHandle {
  const intervalMs = options.intervalMs ?? PERF_THRESHOLDS.windowMs
  let stopped = false
  let active = false
  let timer: NodeJS.Timeout | null = null
  let histogram: EventLoopHistogram | null = null
  let gcObserver: PerformanceObserver | null = null
  let prevElu: EventLoopUtilization | null = null
  let windowStart = 0
  let gcCount = 0
  let gcMs = 0

  const stopSampling = (flush: boolean): void => {
    if (!active) return
    if (flush) emitSample()
    active = false
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (histogram) {
      try {
        histogram.disable()
      } catch {
        // Ignore disable failures during shutdown.
      }
      histogram = null
    }
    if (gcObserver) {
      try {
        gcObserver.disconnect()
      } catch {
        // Ignore disconnect failures during shutdown.
      }
      gcObserver = null
    }
    prevElu = null
    gcCount = 0
    gcMs = 0
  }

  const emitSample = (): void => {
    const now = performance.now()
    const winMs = Math.max(1, Math.round(now - windowStart))
    windowStart = now

    let elLagP50 = 0
    let elLagP95 = 0
    let elLagMax = 0
    if (histogram) {
      // monitorEventLoopDelay reports nanoseconds.
      elLagP50 = round1(histogram.percentile(50) / 1e6)
      elLagP95 = round1(histogram.percentile(95) / 1e6)
      elLagMax = round1(histogram.max / 1e6)
      histogram.reset()
    }

    let eluPct = 0
    try {
      const current = performance.eventLoopUtilization()
      if (prevElu) {
        const delta = performance.eventLoopUtilization(current, prevElu)
        eluPct = round1(delta.utilization * 100)
      }
      prevElu = current
    } catch {
      // eventLoopUtilization may be unavailable in custom runtimes.
    }

    const mem = process.memoryUsage()
    const extra = options.extra?.()
    const fields: Record<string, unknown> = {
      winMs,
      elLagP50,
      elLagP95,
      elLagMax,
      eluPct,
      rssMb: round1(mem.rss / MB),
      heapUsedMb: round1(mem.heapUsed / MB),
      heapTotalMb: round1(mem.heapTotal / MB),
      extMb: round1(mem.external / MB),
      abMb: round1(mem.arrayBuffers / MB),
      gcCount,
      gcMs: round1(gcMs),
      ...(extra ?? {}),
    }
    gcCount = 0
    gcMs = 0
    writePerfRecord(options.name, 'proc', fields)
  }

  const scheduleNext = (): void => {
    if (!active || stopped) return
    const idle = options.isIdle?.() ?? false
    const delay = idle ? Math.max(intervalMs, IDLE_SAMPLE_MS) : intervalMs
    timer = setTimeout(() => {
      timer = null
      if (!active || stopped) return
      // Skip emitting when completely idle and nothing blocked the event loop.
      const stillIdle = options.isIdle?.() ?? false
      const maxLagMs = histogram ? histogram.max / 1e6 : 0
      if (!stillIdle || maxLagMs >= 50 || gcMs >= 20) {
        emitSample()
      } else {
        histogram?.reset()
        windowStart = performance.now()
        try {
          prevElu = performance.eventLoopUtilization()
        } catch {
          prevElu = null
        }
        gcCount = 0
        gcMs = 0
      }
      scheduleNext()
    }, delay)
    timer.unref?.()
  }

  const startSampling = (): void => {
    if (active || stopped) return
    active = true
    windowStart = performance.now()
    gcCount = 0
    gcMs = 0
    try {
      histogram = monitorEventLoopDelay({ resolution: 20 })
      histogram.enable()
    } catch {
      histogram = null
    }
    try {
      prevElu = performance.eventLoopUtilization()
    } catch {
      prevElu = null
    }
    try {
      gcObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          gcCount++
          gcMs += entry.duration
        }
      })
      gcObserver.observe({ entryTypes: ['gc'] })
    } catch {
      gcObserver = null
    }
    try {
      options.onSamplingStart?.()
    } catch {
      // Never let baseline emission abort monitoring.
    }
    scheduleNext()
  }

  const unsubscribe = onPerfSamplingChanged((on) => {
    if (stopped) return
    if (on) startSampling()
    else stopSampling(true)
  })
  if (perfSampling()) startSampling()

  return {
    sampleNow: () => {
      if (active && !stopped) emitSample()
    },
    stop: () => {
      if (stopped) return
      stopped = true
      unsubscribe()
      stopSampling(false)
    },
  }
}

interface Bucket {
  count: number
  err: number
  totalMs: number
  maxMs: number
  maxQueueMs: number
  bytes: number
  samples: number[]
}

export interface WindowAggregatorOptions {
  target: string
  cat: string
  windowMs?: number
  maxKeys?: number
}

export interface WindowRecordExtra {
  queueMs?: number
  bytes?: number
  error?: boolean
  concurrency?: number
}

/**
 * Aggregates high-frequency hot-path timings into compact periodic window records while L1
 * performance sampling is active. Performs zero allocations and runs no timers when L1 is off or
 * no traffic arrives.
 */
export class PerfWindowAggregator {
  private readonly buckets = new Map<string, Bucket>()
  private readonly windowMs: number
  private readonly maxKeys: number
  private readonly unsubscribe: () => void
  private timer: NodeJS.Timeout | null = null
  private windowStart = 0
  private total = 0
  private errs = 0
  private totalBytes = 0
  private maxConc = 0
  private disposed = false

  constructor(private readonly options: WindowAggregatorOptions) {
    this.windowMs = options.windowMs ?? PERF_THRESHOLDS.windowMs
    this.maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS
    this.unsubscribe = onPerfSamplingChanged((on) => {
      if (!on) this.flush()
    })
  }

  record(key: string, durationMs: number, extra?: WindowRecordExtra): void {
    if (this.disposed || !perfSampling()) return
    const ms = Math.max(0, durationMs)
    const queueMs = extra?.queueMs ? Math.max(0, extra.queueMs) : 0
    const bytes = extra?.bytes ? Math.max(0, Math.round(extra.bytes)) : 0
    const conc = extra?.concurrency ? Math.max(0, Math.round(extra.concurrency)) : 0

    if (this.total === 0) this.windowStart = performance.now()
    this.total++
    if (extra?.error) this.errs++
    this.totalBytes += bytes
    if (conc > this.maxConc) this.maxConc = conc

    let bucket = this.buckets.get(key)
    if (!bucket) {
      bucket = { count: 0, err: 0, totalMs: 0, maxMs: 0, maxQueueMs: 0, bytes: 0, samples: [] }
      this.buckets.set(key, bucket)
    }
    bucket.count++
    if (extra?.error) bucket.err++
    bucket.totalMs += ms
    if (ms > bucket.maxMs) bucket.maxMs = ms
    if (queueMs > bucket.maxQueueMs) bucket.maxQueueMs = queueMs
    bucket.bytes += bytes
    if (bucket.samples.length < MAX_SAMPLES_PER_KEY) {
      bucket.samples.push(ms)
    } else {
      // Deterministic stride replacement keeps p95 representative without unbounded growth.
      bucket.samples[bucket.count % MAX_SAMPLES_PER_KEY] = ms
    }

    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null
        this.flush()
      }, this.windowMs)
      this.timer.unref?.()
    }
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.total === 0) return
    const winMs = Math.max(1, Math.round(performance.now() - this.windowStart))
    const entries = [...this.buckets.entries()]
      .sort((a, b) => b[1].totalMs - a[1].totalMs)
      .slice(0, this.maxKeys)
      .map(([k, b]) => ({
        k,
        n: b.count,
        ...(b.err > 0 ? { err: b.err } : {}),
        p95: roundInt(percentile(b.samples, 0.95)),
        max: roundInt(b.maxMs),
        totalMs: roundInt(b.totalMs),
        ...(b.maxQueueMs > 0 ? { maxQ: roundInt(b.maxQueueMs) } : {}),
        ...(b.bytes > 0 ? { bytes: b.bytes } : {}),
      }))
    const payload: Record<string, unknown> = {
      winMs,
      total: this.total,
      ...(this.errs > 0 ? { errs: this.errs } : {}),
      ...(this.totalBytes > 0 ? { totalBytes: this.totalBytes } : {}),
      ...(this.maxConc > 0 ? { maxConc: this.maxConc } : {}),
      top: entries,
    }
    this.buckets.clear()
    this.total = 0
    this.errs = 0
    this.totalBytes = 0
    this.maxConc = 0
    writePerfRecord(this.options.target, this.options.cat, payload)
  }

  dispose(): void {
    if (this.disposed) return
    this.flush()
    this.disposed = true
    this.unsubscribe()
  }
}

export interface InFlightOp {
  method: string
  client: string
  op: string
  startedAt: number
}

export interface FinishedOp {
  method: string
  client: string
  op: string
  ms: number
  error?: string
}

/**
 * Fixed-size ring of recent and currently in-flight operations so hang/silent-host incidents can
 * record what the host was doing right before it stopped answering.
 */
export class PerfOpRing {
  private readonly active = new Map<number, InFlightOp>()
  private readonly recent: FinishedOp[] = []
  private nextToken = 1

  constructor(private readonly maxRecent = 20) {}

  get activeCount(): number {
    return this.active.size
  }

  start(method: string, client: string, op: string, now = performance.now()): number {
    const token = this.nextToken++
    this.active.set(token, { method, client, op, startedAt: now })
    return token
  }

  finish(token: number, now = performance.now(), error?: string): void {
    const entry = this.active.get(token)
    if (!entry) return
    this.active.delete(token)
    this.recent.push({
      method: entry.method,
      client: entry.client,
      op: entry.op,
      ms: roundInt(now - entry.startedAt),
      ...(error ? { error } : {}),
    })
    if (this.recent.length > this.maxRecent) {
      this.recent.splice(0, this.recent.length - this.maxRecent)
    }
  }

  oldestActiveMs(now = performance.now()): number {
    let oldest = 0
    for (const entry of this.active.values()) {
      const elapsed = now - entry.startedAt
      if (elapsed > oldest) oldest = elapsed
    }
    return roundInt(oldest)
  }

  snapshot(now = performance.now()): {
    inFlight: { method: string; client: string; op: string; elapsedMs: number }[]
    recent: FinishedOp[]
  } {
    const inFlight = [...this.active.values()]
      .map((entry) => ({
        method: entry.method,
        client: entry.client,
        op: entry.op,
        elapsedMs: roundInt(now - entry.startedAt),
      }))
      .sort((a, b) => b.elapsedMs - a.elapsedMs)
      .slice(0, this.maxRecent)
    return { inFlight, recent: this.recent.slice() }
  }
}
