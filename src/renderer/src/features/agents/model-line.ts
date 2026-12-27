import type { ModelLine } from '@shared/model-line'
import { useSettingsStore } from '@renderer/stores/settings'

/** How the user has a model read in one line, on this computer. */
export const useModelLine = (): ModelLine =>
  useSettingsStore((s) => s.settings.appearance.modelLine)
