import { create } from 'zustand'
import { useMarketplaceCatalogOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { useSettingsStore } from '@renderer/stores/settings'
import { sharedAddressOf } from './published-keys'

/** How many links were opened, so the same one opened again looks its listing up again. */
export const useLinkOpens = create<{ count: number }>(() => ({ count: 0 }))

/** Whether a link's page may ask kettu.sh nothing yet: the catalog is off, or not known to be on. */
export function useLinkHeld(item: string | null): boolean {
  const catalogOff = useMarketplaceCatalogOffHere()
  const loaded = useSettingsStore((s) => s.loaded)
  return item !== null && sharedAddressOf(item) !== null && (catalogOff || !loaded)
}
