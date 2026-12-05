// The panel's own translations: only its namespace, and only the language it shows, loaded when
// the language is first needed, so the page carries none of the window's catalogs.

import i18next from 'i18next'
import { i18nOptions, type Locale } from '@shared/locale'

const catalogs = Object.fromEntries(
  Object.entries(
    import.meta.glob<Record<string, unknown>>('@shared/locales/*/tray.json', { import: 'default' }),
  ).map(([path, load]) => [/\/([^/]+)\/tray\.json$/.exec(path)![1]!, load]),
)

export const panelI18n = i18next.createInstance()

void panelI18n.init({ ...i18nOptions('en', {}, 'tray'), ns: ['tray'], fallbackLng: false })

/** Shows the panel in `locale`, reading its catalog first when it was not read yet. */
export async function showLanguage(locale: Locale): Promise<void> {
  if (!panelI18n.hasResourceBundle(locale, 'tray')) {
    const load = catalogs[locale] ?? catalogs.en!
    panelI18n.addResourceBundle(locale, 'tray', await load())
  }
  document.documentElement.lang = locale
  if (panelI18n.language !== locale) await panelI18n.changeLanguage(locale)
}

/** The panel's strings, in the language it shows at the time of each call. */
export const t = panelI18n.getFixedT(null, 'tray')
