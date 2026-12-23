// Which entries of a "No proxy for" list are written as an address range but name none.

import { useTranslation } from 'react-i18next'
import { wrongBypassRanges } from '@shared/proxy-bypass'

/** Mounted while the field shows, so a screen reader hears each change of its text. */
export function BypassNote({
  id,
  list,
  className = 'k-subnote',
}: {
  id: string
  list: string
  className?: string
}) {
  const { t } = useTranslation('settings')
  const wrong = wrongBypassRanges(list)
  return (
    <p id={id} role="status" className={className} data-invalid={wrong.length > 0 || undefined}>
      {wrong.length > 0 && t('advanced.proxy.wrongRanges', { entries: wrong.join(', ') })}
    </p>
  )
}
