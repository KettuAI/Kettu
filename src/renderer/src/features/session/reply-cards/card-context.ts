import { createContext, useContext } from 'react'
import type { CardMemory, CardValue } from '@renderer/stores/reply-cards'

export interface CardPlace {
  /** The session the card's reply belongs to; null outside a reply, where nothing can be sent. */
  sessionId: string | null
  entryId: string | null
  /** The room for the card's content, in pixels at the interface's normal size. */
  width: number
  narrow: boolean
  /** In the dialog, where a picture takes the height it can get. */
  large: boolean
  /** The interface's size: a pixel of the layout is this many on screen. */
  scale: number
  /** How wide a text is drawn, in the same pixels as `width`. */
  measure: (text: string, size?: number, weight?: number) => number
  /** The page that draws a card which is only shown, not installed. */
  page: string | null
  memory: CardMemory
  remember: (change: Partial<CardMemory>) => void
  keep: (options: { value: unknown; title: string; done: boolean; userInitiated: boolean }) => void
  /** Sends `text` as the user's message; the card folds to `shown`, or stays as it is for null. */
  send: (
    text: string,
    shown: string | null,
    deliveredValues?: Readonly<Record<string, CardValue>>,
  ) => void
}

export const CardContext = createContext<CardPlace | null>(null)

export function useCard(): CardPlace {
  const place = useContext(CardContext)
  if (!place) throw new Error('A card part is drawn outside a card')
  return place
}
