import { useEffect, useLayoutEffect, useRef, type PointerEvent } from 'react'
import {
  SIDE_HOME,
  SIDE_MARGIN,
  SIDE_MAX_HEIGHT,
  SIDE_MIN,
  placeWithin,
  setSidePlace,
  useSidesStore,
  type SidePlace,
} from '@renderer/stores/sides'

/** The edges and corners it is resized by, named after the directions they face. */
export const EDGES = ['n', 's', 'w', 'e', 'nw', 'ne', 'sw', 'se'] as const
export type Edge = (typeof EDGES)[number]

/** How far the pointer goes before a press on the title bar moves the window instead. */
const SLOP = 4

/** Presses that are for what they are on, never for moving the window. */
const TEXT = 'input, textarea, [contenteditable="true"]'

/** The place a drag of `edge` by `dx` and `dy` gives a window that stood at `from`. */
function resized(
  from: SidePlace & { height: number },
  edge: Edge,
  dx: number,
  dy: number,
  area: { width: number; height: number },
): SidePlace {
  const held = (value: number, least: number, most: number): number =>
    Math.max(least, Math.min(value, Math.max(least, most)))
  let { right, bottom, width, height } = from
  if (edge.includes('w')) {
    width = held(from.width - dx, SIDE_MIN.width, area.width - from.right - SIDE_MARGIN)
  } else if (edge.includes('e')) {
    width = held(from.width + dx, SIDE_MIN.width, from.width + from.right - SIDE_MARGIN)
    right = from.right + from.width - width
  }
  if (edge.includes('n')) {
    height = held(from.height - dy, SIDE_MIN.height, area.height - from.bottom - SIDE_MARGIN)
  } else if (edge.includes('s')) {
    height = held(from.height + dy, SIDE_MIN.height, from.height + from.bottom - SIDE_MARGIN)
    bottom = from.bottom + from.height - height
  }
  return { right, bottom, width, height: /[ns]/.test(edge) ? height : null }
}

/**
 * Keeps the window whole inside the area it lies in, at the place this computer remembers, and
 * lets the title bar move it and its edges size it. The style is written straight to the frame,
 * so a drag renders nothing.
 */
export function useSideFrame() {
  const frame = useRef<HTMLElement>(null)
  const place = useSidesStore((s) => s.place)
  const dragging = useRef(false)

  const areaOf = (): HTMLElement | null => (frame.current?.offsetParent as HTMLElement) ?? null

  const put = (next: SidePlace): SidePlace | null => {
    const el = frame.current
    const area = areaOf()
    if (!el || !area || area.clientWidth === 0) return null
    const size = { width: area.clientWidth, height: area.clientHeight }
    el.style.width = `${Math.min(next.width, size.width - 2 * SIDE_MARGIN)}px`
    el.style.height = next.height === null ? '' : `${next.height}px`
    const most = size.height - 2 * SIDE_MARGIN
    el.style.maxHeight = `${next.height === null ? Math.min(SIDE_MAX_HEIGHT, most) : most}px`
    const fit = placeWithin(next, size, el.offsetHeight)
    el.style.right = `${fit.right}px`
    el.style.bottom = `${fit.bottom}px`
    return fit
  }

  useLayoutEffect(() => {
    put(place)
    const el = frame.current
    const area = areaOf()
    if (!el || !area) return
    const sizes = new ResizeObserver(() => {
      if (!dragging.current) put(useSidesStore.getState().place)
    })
    sizes.observe(el)
    sizes.observe(area)
    return () => sizes.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `put` reads only refs.
  }, [place])

  const stop = useRef<(() => void) | null>(null)
  useEffect(() => () => stop.current?.(), [])

  /** Shows it at another place of the same size, without laying anything out. */
  const slide = (next: SidePlace): SidePlace | null => {
    const el = frame.current
    const area = areaOf()
    if (!el || !area) return null
    const size = { width: area.clientWidth, height: area.clientHeight }
    const fit = placeWithin(next, size, el.offsetHeight)
    const { right, bottom } = el.style
    el.style.translate = `${parseFloat(right) - fit.right}px ${parseFloat(bottom) - fit.bottom}px`
    return fit
  }

  /** Follows the pointer until it is let go; `step` gives the place for how far it went. */
  const follow = (
    event: PointerEvent<HTMLElement>,
    slop: number,
    step: (dx: number, dy: number) => SidePlace,
    show: (next: SidePlace) => SidePlace | null,
  ): void => {
    const el = frame.current
    if (event.button !== 0 || !el) return
    const { pointerId, clientX, clientY } = event
    let moved = slop === 0
    let last: SidePlace | null = null
    const onMove = (e: globalThis.PointerEvent): void => {
      if (e.pointerId !== pointerId) return
      const dx = e.clientX - clientX
      const dy = e.clientY - clientY
      if (!moved && Math.hypot(dx, dy) < slop) return
      if (!moved || !dragging.current) {
        moved = true
        dragging.current = true
        el.dataset.dragging = ''
        // From here on the button under the pointer gets no click.
        el.setPointerCapture(pointerId)
      }
      last = show(step(dx, dy)) ?? last
    }
    const end = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
      stop.current = null
      if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId)
      delete el.dataset.dragging
      dragging.current = false
      if (!last) return
      el.style.translate = ''
      put(last)
      setSidePlace(last)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
    stop.current = end
  }

  /** Where it stands now, which the area may have moved it to from the place remembered. */
  const now = (): (SidePlace & { height: number }) | null => {
    const el = frame.current
    const area = areaOf()
    if (!el || !area) return null
    const { style, offsetWidth, offsetHeight } = el
    return {
      right: parseFloat(style.right) || 0,
      bottom: parseFloat(style.bottom) || 0,
      width: offsetWidth,
      height: offsetHeight,
    }
  }

  const onMoveStart = (event: PointerEvent<HTMLElement>): void => {
    if (event.target instanceof Element && event.target.closest(TEXT)) return
    const from = now()
    if (!from) return
    const { height } = useSidesStore.getState().place
    const at = (dx: number, dy: number): SidePlace => ({
      width: from.width,
      height: height === null ? null : from.height,
      right: from.right - dx,
      bottom: from.bottom - dy,
    })
    follow(event, SLOP, at, slide)
  }

  const onResizeStart = (event: PointerEvent<HTMLElement>, edge: Edge): void => {
    const from = now()
    const area = areaOf()
    if (!from || !area) return
    event.preventDefault()
    const size = { width: area.clientWidth, height: area.clientHeight }
    const { height } = useSidesStore.getState().place
    const at = (dx: number, dy: number): SidePlace => {
      const next = resized(from, edge, dx, dy, size)
      return next.height === null && height !== null ? { ...next, height: from.height } : next
    }
    follow(event, 0, at, put)
  }

  return { frame, onMoveStart, onResizeStart, onReset: () => setSidePlace(SIDE_HOME) }
}
