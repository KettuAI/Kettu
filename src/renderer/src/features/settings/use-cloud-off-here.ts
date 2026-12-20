import { marketplaceCatalogEnabled } from '@shared/settings'
import { useHostScope } from '@renderer/stores/host-scope'

/** Whether the host shown by the current host scope has Kettu's cloud services turned off. */
export function useCloudOffHere(): boolean {
  return useHostScope().useSettingsStore((s) => !s.settings.cloud.enabled)
}

/**
 * Whether the host shown by the current host scope has Kettu's public Marketplace catalog turned
 * off (Local mode with the anonymous catalog toggle off).
 */
export function useMarketplaceCatalogOffHere(): boolean {
  return useHostScope().useSettingsStore((s) => !marketplaceCatalogEnabled(s.settings.cloud))
}
