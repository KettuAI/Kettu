import { createContext, useContext } from 'react'

export type ProtectedHostSurfaceMode = 'inline' | 'elevated' | 'overlay'

export const ProtectedPortalContext = createContext<HTMLElement | null>(null)
export const ProtectedHostModeContext = createContext<ProtectedHostSurfaceMode | null>(null)

export function useProtectedContainer(): HTMLElement | null {
  return useContext(ProtectedPortalContext)
}

export function useProtectedHostMode(): ProtectedHostSurfaceMode | null {
  return useContext(ProtectedHostModeContext)
}
