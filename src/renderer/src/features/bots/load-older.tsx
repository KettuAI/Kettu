import { useEffect, useRef, useState } from 'react'
import { observeNearView } from '@renderer/features/session/media/near-view'

/** How long a page that failed to load waits before it is asked for again. */
const RETRY_MS = 10_000

/**
 * The end of a list with older entries: loads the next page as it comes near the view of its
 * `scroller`, and again while it stays there.
 */
export function LoadOlder({ load, scroller }: { load: () => Promise<void>; scroller: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const [turn, setTurn] = useState(0)
  useEffect(() => {
    const element = ref.current
    if (!element) return
    let retry: ReturnType<typeof setTimeout> | undefined
    let unobserve: (() => void) | null = null
    let live = true
    const stop = () => {
      unobserve?.()
      unobserve = null
    }
    const again = () => {
      if (live) setTurn((n) => n + 1)
    }
    unobserve = observeNearView(element, element.closest(scroller), () => {
      stop()
      load().then(again, () => {
        if (live) retry = setTimeout(again, RETRY_MS)
      })
    })
    return () => {
      live = false
      clearTimeout(retry)
      stop()
    }
  }, [load, scroller, turn])
  return <div ref={ref} aria-hidden className="h-px shrink-0" />
}
