import { LOCALE_NAMES, isLocale } from '@shared/locale'

/** A language's name in its own language, as the menu lists it. */
export function languageName(code: string): string {
  if (isLocale(code)) return LOCALE_NAMES[code]
  try {
    return new Intl.DisplayNames([code], { type: 'language' }).of(code) ?? code
  } catch {
    return code
  }
}
