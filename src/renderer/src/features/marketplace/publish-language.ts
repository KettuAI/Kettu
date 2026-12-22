import i18n from 'i18next'
import { UNKNOWN_LANGUAGE } from '@shared/listing-locale'
import { LOCALE_NAMES, isLocale } from '@shared/locale'

/** A language's name in its own language, as the menu lists it. */
export function languageName(code: string): string {
  if (code === UNKNOWN_LANGUAGE) return i18n.t('settings:computer.permission.unknown')
  if (isLocale(code)) return LOCALE_NAMES[code]
  try {
    return new Intl.DisplayNames([code], { type: 'language' }).of(code) ?? code
  } catch {
    return code
  }
}
