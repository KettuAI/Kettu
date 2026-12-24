// Text the host writes for the user, in the language main sends with the settings.

import i18next, { type ParseKeys } from 'i18next'
import { setLocale as setHostsLocale } from '@shared/hosts-text'
import { i18nOptions, type Locale } from '@shared/locale'
import en from '@shared/locales/en/host.json'
import enSettings from '@shared/locales/en/settings.json'
import enUsage from '@shared/locales/en/usage.json'
import zhCN from '@shared/locales/zh-CN/host.json'
import zhCNSettings from '@shared/locales/zh-CN/settings.json'
import zhCNUsage from '@shared/locales/zh-CN/usage.json'

// Use a dedicated instance so agent-host catalogs never collide with other i18next consumers.
const i18n = i18next.createInstance()

// English until host:init, which is also what the tests see. The settings' catalogs name the
// rows the settings tools list and change.
void i18n.init(
  i18nOptions(
    'en',
    {
      en: { host: en, settings: enSettings, usage: enUsage },
      'zh-CN': { host: zhCN, settings: zhCNSettings, usage: zhCNUsage },
    },
    'host',
  ),
)

export const t = i18n.getFixedT(null, 'host')

/** Text for agents, which reads the same whatever the user's language. */
export const tEnglish = i18n.getFixedT('en', 'host')

export type HostKey = ParseKeys<'host'>

type Loose = (key: string, params?: Record<string, string | number>) => string

/** A settings row's words in the user's language, from `settings` or as `usage:key`. */
export const tSettings = i18n.getFixedT(null, 'settings') as unknown as Loose

/** The same words in English, for the English name agents also get. */
export const tSettingsEnglish = i18n.getFixedT('en', 'settings') as unknown as Loose

/** A message kept untranslated, for text that is shown again after the language changes. */
export interface HostMessage {
  key: HostKey
  params?: Record<string, string | number>
}

export function translate(message: HostMessage): string {
  return (t as (key: string, params?: Record<string, string | number>) => string)(
    message.key,
    message.params,
  )
}

/** The same message in English, for agents and logs. */
export function translateEnglish(message: HostMessage): string {
  return (tEnglish as (key: string, params?: Record<string, string | number>) => string)(
    message.key,
    message.params,
  )
}

/** The language the host writes in, for dates and times formatted to match. */
export function currentLocale(): string {
  return i18n.language
}

/** Whether the host's catalog has a message, for keys made from what an agent reports. */
export function hasMessage(key: string): boolean {
  return i18n.exists(key, { ns: 'host' })
}

export function setLocale(locale: Locale): boolean {
  // The words the hosts and the daemon share, such as why a download failed.
  setHostsLocale(locale)
  if (i18n.language === locale) return false
  void i18n.changeLanguage(locale)
  return true
}

/** Words as a list the user's language writes: `a, b and c`. */
export function listOf(items: readonly string[]): string {
  return new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(items)
}

/** Words as alternatives the user's language writes: `a, b or c`. */
export function eitherOf(items: readonly string[]): string {
  return new Intl.ListFormat(i18n.language, { type: 'disjunction' }).format(items)
}
