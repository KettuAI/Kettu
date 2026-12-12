// Lazy i18n loader for the computer-overlay floating label window alone (the border-light
// window renders no translated strings and never loads this module).

import { resolveLocale, type LanguageSetting, type Locale } from '@shared/locale'
import { applyOverlayLanguage, overlayI18n } from '@renderer/components/control/overlay-i18n'

const sessionCatalogs = Object.fromEntries(
  Object.entries(
    import.meta.glob<{ computerBar?: { stopLabel?: string } }>('@shared/locales/*/session.json', {
      import: 'default',
    }),
  ).map(([path, load]) => [/\/([^/]+)\/session\.json$/.exec(path)![1]!, load]),
)

const systemLocale: Locale = globalThis.window?.kettu?.systemLocale ?? 'en'

export async function applyLabelLanguage(language: LanguageSetting): Promise<void> {
  const locale = resolveLocale(language, systemLocale)
  if (!overlayI18n.hasResourceBundle(locale, 'session')) {
    const load = sessionCatalogs[locale] ?? sessionCatalogs.en!
    const data = await load()
    overlayI18n.addResourceBundle(locale, 'session', {
      computerBar: { stopLabel: data.computerBar?.stopLabel ?? '' },
    })
  }
  await applyOverlayLanguage(language)
}
