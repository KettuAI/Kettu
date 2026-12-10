import { useEffect, useState, type RefObject } from 'react'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { railDensity, type RailDensity } from './rail'

export interface RailBox {
  height: number
  density: RailDensity
}

/**
 * Measures the viewport's height and the outline rail's density for the thread column's left
 * gutter, re-measuring whenever the viewport, its slot or the content column resizes.
 */
export function useRailBox(
  viewport: RefObject<HTMLElement | null>,
  content: RefObject<HTMLElement | null>,
): RailBox {
  const [box, setBox] = useState<RailBox>({ height: 0, density: 'compact' })
  useEffect(() => {
    const view = viewport.current
    const column = content.current
    if (!view || !column) return
    const slot = column.parentElement
    const measure = (): void => {
      const inset = Number.parseFloat(getComputedStyle(column).paddingLeft) || 0
      // Compute layout left from the slot's un-transformed width so floating board glides do not
      // skew the reading, and observe the slot so padding-right changes trigger re-measurement.
      let columnLeft: number
      if (slot && slot !== view) {
        const slotStyle = getComputedStyle(slot)
        const padLeft = Number.parseFloat(slotStyle.paddingLeft) || 0
        const padRight = Number.parseFloat(slotStyle.paddingRight) || 0
        const available = Math.max(0, slot.clientWidth - padLeft - padRight)
        columnLeft = padLeft + Math.max(0, (available - column.offsetWidth) / 2)
      } else {
        columnLeft = column.getBoundingClientRect().left - view.getBoundingClientRect().left
      }
      const next: RailBox = {
        height: view.clientHeight,
        density: railDensity(columnLeft, inset),
      }
      setBox((current) =>
        current.height === next.height && current.density === next.density ? current : next,
      )
    }
    measure()
    const resizeDefer = createShellResizeDeferrer(view, measure)
    const observer = new ResizeObserver(() => {
      if (resizeDefer.defer()) return
      measure()
    })
    observer.observe(view)
    observer.observe(column)
    if (slot && slot !== view) observer.observe(slot)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [viewport, content])
  return box
}
