import type { ProtectedSurfaceKind } from '@renderer/lib/protected-surface-core'
import { useSettingsStore } from '@renderer/stores/settings'

/**
 * Whether a trust surface stays in the layer themes cannot reach. The notices of a theme's own
 * failure and the way back from it always do; the rest follow the theme unless the user says not.
 */
export function useIsolatesTrust(surface: ProtectedSurfaceKind): boolean {
  const kept = useSettingsStore((s) => s.settings.appearance.trustInKettuLook)
  return kept || surface === 'theme-recovery'
}
