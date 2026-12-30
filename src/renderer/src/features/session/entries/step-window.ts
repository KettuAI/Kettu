// Which steps of a long opened run are near enough to the view to be drawn.

/** An opened run of more steps than this draws only those near the view. */
export const WINDOWED_STEPS = 64

/** Steps drawn and left out together, about half a window of rows. */
export const BLOCK_STEPS = 16

// Steps are drawn from half a window away, so a scroll meets them already drawn.
export const NEAR_WINDOWS = 0.5

type Listener = (near: boolean) => void

interface Watch {
  observer: IntersectionObserver
  listeners: Map<Element, Listener>
}

const watches = new Map<Element | null, Watch>()

/** False where there is no layout, as in tests, and every step is drawn. */
export const canWatch = (): boolean => typeof IntersectionObserver !== 'undefined'

function meets(box: DOMRectReadOnly, top: number, bottom: number): boolean {
  return box.bottom >= top && box.top <= bottom
}

/** Whether `block` is near the view of the scroller `root` now. */
export function isNear(block: Element, root: Element | null): boolean {
  const view = root?.getBoundingClientRect() ?? { top: 0, bottom: window.innerHeight }
  const margin = (view.bottom - view.top) * NEAR_WINDOWS
  return meets(block.getBoundingClientRect(), view.top - margin, view.bottom + margin)
}

function onIntersections(listeners: Watch['listeners'], entries: IntersectionObserverEntry[]) {
  for (const { target, isIntersecting, boundingClientRect: box, rootBounds } of entries) {
    // A folded run's steps have no box, and keep what they were until it opens.
    if (box.width === 0) continue
    // While a run opens, its fold still clips steps that are near all the same.
    const near =
      isIntersecting || (rootBounds !== null && meets(box, rootBounds.top, rootBounds.bottom))
    listeners.get(target)?.(near)
  }
}

/** Tells `listener` as `block` comes near the view of the scroller `root` and as it leaves. */
export function watchNear(block: Element, root: Element | null, listener: Listener): () => void {
  let watch = watches.get(root)
  if (!watch) {
    const listeners: Watch['listeners'] = new Map()
    const observer = new IntersectionObserver((entries) => onIntersections(listeners, entries), {
      root,
      rootMargin: `${NEAR_WINDOWS * 100}% 0px`,
    })
    watch = { observer, listeners }
    watches.set(root, watch)
  }
  const { observer, listeners } = watch
  listeners.set(block, listener)
  observer.observe(block)
  return () => {
    listeners.delete(block)
    observer.unobserve(block)
    if (listeners.size > 0) return
    observer.disconnect()
    watches.delete(root)
  }
}

/** Whether `steps` hold something of the reader's: a step they opened, the focus or a selection. */
export function holdsReader(steps: Element): boolean {
  if (steps.querySelector('.ui-tcc[data-open]') || steps.contains(document.activeElement)) {
    return true
  }
  const selection = document.getSelection()
  return selection !== null && !selection.isCollapsed && selection.containsNode(steps, true)
}

/** Whether the focus stands beside `block`, which the next Tab then goes into. */
function besideFocus(block: Element): boolean {
  const focused = document.activeElement
  return (
    block.previousElementSibling?.contains(focused) === true ||
    block.nextElementSibling?.contains(focused) === true
  )
}

/** Whether a block that leaves the view stays drawn, for what the reader has in or beside it. */
export function staysDrawn(block: Element): boolean {
  return holdsReader(block) || besideFocus(block)
}

const awaySteps = new Map<Element, () => void>()

function onSelectionChange(): void {
  const selection = document.getSelection()
  if (!selection || selection.isCollapsed) return
  for (const [block, onReached] of awaySteps) {
    if (selection.containsNode(block, true)) onReached()
  }
}

// At once, not with the next frame's intersections, which keys pressed faster would outrun.
function onFocusIn(): void {
  for (const [block, onReached] of awaySteps) {
    if (besideFocus(block)) onReached()
  }
}

/**
 * Calls `onReached` when the reader gets to `block` other than by scrolling: a selection runs over
 * it, whose copy then takes its steps along, or the focus comes to stand beside it.
 */
export function watchReader(block: Element, onReached: () => void): () => void {
  if (awaySteps.size === 0) {
    document.addEventListener('selectionchange', onSelectionChange)
    document.addEventListener('focusin', onFocusIn)
  }
  awaySteps.set(block, onReached)
  return () => {
    awaySteps.delete(block)
    if (awaySteps.size > 0) return
    document.removeEventListener('selectionchange', onSelectionChange)
    document.removeEventListener('focusin', onFocusIn)
  }
}
