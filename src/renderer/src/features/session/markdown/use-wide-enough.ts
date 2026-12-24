import { useEffect, useState } from 'react'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'

/** Whether `box` is at least `width` pixels wide, watched only while `watch`. */
export function useWideEnough(box: HTMLElement | null, width: number, watch = true): boolean {
  const [wide, setWide] = useState(false)
  useEffect(() => {
    if (!box || !watch) return
    const sync = () => setWide(box.clientWidth >= width)
    const resizeDefer = createShellResizeDeferrer(box, sync)
    const observer = new ResizeObserver(() => {
      if (resizeDefer.defer()) return
      sync()
    })
    observer.observe(box)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [box, width, watch])
  return watch && wide
}
