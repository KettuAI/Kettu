import { useEffect, useState } from 'react'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'

/** Whether `box` is at least `width` pixels wide, watched only while `watch`. */
export function useWideEnough(box: HTMLElement | null, width: number, watch = true): boolean {
  const [wide, setWide] = useState(false)
  useEffect(() => {
    if (!box || !watch) return
    const sync = (inlineWidth?: number) => setWide((inlineWidth ?? box.clientWidth) >= width)
    const resizeDefer = createShellResizeDeferrer(box, () => sync())
    const observer = new ResizeObserver((entries) => {
      if (resizeDefer.defer()) return
      const entry = entries[entries.length - 1]
      const inlineWidth = entry?.contentBoxSize?.[0]?.inlineSize ?? entry?.contentRect.width
      sync(inlineWidth)
    })
    observer.observe(box)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [box, width, watch])
  return watch && wide
}
