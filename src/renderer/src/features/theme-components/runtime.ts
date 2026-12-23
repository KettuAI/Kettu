// Loaded with the first theme that draws a part itself: turns its files into what the page shows.

import type { ComponentId } from '@shared/theme-components/catalog'
import { COMPONENT_IDS, componentId } from '@shared/theme-components/catalog'
import {
  checkComponent,
  COMPONENTS_DIR,
  componentAssets,
  type ThemeComponentSource,
} from '@shared/theme-components/files'
import { scopeComponentCss } from '@shared/theme-components/scope-css'
import { parseTemplate } from '@shared/theme-components/template'
import { rewriteThemeCssUrls } from '@shared/theme-css'
import { keepTextOffTrust } from '@shared/theme-css-text'
import { themeAssetKinds } from '@shared/theme-paths'
import { BUILTIN_THEME_ID, type InstalledTheme } from '@shared/themes'
import { resolveThemeAssetUrl } from '@renderer/lib/theme-assets'
import { KIT_CSS } from './kit-css'
import type { ActiveComponent } from './active'
import { ComponentView } from './view'

const starters = import.meta.glob<string>('../../../../shared/theme-components/kettu/*', {
  query: '?raw',
  import: 'default',
})

/** Kettu's own look of these parts as templates, which a theme starts from. */
export function readStarters(ids: readonly ComponentId[]): Promise<ThemeComponentSource[]> {
  const read = (file: string): Promise<string> =>
    starters[`../../../../shared/theme-components/kettu/${file}`]!()
  return Promise.all(
    ids.map(async (id) => {
      const [html, css] = await Promise.all([read(`${id}.html`), read(`${id}.css`)])
      return { id, html, css }
    }),
  )
}

/**
 * `installed` says which assets each theme holds, which its parts are checked against.
 * `every` also draws the parts no theme does, from Kettu's templates to start from.
 */
export async function compileComponents(
  given: ReadonlyMap<ComponentId, string>,
  installed: readonly InstalledTheme[],
  revision: number,
  every = false,
): Promise<{ active: Partial<Record<ComponentId, ActiveComponent>>; css: string }> {
  const sources = every
    ? new Map([...COMPONENT_IDS.map((id) => [id, BUILTIN_THEME_ID] as const), ...given])
    : given
  const themes = [...new Set(sources.values())]
  const read = await Promise.all(
    themes.map(async (by) => ({
      by,
      files:
        by === BUILTIN_THEME_ID
          ? await readStarters([...sources.keys()].filter((id) => sources.get(id) === by))
          : await window.kettu.themes.readComponents(by),
    })),
  )
  const active: Partial<Record<ComponentId, ActiveComponent>> = {}
  const css: string[] = []
  await Promise.all(
    read.flatMap(({ by, files }) => {
      const assets = themeAssetKinds(installed.find((item) => item.id === by)?.assets)
      return files.map(async (file) => {
        // Another version of Kettu may have sent it, so it is checked by what this one gives.
        const id = componentId(file.id)
        if (!id || sources.get(id) !== by) return
        try {
          const [wrong] = checkComponent({ ...file, id }, assets)
          if (wrong) {
            console.warn(`${by}: Kettu draws ${id} itself`, wrong)
            return
          }
          const template = parseTemplate(file.html)
          const urls = new Map<string, string>()
          const cssAssets = componentAssets(`${COMPONENTS_DIR}${id}.css`, file.css)
          await Promise.all(
            [...template.images, ...cssAssets].map(async (asset) => {
              const url = await resolveThemeAssetUrl(by, asset, revision)
              if (url) urls.set(asset, url)
            }),
          )
          if (file.css.trim()) {
            css.push(
              scopeComponentCss(
                keepTextOffTrust(rewriteThemeCssUrls(file.css, (asset) => urls.get(asset) ?? null)),
                id,
                by,
              ),
            )
          }
          active[id] = { id, by, template, images: urls, View: ComponentView }
        } catch (error) {
          console.warn(`${by}: ${COMPONENTS_DIR}${id} does not read, so Kettu draws it`, error)
        }
      })
    }),
  )
  return { active, css: [KIT_CSS, ...css].join('\n') }
}
