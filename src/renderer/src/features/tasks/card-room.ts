import { createContext, useContext, useLayoutEffect, useRef, useState, type RefObject } from 'react'

/** The part of the step's pane the pinned cards may take. */
const ZONE_SHARE = 0.46
/** What they leave the conversation in a low window: its composer and a few lines. */
const CONVERSATION_MIN = 160
/** A card's title, its buttons and a few lines between them; a low window gives the cards this. */
const ZONE_MIN = 280
/** The zone's own padding and border around its cards. */
const ZONE_FRAME = 21

/** The height a card pinned above a conversation may take; null where the page scrolls instead. */
export const CardRoomContext = createContext<number | null>(null)

export function useCardRoom(): number | null {
  return useContext(CardRoomContext)
}

/**
 * Measures the pane around the pinned cards. The room is in pixels, since a card kept in Kettu's
 * own look is drawn outside the pane, where a percentage of it means nothing.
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
  const max = Math.round(Math.max(pane * ZONE_SHARE, Math.min(pane - CONVERSATION_MIN, ZONE_MIN)))
  return { ref, max, room: max - ZONE_FRAME }
}
