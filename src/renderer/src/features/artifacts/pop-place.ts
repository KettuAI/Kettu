// Where a popover opens beside what it is about, how it repositions during scroll, and the key
// that sends from it.

import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import {
  computePopPlacement,
  computeSafeX,
  pointBox,
  unionRects,
  intersectRect,
  offscreenEdge,
  type Box,
  type OffscreenEdge,
  type PlacementSide,
  type PopPlacementInput,
  type PopPlacementResult,
  type Rect,
  type SafeXBounds,
  type SafeXInput,
  type SideCardDock,
  type SideCardFootprint,
} from '@shared/artifact-pop-place'
import { isMod } from '@renderer/lib/platform'
import { useShell } from './viewer-shell-context'

export {
  computePopPlacement,
  computeSafeX,
  intersectRect,
  offscreenEdge,
  pointBox,
  unionRects,
  type Box,
  type OffscreenEdge,
  type PlacementSide,
  type PopPlacementInput,
  type PopPlacementResult,
  type Rect,
  type SafeXBounds,
  type SafeXInput,
  type SideCardDock,
  type SideCardFootprint,
}

/** Live anchor source that pushes scroll/resize updates without forcing parent re-renders. */
export interface LiveAnchor {
  get: () => { box: Rect | null; clip: Rect | null } | null
  subscribe: (listener: () => void) => () => void
  onHostLayout?: () => void
}

/**
 * Places `popover` beside `at` (or dynamically beside `live` when tracking scroll inside an iframe),
 * or in the area's middle without one. Writes geometry directly to the DOM element and marks it
 * `data-placed`; returns the current `offscreen` edge only when it transitions so scrolling stays
 * free of React re-renders.
 */
export function usePopPlace(
  popover: RefObject<HTMLElement | null>,
  at: Rect | null,
  width: number,
  /** Off where the popover is laid out by what holds it. */
  enabled = true,
  options?: {
    clip?: Rect | null
    live?: LiveAnchor | null
  },
): OffscreenEdge | null {
  const { tier, insets, cards } = useShell()
  const clip = options?.clip ?? null
  const live = options?.live ?? null
  const [offscreen, setOffscreen] = useState<OffscreenEdge | null>(null)
  const offscreenRef = useRef<OffscreenEdge | null>(null)
  const key = at ? `${at.left},${at.top},${at.right},${at.bottom}` : ''
  const clipKey = clip ? `${clip.left},${clip.top},${clip.right},${clip.bottom}` : ''

  useLayoutEffect(() => {
    if (!enabled) {
      if (offscreenRef.current !== null) {
        offscreenRef.current = null
        setOffscreen(null)
      }
      return
    }
    const el = popover.current
    const parent = el?.offsetParent as HTMLElement | null
    if (!el || !parent) return

    const update = (): void => {
      const area = parent.getBoundingClientRect()
      if (area.width <= 0 || area.height <= 0) return
      const height = el.offsetHeight
      // Cards may float over the stage (as over a canvas) or sit beside it (as beside a page);
      // read both the mounted card container (covering right.body and slots) and the shell's insets,
      // ignoring bottom-docked cards on narrow viewports.
      const leftCard = readCardFootprint(cards.left, 'left')
      const rightCard = readCardFootprint(cards.right, 'right')
      const safeX = computeSafeX({
        area,
        leftCard,
        rightCard,
        chrome: insets,
      })

      const liveState = live?.get() ?? null
      const activeBox = liveState?.box ?? at
      const activeClip = liveState?.clip ?? clip

      const localAnchor = activeBox
        ? {
            left: activeBox.left - area.left,
            right: activeBox.right - area.left,
            top: activeBox.top - area.top,
            bottom: activeBox.bottom - area.top,
          }
        : null
      const localClip = activeClip
        ? {
            left: activeClip.left - area.left,
            right: activeClip.right - area.left,
            top: activeClip.top - area.top,
            bottom: activeClip.bottom - area.top,
          }
        : null

      const placed = computePopPlacement({
        anchor: localAnchor,
        clip: localClip,
        area: { width: area.width, height: area.height },
        popover: { width, height },
        safeX,
        narrow: tier === 'narrow',
      })
      place(el, placed.left, placed.top, placed.width)
      if (placed.offscreen !== offscreenRef.current) {
        offscreenRef.current = placed.offscreen
        setOffscreen(placed.offscreen)
      }
    }

    update()

    let raf = 0
    const schedule = (): void => {
      if (raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        live?.onHostLayout?.()
        update()
      })
    }

    const unsubscribe = live ? live.subscribe(update) : null
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => schedule()) : null
    resizeObserver?.observe(el)
    resizeObserver?.observe(parent)
    if (cards.left) resizeObserver?.observe(cards.left)
    if (cards.right) resizeObserver?.observe(cards.right)
    window.addEventListener('resize', schedule, { passive: true })
    window.addEventListener('scroll', schedule, { capture: true, passive: true })

    return () => {
      if (raf) cancelAnimationFrame(raf)
      unsubscribe?.()
      resizeObserver?.disconnect()
      window.removeEventListener('resize', schedule)
      window.removeEventListener('scroll', schedule, true)
    }
    // `key` and `clipKey` capture static box coordinates; `live` drives dynamic updates directly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, clipKey, live, tier, insets.left, insets.right, cards.left, cards.right, width, enabled])

  return enabled ? offscreen : null
}

function readCardFootprint(
  el: HTMLElement | null,
  fallbackSide: 'left' | 'right',
): SideCardFootprint | null {
  if (!el) return null
  const rawSide = el.dataset.side ?? el.closest<HTMLElement>('[data-side]')?.dataset.side
  const side: SideCardDock =
    rawSide === 'left' || rawSide === 'right' || rawSide === 'bottom' ? rawSide : fallbackSide
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return null
  return { rect, side }
}

function place(el: HTMLElement, left: number, top: number, width: number): void {
  const evenW = Math.round(width) - (Math.round(width) % 2)
  el.style.setProperty('left', `${Math.round(left)}px`)
  el.style.setProperty('top', `${Math.round(top)}px`)
  el.style.setProperty('width', `${evenW}px`)
  el.setAttribute('data-placed', '')
}

/** Mod+Enter, outside an IME's composition. */
export function sendKey(event: React.KeyboardEvent): boolean {
  return (
    event.key === 'Enter' &&
    isMod(event.nativeEvent) &&
    !event.nativeEvent.isComposing &&
    event.keyCode !== 229
  )
}
