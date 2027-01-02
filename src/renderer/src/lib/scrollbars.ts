import { prefersReducedMotionDom } from '@renderer/components/control/motion'

// Shows a scroller's bar while the user scrolls it, and while the pointer is on its bar or drags
// it; styles/scrollbars.css draws the bar from the three properties animated here. Only scrolls
// the user starts count: a thread following a streaming reply or a restored reading position moves
// without showing it. One listener of each kind for the whole window, so a page with hundreds of
// scrollers costs nothing until one of them is used.

type BarState = 'idle' | 'scrolling' | 'near' | 'drag'

interface Bar {
  state: BarState
  scrolling: boolean
  near: boolean
  drag: boolean
  timer: ReturnType<typeof setTimeout> | undefined
}

/** How long the bar stays after the last scroll, and after a drag ends. */
const LINGER_MS = 800
/** A scroll this soon after a wheel, key, touch or press is the user's. */
const INPUT_MS = 400
/** A scroll already showing its bar keeps it this long after the input, for momentum and smooth scrolls. */
const CONTINUE_MS = 1500
/** How far from the gutter the pointer still counts as on the bar. */
const SLOP_PX = 4
/** These follow --duration-xs, --duration-base and --duration-sm. */
const FADE_IN_MS = 120
const FADE_OUT_MS = 180
const GROW_MS = 140
const GROW_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)'

const RANK: Record<BarState, number> = { idle: 0, scrolling: 1, near: 2, drag: 3 }
const PAINT: Record<BarState, string> = {
  idle: '',
  scrolling: '--scrollbar-thumb',
  near: '--scrollbar-thumb-hover',
  drag: '--scrollbar-thumb-active',
}
const TRACK: Record<BarState, string> = {
  idle: '',
  scrolling: '',
  near: '--scrollbar-track-hover',
  drag: '--scrollbar-track-active',
}

/** Keys that scroll the focused scroller, or the page. */
const SCROLL_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  ' ',
])

const bars = new WeakMap<Element, Bar>()
let lastInput = Number.NEGATIVE_INFINITY
/** What the last wheel, touch or press was on; a key scrolls whatever has focus, so it has none. */
let inputTarget: Node | null = null
let pointed: Element | null = null
let dragged: Element | null = null
let pointerX = 0
let pointerY = 0
let pointerTarget: Element | null = null
let frameId: number | null = null

function barOf(el: Element): Bar {
  let bar = bars.get(el)
  if (!bar) {
    bar = { state: 'idle', scrolling: false, near: false, drag: false, timer: undefined }
    bars.set(el, bar)
  }
  return bar
}

function tokenOf(el: Element, name: string): string {
  return name ? getComputedStyle(el).getPropertyValue(name).trim() || 'transparent' : 'transparent'
}

function update(el: Element, bar: Bar): void {
  const next: BarState = bar.drag
    ? 'drag'
    : bar.near
      ? 'near'
      : bar.scrolling
        ? 'scrolling'
        : 'idle'
  if (next === bar.state) return
  const rising = RANK[next] > RANK[bar.state]
  const wide = (state: BarState): boolean => state === 'near' || state === 'drag'
  const resize = wide(next) !== wide(bar.state)
  bar.state = next
  const fade = {
    duration: rising ? FADE_IN_MS : FADE_OUT_MS,
    easing: 'ease',
    fill: 'forwards',
  } as const
  // The start of each animation is left out, so it starts from wherever the last one had got to.
  el.animate([{ '--scrollbar-paint': tokenOf(el, PAINT[next]) }], fade)
  el.animate([{ '--scrollbar-track-paint': tokenOf(el, TRACK[next]) }], fade)
  if (resize) {
    const width = tokenOf(
      el,
      wide(next) ? '--scrollbar-thumb-size-hover' : '--scrollbar-thumb-size',
    )
    el.animate([{ '--scrollbar-thumb-width': width }], {
      duration: prefersReducedMotionDom() ? 0 : GROW_MS,
      easing: GROW_EASE,
      fill: 'forwards',
    })
  }
}

function linger(el: Element, bar: Bar): void {
  bar.scrolling = true
  clearTimeout(bar.timer)
  bar.timer = setTimeout(() => {
    bar.scrolling = false
    update(el, bar)
  }, LINGER_MS)
  update(el, bar)
}

function onInput(event: Event): void {
  lastInput = performance.now()
  inputTarget = event.target instanceof Node ? event.target : null
}

function onKey(event: KeyboardEvent): void {
  if (!SCROLL_KEYS.has(event.key)) return
  lastInput = performance.now()
  inputTarget = null
}

function onScroll(event: Event): void {
  const el = event.target === document ? document.scrollingElement : event.target
  if (!(el instanceof Element)) return
  if (pointerTarget && (el === document.scrollingElement || el.contains(pointerTarget))) {
    pointerTarget = null
  }
  const since = performance.now() - lastInput
  const bar = bars.get(el)
  // A wheel or touch scrolls what is under it, or an ancestor once that reaches its end; a scroll
  // anywhere else at the same moment, as a streaming reply following its end, is not the user's.
  const onIt = !inputTarget || el === document.scrollingElement || el.contains(inputTarget)
  const byUser =
    el === dragged || (onIt && (since < INPUT_MS || (!!bar?.scrolling && since < CONTINUE_MS)))
  if (!byUser) return
  linger(el, bar ?? barOf(el))
}

/** Whether a point lies on the element's vertical or horizontal bar, which only a scroller has. */
function onBar(el: Element, x: number, y: number): boolean {
  if (!(el instanceof HTMLElement)) return false
  // Borders are taken as even on both sides, which leaves the bar's gutter.
  const gutterX = el.offsetWidth - el.clientWidth - 2 * el.clientLeft
  const gutterY = el.offsetHeight - el.clientHeight - 2 * el.clientTop
  if (gutterX < SLOP_PX && gutterY < SLOP_PX) return false
  const rect = el.getBoundingClientRect()
  if (gutterX >= SLOP_PX && el.scrollHeight > el.clientHeight) {
    if (
      x <= rect.right &&
      x >= rect.right - gutterX - SLOP_PX &&
      y >= rect.top &&
      y <= rect.bottom
    ) {
      return true
    }
  }
  if (gutterY >= SLOP_PX && el.scrollWidth > el.clientWidth) {
    if (
      y <= rect.bottom &&
      y >= rect.bottom - gutterY - SLOP_PX &&
      x >= rect.left &&
      x <= rect.right
    ) {
      return true
    }
  }
  return false
}

function point(el: Element | null): void {
  if (el === pointed) return
  if (pointed) {
    const bar = barOf(pointed)
    bar.near = false
    update(pointed, bar)
  }
  pointed = el
  if (el) {
    const bar = barOf(el)
    bar.near = true
    update(el, bar)
  }
}

/** The scroller whose bar is at a point: its own element is under the pointer on the gutter, and
 * the slop reaches into the content, so a few ancestors are looked at. */
function barAt(x: number, y: number, start?: Element | null): Element | null {
  let el = start ?? document.elementFromPoint(x, y)
  for (let depth = 0; el && depth < 6; depth++, el = el.parentElement) {
    if (onBar(el, x, y)) return el
  }
  return null
}

function pointerMoveTarget(event: PointerEvent): Element | null {
  // Held buttons or capture can retarget pointermove away from the element under the pointer.
  if (event.buttons !== 0) return null
  const { target } = event
  if (!(target instanceof Element) || target.getRootNode() !== document) return null
  if (target.hasPointerCapture?.(event.pointerId)) return null
  return target
}

function cancelFindBar(): void {
  if (frameId !== null) {
    cancelAnimationFrame(frameId)
    frameId = null
  }
  pointerTarget = null
}

function findBar(): void {
  frameId = null
  const target = pointerTarget
  pointerTarget = null
  if (dragged) return
  const cached =
    !pointed && target?.isConnected && target.getRootNode() === document ? target : null
  const hit = barAt(pointerX, pointerY, cached)
  // Reconfirm any cached scrollbar hit at frame time so an overlay opened or node reparented
  // before rAF cannot highlight an occluded scrollbar.
  point(hit && cached ? barAt(pointerX, pointerY) : hit)
}

function onPointerMove(event: PointerEvent): void {
  pointerX = event.clientX
  pointerY = event.clientY
  // A drag of the bar ends without a pointerup reaching the page on some platforms.
  if (dragged && event.buttons === 0) endDrag()
  if (dragged) return
  pointerTarget = pointerMoveTarget(event)
  if (frameId === null) {
    frameId = requestAnimationFrame(findBar)
  }
}

function onPointerDown(event: PointerEvent): void {
  onInput(event)
  if (event.button !== 0) return
  const el = barAt(event.clientX, event.clientY)
  if (!el) return
  cancelFindBar()
  point(el)
  dragged = el
  const bar = barOf(el)
  bar.drag = true
  update(el, bar)
}

function endDrag(): void {
  const el = dragged
  if (!el) return
  dragged = null
  const bar = barOf(el)
  bar.drag = false
  linger(el, bar)
}

function onPointerUp(event: PointerEvent): void {
  if (!dragged) return
  cancelFindBar()
  endDrag()
  point(barAt(event.clientX, event.clientY))
}

function onPointerCancel(): void {
  cancelFindBar()
  endDrag()
  point(null)
}

let installed = false

/** Starts showing scrollbars while they are used. Safe to call more than once. */
export function installScrollbars(): void {
  if (installed || typeof document === 'undefined') return
  if (typeof Element === 'undefined' || typeof Element.prototype.animate !== 'function') return
  installed = true
  const passive = { capture: true, passive: true } as const
  window.addEventListener('wheel', onInput, passive)
  window.addEventListener('touchmove', onInput, passive)
  window.addEventListener('keydown', onKey, passive)
  window.addEventListener('pointerdown', onPointerDown, passive)
  window.addEventListener('pointermove', onPointerMove, passive)
  window.addEventListener('pointerup', onPointerUp, passive)
  window.addEventListener('pointercancel', onPointerCancel, passive)
  window.addEventListener('blur', () => {
    cancelFindBar()
    endDrag()
    point(null)
  })
  document.documentElement.addEventListener('pointerleave', () => {
    cancelFindBar()
    point(null)
  })
  document.addEventListener('scroll', onScroll, passive)
}
