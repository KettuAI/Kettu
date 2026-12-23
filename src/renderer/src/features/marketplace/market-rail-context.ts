// Responsive breakpoint store and React context for the Marketplace section rail:
// wide (>= 1320 px: 224 px rail), compact (900..1319 px: 56 px icons), hidden (< 900 px: overlay).

import { createContext, useContext, useSyncExternalStore } from 'react'
import { create } from 'zustand'

export type MarketRailMode = 'wide' | 'compact' | 'hidden'

const WIDE_QUERY = '(min-width: 1320px)'
const COMPACT_QUERY = '(min-width: 900px)'

function readRailMode(): MarketRailMode {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return 'wide'
  if (window.matchMedia(WIDE_QUERY).matches) return 'wide'
  if (window.matchMedia(COMPACT_QUERY).matches) return 'compact'
  return 'hidden'
}

function subscribeRailMode(onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {}
  const wide = window.matchMedia(WIDE_QUERY)
  const compact = window.matchMedia(COMPACT_QUERY)
  wide.addEventListener('change', onChange)
  compact.addEventListener('change', onChange)
  return () => {
    wide.removeEventListener('change', onChange)
    compact.removeEventListener('change', onChange)
  }
}

/** Wide (>= 1320 px: 224 px rail), compact (900..1319 px: 56 px icons), or hidden (< 900 px). */
export function useMarketRailMode(): MarketRailMode {
  return useSyncExternalStore(subscribeRailMode, readRailMode, () => 'wide')
}

/** Whether the drawer covers the page, for the theme notice that floats outside the Marketplace. */
export const useMarketDrawerStore = create<{ open: boolean }>()(() => ({ open: false }))

export interface MarketRailContextValue {
  mode: MarketRailMode
  drawerOpen: boolean
  openDrawer: (options?: { focusSearch?: boolean }) => void
  closeDrawer: () => void
  /** Puts the cursor in the rail's search field, wherever the window's width has it. */
  focusSearch: () => void
  /** Taken by the rail, which has the field. */
  onFocusSearch: (focus: () => void) => () => void
}

export const MarketRailContext = createContext<MarketRailContextValue>({
  mode: 'wide',
  drawerOpen: false,
  openDrawer: () => {},
  closeDrawer: () => {},
  focusSearch: () => {},
  onFocusSearch: () => () => {},
})

export function useMarketRailContext(): MarketRailContextValue {
  return useContext(MarketRailContext)
}
