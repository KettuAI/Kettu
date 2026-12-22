/**
 * Where a thread was read when it was left: the item at the top of its viewport, the entry that item
 * starts with, how far the item's top lay below the viewport's, the entry its rendered items started
 * at, and the cursor of the older pages then loaded, null when the whole thread was. A thread left
 * at its end keeps none.
 */
export interface ReadingPosition {
  item: string
  entry: string | null
  offset: number
  from: string | null
  older: number | null
}

/** How many sessions keep where they were read; the most recently used win. */
export const MAX_REMEMBERED_POSITIONS = 200

/** Distance from the bottom (px) within which the thread counts as sticking to the bottom. */
export const STICK_TO_BOTTOM_THRESHOLD = 40

/** Keys that express user scroll intent on the thread viewport. */
export const SCROLL_INTENT_KEYS = new Set([
  'ArrowDown',
  'ArrowUp',
  'End',
  'Home',
  'PageDown',
  'PageUp',
  ' ',
])

const DEFAULT_QUIET_MS = 400
const DEFAULT_MAX_SETTLE_MS = 1500
const ALIGN_EPSILON_PX = 0.5

const positions = new Map<string, ReadingPosition>()

export function readingPosition(sessionId: string): ReadingPosition | null {
  const saved = positions.get(sessionId)
  if (!saved) return null
  // Refresh LRU order when a session is revisited.
  positions.delete(sessionId)
  positions.set(sessionId, saved)
  return saved
}

export function leaveThread(sessionId: string, position: ReadingPosition | null): void {
  positions.delete(sessionId)
  if (!position) return
  positions.set(sessionId, position)
  if (positions.size > MAX_REMEMBERED_POSITIONS) {
    positions.delete(positions.keys().next().value!)
  }
}

/** The key a session's side chat keeps its place under, beside its thread's own. */
export function sideChatPlace(sessionId: string): string {
  return `side-chat:${sessionId}`
}

export function forgetReadingPosition(sessionId: string): void {
  positions.delete(sessionId)
  positions.delete(sideChatPlace(sessionId))
}

export function clearReadingPositions(): void {
  positions.clear()
}

/**
 * Distance in pixels from the viewport bottom to the end of real message content (excluding any
 * visible MessageScroller spacer). Returns null when viewport geometry is unavailable.
 */
export function distanceFromEnd(viewport: HTMLElement, content: HTMLElement): number | null {
  if (!(viewport.clientHeight > 0) || !(viewport.scrollHeight > 0)) return null
  const spacer = content.lastElementChild
  const spacerHeight =
    spacer instanceof HTMLElement &&
    spacer.hasAttribute('data-message-scroller-spacer') &&
    !spacer.hidden
      ? spacer.offsetHeight
      : 0
  const contentHeight = Math.max(0, viewport.scrollHeight - spacerHeight)
  return contentHeight - viewport.scrollTop - viewport.clientHeight
}

export interface ViewportScrollFollowState {
  followBottom: boolean
  detached: boolean
  userScrolled: boolean
  returnPending: boolean
  gapOpen: boolean
}

/**
 * Whether `onViewportScroll` needs to read viewport geometry via `distanceFromEnd`. While actively
 * following the bottom without user scroll input or detachment, every branch is a no-op, so
 * skipping the read prevents forced synchronous layout on every streamed frame.
 */
export function shouldMeasureScrollDistance(state: ViewportScrollFollowState): boolean {
  if (state.userScrolled) return true
  return state.followBottom && state.detached && !state.returnPending && !state.gapOpen
}

/**
 * Synchronizes bottom-follow scroll flags for a viewport scroll event, skipping synchronous layout
 * reads (`scrollTop` / `clientHeight` / `scrollHeight`) when they cannot change state. Returns true
 * when React `followBottom` state should flip back to true.
 */
export function syncViewportScrollFollow(
  viewport: HTMLElement | null,
  content: HTMLElement | null,
  state: ViewportScrollFollowState,
): boolean {
  if (!viewport || !content || !shouldMeasureScrollDistance(state)) return false
  const distance = distanceFromEnd(viewport, content)
  if (distance === null) return false
  if (distance <= STICK_TO_BOTTOM_THRESHOLD) {
    if (!state.returnPending && !state.gapOpen && (state.followBottom || state.userScrolled)) {
      state.detached = false
      state.userScrolled = false
      if (!state.followBottom) {
        state.followBottom = true
        return true
      }
    }
  } else if (state.userScrolled) {
    state.detached = true
  }
  return false
}

/**
 * Maximum automatic `load-older` page fetches while `restingAtBottom` (short/auto-folded thread
 * on session entry) before pausing and waiting for explicit user scroll or button interaction.
 */
export const MAX_RESTING_AUTO_LOAD_OLDER = 1

/**
 * Maximum already-loaded entries for which `restingAtBottom` will automatically fetch an extra
 * older page (matches a single `PAGE_LIMIT` page so giant folded turns never cascade).
 */
export const MAX_RESTING_AUTO_LOAD_ENTRIES = 500

export interface NearStartOptions {
  held: boolean
  returnPending: boolean
  shownFrom: number
  hasOlder: boolean
  restingAtBottom?: boolean
  /** Automatic `load-older` requests already fired while `restingAtBottom` since entry/interaction. */
  restingAutoLoads?: number
  /** Total entries currently loaded in the thread replica (caps autofill past a full page). */
  loadedEntries?: number
  /** True when the last non-resting `load-older` did not grow viewport height (e.g. collapsed giant turn). */
  stalledWithoutScroll?: boolean
}

/**
 * 判断视口是否接近顶部并需要渲染或拉取更早历史。
 * 无更多历史或加载被暂停时跳过布局读取；刚切入会话且停在底部时仅在内容不足一屏且未超出自动补屏
 * 预算时补齐，避免自动折叠巨型轮次瞬间级联触发数十次历史翻页。
 */
export function nearStartAction(
  viewport: (Pick<HTMLElement, 'scrollTop' | 'clientHeight'> & { scrollHeight?: number }) | null,
  options: NearStartOptions,
): 'none' | 'show-more' | 'load-older' {
  if (options.held || options.returnPending) return 'none'
  if (options.shownFrom <= 0 && !options.hasOlder) return 'none'
  if (!viewport) return 'none'
  if (options.restingAtBottom) {
    const scrollHeight = viewport.scrollHeight ?? 0
    if (scrollHeight > viewport.clientHeight + 80) return 'none'
  } else {
    const threshold = Math.min(viewport.clientHeight * 0.85, 720)
    if (viewport.scrollTop >= threshold) return 'none'
  }
  if (options.shownFrom > 0) return 'show-more'
  if (options.restingAtBottom) {
    if (
      (options.restingAutoLoads ?? 0) >= MAX_RESTING_AUTO_LOAD_OLDER ||
      (options.loadedEntries ?? 0) >= MAX_RESTING_AUTO_LOAD_ENTRIES
    ) {
      return 'none'
    }
  } else if (options.stalledWithoutScroll) {
    return 'none'
  }
  return 'load-older'
}

/**
 * Whether automatic older-page loading paused at the top of the viewport because the auto-fill
 * budget was reached (or a collapsed giant turn added no height), so a manual "Load earlier"
 * button should be surfaced.
 */
export function isLoadOlderAutoPaused(
  viewport: (Pick<HTMLElement, 'scrollTop' | 'clientHeight'> & { scrollHeight?: number }) | null,
  options: NearStartOptions,
): boolean {
  if (options.held || options.returnPending) return false
  if (options.shownFrom > 0 || !options.hasOlder) return false
  if (!viewport) return false
  if (options.restingAtBottom) {
    const scrollHeight = viewport.scrollHeight ?? 0
    if (scrollHeight > viewport.clientHeight + 80) return false
    return (
      (options.restingAutoLoads ?? 0) >= MAX_RESTING_AUTO_LOAD_OLDER ||
      (options.loadedEntries ?? 0) >= MAX_RESTING_AUTO_LOAD_ENTRIES
    )
  }
  const threshold = Math.min(viewport.clientHeight * 0.85, 720)
  return Boolean(options.stalledWithoutScroll && viewport.scrollTop < threshold)
}

/**
 * Finds the top-most message item crossing the viewport's top edge via hit testing so leaving a
 * long thread never walks off-screen `content-visibility: auto` items with getBoundingClientRect.
 */
function hitTopItem(content: HTMLElement, box: DOMRect): HTMLElement | null {
  if (typeof document === 'undefined' || typeof document.elementsFromPoint !== 'function') {
    return null
  }
  const x = box.left + box.width / 2
  const maxY = box.bottom - 1
  for (const dy of [8, 28, 64, 120]) {
    const y = box.top + dy
    if (y >= maxY) break
    for (const hit of document.elementsFromPoint(x, y)) {
      if (!(hit instanceof HTMLElement)) continue
      const item = hit.closest<HTMLElement>('[data-message-id]')
      if (item && item.parentElement === content) {
        // Walk up a couple siblings in case the sample landed past a small item at the very top edge.
        let current = item
        for (let step = 0; step < 4; step++) {
          const prev = current.previousElementSibling
          if (!(prev instanceof HTMLElement) || !prev.dataset.messageId) break
          if (prev.getBoundingClientRect().bottom <= box.top) break
          current = prev
        }
        return current
      }
    }
  }
  return null
}

export interface ItemAtTopOptions {
  /** Distance from the bottom (px) within which the viewport counts as sticking to the end. */
  edgeThreshold?: number
  /**
   * True when the thread is detached from bottom-following (either restored mid-thread or scrolled
   * away by the user), allowing synchronous capture even before MessageScroller flushes its next
   * animation frame to update `data-scrollable`.
   */
  detached?: boolean
}

/**
 * The item at the top of the viewport and its offset, or null when the thread shows its end or
 * follows it.
 */
export function itemAtTop(
  viewport: HTMLElement,
  content: HTMLElement,
  options: ItemAtTopOptions = {},
): { item: string; offset: number } | null {
  const edgeThreshold = options.edgeThreshold ?? STICK_TO_BOTTOM_THRESHOLD
  const distance = distanceFromEnd(viewport, content)
  if (distance !== null && distance <= edgeThreshold) return null
  const scrollableEnd =
    viewport.getAttribute('data-scrollable')?.split(' ').includes('end') ?? false
  if (!scrollableEnd && !(options.detached && distance !== null && distance > edgeThreshold)) {
    return null
  }
  const box = viewport.getBoundingClientRect()
  const hit = hitTopItem(content, box)
  if (hit && hit.dataset.messageId) {
    const itemBox = hit.getBoundingClientRect()
    if (itemBox.bottom > box.top) {
      return { item: hit.dataset.messageId, offset: itemBox.top - box.top }
    }
  }
  const top = box.top
  for (const child of content.children) {
    if (!(child instanceof HTMLElement) || !child.dataset.messageId) continue
    const itemBox = child.getBoundingClientRect()
    if (itemBox.bottom > top) return { item: child.dataset.messageId, offset: itemBox.top - top }
  }
  return null
}

function findMessageItem(content: HTMLElement, itemKey: string): HTMLElement | null {
  if (
    typeof content.querySelector === 'function' &&
    typeof CSS !== 'undefined' &&
    typeof CSS.escape === 'function'
  ) {
    return content.querySelector<HTMLElement>(`:scope > [data-message-id="${CSS.escape(itemKey)}"]`)
  }
  for (const child of content.children) {
    if (child instanceof HTMLElement && child.dataset.messageId === itemKey) return child
  }
  return null
}

function jumpViewportTop(viewport: HTMLElement, top: number): void {
  if (typeof viewport.scrollTo === 'function') {
    viewport.scrollTo({ top, behavior: 'instant' })
  } else {
    viewport.scrollTop = top
  }
}

export interface ReturnAnchorOptions {
  viewport: HTMLElement
  content: HTMLElement
  itemKey: string | null
  offset: number
  /** Returns true while below-viewport placeholder gaps are still expanding. */
  isSettling?: () => boolean
  /** Called immediately after the first synchronous placement so the viewport can paint. */
  onPositioned: () => void
  /** Called when the saved item no longer exists and the thread must fall back to its end. */
  onFallbackEnd: () => void
  /** Called once the anchor guard finishes settling or yields to user scroll input. */
  onDone: () => void
  /** Quiet period without layout drift before releasing the anchor guard. */
  quietMs?: number
  /** Upper bound on how long the anchor guard stays active. */
  maxSettleMs?: number
}

/**
 * Restores a thread's saved reading position synchronously before paint, then guards the anchored
 * item against asynchronous layout shifts (code highlighting, images, snapshot refreshes, gap
 * expansion) until layout quiets down or the user scrolls.
 */
export function attachReturnAnchor({
  viewport,
  content,
  itemKey,
  offset,
  isSettling,
  onPositioned,
  onFallbackEnd,
  onDone,
  quietMs = DEFAULT_QUIET_MS,
  maxSettleMs = DEFAULT_MAX_SETTLE_MS,
}: ReturnAnchorOptions): () => void {
  if (itemKey === null) {
    onFallbackEnd()
    onPositioned()
    onDone()
    return () => {}
  }

  let done = false
  let pinned: HTMLElement | null = null
  let frame = 0
  let quietTimer: ReturnType<typeof setTimeout> | null = null
  let maxTimer: ReturnType<typeof setTimeout> | null = null
  let resizeObserver: ResizeObserver | null = null
  let mutationObserver: MutationObserver | null = null

  const pin = (target: HTMLElement | null): void => {
    if (target === pinned) return
    pinned?.style.removeProperty('content-visibility')
    pinned = target
    // Skipped while off-screen, a tall item would keep its estimated height until laid out.
    pinned?.style.setProperty('content-visibility', 'visible')
  }

  const align = (): boolean => {
    const target = findMessageItem(content, itemKey)
    if (!target) return false
    pin(target)
    const off = target.getBoundingClientRect().top - viewport.getBoundingClientRect().top - offset
    if (Math.abs(off) <= ALIGN_EPSILON_PX) return false
    const nextTop = Math.max(0, viewport.scrollTop + off)
    if (Math.abs(nextTop - viewport.scrollTop) <= ALIGN_EPSILON_PX) return false
    jumpViewportTop(viewport, nextTop)
    return true
  }

  const teardown = (): void => {
    if (frame !== 0 && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(frame)
      frame = 0
    }
    if (quietTimer !== null) {
      clearTimeout(quietTimer)
      quietTimer = null
    }
    if (maxTimer !== null) {
      clearTimeout(maxTimer)
      maxTimer = null
    }
    resizeObserver?.disconnect()
    resizeObserver = null
    mutationObserver?.disconnect()
    mutationObserver = null
    viewport.removeEventListener('wheel', onUserIntent)
    viewport.removeEventListener('touchstart', onUserIntent)
    viewport.removeEventListener('touchmove', onUserIntent)
    viewport.removeEventListener('pointerdown', onPointerDown)
    viewport.removeEventListener('keydown', onKeyDown)
    pin(null)
  }

  const finish = (): void => {
    if (done) return
    done = true
    teardown()
    onDone()
  }

  const scheduleQuietCheck = (): void => {
    if (done) return
    if (quietTimer !== null) clearTimeout(quietTimer)
    quietTimer = setTimeout(() => {
      quietTimer = null
      if (done) return
      if (align() || isSettling?.()) {
        scheduleQuietCheck()
        return
      }
      finish()
    }, quietMs)
  }

  const scheduleAlign = (): void => {
    if (done || frame !== 0) return
    if (typeof requestAnimationFrame !== 'function') {
      if (align()) scheduleQuietCheck()
      return
    }
    frame = requestAnimationFrame(() => {
      frame = 0
      if (done) return
      align()
      scheduleQuietCheck()
    })
  }

  const onUserIntent = (): void => {
    finish()
  }

  const onPointerDown = (event: PointerEvent): void => {
    // Only dragging the scrollbar itself (pressed on the viewport) counts as scroll intent.
    if (event.target === viewport) finish()
  }

  const onKeyDown = (event: KeyboardEvent): void => {
    if (SCROLL_INTENT_KEYS.has(event.key)) finish()
  }

  // Place synchronously before the first paint so the viewport never flashes the start or end.
  align()
  onPositioned()

  viewport.addEventListener('wheel', onUserIntent, { passive: true })
  viewport.addEventListener('touchstart', onUserIntent, { passive: true })
  viewport.addEventListener('touchmove', onUserIntent, { passive: true })
  viewport.addEventListener('pointerdown', onPointerDown, { passive: true })
  viewport.addEventListener('keydown', onKeyDown, { passive: true })

  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => scheduleAlign())
    resizeObserver.observe(content)
    resizeObserver.observe(viewport)
  }

  if (typeof MutationObserver !== 'undefined') {
    mutationObserver = new MutationObserver(() => scheduleAlign())
    mutationObserver.observe(content, { childList: true })
  }

  scheduleAlign()
  scheduleQuietCheck()
  maxTimer = setTimeout(() => finish(), maxSettleMs)

  return () => {
    if (done) return
    done = true
    teardown()
  }
}
