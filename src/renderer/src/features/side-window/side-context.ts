import { createContext, useContext } from 'react'

/** The side chat a component is in, shown in the window of the session it belongs to. */
export interface SideChat {
  sideId: string
  /** The session it was asked beside. */
  mainId: string
}

export const SideChatContext = createContext<SideChat | null>(null)

/** The side chat around a component; null outside a side chat's window. */
export const useSideChat = (): SideChat | null => useContext(SideChatContext)
