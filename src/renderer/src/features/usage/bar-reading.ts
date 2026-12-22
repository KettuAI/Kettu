import { useState, type PointerEvent } from 'react'

export interface BarReading {
  /** The bar under the pointer, null when it is elsewhere. */
  at: number | null
  onPointerMove: (event: PointerEvent<HTMLElement>) => void
  onPointerLeave: () => void
}

/** Follows the pointer over `count` bars of one width. */
export function useBarReading(count: number): BarReading {
  const [at, setAt] = useState<number | null>(null)
  return {
    // A new range can bring fewer bars while one is read.
    at: at !== null && at < count ? at : null,
    onPointerMove: (event) => {
      const box = event.currentTarget.getBoundingClientRect()
      if (box.width <= 0) return
      const slot = Math.floor(((event.clientX - box.left) / box.width) * count)
      setAt(Math.max(0, Math.min(count - 1, slot)))
    },
    onPointerLeave: () => setAt(null),
  }
}
