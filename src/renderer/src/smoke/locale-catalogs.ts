// Stands in for lib/locale-catalogs.ts in the tests (vitest.config.mts), which read strings and
// switch the language without waiting for a chunk.

import type { Resource, ResourceLanguage } from 'i18next'
import type { Locale } from '@shared/locale'
import en from '@renderer/lib/catalogs/en'
import zhCN from '@renderer/lib/catalogs/zh-cn'

export const BUNDLED_CATALOGS: Resource = { en, 'zh-CN': zhCN }

export async function loadCatalog(locale: Locale): Promise<ResourceLanguage> {
  return BUNDLED_CATALOGS[locale]!
}
