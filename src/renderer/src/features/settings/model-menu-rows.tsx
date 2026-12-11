// Settings › Agents › Model menu: global default for how many models appear directly in the menu.

import { useTranslation } from 'react-i18next'
import {
  DEFAULT_MODEL_MENU_VISIBLE_COUNT,
  MODEL_MENU_VISIBLE_COUNTS,
  type ModelMenuVisibleCount,
} from '@shared/settings'
import { useHostScope } from '@renderer/stores/host-scope'
import { SettingSelect } from './controls'
import { useApply } from './use-apply'

export function ModelMenuCountControl() {
  const { t } = useTranslation('settings')
  const { useSettingsStore } = useHostScope()
  const [apply] = useApply()
  const count = useSettingsStore(
    (s) => s.settings.modelMenu?.visibleCount ?? DEFAULT_MODEL_MENU_VISIBLE_COUNT,
  )

  return (
    <SettingSelect
      label={t('agents.modelMenu.count.name')}
      value={String(count)}
      options={MODEL_MENU_VISIBLE_COUNTS.map((n) => ({
        value: String(n),
        label: t('agents.modelMenu.countOption', { count: n }),
      }))}
      onChange={(val) => {
        apply({ modelMenu: { visibleCount: Number(val) as ModelMenuVisibleCount } })
      }}
    />
  )
}
