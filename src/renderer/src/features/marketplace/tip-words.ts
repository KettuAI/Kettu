// How points and the people who gave them are said, the same wherever tips show.

import { useTranslation } from 'react-i18next'
import type { MarketPerson } from '@shared/market-people'
import { currentLocale } from '@renderer/lib/i18n'
import { daysBefore, mediumAgo, monthDay } from '@renderer/lib/format'

/** "5 points", as a count. */
export function usePointsWord(): (value: number) => string {
  const { t } = useTranslation('marketplace')
  return (value) =>
    t('market.tips.points', { count: value, value: value.toLocaleString(currentLocale()) })
}

/** Someone's name as others see it, or a word for someone who has none or gave without it. */
export function usePersonWord(): (person: MarketPerson | null) => string {
  const { t } = useTranslation('marketplace')
  return (person) =>
    person
      ? person.name || person.handle || t('market.person.someone')
      : t('market.person.anonymous')
}

/** When something was said or given: "2 h ago", "Yesterday", then the day; empty for no time. */
export function saidAt(at: string): string {
  const time = Date.parse(at)
  if (Number.isNaN(time)) return ''
  return daysBefore(time) > 1 ? monthDay(time) : mediumAgo(time)
}
