import { createContext, useContext } from 'react'

/** Where a side chat is shown: floating over the session, in its side panel, or in its own window. */
export type SidePlaceKind = 'float' | 'panel' | 'window'

/** The side chat a component is in, shown beside the session it belongs to. */
export interface SideChat {
  sideId: string
  /** The session it was asked beside. */
  mainId: string
  place: SidePlaceKind
}

export const SideChatContext = createContext<SideChat | null>(null)

/** The side chat around a component; null outside a side chat's window. */
export const useSideChat = (): SideChat | null => useContext(SideChatContext)
