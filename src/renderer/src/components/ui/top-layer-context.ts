import { createContext, useContext } from 'react'

// Identifies the enclosing host modal's top-layer entry so inline trust surfaces and non-modal
// popovers rendered inside a modal stack above that modal without overtaking newer modals.
export const HostModalLayerContext = createContext<string | null>(null)

export function useHostModalLayerId(): string | null {
  return useContext(HostModalLayerContext)
}
