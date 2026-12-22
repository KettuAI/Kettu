import { DEFAULT_UI_SIZE } from '@shared/settings'
import { useSettingsStore } from '@renderer/stores/settings-store'

/**
 * How much larger interface text is than its 13 px default, as `--ui-scale` is in the styles.
 * Code that places rows by a fixed height multiplies it by this, unrounded, as the styles do.
 */
export function uiScale(): number {
  return useSettingsStore.getState().settings.appearance.uiSize / DEFAULT_UI_SIZE
}

export function useUiScale(): number {
  return useSettingsStore((s) => s.settings.appearance.uiSize / DEFAULT_UI_SIZE)
}

/** From an Activity bar button to the edge of the bar's column, where its tooltip starts. */
export function barTipOffset(): number {
  return 8 * uiScale()
}
