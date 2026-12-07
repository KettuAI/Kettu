import { useLayoutEffect, useRef, type RefObject } from 'react'
import type { DotAnimation } from './turn-dot-patterns'

// The dots' loops are Web Animations, not CSS animations: CSS animations on staggered delays had
// the renderer restyle them on every frame, which these avoid. Like the CSS loops they replace,
// they hold their frame with reduced motion, chosen in the system or in Settings, while the
// window is hidden or another app has the focus, and while scrolled out of view.
interface Loop {
  animations: Animation[]
  paused: boolean
  visible: boolean
}

const loops = new Set<Loop>()
const observedLoops = new WeakMap<Element, Loop>()
let visibilityObserver: IntersectionObserver | null = null
let following = false

function held(): boolean {
  const root = document.documentElement
  return (
    root.hasAttribute('data-page-hidden') ||
    root.hasAttribute('data-window-blurred') ||
    root.dataset.reduceMotion === 'always' ||
    (typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  )
}

function apply(loop: Loop, hold: boolean): void {
  for (const animation of loop.animations) {
    if (hold || loop.paused || !loop.visible) animation.pause()
    else animation.play()
  }
}

function holdOrPlay(): void {
  const hold = held()
  for (const loop of loops) apply(loop, hold)
}

function getVisibilityObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver !== 'function') return null
  visibilityObserver ??= new IntersectionObserver(
    (entries) => {
      const hold = held()
      for (const entry of entries) {
        const targetLoop = observedLoops.get(entry.target)
        if (!targetLoop) continue
        const nextVisible = entry.isIntersecting
        if (targetLoop.visible === nextVisible) continue
        targetLoop.visible = nextVisible
        apply(targetLoop, hold)
      }
    },
    { rootMargin: '64px 0px' },
  )
  return visibilityObserver
}

function follow(): void {
  if (following) return
  following = true
  new MutationObserver(holdOrPlay).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-page-hidden', 'data-window-blurred', 'data-reduce-motion'],
  })
  if (typeof window.matchMedia === 'function') {
    window.matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', holdOrPlay)
  }
}

/**
 * Runs each cell's loop on the element at the same index of `cells`, from the start of the loops
 * whenever `dots` changes; null `dots` leaves every cell at rest. `paused` holds the current frame.
 */
export function useDotLoops(
  cells: RefObject<(Element | null)[]>,
  dots: readonly (DotAnimation | null)[] | null,
  paused = false,
): void {
  const loop = useRef<Loop | null>(null)
  useLayoutEffect(() => {
    if (!dots) return
    const animations: Animation[] = []
    let container: Element | null = null
    dots.forEach((dot, i) => {
      const cell = cells.current[i]
      if (dot && typeof cell?.animate === 'function') {
        if (!container) container = cell.parentElement
        animations.push(cell.animate(dot.keyframes, dot.timing))
      }
    })
    if (!animations.length) return
    follow()
    const current: Loop = { animations, paused: false, visible: true }
    loop.current = current
    loops.add(current)
    const observer = container ? getVisibilityObserver() : null
    if (observer && container) {
      observedLoops.set(container, current)
      observer.observe(container)
    }
    return () => {
      if (observer && container) {
        observer.unobserve(container)
        observedLoops.delete(container)
      }
      loops.delete(current)
      if (loop.current === current) loop.current = null
      for (const animation of animations) animation.cancel()
    }
  }, [cells, dots])
  // Runs after the loops start too, so a held dot keeps the frame its delay starts it on.
  useLayoutEffect(() => {
    const current = loop.current
    if (!current) return
    current.paused = paused
    apply(current, held())
  }, [dots, paused])
}
