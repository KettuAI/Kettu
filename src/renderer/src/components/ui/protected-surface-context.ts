import { createContext, useContext } from 'react'

export const ProtectedPortalContext = createContext<HTMLElement | null>(null)

export function useProtectedContainer(): HTMLElement | null {
  return useContext(ProtectedPortalContext)
}
