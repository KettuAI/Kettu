import type { TFunction } from 'i18next'
import type { MenuItem } from '@renderer/components/affect/app-shell'
import type { FitMode } from '@renderer/stores/artifact-viewer'

const MODES: FitMode[] = ['auto', 'screen', 'width', 'actual']

/** The ways an opened or presented frame can be sized, as a menu's items. */
export function fitItems(
  value: FitMode,
  onChange: (fit: FitMode) => void,
  t: TFunction<'artifacts'>,
): MenuItem[] {
  return MODES.map((mode, i) => ({
    label: t(`reading.fit.${mode}`),
    checked: mode === value,
    divider: i === 1,
    onSelect: () => onChange(mode),
  }))
}
