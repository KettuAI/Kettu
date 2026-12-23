// The `components/` folder of a theme package: one template and an optional style sheet per part.

import type { ThemeAssetKind } from '../theme-paths'
import { collectThemeCssAssetRefs, validateThemeCss } from '../theme-css'
import { componentId, componentSpec, type ComponentId } from './catalog'
import { checkTemplate, eachAttributes } from './check'
import { TemplateError } from './expression'
import { foreignProperties, keywordAnimations } from './scope-css'
import { parseTemplate, type Template } from './template'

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

/**
 * Something to put right in a component that Kettu still draws as it is: a check that came after
 * themes were installed and published with it never takes a part away from them.
 */
export interface ThemeComponentNote {
  file: string
  line: number
  code: 'each-attribute' | 'css-url' | 'keyframes-keyword'
  detail: string
  /** Only advice: it does not keep the theme from being published. */
  hint?: true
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

/** What `checkComponent` lets a part be drawn with, for the theme's page and the publish check. */
export function componentNotes(
  source: ThemeComponentSource,
  assets: ReadonlyMap<string, ThemeAssetKind>,
  svgFilterIds: ReadonlyMap<string, ReadonlySet<string>>,
): ThemeComponentNote[] {
  const notes: ThemeComponentNote[] = []
  let template: Template | null = null
  try {
    template = parseTemplate(source.html)
  } catch {
    // `checkComponent` names the mistake.
  }
  for (const { name, line } of template ? eachAttributes(template) : []) {
    const file = `${COMPONENTS_DIR}${source.id}.html`
    notes.push({ file, line, code: 'each-attribute', detail: name })
  }
  const file = `${COMPONENTS_DIR}${source.id}.css`
  if (!source.css.trim() || !validateThemeCss(source.css, assets, { file }).ok) return notes
  // The rule `theme.css` is held to.
  const checked = validateThemeCss(source.css, assets, { file, svgFilterIds })
  if (!checked.ok) {
    notes.push({ file, line: checked.error.line, code: 'css-url', detail: '' })
  }
  for (const { name, line } of keywordAnimations(source.css)) {
    notes.push({ file, line, code: 'keyframes-keyword', detail: name, hint: true })
  }
  return notes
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
