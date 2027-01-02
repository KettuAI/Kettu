import { useCallback, useEffect, useLayoutEffect, useRef, type PointerEvent } from 'react'
import {
  placeWithin,
  SIDE_MARGIN,
  SIDE_MAX_HEIGHT,
  SIDE_MIN,
  type SidePlace,
} from '@renderer/stores/sides'
import type { HeldTab } from '@renderer/features/shell/drag-out'
import type { FloatPlacement } from './side-layout'

/** The edges and corners it is resized by, named after the directions they face. */
export const EDGES = ['n', 's', 'w', 'e', 'nw', 'ne', 'sw', 'se'] as const
export type Edge = (typeof EDGES)[number]

/** How far the pointer goes before a press on the title bar moves the window instead. */
const SLOP = 4

/** Pointer distance from the right edge of the main area that triggers panel docking. */
const DOCK_EDGE_PX = 32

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
 * Positions one floating side chat window inside `.ks-side-area`:
 * - narrow (`< 720 px`): full-screen via CSS, no drag or resize
 * - stacked back: fixed stacked geometry peeking above its column's front float
 * - auto front: laid out in its column, measuring live height for back floats behind it
 * - free: clamped inside `.ks-side-area` as content grows or the area shrinks
 * Dragging the title bar or resizing edges commits to `free`; double-clicking resets to auto.
 */
export function useSideFrame({
  placement,
  freePlace,
  isNarrow,
  onHeightChange,
  onCommitFree,
  onResetFree,
  onEdgeDragChange,
  onEdgeDrop,
  onPickUp,
}: {
  placement: FloatPlacement | null
  freePlace: SidePlace | null
  isNarrow: boolean
  onHeightChange?: (height: number) => void
  onCommitFree: (place: SidePlace) => void
  onResetFree: () => void
  onEdgeDragChange?: (overEdge: boolean) => void
  onEdgeDrop?: () => void
  /** Called as it starts to move: what dragging it out of the app's window does. */
  onPickUp?: () => HeldTab | null
}) {
  const frame = useRef<HTMLElement>(null)
  const dragging = useRef(false)
  const latest = useRef({
    placement,
    freePlace,
    isNarrow,
    onHeightChange,
    onCommitFree,
    onResetFree,
    onEdgeDragChange,
    onEdgeDrop,
    onPickUp,
  })

  const areaOf = (): HTMLElement | null => (frame.current?.offsetParent as HTMLElement) ?? null

  const applyFree = useCallback((next: SidePlace, zIndex: number): SidePlace | null => {
    const el = frame.current
    const area = areaOf()
    if (!el || !area || area.clientWidth === 0) return null
    const size = { width: area.clientWidth, height: area.clientHeight }
    const maxW = Math.max(0, size.width - 2 * SIDE_MARGIN)
    const maxH = Math.max(0, size.height - 2 * SIDE_MARGIN)
    el.style.width = `${Math.min(next.width, maxW)}px`
    el.style.height = next.height === null ? '' : `${Math.min(next.height, maxH)}px`
    const most = Math.max(Math.min(SIDE_MIN.height, maxH), maxH)
    el.style.maxHeight = `${next.height === null ? Math.min(SIDE_MAX_HEIGHT, most) : most}px`
    const fit = placeWithin(next, size, el.offsetHeight)
    el.style.right = `${fit.right}px`
    el.style.bottom = `${fit.bottom}px`
    el.style.zIndex = String(zIndex)
    return fit
  }, [])

  const applyCurrent = useCallback((): void => {
    const el = frame.current
    if (!el) return
    const { placement: p, freePlace: free, isNarrow: narrow } = latest.current
    if (narrow) {
      el.style.width = ''
      el.style.height = ''
      el.style.maxHeight = ''
      el.style.right = ''
      el.style.bottom = ''
      el.style.zIndex = ''
      el.style.translate = ''
      return
    }
    if (!p) return
    if (free && !p.back) {
      applyFree(free, p.zIndex)
      return
    }
    el.style.width = `${p.width}px`
    el.style.height = p.height === null ? '' : `${p.height}px`
    el.style.maxHeight = p.maxHeight === null ? 'none' : `${p.maxHeight}px`
    el.style.right = `${p.right}px`
    el.style.bottom = `${p.bottom}px`
    el.style.zIndex = String(p.zIndex)
    if (!p.back) {
      const h = el.offsetHeight
      if (h > 0) latest.current.onHeightChange?.(h)
    }
  }, [applyFree])

  useLayoutEffect(() => {
    latest.current = {
      placement,
      freePlace,
      isNarrow,
      onHeightChange,
      onCommitFree,
      onResetFree,
      onEdgeDragChange,
      onEdgeDrop,
      onPickUp,
    }
    if (!dragging.current) applyCurrent()
  }, [
    placement,
    freePlace,
    isNarrow,
    onHeightChange,
    onCommitFree,
    onResetFree,
    onEdgeDragChange,
    onEdgeDrop,
    onPickUp,
    applyCurrent,
  ])

  useLayoutEffect(() => {
    const el = frame.current
    const area = areaOf()
    if (!el || !area) return
    const observer = new ResizeObserver(() => {
      if (dragging.current) return
      const { placement: p, freePlace: free, isNarrow: narrow } = latest.current
      if (narrow || !p) return
      if (free && !p.back) {
        applyFree(free, p.zIndex)
      } else if (!p.back) {
        const h = el.offsetHeight
        if (h > 0) latest.current.onHeightChange?.(h)
      }
    })
    observer.observe(el)
    observer.observe(area)
    return () => observer.disconnect()
  }, [applyFree])

  const stop = useRef<(() => void) | null>(null)
  useEffect(() => () => stop.current?.(), [])

  /** Shows it at another place of the same size via compositor translate during move drag. */
  const slide = (next: SidePlace): SidePlace | null => {
    const el = frame.current
    const area = areaOf()
    if (!el || !area) return null
    const size = { width: area.clientWidth, height: area.clientHeight }
    const fit = placeWithin(next, size, el.offsetHeight)
    const { right, bottom } = el.style
    el.style.translate = `${(parseFloat(right) || 0) - fit.right}px ${(parseFloat(bottom) || 0) - fit.bottom}px`
    return fit
  }

  /** Follows the pointer until release; `step` computes the place for `(dx, dy)`. */
  const follow = (
    event: PointerEvent<HTMLElement>,
    slop: number,
    step: (dx: number, dy: number) => SidePlace,
    show: (next: SidePlace) => SidePlace | null,
    moves: boolean,
  ): void => {
    const el = frame.current
    if (event.button !== 0 || !el) return
    const { pointerId, clientX, clientY } = event
    let moved = slop === 0
    let last: SidePlace | null = null
    let overEdge = false
    let held: HeldTab | null = null
    const setOverEdge = (next: boolean): void => {
      if (overEdge === next) return
      overEdge = next
      latest.current.onEdgeDragChange?.(next)
    }
    const onMove = (e: globalThis.PointerEvent): void => {
      if (e.pointerId !== pointerId) return
      const dx = e.clientX - clientX
      const dy = e.clientY - clientY
      if (!moved && Math.hypot(dx, dy) < slop) return
      if (!moved || !dragging.current) {
        moved = true
        dragging.current = true
        if (moves) held = latest.current.onPickUp?.() ?? null
        el.dataset.dragging = ''
        el.setPointerCapture(pointerId)
      }
      last = show(step(dx, dy)) ?? last
      if (moves && latest.current.onEdgeDrop) {
        const area = areaOf()
        if (area) {
          const rect = area.getBoundingClientRect()
          setOverEdge(e.clientX > rect.right - DOCK_EDGE_PX && !held?.out())
        }
      }
    }
    const finish = (event: globalThis.PointerEvent | null): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      stop.current = null
      if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId)
      delete el.dataset.dragging
      dragging.current = false
      const shouldDock = event !== null && overEdge && Boolean(latest.current.onEdgeDrop)
      setOverEdge(false)
      el.style.translate = ''
      if (held?.end(event)) {
        applyCurrent()
        return
      }
      if (shouldDock) {
        latest.current.onEdgeDrop?.()
        return
      }
      if (!event || !last) {
        applyCurrent()
        return
      }
      applyFree(last, latest.current.placement?.zIndex ?? 20)
      latest.current.onCommitFree(last)
    }
    const onUp = (event: globalThis.PointerEvent): void => finish(event)
    const onCancel = (): void => finish(null)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    stop.current = () => finish(null)
  }

  /** Where it stands now inside `.ks-side-area`. */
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
    if (latest.current.isNarrow || latest.current.placement?.back) return
    if (event.target instanceof Element && event.target.closest(TEXT)) return
    const from = now()
    if (!from) return
    const fixedHeight = latest.current.freePlace?.height ?? null
    const at = (dx: number, dy: number): SidePlace => ({
      width: from.width,
      height: fixedHeight === null ? null : from.height,
      right: from.right - dx,
      bottom: from.bottom - dy,
    })
    follow(event, SLOP, at, slide, true)
  }

  const onResizeStart = (event: PointerEvent<HTMLElement>, edge: Edge): void => {
    if (latest.current.isNarrow || latest.current.placement?.back) return
    const from = now()
    const area = areaOf()
    if (!from || !area) return
    event.preventDefault()
    const size = { width: area.clientWidth, height: area.clientHeight }
    const fixedHeight = latest.current.freePlace?.height ?? null
    const zIndex = latest.current.placement?.zIndex ?? 20
    const at = (dx: number, dy: number): SidePlace => {
      const next = resized(from, edge, dx, dy, size)
      return next.height === null && fixedHeight !== null ? { ...next, height: from.height } : next
    }
    follow(event, 0, at, (next) => applyFree(next, zIndex), false)
  }

  const onReset = (): void => {
    if (latest.current.isNarrow || latest.current.placement?.back) return
    latest.current.onResetFree()
  }

  return { frame, onMoveStart, onResizeStart, onReset }
}
