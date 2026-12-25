// A list read from the host every few seconds that could not be read, with another try. What was
// read before stays under it.

import { useTranslation } from 'react-i18next'
import { ItemAlert } from './item-frame'
import { MarketButton } from './market-ui'

/** How often what a server does now is read again while it shows. */
export const READ_AGAIN_MS = 5_000

export function ReadProblem({
  title,
  detail,
  retrying,
  onRetry,
}: {
  title: string
  detail: string
  retrying: boolean
  onRetry: () => void
}) {
  const { t } = useTranslation('marketplace')
  return (
    <ItemAlert title={title} line={detail}>
      <MarketButton disabled={retrying} onClick={onRetry}>
        {t('mcp.page.retry')}
      </MarketButton>
    </ItemAlert>
  )
}
