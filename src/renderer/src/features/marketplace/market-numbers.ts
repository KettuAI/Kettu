// How the Marketplace says a number and the computer it is on, and sets two sentences together.

import { useTranslation } from 'react-i18next'
import { currentLocale } from '@renderer/lib/i18n'
import { isMac } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { useMarketplaceScopeInfo } from './multi-host'

/** A number short enough for a card: 1,234, then 12.3k in English and 1.2 万 in Chinese. */
export function shortNumber(value: number, locale = currentLocale()): string {
  if (value < 10_000) return value.toLocaleString(locale)
  return new Intl.NumberFormat(locale, {
    notation: 'compact',
    maximumFractionDigits: 1,
  })
    .format(value)
    .replace(/(\d)([万億亿])/u, '$1 $2')
    .replace('K', 'k')
}

/** The computer a page is about, as it is said inside a sentence: "this Mac", or its name. */
export function useHereWord(): string {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const { allHosts } = useMarketplaceScopeInfo()
  if (hostId === null) return t(isMac ? 'market.here.mac' : 'market.here.computer')
  return allHosts.find((host) => host.id === hostId)?.name ?? t('market.here.computer')
}

/** What stands between two sentences: a space, which Chinese does without. */
export function sentenceGap(): string {
  return currentLocale() === 'zh-CN' ? '' : ' '
}

/** How often something was installed or connected, in words; null while nothing tells. */
export function useInstallsText(): (value?: number | null, linked?: boolean) => string | null {
  const { t } = useTranslation('marketplace')
  return (value, linked = false) =>
    value
      ? t(linked ? 'market.count.connections' : 'market.count.installs', {
          count: value,
          value: value.toLocaleString(currentLocale()),
        })
      : null
}
