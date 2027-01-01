// What a Routine's page says when the session its runs went into is gone.

import { useTranslation } from 'react-i18next'
import { Alert02Icon } from '@hugeicons/core-free-icons'
import type { RoutineChanges, RoutineView } from '@shared/routines'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Notice } from './kit'

/** The session a Routine's runs went into is gone: why, and a way back to sessions of their own. */
export function TargetLostNotice({
  routine,
  save,
}: {
  routine: RoutineView
  save: (changes: RoutineChanges) => void
}) {
  const { t } = useTranslation('routines')
  if (!routine.targetLost) return null
  return (
    <Notice
      tone="amber"
      mark={<Icon icon={Alert02Icon} size={16} />}
      title={t('target.lostTitle')}
      action={
        <Button size="md" variant="secondary" onClick={() => save({ targetSessionId: null })}>
          {t('target.useNewSessions')}
        </Button>
      }
    >
      {t(`target.lost.${routine.targetLost.reason}`)}
    </Notice>
  )
}
