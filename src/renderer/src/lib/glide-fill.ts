import {
  glideFillBox,
  resetGlideFillBox,
  resolveGlideFillFallbackAction,
} from '@shared/sidebar-glide'
import { prefersReducedMotionDom } from '@renderer/components/control/motion'

/** How a glide fill finds what it covers inside its container. */
export interface GlideFillOptions {
  /** What a pointer or focus target lies in: the element to cover, null to hide, undefined to stay. */
  resolve: (target: Element) => Element | null | undefined
  /** Elements that paint their own fill, such as the current row: the glide fill steps aside. */
  ownsFill?: (element: Element) => boolean
  /** The scroller that cuts an element off, when it is only a part of the container. */
  clip?: (element: Element) => Element | null
  /** Where the fill rests while nothing is pointed at, such as a menu's chosen row. */
  rest?: () => Element | null
  /** Follow keyboard focus as well, as a menu's arrow keys move it. */
  followFocus?: boolean
  /** Point at a row as soon as the list slides under a resting pointer, as a page's scrolling does. */
  followEnter?: boolean
}

// A row gains or loses its own fill without moving, such as when a click makes it the current one.
const WATCH: MutationObserverInit = {
  childList: true,
  subtree: true,
  attributeFilter: [
    'aria-current',
    'aria-checked',
    'aria-expanded',
    'aria-selected',
    'data-active',
    'data-highlighted',
    'data-open',
    'data-popup-open',
    'data-multi-selected',
    'disabled',
  ],
}

/** Whether the current environment supports fine-pointer hover (disabled on touch/phone layouts). */
export function supportsFineHover(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(hover: hover) and (pointer: fine)').matches
  )
}

/** The part of an element its scroller leaves in view. */
function visiblePart(rect: DOMRect, scroller: Element | null | undefined) {
  if (!scroller) return rect
  const view = scroller.getBoundingClientRect()
  const top = Math.max(rect.top, view.top)
  const bottom = Math.max(top, Math.min(rect.bottom, view.bottom))
  return { left: rect.left, width: rect.width, top, height: bottom - top }
}

/**
 * One fill behind the rows of `container` that glides to the row under the pointer, as the model
 * picker's does, and follows it while the container or the page around it scrolls. The container
 * must hold absolutely positioned children and be a stacking context, so the fill sits under the
 * rows; it is marked `data-glide-fill`, and `data-pointing` while something is pointed at. The
 * element the fill is on is marked `data-glide-active`, and `data-glide-covered` while the fill
 * shows there, so its own hover fill can give way. Returns the cleanup.
 */
export function attachGlideFill(container: HTMLElement, options: GlideFillOptions): () => void {
  const fill = document.createElement('span')
  fill.className = 'kettu-glide-fill'
  fill.setAttribute('aria-hidden', 'true')
  resetGlideFillBox(fill)
  container.append(fill)
  container.setAttribute('data-glide-fill', '')

  let current: Element | null = null
  let shown = false
  let lastPointing = false
  let lastCovered = false
  let lastTargetTop = Number.NaN
  let lastTargetHeight = Number.NaN
  let dirty = true
  let pointer: { x: number; y: number } | null = null
  let frame = 0

  const mark = (next: Element | null, pointing: boolean, covered: boolean) => {
    if (current !== next) {
      current?.removeAttribute('data-glide-active')
      current?.removeAttribute('data-glide-covered')
      next?.setAttribute('data-glide-active', '')
      current = next
    }
    next?.toggleAttribute('data-glide-covered', covered)
    container.toggleAttribute('data-pointing', pointing)
  }

  // Its box is cleared only once it is unseen, since a left one could stretch the scroll height.
  const fadeOut = () => {
    fill.dataset.glide = 'false'
    fill.style.opacity = '0'
    void Promise.allSettled(fill.getAnimations().map((animation) => animation.finished)).then(
      () => {
        if (!shown) resetGlideFillBox(fill)
      },
    )
  }

  const place = (target: Element | null, pointing: boolean, measuredRect?: DOMRect) => {
    if (!target?.isConnected) {
      // Over a heading or empty space it fades out where it was; with its row gone it leaves at once.
      const fades = shown && Boolean(current?.isConnected)
      mark(null, pointing, false)
      shown = false
      if (fades) fadeOut()
      else resetGlideFillBox(fill)
      lastPointing = pointing
      lastCovered = false
      lastTargetTop = Number.NaN
      lastTargetHeight = Number.NaN
      dirty = false
      if (!pointer && !options.rest) observer.disconnect()
      return
    }
    // Over a row with its own fill it waits there unseen, so the next row is reached by a glide.
    const covered = !options.ownsFill?.(target)
    mark(target, pointing, covered)
    const rect = measuredRect ?? target.getBoundingClientRect()
    const box = glideFillBox(
      visiblePart(rect, options.clip?.(target)),
      container.getBoundingClientRect(),
      container,
    )
    fill.dataset.glide = String(shown && !prefersReducedMotionDom())
    fill.style.transform = `translate(${box.x}px, ${box.y}px)`
    fill.style.width = `${box.width}px`
    fill.style.height = `${box.height}px`
    fill.style.borderRadius = getComputedStyle(target).borderRadius
    fill.style.opacity = covered ? '1' : '0'
    shown = true
    lastPointing = pointing
    lastCovered = covered
    lastTargetTop = rect.top
    lastTargetHeight = rect.height
    dirty = false
  }

  // A protected dialog renders in a shadow root, which the document sees only as its host.
  const elementAt = (x: number, y: number): Element | null => {
    const root = container.getRootNode()
    return (root instanceof ShadowRoot ? root : document).elementFromPoint(x, y)
  }

  const atPointer = () => {
    if (!pointer) return
    const target = elementAt(pointer.x, pointer.y)
    if (!target || !container.contains(target)) return place(options.rest?.() ?? null, false)
    const row = options.resolve(target)
    if (row !== undefined) {
      place(row ?? options.rest?.() ?? null, row !== null)
      return
    }
    if (resolveGlideFillFallbackAction(Boolean(current?.isConnected)) === 'reposition') {
      place(current, container.hasAttribute('data-pointing'))
    } else {
      place(options.rest?.() ?? null, false)
    }
  }

  const resync = () => {
    dirty = true
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => {
      if (pointer) atPointer()
      else if (current?.isConnected && container.hasAttribute('data-pointing')) {
        const resolved = options.resolve(current)
        if (resolved !== undefined) place(resolved ?? options.rest?.() ?? null, resolved !== null)
        else place(current, true)
      } else {
        place(options.rest?.() ?? null, false)
      }
    })
  }
  const observer = new MutationObserver(resync)
  const resizeObserver =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
          dirty = true
          if (current?.isConnected || pointer) resync()
        })
      : null
  resizeObserver?.observe(container)

  const onMove = (event: PointerEvent) => {
    if (event.pointerType === 'touch') return
    if (!pointer) observer.observe(container, WATCH)
    pointer = { x: event.clientX, y: event.clientY }
    if (!(event.target instanceof Element)) return
    // Disabled buttons may retarget pointermove to the parent list; inspect the hit element directly.
    const hit = event.target === container ? elementAt(event.clientX, event.clientY) : event.target
    const target = hit && container.contains(hit) ? hit : event.target
    const row = options.resolve(target)
    if (row !== undefined) {
      const nextTarget = row ?? options.rest?.() ?? null
      const nextPointing = row !== null
      let measuredRect: DOMRect | undefined
      if (
        !dirty &&
        nextTarget === current &&
        nextPointing === lastPointing &&
        (nextTarget === null
          ? !shown
          : shown && nextTarget.isConnected && !options.ownsFill?.(nextTarget) === lastCovered)
      ) {
        if (nextTarget === null) return
        // Re-check row geometry so rows sliding up under an exiting sibling never leave the fill
        // frozen at a stale Y, while still skipping style writes and `getComputedStyle` when still.
        measuredRect = nextTarget.getBoundingClientRect()
        if (measuredRect.top === lastTargetTop && measuredRect.height === lastTargetHeight) {
          return
        }
      }
      place(nextTarget, nextPointing, measuredRect)
    } else if (current && !current.isConnected) {
      place(options.rest?.() ?? null, false)
    }
  }
  const onLeave = () => {
    pointer = null
    dirty = true
    if (!options.rest) observer.disconnect()
    place(options.rest?.() ?? null, false)
  }
  const onScroll = () => {
    dirty = true
    if (pointer) resync()
  }
  // A list inside the container moves its rows without the fill, as focusing one with a key does.
  const onInnerScroll = (event: Event) => {
    dirty = true
    if (pointer || (current && event.target !== container)) resync()
  }
  // A list with no scroller of its own, such as a table on a page, moves with what is around it.
  const root = container.getRootNode()
  const onOuterScroll = (event: Event) => {
    const { target } = event
    if (target !== container && target instanceof Node && target.contains(container)) onScroll()
  }
  // A protected card is laid over the page from outside it and moved along as the page scrolls.
  const page = root instanceof ShadowRoot ? root.host.ownerDocument : null
  const onFocus = (event: FocusEvent) => {
    if (!(event.target instanceof Element) || !event.target.matches(':focus-visible')) return
    const row = options.resolve(event.target)
    // A menu focuses its chosen row as it opens, which is not someone pointing yet.
    if (row) {
      dirty = true
      observer.observe(container, WATCH)
      place(row, row !== options.rest?.())
    }
  }
  const onBlur = (event: FocusEvent) => {
    if (pointer) return
    const next = event.relatedTarget
    if (next instanceof Node && container.contains(next)) return
    dirty = true
    place(options.rest?.() ?? null, false)
  }

  container.addEventListener('pointermove', onMove, { passive: true })
  container.addEventListener('pointerleave', onLeave)
  container.addEventListener('scroll', onInnerScroll, { passive: true, capture: true })
  root.addEventListener('scroll', onOuterScroll, { passive: true, capture: true })
  page?.addEventListener('scroll', onScroll, { passive: true, capture: true })
  // Scrolling moves the pointer into a list without a pointermove.
  if (options.followEnter) container.addEventListener('pointerenter', onMove)
  // A row's menu opening on a click gives it its own fill.
  container.addEventListener('click', resync)
  container.addEventListener('contextmenu', resync)
  if (options.followFocus) {
    container.addEventListener('focusin', onFocus)
    container.addEventListener('focusout', onBlur)
  }
  if (options.rest) {
    // A menu keeps watching while open: its chosen row can change under the fill.
    observer.observe(container, WATCH)
    place(options.rest(), false)
  }

  return () => {
    cancelAnimationFrame(frame)
    observer.disconnect()
    resizeObserver?.disconnect()
    container.removeEventListener('pointermove', onMove)
    container.removeEventListener('pointerleave', onLeave)
    container.removeEventListener('scroll', onInnerScroll, { capture: true })
    root.removeEventListener('scroll', onOuterScroll, { capture: true })
    page?.removeEventListener('scroll', onScroll, { capture: true })
    container.removeEventListener('pointerenter', onMove)
    container.removeEventListener('focusin', onFocus)
    container.removeEventListener('focusout', onBlur)
    container.removeEventListener('click', resync)
    container.removeEventListener('contextmenu', resync)
    current?.removeAttribute('data-glide-active')
    current?.removeAttribute('data-glide-covered')
    container.removeAttribute('data-glide-fill')
    container.removeAttribute('data-pointing')
    fill.remove()
  }
}
