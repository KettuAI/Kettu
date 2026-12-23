// Read by every small part, published pages' own included, so this imports no store of the app's.

import { createContext, useContext } from 'react'
import type { ProtectedSurfaceKind } from '@renderer/lib/protected-surface-core'

export type ProtectedHostSurfaceMode = 'inline' | 'elevated' | 'overlay'

export const ProtectedPortalContext = createContext<HTMLElement | null>(null)
export const ProtectedHostModeContext = createContext<ProtectedHostSurfaceMode | null>(null)

export function useProtectedContainer(): HTMLElement | null {
  return useContext(ProtectedPortalContext)
}

export function useProtectedHostMode(): ProtectedHostSurfaceMode | null {
  return useContext(ProtectedHostModeContext)
}

/** The trust surface the theme draws like everything else around it, or null outside one. */
export const TrustSurfaceContext = createContext<ProtectedSurfaceKind | null>(null)

export function useTrustSurface(): ProtectedSurfaceKind | null {
  return useContext(TrustSurfaceContext)
}
