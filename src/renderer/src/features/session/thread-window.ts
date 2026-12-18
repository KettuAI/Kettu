import {
  estimateVisibleIndexRange,
  type IndexRange,
  type VisibleEstimateInput,
} from '@shared/thread-window'

export {
  advanceGapForViewport,
  computeIdleWindow,
  computeInitialShownFrom,
  DESKTOP_GRID_WINDOW_CONFIG,
  DESKTOP_SPLIT_WINDOW_CONFIG,
  DESKTOP_WINDOW_CONFIG,
  estimateVisibleIndexRange,
  expandWindowForScroll,
  WEB_WINDOW_CONFIG,
  windowConfigForPanes,
  type GapViewportDecision,
  type IndexRange,
  type ThreadWindowConfig,
  type VisibleEstimateInput,
} from '@shared/thread-window'

export interface FindVisibleOptions {
  allowHitTest?: boolean
  heightAt?: VisibleEstimateInput['heightAt']
}

/**
 * Finds the visible item index range inside `viewport` without walking off-screen
 * `content-visibility: auto` children. When `allowHitTest` is enabled, probes the viewport's top
 * and bottom edges via `document.elementsFromPoint` (stopping on the first hit at each edge, so
 * the common case takes two O(1) point checks); falls back to height-anchored estimation when
 * hit-testing is disabled, unavailable (e.g. jsdom), or misses all probes.
 */
export function findVisibleIndexRange(
  viewport: HTMLElement,
  content: HTMLElement,
  keyToIndex: ReadonlyMap<string, number>,
  shownFrom: number,
  totalItems: number,
  { allowHitTest = false, heightAt }: FindVisibleOptions = {},
): IndexRange | null {
  const renderedCount = totalItems - shownFrom
  if (renderedCount <= 0) return null

  if (
    allowHitTest &&
    typeof document !== 'undefined' &&
    typeof document.elementsFromPoint === 'function'
  ) {
    const box = viewport.getBoundingClientRect()
    if (box.width > 0 && box.height > 0) {
      const contentBox = content.getBoundingClientRect()
      const x =
        contentBox.width > 0
          ? Math.min(box.right - 1, Math.max(box.left + 1, contentBox.left + contentBox.width / 2))
          : box.left + box.width / 2

      const hitIndexAt = (y: number): number | undefined => {
        const clampedY = Math.min(box.bottom - 1, Math.max(box.top + 1, y))
        for (const hit of document.elementsFromPoint(x, clampedY)) {
          if (!(hit instanceof HTMLElement)) continue
          const item = hit.closest<HTMLElement>('[data-message-id]')
          if (!item || item.parentElement !== content) continue
          const key = item.dataset.messageId
          const idx = key ? keyToIndex.get(key) : undefined
          if (idx !== undefined) return idx
        }
        return undefined
      }

      // Probe from the top edge inward, stepping past top column padding (`pt-8`) or header rows
      // only when the close-to-edge probe misses.
      const topOffsets = [8, 40, box.height * 0.2, box.height * 0.5]
      let minIdx: number | undefined
      for (const dy of topOffsets) {
        if (dy >= box.height) continue
        minIdx = hitIndexAt(box.top + dy)
        if (minIdx !== undefined) break
      }

      // Probe from the bottom edge inward, stepping past bottom column padding (`pb-14`) or tail
      // banners only when the close-to-edge probe misses.
      const bottomOffsets = [8, 64, box.height * 0.2, box.height * 0.5]
      let maxIdx: number | undefined
      for (const dy of bottomOffsets) {
        if (dy >= box.height) continue
        maxIdx = hitIndexAt(box.bottom - dy)
        if (maxIdx !== undefined) break
      }

      if (minIdx !== undefined && maxIdx !== undefined) {
        return minIdx <= maxIdx ? { start: minIdx, end: maxIdx } : { start: maxIdx, end: minIdx }
      }
      if (minIdx !== undefined) return { start: minIdx, end: minIdx }
      if (maxIdx !== undefined) return { start: maxIdx, end: maxIdx }
    }
  }

  return estimateVisibleIndexRange({
    scrollTop: viewport.scrollTop,
    clientHeight: viewport.clientHeight,
    scrollHeight: viewport.scrollHeight,
    shownFrom,
    totalItems,
    heightAt,
  })
}
