import {
  blockAround,
  blockAtTop,
  characterAt,
  charactersBefore,
  findBlock,
  layoutOf,
  placeOf,
  type BlockPlace,
} from './reading-block'

/**
 * Where a thread was read when it was left: the item at the top of its viewport, the entry that item
 * starts with, how far the item's top lay below the viewport's, the block of a long reply there, the
 * entry its rendered items started at, and the cursor of the older pages then loaded, null when the
 * whole thread was. A thread left at its end keeps none.
 */
export interface ReadingPosition {
  item: string
  entry: string | null
  offset: number
  block?: BlockPlace | null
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

// How each thread in view reads its own place, for what cannot wait until the thread is left.
const readers = new Map<string, () => ReadingPosition | null | undefined>()

/**
 * Follows where the thread in view is read: `read` gives its place, null at its end and undefined
 * before it has one. The place is kept once the returned function ends it.
 */
export function followReading(
  sessionId: string,
  read: () => ReadingPosition | null | undefined,
): () => void {
  readers.set(sessionId, read)
  return () => {
    if (readers.get(sessionId) === read) readers.delete(sessionId)
    const left = read()
    if (left !== undefined) leaveThread(sessionId, left)
  }
}

/** Where the session is read now, or was when it was left; null at its end. */
export function currentReading(sessionId: string): ReadingPosition | null {
  const now = readers.get(sessionId)?.()
  return now === undefined ? (positions.get(sessionId) ?? null) : now
}

export function forgetReadingPosition(sessionId: string): void {
  positions.delete(sessionId)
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

/** How long after the reader's input a scroll down still counts as theirs, such as a glide. */
export const READER_SCROLL_MS = 500

/** How long the end the reader scrolls towards counts as the end after a fast reply outgrew it. */
export const END_SEEN_MS = 100
/** The same for the End key, whose scroll there may take this long. */
export const END_KEY_MS = 1500

export interface ScrollbarHold {
  /** The `scrollTop` the scrollbar was pressed at. */
  from: number
  atEnd: boolean
}

export interface ViewportScrollFollowState {
  followBottom: boolean
  detached: boolean
  userScrolled: boolean
  returnPending: boolean
  gapOpen: boolean
  /** Until when a scroll down is the reader's own. */
  readerDownUntil: number
  /** The `scrollTop` last seen while the thread did not follow its end. */
  lastTop: number
  /** The `scrollTop` the end was last seen at, and until when reaching it is reaching the end. */
  endTop: number
  endUntil: number
  /**
   * Set while the reader holds the scrollbar: whether its last scroll reached the end. A thread
   * returns to its end only once they let go, since Chromium scrolls a held thumb again as the
   * content grows, down as well as up.
   */
  held: ScrollbarHold | null
  /** Set with a return to following: the reply outgrew the end the reader reached. */
  behind: boolean
}

/**
 * Whether an upward turn on `target` scrolls the thread itself: not when a scroller inside it, such
 * as a long code block, takes the turn, nor when the thread is at its top already.
 */
export function turnsThreadUp(target: EventTarget | null, viewport: HTMLElement): boolean {
  if (viewport.scrollTop <= 0) return false
  let at = target instanceof Element ? target : null
  for (; at && at !== viewport; at = at.parentElement) {
    if (at.scrollTop > 0) return false
  }
  return true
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
 * when React `followBottom` state should flip back to true: only the reader's own scroll down to
 * the end does that, since content that shrinks or scroll anchoring can bring the end near too. A
 * fast reply outgrows the end within a frame, so the end as last seen counts for a moment.
 */
export function syncViewportScrollFollow(
  viewport: HTMLElement | null,
  content: HTMLElement | null,
  state: ViewportScrollFollowState,
  now: number,
): boolean {
  if (!viewport || !content || !shouldMeasureScrollDistance(state)) return false
  const distance = distanceFromEnd(viewport, content)
  if (distance === null) return false
  const top = viewport.scrollTop
  const near = distance <= STICK_TO_BOTTOM_THRESHOLD
  const atSeenEnd = now < state.endUntil && top >= state.endTop - STICK_TO_BOTTOM_THRESHOLD
  const byReader = top > state.lastTop && now < state.readerDownUntil
  state.lastTop = top
  if (now >= state.endUntil) {
    state.endTop = top + distance
    state.endUntil = now + END_SEEN_MS
  }
  if (state.held) {
    state.held.atEnd = (near || atSeenEnd) && top >= state.held.from
    state.detached = true
    return false
  }
  if (byReader) state.readerDownUntil = Math.max(state.readerDownUntil, now + READER_SCROLL_MS)
  if (near || (byReader && atSeenEnd)) {
    if (!state.returnPending && !state.gapOpen && (state.followBottom || byReader)) {
      state.detached = false
      state.userScrolled = false
      if (!state.followBottom) {
        state.followBottom = true
        state.behind = !near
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
  const scrollableEnd =
    viewport.getAttribute('data-scrollable')?.split(' ').includes('end') ?? false
  if (!scrollableEnd && !options.detached) return null
  const edgeThreshold = options.edgeThreshold ?? STICK_TO_BOTTOM_THRESHOLD
  const distance = distanceFromEnd(viewport, content)
  if (distance !== null && distance <= edgeThreshold) return null
  if (!scrollableEnd && distance === null) return null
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

/** `itemAtTop` with the block of the item there, to come back to after the thread is rendered anew. */
export function placeAtTop(
  viewport: HTMLElement,
  content: HTMLElement,
  options: ItemAtTopOptions = {},
): { item: string; offset: number; block: BlockPlace | null } | null {
  const top = itemAtTop(viewport, content, options)
  const item = top && findMessageItem(content, top.item)
  return top && { ...top, block: item && blockAtTop(viewport, item, scaleNow()) }
}

function jumpViewportTop(viewport: HTMLElement, top: number): void {
  if (typeof viewport.scrollTo === 'function') {
    viewport.scrollTo({ top, behavior: 'instant' })
  } else {
    viewport.scrollTop = top
  }
}

/** What the reader sees at the top of a viewport: a line of text, or the block or item there. */
interface TopSpot {
  /** A character of the line; null where there is no text, such as on a picture. */
  line: Range | null
  item: string
  /** The block of the reply it is in, or that is there; null outside a reply's markdown. */
  block: BlockPlace | null
  /** That block as last found, and how much of its text comes before the line. */
  element: HTMLElement | null
  before: number
  /** The box's top below the viewport's, and its height. */
  offset: number
  height: number
}

/**
 * How far to scroll so a box that was `offset` below the viewport's top and `height` tall, now
 * `top` below it and `newHeight` tall, shows at the same place: its top edge when that was in
 * view, else the same part of it cut off.
 */
export function shiftToSpot(
  was: { offset: number; height: number },
  now: { top: number; height: number },
): number {
  const grown = was.offset < 0 && was.height > 0 ? now.height / was.height : 1
  return now.top - was.offset * grown
}

/** How far below the top to look for a line, and where across the column. */
const LINE_PROBES_Y = [1, 8, 16, 24, 36, 48, 64]
const LINE_PROBES_X = [0.06, 0.3, 0.6, 0.92]

function boxOf(range: Range): DOMRect | null {
  const box = range.getClientRects()[0]
  return box && box.height > 0 ? box : null
}

/** Whether `node` keeps its place on the screen while the thread scrolls, as a sticky header does. */
function sticks(node: Element | null, content: HTMLElement): boolean {
  for (let at = node; at && at !== content; at = at.parentElement) {
    const { position } = getComputedStyle(at)
    if (position === 'sticky' || position === 'fixed') return true
  }
  return false
}

function lineAt(content: HTMLElement, x: number, y: number, top: number): Range | null {
  const caret = document.caretRangeFromPoint(x, y)
  const node = caret?.startContainer
  if (!caret || !(node instanceof Text) || node.length === 0 || !content.contains(node)) return null
  const at = Math.min(caret.startOffset, node.length - 1)
  const range = document.createRange()
  range.setStart(node, at)
  range.setEnd(node, at + 1)
  // The nearest text answers for a point with none, however far away it is.
  const box = boxOf(range)
  if (!box || box.bottom <= top || box.top > y || box.bottom < y) return null
  return sticks(node.parentElement, content) ? null : range
}

function topSpot(viewport: HTMLElement, content: HTMLElement): TopSpot | null {
  const view = viewport.getBoundingClientRect()
  const column = content.getBoundingClientRect()
  for (const dy of LINE_PROBES_Y) {
    for (const across of LINE_PROBES_X) {
      const line = lineAt(content, column.left + column.width * across, view.top + dy, view.top)
      const shown =
        line?.startContainer.parentElement?.closest<HTMLElement>('[data-message-id]') ?? null
      const item = shown?.dataset.messageId
      const box = line && boxOf(line)
      if (!line || !shown || !item || !box) continue
      const element = blockAround(shown, line.startContainer)
      return {
        line,
        item,
        block: element && placeOf(viewport, shown, element, scaleNow()),
        element,
        before: element ? charactersBefore(element, line) : 0,
        offset: box.top - view.top,
        height: box.height,
      }
    }
  }
  const top = itemAtTop(viewport, content, { edgeThreshold: -1, detached: true })
  const element = top && findMessageItem(content, top.item)
  if (!top || !element) return null
  // The item itself grows while its reply streams, so a part of its height is no place in it.
  const block = blockAtTop(viewport, element, scaleNow())
  const { offset, height } = block ?? {
    offset: top.offset,
    height: element.getBoundingClientRect().height,
  }
  return { line: null, item: top.item, block, element: null, before: 0, offset, height }
}

/** Where the spot is now, or null when it is gone, which leaves the thread where it is. */
function spotBox(content: HTMLElement, spot: TopSpot): DOMRect | null {
  if (spot.line && !spot.line.collapsed) return boxOf(spot.line)
  const item = findMessageItem(content, spot.item)
  if (!item) return null
  if (!spot.block) return spot.line ? null : item.getBoundingClientRect()
  if (!spot.element || !item.contains(spot.element)) spot.element = findBlock(item, spot.block)
  if (!spot.element) return null
  if (!spot.line) {
    const box = spot.element.getBoundingClientRect()
    return box.height > 0 ? box : null
  }
  // Text that streams in after the line writes its text node anew, which empties the range.
  const line = characterAt(spot.element, spot.before)
  if (!line) return null
  spot.line = line
  return boxOf(line)
}

/**
 * Before an element cut off by the thread's top is rendered anew at another height: what puts the
 * same part of it back at the top afterwards. Null when nothing the reader sees would move, with
 * the element's top in view or past the top altogether, and for a thread at its end, which stays
 * there.
 */
export function holdCutOffElement(element: HTMLElement): (() => void) | null {
  const viewport = element.closest<HTMLElement>('[data-slot="message-scroller-viewport"]')
  const content = element.closest<HTMLElement>('[data-slot="message-scroller-content"]')
  if (!viewport || !content) return null
  const distance = distanceFromEnd(viewport, content)
  if (distance === null || distance <= STICK_TO_BOTTOM_THRESHOLD) return null
  const place = () => {
    const box = element.getBoundingClientRect()
    return { top: box.top - viewport.getBoundingClientRect().top, height: box.height }
  }
  const was = place()
  if (was.top >= 0 || was.top + was.height <= 0) return null
  return () => {
    const shift = shiftToSpot({ offset: was.top, height: was.height }, place())
    if (Math.abs(shift) > ALIGN_EPSILON_PX) jumpViewportTop(viewport, viewport.scrollTop + shift)
  }
}

export interface ScaleHoldOptions {
  viewport: HTMLElement
  content: HTMLElement
  /** Whether the thread follows its end, which then needs no measuring. */
  following?: () => boolean
  /** Whether something else places the thread for now, such as its return to where it was read. */
  paused?: () => boolean
  toEnd: () => void
}

export interface ScaleHold {
  /** Tells of a scroll; true when it comes from a change of scale rather than from the reader. */
  scrolled(): boolean
  dispose(): void
}

const SPOT_READ_MS = 100

/** What scales a thread: the page's zoom, by whichever way it is set, and the sizes of its text. */
function scaleNow(): string {
  const { uiSize, textSize, codeSize } = document.documentElement.dataset
  return `${window.devicePixelRatio}|${uiSize ?? ''}|${textSize ?? ''}|${codeSize ?? ''}`
}

/**
 * Keeps what the reader sees when the scale changes: the end of a thread at its end, else the line
 * at the top. The zoom can change without the page being told first, so the line is read after
 * each scroll, and put back in the frame the new scale is laid out in, before it paints.
 */
export function attachScaleHold({
  viewport,
  content,
  following,
  paused,
  toEnd,
}: ScaleHoldOptions): ScaleHold {
  let scale = scaleNow()
  let spot: TopSpot | 'end' | null = null
  let readTimer: ReturnType<typeof setTimeout> | null = null
  /** Set while the place is held against what the new scale still moves, and until when. */
  let holdUntil = 0
  let quietAt = 0
  /** Where the last placement left the thread, whose scroll event is not the reader's. */
  let placedTop: number | null = null

  const read = (): void => {
    readTimer = null
    if (paused?.() || scaleNow() !== scale) return
    if (following?.()) {
      spot = 'end'
      return
    }
    if (viewport.clientHeight <= 0) return
    const distance = distanceFromEnd(viewport, content)
    const atEnd = distance !== null && distance <= STICK_TO_BOTTOM_THRESHOLD
    spot = atEnd ? 'end' : topSpot(viewport, content)
  }
  const readSoon = (): void => {
    readTimer ??= setTimeout(read, SPOT_READ_MS)
  }
  const release = (): void => {
    holdUntil = 0
  }

  const align = (at: TopSpot): void => {
    const box = spotBox(content, at)
    if (!box) return
    const top = box.top - viewport.getBoundingClientRect().top
    const shift = shiftToSpot(at, { top, height: box.height })
    if (Math.abs(shift) > ALIGN_EPSILON_PX) jumpViewportTop(viewport, viewport.scrollTop + shift)
    placedTop = viewport.scrollTop
  }

  const resized = (): void => {
    if (viewport.clientHeight <= 0) return
    const now = performance.now()
    const next = scaleNow()
    if (next !== scale) {
      scale = next
      if (readTimer !== null) clearTimeout(readTimer)
      readTimer = null
      if (paused?.()) return
      if (following?.()) spot = 'end'
      holdUntil = now + DEFAULT_MAX_SETTLE_MS
    } else if (now >= holdUntil || now >= quietAt) {
      release()
      // What grows below the end leaves it.
      if (spot === 'end' && !following?.()) readSoon()
      return
    }
    quietAt = now + DEFAULT_QUIET_MS
    if (spot === 'end') {
      // Items above it lay out after a frame, and scroll anchoring then moves the end.
      const distance = distanceFromEnd(viewport, content)
      if (distance !== null && Math.abs(distance) > 1) toEnd()
      placedTop = viewport.scrollTop
    } else if (spot) {
      align(spot)
    }
  }

  const scrolled = (): boolean => {
    if (scaleNow() !== scale) return true
    if (following?.()) {
      spot = 'end'
      return false
    }
    const top = viewport.scrollTop
    if (placedTop !== null && Math.abs(top - placedTop) < 1) return false
    if (spot && spot !== 'end') {
      const box = spotBox(content, spot)
      const now = box && {
        top: box.top - viewport.getBoundingClientRect().top,
        height: box.height,
      }
      // Scroll anchoring makes up for text that changed above, which the reader does not see.
      if (now && placedTop !== null && Math.abs(shiftToSpot(spot, now)) <= 1) {
        placedTop = top
        return false
      }
      spot = now && { ...spot, offset: now.top, height: now.height }
    }
    placedTop = null
    release()
    readSoon()
    return false
  }

  const onIntent = (): void => {
    release()
    placedTop = null
  }
  const onPointerDown = (event: PointerEvent): void => {
    if (event.target === viewport) onIntent()
  }
  const onKeyDown = (event: KeyboardEvent): void => {
    if (SCROLL_INTENT_KEYS.has(event.key)) onIntent()
  }
  viewport.addEventListener('wheel', onIntent, { passive: true })
  viewport.addEventListener('touchmove', onIntent, { passive: true })
  viewport.addEventListener('pointerdown', onPointerDown, { passive: true })
  viewport.addEventListener('keydown', onKeyDown, { passive: true })
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resized)
  observer?.observe(content)
  observer?.observe(viewport)
  readSoon()

  return {
    scrolled,
    dispose() {
      if (readTimer !== null) clearTimeout(readTimer)
      observer?.disconnect()
      viewport.removeEventListener('wheel', onIntent)
      viewport.removeEventListener('touchmove', onIntent)
      viewport.removeEventListener('pointerdown', onPointerDown)
      viewport.removeEventListener('keydown', onKeyDown)
    },
  }
}

export interface ReturnAnchorOptions {
  viewport: HTMLElement
  content: HTMLElement
  itemKey: string | null
  offset: number
  /** The block of the item to hold instead of its top, while the item has it. */
  block?: BlockPlace | null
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
  block,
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

  let held: HTMLElement | null = null
  const offBy = (target: HTMLElement): number => {
    const { top } = viewport.getBoundingClientRect()
    if (block) {
      if (!held || !target.contains(held)) held = findBlock(target, block)
      const box = held?.getBoundingClientRect()
      if (box && box.height > 0) {
        const now = { top: box.top - top, height: box.height }
        // Laid out as before, only a picture still loading or text added since changes its height.
        const same = layoutOf(target, scaleNow()) === block.layout
        return same ? now.top - block.offset : shiftToSpot(block, now)
      }
    }
    return target.getBoundingClientRect().top - top - offset
  }

  const align = (): boolean => {
    const target = findMessageItem(content, itemKey)
    if (!target) return false
    pin(target)
    const off = offBy(target)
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
    resizeObserver = new ResizeObserver(() => {
      // At once, so a picture that loads above the line never paints it moved.
      if (!done) align()
      scheduleAlign()
    })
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
