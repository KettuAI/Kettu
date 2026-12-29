// Local-only renderer performance monitor:
// - L0 (always on, zero timers): native PerformanceObserver for severe Long Animation Frames /
//   Long Tasks (>= 200 ms), tagged with current view, last action, and stripped script basename.
// - L1 (active only in debug mode, `--perf-log`, or while recording steps, AND only while the
//   window is visible): rAF frame jank summaries (5 s), slow event interactions, and DOM/JS heap
//   snapshots (15 s). Sent in batches to main's local log folder; never uploaded automatically.

import { PERF_THRESHOLDS, type RendererPerfRecord } from '@shared/perf'
import { isPageHidden, subscribePageVisibility } from '@renderer/lib/page-visibility'
import { lastRecordedAction } from '@renderer/lib/action-log'
import { startPerfSpans } from '@renderer/lib/perf-navigation'
import { useThreadsStore } from '@renderer/stores/threads'
import { placeOf, useViewStore } from '@renderer/stores/view'

const FLUSH_MS = 2_000
const FLUSH_COUNT = 32
const FRAME_TARGET_MS = 20
const MAX_FRAME_SAMPLES = 360

interface LoafScriptEntry {
  sourceURL?: string
  invoker?: string
  sourceFunctionName?: string
}

interface LoafEntry extends PerformanceEntry {
  blockingDuration?: number
  styleAndLayoutStart?: number
  scripts?: readonly LoafScriptEntry[]
}

interface EventTimingEntry extends PerformanceEntry {
  processingStart?: number
  processingEnd?: number
}

interface PerfWithMemory extends Performance {
  memory?: {
    usedJSHeapSize: number
    jsHeapSizeLimit: number
  }
}

function currentViewKind(): string {
  try {
    return placeOf(useViewStore.getState()).kind
  } catch {
    return 'unknown'
  }
}

/** Strips protocol, directories, query strings, and unsafe chars so paths never enter perf logs. */
function sanitizeScriptLabel(scripts: readonly LoafScriptEntry[] | undefined): string | undefined {
  if (!scripts || scripts.length === 0) return undefined
  const first = scripts[0]
  if (!first) return undefined
  let base = ''
  if (typeof first.sourceURL === 'string' && first.sourceURL.length > 0) {
    const cleanUrl = first.sourceURL.split(/[?#]/)[0] ?? ''
    const segment = cleanUrl.split('/').pop() ?? ''
    base = segment
  }
  const fn =
    typeof first.sourceFunctionName === 'string' && first.sourceFunctionName.length > 0
      ? first.sourceFunctionName
      : typeof first.invoker === 'string' && first.invoker.length > 0
        ? first.invoker
        : ''
  const combined = base && fn ? `${base}:${fn}` : base || fn
  if (!combined) return undefined
  const safe = combined.replace(/[^A-Za-z0-9._:@/-]+/g, '_').slice(0, 80)
  return safe.length > 0 ? safe : undefined
}

function percentile(values: readonly number[], ratio: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * ratio))
  return sorted[index]!
}

/** Starts local-only renderer performance observation and returns a cleanup handle. */
export function startRendererPerfMonitor(): () => void {
  if (typeof window === 'undefined' || typeof performance === 'undefined') {
    return () => undefined
  }

  let disposed = false
  let sampling = false
  let queue: RendererPerfRecord[] = []
  let flushTimer: ReturnType<typeof setTimeout> | null = null

  // L1-only handles
  let rafId: number | null = null
  let lastFrameAt = 0
  let frameWinStart = 0
  let frameDeltas: number[] = []
  let frames = 0
  let over20 = 0
  let over50 = 0
  let over100 = 0
  let maxFrame = 0
  let hitchMs = 0
  let domTimer: ReturnType<typeof setInterval> | null = null
  let eventObserver: PerformanceObserver | null = null
  let loafObserver: PerformanceObserver | null = null

  const flush = (): void => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    if (queue.length === 0) return
    const batch = queue
    queue = []
    try {
      window.kettu.diagnostics.recordPerf(batch)
    } catch {
      // Never disrupt rendering if the bridge is tearing down.
    }
  }

  const enqueue = (record: RendererPerfRecord): void => {
    if (disposed) return
    queue.push(record)
    if (queue.length >= FLUSH_COUNT) flush()
    else if (flushTimer === null) flushTimer = setTimeout(flush, FLUSH_MS)
  }

  const flushFrameWindow = (now: number): void => {
    if (frames === 0) return
    const winMs = Math.max(1, Math.round(now - frameWinStart))
    enqueue({
      cat: 'frame',
      at: Date.now(),
      winMs,
      frames,
      over20,
      over50,
      over100,
      p50: Math.round(percentile(frameDeltas, 0.5)),
      p95: Math.round(percentile(frameDeltas, 0.95)),
      max: Math.round(maxFrame),
      hitchMs: Math.round(hitchMs),
      view: currentViewKind(),
    })
    frames = 0
    over20 = 0
    over50 = 0
    over100 = 0
    maxFrame = 0
    hitchMs = 0
    frameDeltas = []
    frameWinStart = now
  }

  const onFrame = (now: number): void => {
    rafId = null
    if (disposed || !sampling || isPageHidden()) return
    if (lastFrameAt > 0) {
      const delta = Math.max(0, now - lastFrameAt)
      // Ignore jumps after tab resume or OS sleep (> 2 s gap is not a rendered frame).
      if (delta < 2_000) {
        frames++
        if (delta > 20) over20++
        if (delta > 50) over50++
        if (delta > 100) over100++
        if (delta > maxFrame) maxFrame = delta
        if (delta > FRAME_TARGET_MS) hitchMs += delta - FRAME_TARGET_MS
        if (frameDeltas.length < MAX_FRAME_SAMPLES) {
          frameDeltas.push(delta)
        } else {
          frameDeltas[frames % MAX_FRAME_SAMPLES] = delta
        }
      }
    } else {
      frameWinStart = now
    }
    lastFrameAt = now
    if (now - frameWinStart >= PERF_THRESHOLDS.windowMs) {
      flushFrameWindow(now)
    }
    rafId = requestAnimationFrame(onFrame)
  }

  const emitDomSnapshot = (): void => {
    if (disposed || !sampling || isPageHidden()) return
    let sessions = 0
    let entries = 0
    let longestSession = 0
    try {
      for (const { state } of Object.values(useThreadsStore.getState().replicas)) {
        const count = state?.order.length ?? 0
        sessions++
        entries += count
        if (count > longestSession) longestSession = count
      }
    } catch {
      // Ignore transient store state during shutdown.
    }
    const nodes = document.getElementsByTagName('*').length
    const images = document.getElementsByTagName('img').length
    const canvases = document.getElementsByTagName('canvas').length
    const mem = (performance as PerfWithMemory).memory
    enqueue({
      cat: 'dom',
      at: Date.now(),
      nodes,
      ...(mem
        ? {
            heapUsedMb: Math.round(mem.usedJSHeapSize / (1024 * 1024)),
            heapLimitMb: Math.round(mem.jsHeapSizeLimit / (1024 * 1024)),
          }
        : {}),
      sessions,
      entries,
      longestSession,
      images,
      canvases,
      view: currentViewKind(),
    })
  }

  const stopL1 = (): void => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId)
      rafId = null
    }
    if (frames > 0) flushFrameWindow(performance.now())
    lastFrameAt = 0
    if (domTimer !== null) {
      clearInterval(domTimer)
      domTimer = null
    }
    if (eventObserver) {
      try {
        eventObserver.disconnect()
      } catch {
        // Ignore disconnect errors.
      }
      eventObserver = null
    }
  }

  const startL1 = (): void => {
    if (disposed || !sampling || isPageHidden()) return
    if (rafId === null) {
      lastFrameAt = 0
      frameWinStart = performance.now()
      rafId = requestAnimationFrame(onFrame)
    }
    if (domTimer === null) {
      emitDomSnapshot()
      domTimer = setInterval(emitDomSnapshot, PERF_THRESHOLDS.domSampleMs)
    }
    if (!eventObserver && typeof PerformanceObserver !== 'undefined') {
      try {
        eventObserver = new PerformanceObserver((list) => {
          if (!sampling) return
          for (const raw of list.getEntries()) {
            const entry = raw as EventTimingEntry
            if (entry.duration < PERF_THRESHOLDS.slowInteractionMs) continue
            const procStart = entry.processingStart ?? entry.startTime
            const procEnd = entry.processingEnd ?? procStart
            const inputDelay = Math.max(0, procStart - entry.startTime)
            const processMs = Math.max(0, procEnd - procStart)
            const presentMs = Math.max(0, entry.startTime + entry.duration - procEnd)
            enqueue({
              cat: 'interaction',
              at: Date.now(),
              kind: entry.name || 'event',
              ms: Math.round(entry.duration),
              inputDelay: Math.round(inputDelay),
              processMs: Math.round(processMs),
              presentMs: Math.round(presentMs),
              view: currentViewKind(),
            })
          }
        })
        eventObserver.observe({
          type: 'event',
          buffered: false,
          durationThreshold: 40,
        } as PerformanceObserverInit)
      } catch {
        eventObserver = null
      }
    }
  }

  const syncL1 = (): void => {
    if (sampling && !isPageHidden()) startL1()
    else stopL1()
  }

  // L0 always-on (zero polling): native LoAF observer with LongTask fallback.
  if (typeof PerformanceObserver !== 'undefined') {
    const supported = PerformanceObserver.supportedEntryTypes ?? []
    const entryType = supported.includes('long-animation-frame')
      ? 'long-animation-frame'
      : supported.includes('longtask')
        ? 'longtask'
        : null
    if (entryType) {
      try {
        loafObserver = new PerformanceObserver((list) => {
          const threshold = sampling ? PERF_THRESHOLDS.longTaskL1Ms : PERF_THRESHOLDS.longTaskL0Ms
          for (const raw of list.getEntries()) {
            const entry = raw as LoafEntry
            if (entry.duration < threshold) continue
            const blockMs =
              typeof entry.blockingDuration === 'number'
                ? Math.max(0, entry.blockingDuration)
                : Math.max(0, entry.duration - 50)
            const layoutMs =
              typeof entry.styleAndLayoutStart === 'number' && entry.styleAndLayoutStart > 0
                ? Math.max(0, entry.startTime + entry.duration - entry.styleAndLayoutStart)
                : undefined
            const lastAction = lastRecordedAction()
            const script = sanitizeScriptLabel(entry.scripts)
            enqueue({
              cat: 'loaf',
              at: Date.now(),
              ms: Math.round(entry.duration),
              blockMs: Math.round(blockMs),
              ...(layoutMs !== undefined ? { layoutMs: Math.round(layoutMs) } : {}),
              view: currentViewKind(),
              ...(lastAction ? { lastAction } : {}),
              ...(script ? { script } : {}),
            })
          }
        })
        loafObserver.observe({ type: entryType, buffered: false })
      } catch {
        loafObserver = null
      }
    }
  }

  const unsubVisibility = subscribePageVisibility(() => syncL1())
  const spans = startPerfSpans({
    emit: enqueue,
    isSampling: () => sampling,
    currentView: currentViewKind,
  })
  const unsubSampling = window.kettu.diagnostics.onPerfSamplingChanged((next) => {
    sampling = next
    syncL1()
    if (!next) {
      spans.flush()
      flush()
    }
  })
  void window.kettu.diagnostics
    .isPerfSampling()
    .then((initial) => {
      if (disposed) return
      sampling = initial
      syncL1()
    })
    .catch(() => undefined)

  const onPageHide = (): void => {
    spans.flush()
    flush()
  }
  window.addEventListener('pagehide', onPageHide)

  return () => {
    disposed = true
    window.removeEventListener('pagehide', onPageHide)
    unsubVisibility()
    unsubSampling()
    spans.stop()
    stopL1()
    if (loafObserver) {
      try {
        loafObserver.disconnect()
      } catch {
        // Ignore disconnect errors.
      }
      loafObserver = null
    }
    flush()
  }
}
