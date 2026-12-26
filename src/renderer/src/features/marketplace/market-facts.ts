// The rows at the side of an item's page, each left out while there is nothing to say.

import { linkText } from '@shared/listing-links'
import type { TFunction } from 'i18next'
import { calendarDate, monthDay } from '@renderer/lib/format'
import { currentLocale } from '@renderer/lib/i18n'
import { repoLabel } from './item-page-facts'
import type { MarketFact } from './market-ui'
import type { McpSpec } from '@shared/marketplace'
import { classifyMcpSignIn } from '@shared/marketplace-item'
import { isHere } from './service-site'

type T = TFunction<'marketplace'>

export function installsFact(t: T, value: number | null | undefined): MarketFact | null {
  return value
    ? { label: t('market.facts.installs'), value: value.toLocaleString(currentLocale()) }
    : null
}

export function versionFact(t: T, version: string | null | undefined): MarketFact | null {
  return version ? { label: t('market.facts.version'), value: version } : null
}

/** The day it was last changed, from an ISO date or epoch milliseconds. */
export function updatedFact(t: T, at: string | number | null | undefined): MarketFact | null {
  if (at === null || at === undefined || at === '') return null
  const time = typeof at === 'number' ? at : Date.parse(at)
  if (Number.isNaN(time)) return null
  const thisYear = new Date(time).getFullYear() === new Date().getFullYear()
  return {
    label: t('market.facts.updated'),
    value: thisYear ? monthDay(time) : calendarDate(time),
  }
}

export function licenseFact(t: T, license: string | null | undefined): MarketFact | null {
  return license ? { label: t('market.facts.license'), value: license } : null
}

export function sourceFact(t: T, url: string | null | undefined): MarketFact | null {
  return url ? { label: t('market.facts.source'), value: repoLabel(url), href: url } : null
}

/** Where its maker keeps it, or their website when that is all there is. */
export function linkFact(
  t: T,
  { repository, homepage }: { repository: string | null; homepage: string | null },
): MarketFact | null {
  return sourceFact(t, repository) ?? websiteFact(t, homepage)
}

export function websiteFact(t: T, url: string | null | undefined): MarketFact | null {
  return url ? { label: t('market.facts.website'), value: linkText(url), href: url } : null
}

/** `here` is the page's computer as it is said inside a sentence. */
export function runsFact(t: T, spec: McpSpec | null, here: string): MarketFact {
  const away = spec?.type === 'http' && !isHere(spec)
  return {
    label: t('market.facts.runs'),
    value: away ? t('market.facts.cloud') : t('market.facts.here', { computer: here }),
  }
}

export const SIGN_IN = {
  browser: 'market.facts.browser',
  device: 'market.facts.code',
  'key-required': 'market.facts.key',
  'key-optional': 'market.facts.keyOptional',
  values: 'market.facts.values',
  none: 'market.facts.noSignIn',
} as const

export function signInFact(t: T, spec: McpSpec | null): MarketFact | null {
  if (!spec) return null
  return { label: t('market.facts.signIn'), value: t(SIGN_IN[classifyMcpSignIn(spec)]) }
}
