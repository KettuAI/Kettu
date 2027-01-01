import { startTransition, useEffect, useState } from 'react'

/**
 * Whether the first frame has been on screen for `ms`, for a part of the view that can follow it.
 * Null while nothing waits for that.
 */
export function useShownFor(ms: number | null): boolean {
  const [shown, setShown] = useState(false)
  useEffect(() => {
    if (shown || ms === null) return
    let timer = 0
    const frame = requestAnimationFrame(() => {
      timer = window.setTimeout(() => startTransition(() => setShown(true)), ms)
    })
    return () => {
      cancelAnimationFrame(frame)
      window.clearTimeout(timer)
    }
  }, [shown, ms])
  return shown
}
