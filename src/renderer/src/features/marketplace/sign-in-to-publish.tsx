// The centered dialog that asks a signed-out visitor to sign in before they publish.

import {
  Cancel01Icon,
  ChartIncreaseIcon,
  Globe02Icon,
  LockIcon,
  Upload01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Dialog, DialogContent } from '@renderer/components/ui/dialog'

/** Centered dialog shown when a signed-out user chooses to publish. */
export function SignInToPublishDialog({
  open,
  onOpenChange,
  onSignIn,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onSignIn: () => void
}) {
  const { t } = useTranslation('marketplace')
  const { t: tc } = useTranslation('common')

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false} className="mx-sheet">
        <div className="mx-sheet__head">
          <div className="mx-sheet__ic" aria-hidden="true">
            <Icon icon={Upload01Icon} size={20} />
          </div>
          <div className="mx-sheet__head-text">
            <h2>{t('publishGate.title')}</h2>
            <small>{t('publishGate.subtitle')}</small>
          </div>
          <Button
            size="sm"
            variant="ghost"
            className="mx-sheet__close"
            aria-label={tc('actions.close')}
            icon={<Icon icon={Cancel01Icon} size={15} />}
            onClick={() => onOpenChange(false)}
          />
        </div>
        <div className="mx-sheet__body">
          <div className="mx-sheet-list">
            <div className="mx-sheet-li">
              <span className="mx-sheet-li__ic" aria-hidden="true">
                <Icon icon={Globe02Icon} size={16} />
              </span>
              <div>
                <div className="mx-sheet-li__t">{t('publishGate.shareTitle')}</div>
                <div className="mx-sheet-li__s">{t('publishGate.shareDesc')}</div>
              </div>
            </div>
            <div className="mx-sheet-li">
              <span className="mx-sheet-li__ic" aria-hidden="true">
                <Icon icon={LockIcon} size={16} />
              </span>
              <div>
                <div className="mx-sheet-li__t">{t('publishGate.privateTitle')}</div>
                <div className="mx-sheet-li__s">{t('publishGate.privateDesc')}</div>
              </div>
            </div>
            <div className="mx-sheet-li">
              <span className="mx-sheet-li__ic" aria-hidden="true">
                <Icon icon={ChartIncreaseIcon} size={16} />
              </span>
              <div>
                <div className="mx-sheet-li__t">{t('publishGate.statsTitle')}</div>
                <div className="mx-sheet-li__s">{t('publishGate.statsDesc')}</div>
              </div>
            </div>
          </div>
        </div>
        <div className="mx-sheet__foot">
          <Button size="sm" variant="secondary" onClick={() => onOpenChange(false)}>
            {t('publishGate.notNow')}
          </Button>
          <Button size="sm" variant="primary" onClick={onSignIn}>
            {t('publishGate.signIn')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
