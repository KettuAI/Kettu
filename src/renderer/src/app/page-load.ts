import type { PageLoad } from '@shared/crashes'
import type { WindowSideKind } from '@shared/window-content'
import { allPanes } from '@renderer/features/split/layout'
import { isPageHidden, subscribePageVisibility } from '@renderer/lib/page-visibility'
import { useTerminalsStore } from '@renderer/stores/terminals'
import { useThreadsStore } from '@renderer/stores/threads'
import { WINDOW_KINDS_WITH_SIDE } from './window-content'
import { placeOf, shownSidePane, useViewStore } from '@renderer/stores/view'

const EVERY_MS = 15_000

/** The counts the log needs to tell what filled the page's memory; no title, path, id or text. */
function currentLoad(): PageLoad {
  const view = useViewStore.getState()
  const main = placeOf(view).kind
  const side: WindowSideKind | null = WINDOW_KINDS_WITH_SIDE.has(main)
    ? (shownSidePane(view) ?? null)
    : null
  let sessions = 0
  let longestSession = 0
  let entries = 0
  for (const { state } of Object.values(useThreadsStore.getState().replicas)) {
    const count = state?.order.length ?? 0
    sessions++
    entries += count
    longestSession = Math.max(longestSession, count)
  }
  const images = document.querySelectorAll('img')
  let pixels = 0
  for (const image of images) pixels += image.naturalWidth * image.naturalHeight
  // Chromium's own, which the DOM types leave out.
  const { memory } = performance as Performance & { memory?: { usedJSHeapSize: number } }
  return {
    main,
    side,
    sessions,
    longestSession,
    entries,
    panes: allPanes(view.layout).length,
    openTerminals: Object.keys(useTerminalsStore.getState().byId).length,
    images: images.length,
    imageMegapixels: Math.round(pixels / 1e6),
    heapMb: Math.round((memory?.usedJSHeapSize ?? 0) / 1024 / 1024),
  }
}

/**
 * Keeps main told how much the page holds, since a page that ran out of memory can no longer say.
 * Pauses DOM scanning while the window is hidden and reports again once visible.
 */
export function reportPageLoad(): () => void {
  let last = ''
  let timer: ReturnType<typeof setInterval> | null = null
  const report = (): void => {
    const load = currentLoad()
    const key = JSON.stringify(load)
    if (key === last) return
    last = key
    window.kettu.graphics.reportLoad(load)
  }
  const stop = (): void => {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }
  const start = (): void => {
    if (timer !== null || isPageHidden()) return
    report()
    timer = setInterval(report, EVERY_MS)
  }
  const unsub = subscribePageVisibility((hidden) => {
    if (hidden) stop()
    else start()
  })
  start()
  return () => {
    unsub()
    stop()
  }
}
