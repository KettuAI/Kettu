// Control-namespace i18n instance for standalone overlay windows.
// Loads only the active locale's control.json on demand rather than bundling every app namespace.

import i18next from 'i18next'
import { initReactI18next } from 'react-i18next'
import { i18nOptions, resolveLocale, type LanguageSetting, type Locale } from '@shared/locale'

const controlCatalogs = Object.fromEntries(
  Object.entries(
    import.meta.glob<Record<string, unknown>>('@shared/locales/*/control.json', {
      import: 'default',
    }),
  ).map(([path, load]) => [/\/([^/]+)\/control\.json$/.exec(path)![1]!, load]),
)

const systemLocale: Locale = globalThis.window?.kettu?.systemLocale ?? 'en'

export const overlayI18n = i18next.createInstance()

void overlayI18n
  .use(initReactI18next)
  .init({ ...i18nOptions(systemLocale, {}, 'control'), ns: ['control'], fallbackLng: false })

export async function applyOverlayLanguage(language: LanguageSetting): Promise<void> {
  const locale = resolveLocale(language, systemLocale)
  if (!overlayI18n.hasResourceBundle(locale, 'control')) {
    const load = controlCatalogs[locale] ?? controlCatalogs.en!
    overlayI18n.addResourceBundle(locale, 'control', await load())
  }
  if (typeof document !== 'undefined') document.documentElement.lang = locale
  if (overlayI18n.language !== locale) await overlayI18n.changeLanguage(locale)
}
