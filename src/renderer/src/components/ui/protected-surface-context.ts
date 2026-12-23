import { createContext, useContext } from 'react'
import type { ProtectedSurfaceKind } from '@renderer/lib/protected-surface-core'
import { useSettingsStore } from '@renderer/stores/settings'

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

/**
 * Whether a trust surface stays in the layer themes cannot reach. The notices of a theme's own
 * failure and the way back from it always do; the rest follow the theme unless the user says not.
 */
export function useIsolatesTrust(surface: ProtectedSurfaceKind): boolean {
  const kept = useSettingsStore((s) => s.settings.appearance.trustInKettuLook)
  return kept || surface === 'theme-recovery'
}
