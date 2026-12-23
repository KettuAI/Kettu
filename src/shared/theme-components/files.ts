// The `components/` folder of a theme package: one template and an optional style sheet per part.

import type { ThemeAssetKind } from '../theme-paths'
import { collectThemeCssAssetRefs, validateThemeCss } from '../theme-css'
import { componentId, componentSpec, type ComponentId } from './catalog'
import { checkTemplate } from './check'
import { TemplateError } from './expression'
import { foreignProperties } from './scope-css'
import { parseTemplate } from './template'

export const COMPONENTS_DIR = 'components/'
export const THEME_COMPONENT_MAX_BYTES = 256 * 1024
const COMPONENT_FILE = /^components\/([a-z0-9]+(?:[.-][a-z0-9]+)*)\.(html|css)$/

/** One mistake in a component: Kettu draws that part itself until it is put right. */
export interface ThemeComponentProblem {
  file: string
  line: number
  /** A `TemplateErrorCode`, a code of the CSS check, or `css-property`. */
  code: string
  detail: string
}

/** A component as a client gets it: checked again there before it draws. */
export interface ThemeComponentSource {
  id: ComponentId
  html: string
  css: string
}

/** The part of the interface `path` belongs to, or null for a file this version does not know. */
export function componentFile(path: string): { id: ComponentId; kind: 'html' | 'css' } | null {
  const match = COMPONENT_FILE.exec(path)
  const id = match ? componentId(match[1]!) : null
  return id ? { id, kind: match![2] as 'html' | 'css' } : null
}

/** The package assets a component file uses; none for one that does not read. */
export function componentAssets(path: string, text: string): string[] {
  try {
    return path.endsWith('.css')
      ? collectThemeCssAssetRefs(text).map((ref) => ref.asset)
      : [...parseTemplate(text).images]
  } catch {
    return []
  }
}

/** Checks one component's files and says everything wrong with them. */
export function checkComponent(
  source: ThemeComponentSource,
  assets: ReadonlyMap<string, ThemeAssetKind>,
): ThemeComponentProblem[] {
  const file = `${COMPONENTS_DIR}${source.id}.html`
  const problems: ThemeComponentProblem[] = []
  const add = (error: TemplateError): void => {
    problems.push({ file, line: error.line, code: error.code, detail: error.detail })
  }
  try {
    const template = parseTemplate(source.html)
    for (const error of checkTemplate(template, componentSpec(source.id))) add(error)
    for (const image of template.images) {
      const kind = assets.get(image)
      if (kind !== 'image' && kind !== 'svg') add(new TemplateError('image', 1, image))
    }
  } catch (error) {
    if (!(error instanceof TemplateError)) throw error
    add(error)
  }
  if (source.css.trim()) {
    const css = `${COMPONENTS_DIR}${source.id}.css`
    const checked = validateThemeCss(source.css, assets, { file: css })
    if (!checked.ok) {
      const { code, line } = checked.error
      problems.push({ file: css, line: line ?? 1, code, detail: '' })
    } else {
      for (const { name, line } of foreignProperties(source.css, source.id)) {
        problems.push({ file: css, line, code: 'css-property', detail: name })
      }
    }
  }
  return problems
}
