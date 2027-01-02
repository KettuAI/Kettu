// What the page holds, once every half hour and when its window shows again after a while, so that
// a log tells how memory grew over a day. Numbers only, read without a layout.

import { PERF_THRESHOLDS, type RendererMemoryRecord } from '@shared/perf'
import { cacheSizes } from '@renderer/lib/cache-sizes'
import { isPageHidden, subscribePageVisibility } from '@renderer/lib/page-visibility'
import { useThreadsStore } from '@renderer/stores/threads'

const MINUTE_MS = 60_000

/** The page's JavaScript memory, when the browser tells; the DOM types leave it out. */
export function heapUsedMb(): number | undefined {
  const { memory } = performance as Performance & { memory?: { usedJSHeapSize: number } }
  return memory && Math.round(memory.usedJSHeapSize / (1024 * 1024))
}

/** The sessions whose entries are in memory. */
export function loadedThreads(): { sessions: number; entries: number; longestSession: number } {
  let sessions = 0
  let entries = 0
  let longestSession = 0
  for (const { state } of Object.values(useThreadsStore.getState().replicas)) {
    const count = state?.order.length ?? 0
    sessions++
    entries += count
    longestSession = Math.max(longestSession, count)
  }
  return { sessions, entries, longestSession }
}

export function startMemoryLog(
  emit: (record: RendererMemoryRecord) => void,
  currentView: () => string,
): () => void {
  let hiddenAt = isPageHidden() ? Date.now() : null
  const write = (reason: RendererMemoryRecord['reason']): void => {
    const heapMb = heapUsedMb()
    emit({
      cat: 'memory',
      at: Date.now(),
      reason,
      upMin: Math.round((Date.now() - performance.timeOrigin) / MINUTE_MS),
      ...(hiddenAt !== null && { hiddenMin: Math.round((Date.now() - hiddenAt) / MINUTE_MS) }),
      ...(heapMb !== undefined && { heapMb }),
      nodes: document.getElementsByTagName('*').length,
      ...loadedThreads(),
      keptSessions: document.querySelectorAll('[data-kept-slot="hidden"]').length,
      caches: cacheSizes(),
      view: currentView(),
    })
  }
  const timer = setInterval(() => write('timer'), PERF_THRESHOLDS.memoryMs)
  const unsubscribe = subscribePageVisibility((hidden) => {
    if (hidden) {
      hiddenAt = Date.now()
      return
    }
    if (hiddenAt !== null && Date.now() - hiddenAt >= PERF_THRESHOLDS.memoryAfterHiddenMs) {
      write('shown')
    }
    hiddenAt = null
  })
  return () => {
    clearInterval(timer)
    unsubscribe()
  }
}
