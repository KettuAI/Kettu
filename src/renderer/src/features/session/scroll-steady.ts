/**
 * Keeps what the reader looks at in place while the thread above it changes height: messages that
 * go from their estimated height to their real one, code that is highlighted, older pages.
 *
 * Chromium's scroll anchoring misses many of these, since an item that `content-visibility` skipped
 * changes height after the anchoring of that frame ran, so it is off while this holds the thread.
 * An instant scroll here does not cut short a wheel's or a trackpad's running scroll.
 */
export interface ScrollSteady {
  /** After a commit, before it paints. */
  settle(): void
  /** On each scroll event, before anything else reads the thread. */
  scrolled(): void
  dispose(): void
}

export interface ScrollSteadyOptions {
  viewport: HTMLElement
  content: HTMLElement
  /** Whether the reader has the thread: it neither follows its end nor is being placed. */
  holds: () => boolean
  /** Tells how far a correction moved the scroll offset. */
  onShift?: (by: number) => void
}

/**
 * An element the reader sees, and where in the scrolled content its top is, or its bottom when the
 * thread's top edge cuts it off: it may grow or shrink in the part that is out of view.
 */
interface Mark {
  element: Element
  edge: 'top' | 'bottom'
  place: number
}

/** How deep in an item to look for what is at the top edge. */
const MAX_DEPTH = 16
/** How far down the viewport a mark may move before one nearer its top is taken. */
const MARK_REACH = 0.4
const EPSILON_PX = 0.5

const pauses = new WeakMap<HTMLElement, () => void>()

/** Lets a smooth scroll that the app starts run to its end, which a correction would stop. */
export function letSmoothScroll(viewport: HTMLElement): void {
  pauses.get(viewport)?.()
}

const drawings = new WeakMap<HTMLElement, (element: Element) => void>()

/**
 * Tells that `element`, an empty space of its size until now, has its contents. A mark on all of it, or
 * on what holds it, would take one of them that opens on screen for a change above the reader.
 */
export function drewContents(viewport: HTMLElement, element: Element): void {
  drawings.get(viewport)?.(element)
}

/** The first of the items, which stand one under another, that ends below `y`. */
function firstBelow(items: readonly Element[], y: number): Element | undefined {
  let from = 0
  let to = items.length
  while (from < to) {
    const middle = (from + to) >> 1
    if (items[middle]!.getBoundingClientRect().bottom > y) to = middle
    else from = middle + 1
  }
  return items[from]
}

/**
 * The first child that ends below `y`, but for a head that sticks to the top, and for the space of
 * a part of a reply not drawn yet, above one that is in view.
 */
function childBelow(parent: Element, y: number, bottom: number): Element | undefined {
  for (const child of parent.children) {
    const box = child.getBoundingClientRect()
    if (box.height <= 0 || box.bottom <= y || box.top >= bottom) continue
    if (box.bottom < bottom && child.hasAttribute('data-chunk-away')) continue
    const { position } = getComputedStyle(child)
    if (position === 'sticky' || position === 'fixed' || position === 'absolute') continue
    return child
  }
  return undefined
}

export function attachScrollSteady({
  viewport,
  content,
  holds,
  onShift,
}: ScrollSteadyOptions): ScrollSteady {
  /** From the innermost element out to its item, since a new render may replace the inner ones. */
  let marks: Mark[] = []
  /** The scroll offset as last seen; another one in the same frame was set by someone else. */
  let base = viewport.scrollTop
  /** What rounding to whole pixels left of the last correction. */
  let owed = 0
  let holding = false
  let paused = false

  const placeOf = ({ element, edge }: Pick<Mark, 'element' | 'edge'>): number =>
    element.getBoundingClientRect()[edge] -
    viewport.getBoundingClientRect().top +
    viewport.scrollTop

  const markOf = (element: Element): Mark => {
    const view = viewport.getBoundingClientRect()
    const box = element.getBoundingClientRect()
    const edge = box.top < view.top && box.bottom <= view.bottom ? 'bottom' : 'top'
    return { element, edge, place: placeOf({ element, edge }) }
  }

  // By boxes alone: a hit test would also bring the paint up to date, on every scroll.
  const pick = (): void => {
    marks = []
    owed = 0
    const view = viewport.getBoundingClientRect()
    if (view.height <= 0) return
    const items = [...content.children].filter((child) => child.hasAttribute('data-message-id'))
    let at = firstBelow(items, view.top + 1)
    if (at && at.getBoundingClientRect().top >= view.bottom) return
    for (let depth = 0; at && depth < MAX_DEPTH; depth++) {
      marks.unshift(markOf(at))
      at = childBelow(at, view.top + 1, view.bottom)
    }
  }

  const markShown = (): Mark | undefined =>
    marks.find(({ element }) => element.isConnected && element.getClientRects().length > 0)

  /** Marks again where things are, on the same elements while they are near the top. */
  const remark = (): void => {
    base = viewport.scrollTop
    const mark = markShown()
    const view = viewport.getBoundingClientRect()
    const box = mark?.element.getBoundingClientRect()
    if (!box || box.bottom <= view.top || box.top > view.top + view.height * MARK_REACH) {
      pick()
      return
    }
    marks = marks.filter(({ element }) => element.isConnected).map(({ element }) => markOf(element))
  }

  const hold = (): boolean => {
    const next = !paused && holds()
    if (next !== holding) {
      holding = next
      viewport.style.overflowAnchor = next ? 'none' : ''
      remark()
      return false
    }
    return holding
  }

  const correct = (by: number): void => {
    const from = viewport.scrollTop
    viewport.scrollTop = from + by + owed
    const moved = viewport.scrollTop - from
    if (moved !== 0) onShift?.(moved)
    const left = by + owed - moved
    remark()
    // At either end of the thread there is no room for the rest.
    owed = Math.abs(left) < 1 ? left : 0
  }

  const settle = (): void => {
    if (!hold()) return
    const mark = markShown()
    // Whoever set the offset since then has placed the thread.
    if (!mark || Math.abs(viewport.scrollTop - base) > EPSILON_PX) {
      remark()
      return
    }
    const by = placeOf(mark) - mark.place
    if (Math.abs(by) > EPSILON_PX) correct(by)
  }

  const scrolled = (): void => {
    if (!hold()) return
    const moved = viewport.scrollTop - base
    const mark = markShown()
    const by = mark ? placeOf(mark) - mark.place : 0
    // A change of height that came with the reader's scroll, not one that someone made up for.
    if (
      Math.abs(by) > EPSILON_PX &&
      Math.abs(moved - by) > 1 &&
      Math.abs(moved) < viewport.clientHeight
    ) {
      correct(by)
    } else {
      remark()
    }
  }

  const resume = (): void => {
    if (!paused) return
    paused = false
    hold()
  }
  const READER = ['wheel', 'touchmove', 'pointerdown', 'keydown', 'scrollend'] as const
  for (const name of READER) viewport.addEventListener(name, resume, { passive: true })
  pauses.set(viewport, () => {
    paused = true
    hold()
  })
  drawings.set(viewport, (element) => {
    if (markShown()?.element.contains(element)) pick()
  })
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(settle)
  observer?.observe(content)

  return {
    settle,
    scrolled,
    dispose() {
      observer?.disconnect()
      for (const name of READER) viewport.removeEventListener(name, resume)
      pauses.delete(viewport)
      drawings.delete(viewport)
      viewport.style.overflowAnchor = ''
    },
  }
}
