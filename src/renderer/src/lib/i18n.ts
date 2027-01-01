import { useEffect, useSyncExternalStore } from 'react'
import i18next from 'i18next'
import { initReactI18next } from 'react-i18next'
import {
  addLocaleFormats,
  i18nOptions,
  isLocale,
  resolveLocale,
  type LanguageSetting,
  type Locale,
} from '@shared/locale'
import { BUNDLED_CATALOGS, loadCatalog } from '@renderer/lib/locale-catalogs'
import { readJson, writeJson } from '@renderer/lib/storage'
import { whenIdle } from '@renderer/lib/when-idle'

// Tests run without the preload.
export const systemLocale: Locale = globalThis.window?.kettu?.systemLocale ?? 'en'

// The language shown last: a launch reads its strings before the settings say which to show, and
// for a user whose language is not the system's the system's would be read for nothing.
const LAST_LANGUAGE_KEY = 'kettu.language'
const lastLanguage = readJson<unknown>(LAST_LANGUAGE_KEY, null)
const startLanguage: Locale = isLocale(lastLanguage) ? lastLanguage : systemLocale

// Only the language the window shows is read at launch, and it is read before anything asks for a
// string: a key asked for without its catalog shows as the key itself. Every catalog has the same
// keys (locale.test.ts), so no language needs English to fall back on.
void i18next.use(initReactI18next).init(i18nOptions(startLanguage, BUNDLED_CATALOGS, 'common'))
addLocaleFormats(i18next)

export const i18n = i18next

/** The language the interface shows now. */
export function currentLocale(): Locale {
  return i18next.language as Locale
}

const loaded = new Set<string>(Object.keys(BUNDLED_CATALOGS))
const loading = new Map<Locale, Promise<void>>()
const listeners = new Set<() => void>()

/** Whether a language's strings are here, so asking for one gives its text and not its key. */
export function hasLanguage(locale: Locale): boolean {
  return loaded.has(locale)
}

/** Reads a language's strings, once. A failed read is tried again by the next call. */
export function loadLanguage(locale: Locale): Promise<void> {
  if (loaded.has(locale)) return Promise.resolve()
  let read = loading.get(locale)
  if (!read) {
    read = loadCatalog(locale)
      .then((catalog) => {
        for (const [ns, messages] of Object.entries(catalog)) {
          // Nothing changes a catalog once it is read, so i18next keeps it instead of a copy.
          i18next.addResourceBundle(locale, ns, messages, false, false, { skipCopy: true })
        }
        loaded.add(locale)
        for (const listener of listeners) listener()
      })
      .finally(() => loading.delete(locale))
    loading.set(locale, read)
  }
  return read
}

/** Reads the strings a launch starts with, ahead of the settings. */
export function loadStartLanguage(): Promise<void> {
  return loadLanguage(startLanguage)
}

/** Reads the English strings, by whose names search also finds things in another language. */
function loadEnglish(): void {
  loadLanguage('en').catch((error: unknown) =>
    console.warn('Could not read the English strings', error),
  )
}

/** Reads the English strings once the window is idle, for a window in another language. */
export function loadEnglishWhenIdle(): void {
  if (!loaded.has('en')) whenIdle(loadEnglish)
}

function onLanguageLoaded(listener: () => void): () => void {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

const hasEnglish = () => hasLanguage('en')

/** Whether the English strings are here, for a view that searches by them; it has them read. */
export function useHasEnglish(): boolean {
  useEffect(loadEnglish, [])
  return useSyncExternalStore(onLanguageLoaded, hasEnglish, hasEnglish)
}

function show(locale: Locale): void {
  // lang also picks the Han glyphs from the font stack.
  if (typeof document !== 'undefined') document.documentElement.lang = locale
  // Without its strings, i18next started without a resolved language.
  if (i18next.language !== locale || i18next.resolvedLanguage !== locale) {
    void i18next.changeLanguage(locale)
  }
  if (typeof localStorage !== 'undefined' && readJson(LAST_LANGUAGE_KEY, null) !== locale) {
    writeJson(LAST_LANGUAGE_KEY, locale)
  }
}

let wanted: Locale | null = null

/**
 * Switches every `useTranslation` component, the Intl formats and `<html lang>`: at once when the
 * language's strings are here, else once they are read, with the interface as it was until then.
 */
export function applyLanguage(language: LanguageSetting): Promise<void> {
  const locale = resolveLocale(language, systemLocale)
  wanted = locale
  if (loaded.has(locale)) {
    show(locale)
    return Promise.resolve()
  }
  return loadLanguage(locale).then(
    () => {
      // Another choice may have come while this one was read.
      if (wanted === locale) show(locale)
    },
    (error: unknown) => console.error(`Could not read the strings of ${locale}`, error),
  )
}
