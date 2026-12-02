import type { TokenUnit } from '@shared/settings'
import { useSettingsStore } from '@renderer/stores/settings-store'

/** How compact token and usage counts are abbreviated in this window. */
export function useTokenUnit(): TokenUnit {
  return useSettingsStore((s) => s.settings?.usage?.tokenUnit ?? 'locale')
}
