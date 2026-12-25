// The coin that stands for one point given to a publisher.

import { useTranslation } from 'react-i18next'
import coinSmall from '@renderer/assets/tips/coin-s.webp'
import { currentLocale } from '@renderer/lib/i18n'
import { shortNumber } from './market-numbers'

export function TipCoin() {
  return <img className="mkt-tip-coin" src={coinSmall} alt="" draggable={false} />
}

/** The points something was given, in the place of its installs. */
export function MarketTips({ value }: { value: number }) {
  const { t } = useTranslation('marketplace')
  if (value <= 0) return null
  const amount = t('market.tips.points', {
    count: value,
    value: value.toLocaleString(currentLocale()),
  })
  const said = t('market.count.tips', { amount })
  return (
    <span className="mkt-count" title={said} aria-label={said}>
      <TipCoin />
      {shortNumber(value)}
    </span>
  )
}
