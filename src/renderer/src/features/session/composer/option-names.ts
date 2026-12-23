import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { isFastModeOption } from '@shared/effort'
import type { ConfigOption } from '@shared/thread'

/**
 * The names the model menus and their buttons show for an agent's options, in the interface's
 * language where Kettu knows them, else the agent's own. Only for showing: what is stored, sent or
 * searched keeps the agent's names. The effort levels themselves (Low, High, Max) are never
 * translated, so they read as they do in the agent's own CLI and docs.
 */
export function useOptionNames() {
  const { t } = useTranslation('composer')
  return useMemo(
    () => ({
      effort: t('controls.effort'),
      option: (option: Pick<ConfigOption, 'id' | 'category' | 'name'>): string =>
        isFastModeOption(option) ? t('controls.fastMode') : option.name,
    }),
    [t],
  )
}
