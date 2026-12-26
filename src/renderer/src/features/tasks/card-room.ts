import { createContext, useContext, useLayoutEffect, useRef, useState, type RefObject } from 'react'

/** In tall windows, pinned cards can take up to this share of the step pane. */
const ZONE_SHARE = 0.52
/** Comfortable height for a review card (header, scrollable body + feedback box, pinned actions). */
const ZONE_PREFERRED = 340
/** Room kept for the conversation before shrinking it further in very short windows. */
const CONVERSATION_MIN = 110
/** Minimum room claimed for pinned cards so header, scrollable body, and footer buttons never clip. */
const ZONE_FLOOR = 240
/** The zone's own padding and border around its cards. */
const ZONE_FRAME = 21

/** The height a card pinned above a conversation may take; null where the page scrolls instead. */
export const CardRoomContext = createContext<number | null>(null)

export function useCardRoom(): number | null {
  return useContext(CardRoomContext)
}

/**
 * Measures the pane around the pinned cards. When vertical space is tight, the conversation below
 * shrinks first so the card keeps its scrollable body and pinned footer buttons reachable even at
 * the window's minimum height. Returned in pixels because elevated cards render outside the pane.
 */
export function useZoneRoom(): {
  ref: RefObject<HTMLDivElement | null>
  max: number | undefined
  room: number | null
} {
  const ref = useRef<HTMLDivElement>(null)
  const [pane, setPane] = useState(0)
  useLayoutEffect(() => {
    const parent = ref.current?.parentElement
    if (!parent || typeof ResizeObserver === 'undefined') return
    const measure = () => setPane(parent.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(parent)
    return () => observer.disconnect()
  }, [])
  if (pane === 0) return { ref, max: undefined, room: null }
  const target = Math.max(
    pane * ZONE_SHARE,
    Math.min(Math.max(pane - CONVERSATION_MIN, ZONE_FLOOR), ZONE_PREFERRED),
  )
  const max = Math.round(Math.min(pane, target))
  return { ref, max, room: Math.max(0, max - ZONE_FRAME) }
}
