import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { isFastModeOption, namedEffortLevel } from '@shared/effort'
import type { ConfigOption } from '@shared/thread'

/**
 * The names the model menus and their buttons show for an agent's options, in the interface's
 * language where Kettu knows them, else the agent's own. Only for showing: what is stored, sent or
 * searched keeps the agent's names.
 */
export function useOptionNames() {
  const { t } = useTranslation('composer')
  return useMemo(
    () => ({
      effort: t('controls.effort'),
      level: (level: { value: string; name: string }): string => {
        const known = namedEffortLevel(level)
        return known ? t(`controls.effortLevels.${known}`) : level.name
      },
      option: (option: Pick<ConfigOption, 'id' | 'category' | 'name'>): string =>
        isFastModeOption(option) ? t('controls.fastMode') : option.name,
    }),
    [t],
  )
}
