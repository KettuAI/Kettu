import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/ui/button'

/** The answers to a job that would leave for an external Bot, in the lists of what waits. */
export function ExternalHandoffActs({
  always,
  busy,
  onAnswer,
}: {
  always: boolean
  busy: boolean
  onAnswer: (decision: 'allow_once' | 'allow_permanent' | 'decline') => void
}) {
  const { t } = useTranslation('bots')
  const act = { type: 'button', size: 'xs', disabled: busy } as const
  return (
    <>
      <Button {...act} onClick={() => onAnswer('allow_once')}>
        {t('targetAccess.handoffOnce')}
      </Button>
      {always && (
        <Button {...act} variant="outline" onClick={() => onAnswer('allow_permanent')}>
          {t('targetAccess.handoffAlways')}
        </Button>
      )}
      <Button {...act} variant="ghost" onClick={() => onAnswer('decline')}>
        {t('targetAccess.decline')}
      </Button>
    </>
  )
}
