// Where a diagram's page lies in its view: fitted when it opens, then moved by the wheel, a drag
// and the zoom buttons, in the app and on the published page alike.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { countCards, roomBeside, type SideCards } from '@shared/artifact-fit'
import { reveal } from '@shared/artifact-sight'
import type { Box } from '@shared/diagram/format'
import {
  between,
  fitBox,
  stepZoom,
  zoomAt,
  type Camera,
  type Size,
} from '@renderer/features/artifacts/camera'
import { sideRoom } from '@renderer/features/artifacts/viewer-shell-context'
import { prefersReducedMotionDom } from '@renderer/components/control/motion'

export interface Insets {
  top: number
  bottom: number
  left: number
  right: number
}

const GLIDE_MS = 260
const easeOut = (t: number): number => 1 - (1 - t) ** 3

function rect(box: Box) {
  return { x: box.x, y: box.y, width: box.w, height: box.h }
}

export interface DiagramCamera {
  camera: Camera | null
  size: Size | null
  fit: () => void
  zoomStep: (direction: 1 | -1) => void
  /** Zooms to `z` about the view's middle. */
  zoomTo: (z: number) => void
  /** Brings a box into sight, moving no more than it takes. */
  show: (box: Box) => void
  /** Moves sideways at the same zoom, as something comes to lie over the view; a view on its way stays its course. */
  slide: (dx: number, ms: number, ease: (t: number) => number) => void
  pan: (dx: number, dy: number) => void
  /** Zooms by a factor about a point of the view, as a wheel or two fingers do. */
  zoomBy: (factor: number, sx: number, sy: number) => void
}

/**
 * `insets` is what lies over the view, which a fit and a reveal keep clear of; the view does not
 * move as they change. `page` names what is shown: another page is fitted afresh, or comes back where it was left. A
 * view that changes its size fits again while nobody has moved it. With `open`, the cards beside the
 * view, that is the way it was last fitted: the cards open then count, whatever opens or closes since.
 */
export function useDiagramCamera(
  view: HTMLElement | null,
  page: string,
  bounds: Box | null,
  insets: Insets,
  /** The user moved the view themselves. */
  onMoved?: () => void,
  open: SideCards | null = null,
): DiagramCamera {
  const [size, setSize] = useState<Size | null>(null)
  const [camera, setCamera] = useState<Camera | null>(null)
  const now = useRef<Camera | null>(null)
  const fitted = useRef(true)
  /** The cards the last fit counted. */
  const counted = useRef<SideCards | null>(null)
  const kept = useRef(
    new Map<string, { camera: Camera; fitted: boolean; cards: SideCards | null }>(),
  )
  const frame = useRef(0)
  const at = useRef({ page, bounds, insets, size, onMoved, open })
  useLayoutEffect(() => {
    at.current = { page, bounds, insets, size, onMoved, open }
  })

  const place = useCallback((next: Camera) => {
    now.current = next
    const was = { fitted: fitted.current, cards: counted.current }
    kept.current.set(at.current.page, { camera: next, ...was })
    setCamera(next)
  }, [])
  // The camera of a fit that counts the cards open now, or those `last` counted.
  const fitting = useCallback((last: SideCards | null = null): Camera | null => {
    const { bounds: box, insets: room, size: view, open: cards } = at.current
    if (!box || !view || view.width <= 0) return null
    counted.current = cards && countCards(last, cards)
    const { left, right } = counted.current
      ? roomBeside(counted.current, sideRoom(view.width))
      : room
    return fitBox(rect(box), view, room.top, room.bottom, left, right)
  }, [])
  const glide = useCallback(
    (to: Camera, ms = GLIDE_MS, ease = easeOut) => {
      cancelAnimationFrame(frame.current)
      frame.current = 0
      const from = now.current
      const view = at.current.size
      if (!from || !view || prefersReducedMotionDom()) return place(to)
      const start = performance.now()
      const step = (time: number): void => {
        const t = Math.min(1, Math.max(0, (time - start) / ms))
        place(t === 1 ? to : between(from, to, ease(t), view))
        frame.current = t < 1 ? requestAnimationFrame(step) : 0
      }
      frame.current = requestAnimationFrame(step)
    },
    [place],
  )
  useEffect(() => () => cancelAnimationFrame(frame.current), [])

  useLayoutEffect(() => {
    if (!view) return
    const read = (): void => setSize({ width: view.clientWidth, height: view.clientHeight })
    read()
    const observer = new ResizeObserver(read)
    observer.observe(view)
    return () => observer.disconnect()
  }, [view])

  const ready = bounds !== null && size !== null && size.width > 0
  const shown = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (!ready) return
    if (shown.current !== page) {
      shown.current = page
      cancelAnimationFrame(frame.current)
      frame.current = 0
      const left = kept.current.get(page)
      fitted.current = left?.fitted ?? true
      counted.current = left?.cards ?? null
      const next = left && !left.fitted ? left.camera : fitting(counted.current)
      if (next) place(next)
    } else if (fitted.current) {
      const next = fitting(counted.current)
      if (next) place(next)
    }
    // A new version that changes the page's bounds moves nothing the user looks at: only the size
    // of the view and the page do.
  }, [ready, page, size?.width, size?.height, fitting, place])
  const openLeft = open?.left ?? null
  useLayoutEffect(() => {
    if (!fitted.current || counted.current?.left !== null || openLeft === null) return
    const next = fitting(counted.current)
    if (next) place(next)
  }, [openLeft, fitting, place])

  const moved = useCallback(() => {
    cancelAnimationFrame(frame.current)
    frame.current = 0
    fitted.current = false
    at.current.onMoved?.()
  }, [])
  const pan = useCallback(
    (dx: number, dy: number) => {
      if (!now.current) return
      moved()
      place({ ...now.current, x: now.current.x + dx, y: now.current.y + dy })
    },
    [moved, place],
  )
  const zoomBy = useCallback(
    (factor: number, sx: number, sy: number) => {
      if (!now.current) return
      moved()
      place(zoomAt(now.current, now.current.z * factor, sx, sy))
    },
    [moved, place],
  )
  useEffect(() => {
    if (!view) return
    const onWheel = (event: WheelEvent): void => {
      if (!now.current) return
      event.preventDefault()
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? view.clientHeight : 1
      if (!event.ctrlKey && !event.metaKey) {
        return pan(-event.deltaX * unit, -event.deltaY * unit)
      }
      const box = view.getBoundingClientRect()
      const delta = Math.max(-50, Math.min(50, event.deltaY * unit))
      zoomBy(Math.exp(-delta * 0.01), event.clientX - box.left, event.clientY - box.top)
    }
    view.addEventListener('wheel', onWheel, { passive: false })
    return () => view.removeEventListener('wheel', onWheel)
  }, [view, pan, zoomBy])

  const zoomTo = useCallback(
    (z: number) => {
      const { size: view } = at.current
      if (!now.current || !view) return
      fitted.current = false
      glide(zoomAt(now.current, z, view.width / 2, view.height / 2))
    },
    [glide],
  )

  return {
    camera,
    size,
    fit: useCallback(() => {
      const next = fitting()
      fitted.current = true
      if (next) glide(next)
    }, [fitting, glide]),
    zoomStep: useCallback(
      (direction) => {
        if (now.current) zoomTo(stepZoom(now.current.z, direction))
      },
      [zoomTo],
    ),
    zoomTo,
    show: useCallback(
      (box) => {
        const { size: view } = at.current
        // The first camera is set as the page opens, before anything asks for a box of it.
        const from = now.current ?? fitting()
        if (!from || !view) return
        now.current = from
        const readable = from.z < 0.5 ? zoomAt(from, 0.8, view.width / 2, view.height / 2) : from
        // Into the part of the view nothing lies over.
        const { top, bottom, left, right } = at.current.insets
        const room = {
          width: Math.max(1, view.width - left - right),
          height: Math.max(1, view.height - top - bottom),
        }
        const inside = { z: readable.z, x: readable.x - left, y: readable.y - top }
        const to = reveal(inside, rect(box), room, Math.min(56, room.width / 8, room.height / 8))
        const next = { z: to.z, x: to.x + left, y: to.y + top }
        if (next.x === from.x && next.y === from.y && next.z === from.z) return
        fitted.current = false
        glide(next)
      },
      [fitting, glide],
    ),
    slide: useCallback(
      (dx, ms, ease) => {
        if (!now.current || frame.current !== 0) return
        fitted.current = false
        glide({ ...now.current, x: now.current.x + dx }, ms, ease)
      },
      [glide],
    ),
    pan,
    zoomBy,
  }
}
