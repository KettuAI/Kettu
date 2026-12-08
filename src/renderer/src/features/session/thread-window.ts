/**
 * Idle-settling virtualization policy for long session threads.
 *
 * Active wheel/trackpad scrolling never unmounts mounted items (preventing mid-scroll React +
 * Markdown/Shiki unmount/remount storms). Instead:
 * - While scrolling, if the viewport approaches previously virtualized placeholders, the mounted
 *   range only expands (with a generous lookahead buffer) unless total mounted items exceed a high
 *   safety cap.
 * - After scrolling settles (idle debounce), items far outside the viewport are measured once and
 *   evicted to exact-height placeholders to keep DOM and heap bounded.
 */

export interface ThreadWindowConfig {
  /** Minimum rendered item count before virtualization activates. */
  windowThreshold: number
  /** Mounted items kept on each side of the visible range when evicting while idle. */
  overscanItems: number
  /** Lookahead items mounted ahead of the visible range during active scrolling. */
  expandBufferItems: number
  /** Hard ceiling on simultaneously mounted items during fast full-thread scrubs. */
  hardCapMounted: number
  /** Tail items pinned permanently mounted for smooth live streaming and bottom anchoring. */
  pinTail: number
  /** Minimum boundary delta before replacing an existing window during idle eviction. */
  hysteresis: number
  /** Quiet period after the last scroll event before evicting off-screen items. */
  idleEvictMs: number
}

export const DESKTOP_WINDOW_CONFIG: ThreadWindowConfig = {
  windowThreshold: 120,
  overscanItems: 40,
  expandBufferItems: 20,
  hardCapMounted: 180,
  pinTail: 10,
  hysteresis: 8,
  idleEvictMs: 350,
}

/** 桌面 2~3 分屏时的紧凑虚拟化档位：单屏体验不变，多屏同时存在时提前回收屏幕外离屏项。 */
export const DESKTOP_SPLIT_WINDOW_CONFIG: ThreadWindowConfig = {
  windowThreshold: 64,
  overscanItems: 24,
  expandBufferItems: 14,
  hardCapMounted: 110,
  pinTail: 10,
  hysteresis: 6,
  idleEvictMs: 320,
}

/** 桌面 4 分屏及以上（如四/六/九宫格）的紧凑虚拟化档位，避免多屏长会话叠加挂载上千条消息。 */
export const DESKTOP_GRID_WINDOW_CONFIG: ThreadWindowConfig = {
  windowThreshold: 44,
  overscanItems: 16,
  expandBufferItems: 10,
  hardCapMounted: 76,
  pinTail: 8,
  hysteresis: 4,
  idleEvictMs: 280,
}

export const WEB_WINDOW_CONFIG: ThreadWindowConfig = {
  windowThreshold: 64,
  overscanItems: 28,
  expandBufferItems: 14,
  hardCapMounted: 140,
  pinTail: 10,
  hysteresis: 4,
  idleEvictMs: 300,
}

/** 按运行端与当前分屏数选择虚拟化窗口配置；桌面单屏保持原始宽松阈值。 */
export function windowConfigForPanes(paneCount: number, web: boolean): ThreadWindowConfig {
  if (web) return WEB_WINDOW_CONFIG
  if (paneCount >= 4) return DESKTOP_GRID_WINDOW_CONFIG
  if (paneCount >= 2) return DESKTOP_SPLIT_WINDOW_CONFIG
  return DESKTOP_WINDOW_CONFIG
}

export interface IndexRange {
  start: number
  end: number
}

/**
 * 计算从底部打开会话时的初始渲染起点：按预估高度一次覆盖约 1.4 屏，
 * 避免首屏过矮时在切换瞬间连续触发多轮渐进 showFrom 与提前拉取历史页。
 */
export function computeInitialShownFrom<T>(
  items: readonly T[],
  estimate: (item: T) => number,
  viewportHeight: number,
  minItems: number,
  maxItems: number,
): number {
  const total = items.length
  if (total <= minItems) return 0
  const targetHeight = Math.max(viewportHeight * 1.4, 1200)
  const floor = Math.max(0, total - Math.max(minItems, maxItems))
  let height = 0
  let start = total
  while (start > floor) {
    start--
    height += Math.max(20, estimate(items[start]!))
    const count = total - start
    if (count >= minItems && height >= targetHeight) break
  }
  return start
}

export type GapViewportDecision =
  | { kind: 'keep' }
  | { kind: 'advance'; nextStart: number }
  | { kind: 'clear' }
  | { kind: 'window'; start: number; end: number }

/**
 * 按当前视口位置决定是否需要展开返回/跳转留下的离屏占位区间（gap）：
 * - 视口远离 gapStart 时完全不展开，避免后台持续挂载数百个不可见项拉爆 CPU；
 * - 视口向下接近 gapStart 时仅展开即将进入视口的一小段；
 * - 用户直接大幅拖进 gap 深处时交由双向虚拟化窗口接管，跳过沿途所有离屏项。
 */
export function advanceGapForViewport(
  gapStart: number,
  gapEnd: number,
  visible: IndexRange,
  shownFrom: number,
  totalItems: number,
  config: ThreadWindowConfig,
  nextWindowEnd: number,
): GapViewportDecision {
  if (gapStart < 0 || gapStart >= gapEnd) return { kind: 'clear' }
  if (visible.end + config.expandBufferItems < gapStart) return { kind: 'keep' }

  // 用户快速滚动直接跨入 gap 深处，改用双向虚拟化窗口仅挂载目标视口附近。
  if (visible.start > gapStart + config.overscanItems) {
    const lastIndex = totalItems - 1
    const start = Math.max(shownFrom, visible.start - config.overscanItems)
    const end = Math.min(lastIndex, visible.end + config.overscanItems)
    return { kind: 'window', start, end }
  }

  const nextStart = Math.min(
    gapEnd,
    Math.max(visible.end + config.expandBufferItems + 1, nextWindowEnd),
  )
  return nextStart >= gapEnd ? { kind: 'clear' } : { kind: 'advance', nextStart }
}

/**
 * Computes the next mounted window during active scrolling. Returns `null` when no state change is
 * needed (either below threshold, not yet virtualized, or the visible band plus lookahead already
 * lies inside the current mounted window).
 */
export function expandWindowForScroll(
  current: IndexRange | null,
  visible: IndexRange,
  shownFrom: number,
  totalItems: number,
  config: ThreadWindowConfig,
): IndexRange | null {
  const renderedCount = totalItems - shownFrom
  if (renderedCount <= config.windowThreshold) return null
  // Never start evicting while the user is actively scrolling; wait for idle eviction.
  if (current === null) return null

  const lastIndex = totalItems - 1
  const needStart = Math.max(shownFrom, visible.start - config.expandBufferItems)
  const needEnd = Math.min(lastIndex, visible.end + config.expandBufferItems)

  if (needStart >= current.start && needEnd <= current.end) return null

  let nextStart = Math.min(current.start, needStart)
  let nextEnd = Math.max(current.end, needEnd)

  // Safety valve for scrubbing across thousands of entries in a single continuous gesture: trim
  // only the far side opposite the visible band so heap stays bounded without touching near items.
  if (nextEnd - nextStart + 1 > config.hardCapMounted) {
    const center = Math.floor((visible.start + visible.end) / 2)
    const half = Math.floor(config.hardCapMounted / 2)
    nextStart = Math.max(shownFrom, Math.min(needStart, center - half))
    nextEnd = Math.min(lastIndex, Math.max(needEnd, nextStart + config.hardCapMounted - 1))
    if (nextEnd - nextStart + 1 > config.hardCapMounted) {
      nextStart = Math.max(shownFrom, nextEnd - config.hardCapMounted + 1)
    }
  }

  if (nextStart === current.start && nextEnd === current.end) return null
  return { start: nextStart, end: nextEnd }
}

/**
 * Computes the target mounted window once scrolling has settled. Returns `null` when the current
 * window is already close enough (within `hysteresis`) or virtualization is not needed.
 */
export function computeIdleWindow(
  current: IndexRange | null,
  visible: IndexRange,
  shownFrom: number,
  totalItems: number,
  config: ThreadWindowConfig,
): IndexRange | null {
  const renderedCount = totalItems - shownFrom
  if (renderedCount <= config.windowThreshold) return null

  const lastIndex = totalItems - 1
  const start = Math.max(shownFrom, visible.start - config.overscanItems)
  const end = Math.min(lastIndex, visible.end + config.overscanItems)

  // If the retained overscan covers everything rendered, no eviction is necessary.
  if (start <= shownFrom && end >= lastIndex - config.pinTail) {
    return current === null ? null : { start: shownFrom, end: lastIndex }
  }

  if (
    current !== null &&
    Math.abs(current.start - start) < config.hysteresis &&
    Math.abs(current.end - end) < config.hysteresis
  ) {
    return null
  }

  return { start, end }
}

/**
 * Finds the visible item index range inside `viewport` without walking off-screen
 * `content-visibility: auto` children. During active scrolling (`allowHitTest: false`), uses pure
 * scroll-ratio estimation with zero HitTest or layout reads; during idle eviction
 * (`allowHitTest: true`), uses O(1) hit-testing at three points in the viewport and falls back to
 * proportional estimation when hit-testing is unavailable (e.g. jsdom).
 */
export function findVisibleIndexRange(
  viewport: HTMLElement,
  content: HTMLElement,
  keyToIndex: ReadonlyMap<string, number>,
  shownFrom: number,
  totalItems: number,
  { allowHitTest = false }: { allowHitTest?: boolean } = {},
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
      const x = box.left + box.width / 2
      const samples = [
        box.top + Math.min(24, box.height * 0.15),
        box.top + box.height * 0.5,
        box.bottom - Math.min(24, box.height * 0.15),
      ]
      let minIdx = Infinity
      let maxIdx = -1
      for (const y of samples) {
        for (const hit of document.elementsFromPoint(x, y)) {
          if (!(hit instanceof HTMLElement)) continue
          const item = hit.closest<HTMLElement>('[data-message-id]')
          if (!item || item.parentElement !== content) continue
          const key = item.dataset.messageId
          const idx = key ? keyToIndex.get(key) : undefined
          if (idx !== undefined) {
            if (idx < minIdx) minIdx = idx
            if (idx > maxIdx) maxIdx = idx
            break
          }
        }
      }
      if (maxIdx >= 0 && minIdx <= maxIdx) {
        return { start: minIdx, end: maxIdx }
      }
    }
  }

  // Zero-HitTest proportional scroll estimation (safe during active scrolling and in jsdom).
  const maxScroll = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
  const ratio = maxScroll > 0 ? Math.min(1, Math.max(0, viewport.scrollTop / maxScroll)) : 1
  const center = shownFrom + Math.round(ratio * (renderedCount - 1))
  return {
    start: Math.max(shownFrom, center - 4),
    end: Math.min(totalItems - 1, center + 4),
  }
}
