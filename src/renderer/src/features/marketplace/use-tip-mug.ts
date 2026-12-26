// The mug on a page: React holds the places it is drawn in, and the painter fills them.

import { useEffect, useLayoutEffect, useRef, type FocusEvent, type RefObject } from 'react'
import { currentLocale } from '@renderer/lib/i18n'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { TipMugPainter, type MugView } from './tip-mug'

export interface MugPlaces {
  /** What the mug belongs to: it wakes when the pointer or the focus is on it. */
  host: RefObject<HTMLDivElement | null>
  canvas: RefObject<HTMLCanvasElement | null>
  /** Where the number of coins in the mug is written as they land. */
  count: RefObject<HTMLElement | null>
  wakes: {
    onPointerEnter: (event: { pointerType: string }) => void
    onPointerLeave: () => void
    onFocus: (event: FocusEvent) => void
    onBlur: () => void
  }
}

export function useTipMug(view: MugView, value: number, pour = false): MugPlaces {
  const host = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const count = useRef<HTMLElement>(null)
  const painter = useRef<TipMugPainter | null>(null)
  const first = useRef({ value, pour })

  // Before the first paint, so the number is there from the start.
  useLayoutEffect(() => {
    const place = canvas.current
    if (!place) return
    const locale = currentLocale()
    const mug = new TipMugPainter(place, {
      view,
      ...first.current,
      calm: prefersReducedMotion,
      onCount: (points) => {
        if (count.current) count.current.textContent = points.toLocaleString(locale)
      },
      onNight: (part) => host.current?.style.setProperty('--night', part.toFixed(3)),
    })
    painter.current = mug
    const sizes = new ResizeObserver(() => mug.resize())
    sizes.observe(place)
    const themes = new MutationObserver(() => mug.resize())
    themes.observe(document.documentElement, { attributeFilter: ['data-theme'] })
    return () => {
      painter.current = null
      sizes.disconnect()
      themes.disconnect()
      mug.destroy()
    }
  }, [view])

  useEffect(() => painter.current?.set(value), [value])

  return {
    host,
    canvas,
    count,
    wakes: {
      onPointerEnter: (event) => {
        if (event.pointerType !== 'touch') painter.current?.hover(true)
      },
      onPointerLeave: () => painter.current?.hover(false),
      onFocus: (event) => {
        if (event.target.matches(':focus-visible')) painter.current?.hover(true)
      },
      onBlur: () => painter.current?.hover(false),
    },
  }
}
