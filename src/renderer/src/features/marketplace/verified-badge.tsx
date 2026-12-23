import { CheckmarkBadge01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'

/** Blue verified check shown after a verified publisher's name. */
export function VerifiedBadge({ size = 14 }: { size?: number }) {
  const { t } = useTranslation('marketplace')
  const label = t('itemPage.verifiedPublisher')
  return (
    <span className="mx-ok" title={label} aria-label={label}>
      <Icon icon={CheckmarkBadge01Icon} size={size} />
    </span>
  )
}
