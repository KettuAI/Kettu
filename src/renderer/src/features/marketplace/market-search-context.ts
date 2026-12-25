// The search field in the title row, for a page that sends the user there.

import { createContext, useContext } from 'react'

export interface MarketSearchContextValue {
  /** Puts the cursor in the field, wherever the window's width has it. */
  focusSearch: () => void
}

export const MarketSearchContext = createContext<MarketSearchContextValue>({
  focusSearch: () => {},
})

export function useMarketSearch(): MarketSearchContextValue {
  return useContext(MarketSearchContext)
}
