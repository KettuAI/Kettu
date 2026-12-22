import type { Resource, ResourceLanguage } from 'i18next'
import type { Locale } from '@shared/locale'

/** The catalogs there from the start: none in the app; the tests put every language here. */
export const BUNDLED_CATALOGS: Resource = {}

/** Reads one language's strings, a chunk of its own of about 1 MB. */
export async function loadCatalog(locale: Locale): Promise<ResourceLanguage> {
  const { default: catalog } = await (locale === 'zh-CN'
    ? import('./catalogs/zh-cn')
    : import('./catalogs/en'))
  return catalog
}
