import { useTranslation } from 'react-i18next'
import { routineHoldOf } from '@shared/routine-hold'
import type { Routine } from '@shared/routines'

/** Why a Routine's runs go no further than the turn that asked for it; null for the owner's own. */
export function useHoldText(routine: Pick<Routine, 'hold' | 'startedOutside'>): string | null {
  const { t, i18n } = useTranslation('routines')
  const hold = routineHoldOf(routine)
  if (!hold || (!hold.outside && hold.level === 'full')) return null
  return [
    t(hold.outside ? 'permission.held.outside' : 'permission.held.chat'),
    t(`permission.held.${hold.level}`),
    t('permission.held.own'),
  ].join(i18n.language.startsWith('zh') ? '' : ' ')
}
