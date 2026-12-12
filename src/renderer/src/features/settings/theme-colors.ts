import {
  contrastIssues,
  parseColor,
  PREVIEW_TOKENS,
  resolveThemeBackgrounds,
  resolveThemeWindow,
  THEME_FORMAT,
  THEME_MODES,
  THEME_TOKENS,
  themeFallbacks,
  themeVariant,
  type ContrastIssue,
  type Theme,
  type ThemeColors,
  type ThemeMode,
  type ThemeToken,
} from '@shared/themes'
import { isCodeTheme } from '@renderer/features/session/markdown/code-themes'
import { isPackageCodeThemeAsset } from '@renderer/lib/theme-code-registry'
import tokensCss from '@renderer/styles/tokens.css?raw'

// The built-in theme as values, read from tokens.css, for what a page cannot get from the cascade:
// previews of themes that are not chosen, exported files and the contrast check.

type Colors = Record<ThemeToken, string>

/** The custom properties each rule sets, by its selector, under an at-rule's prelude if any. */
function cssRules(css: string): Map<string, Map<string, string>> {
  const rules = new Map<string, Map<string, string>>()
  const visit = (text: string, within: string) => {
    let at = 0
    for (;;) {
      const open = text.indexOf('{', at)
      if (open < 0) return
      let depth = 1
      let close = open + 1
      for (; close < text.length && depth > 0; close++) {
        if (text[close] === '{') depth++
        else if (text[close] === '}') depth--
      }
      const prelude = text.slice(at, open).replace(/\s+/g, ' ').trim()
      const body = text.slice(open + 1, close - 1)
      if (prelude.startsWith('@')) {
        visit(body, `${prelude} `)
      } else {
        const declarations = new Map<string, string>()
        for (const [, name, value] of body.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) {
          declarations.set(name!, value!.replace(/\s+/g, ' ').trim())
        }
        rules.set(within + prelude, declarations)
      }
      at = close
    }
  }
  visit(css.replace(/\/\*[\s\S]*?\*\//g, ''), '')
  return rules
}

/** Every token a theme may set, in each mode, as tokens.css gives it; the roles' references followed. */
export function builtinColors(css: string): Record<ThemeMode, Colors> {
  const rules = cssRules(css)
  const rule = (selector: string) => {
    const found = rules.get(selector)
    if (!found) throw new Error(`tokens.css has no ${selector} rule`)
    return found
  }
  const light = rule(":root, [data-theme='light']")
  const roles = rule(':root, [data-theme]')
  const modes = { light, dark: new Map([...light, ...rule("[data-theme='dark']")]) }
  const value = (mode: ThemeMode, token: string): string => {
    const found = modes[mode].get(token) ?? roles.get(token)
    const reference = found && /^var\(--([\w-]+)\)$/.exec(found)?.[1]
    if (reference) return value(mode, reference)
    if (!found || !parseColor(found)) throw new Error(`tokens.css gives --${token} no color`)
    return found
  }
  const colors = (mode: ThemeMode) =>
    Object.fromEntries(THEME_TOKENS.map((token) => [token, value(mode, token)])) as Colors
  return { light: colors('light'), dark: colors('dark') }
}

export const BUILTIN_COLORS = builtinColors(tokensCss)

/**
 * A theme's colors in a mode: for each token it leaves out, the one of its own that the token
 * takes, or else the built-in value.
 */
export function themeColors(theme: Theme | null, mode: ThemeMode): Colors {
  const own = (theme ? themeVariant(theme, mode)?.colors : undefined) ?? {}
  const colors = { ...BUILTIN_COLORS[mode], ...own }
  for (const [token, from] of themeFallbacks(own)) colors[token] = colors[from]
  return colors
}

export type PreviewToken = (typeof PREVIEW_TOKENS)[number]

/**
 * What a theme's picture draws for a mode: only the tokens a catalog entry's preview carries, so
 * an installed theme and its entry in the catalog look the same.
 */
export function previewColors(
  colors: ThemeColors | undefined,
  mode: ThemeMode,
): Record<PreviewToken, string> {
  return Object.fromEntries(
    PREVIEW_TOKENS.map((token) => [token, colors?.[token] ?? BUILTIN_COLORS[mode][token]]),
  ) as Record<PreviewToken, string>
}

export function themeContrast(theme: Theme | null): ContrastIssue[] {
  // A variant that names a bundled or package code theme never draws code in the syntax tokens.
  const ownCode = (mode: ThemeMode) => {
    const code = theme ? themeVariant(theme, mode)?.code : undefined
    return code !== undefined && (isCodeTheme(code) || isPackageCodeThemeAsset(code))
  }
  const activeModes = new Set(
    theme ? THEME_MODES.filter((mode) => theme[mode] !== undefined) : THEME_MODES,
  )
  return contrastIssues(
    {
      light: themeColors(theme, 'light'),
      dark: themeColors(theme, 'dark'),
    },
    theme
      ? {
          backgrounds: {
            light: resolveThemeBackgrounds(theme, 'light'),
            dark: resolveThemeBackgrounds(theme, 'dark'),
          },
          window: {
            light: resolveThemeWindow(theme, 'light'),
            dark: resolveThemeWindow(theme, 'dark'),
          },
        }
      : undefined,
  ).filter(
    (issue) =>
      activeModes.has(issue.mode) && !(issue.fg.startsWith('syntax-') && ownCode(issue.mode)),
  )
}

/**
 * A theme file with every token set. The built-in theme's is "My Theme", a start to rename, since
 * its own id is taken.
 */
export function themeFile(theme: Theme | null): string {
  const variant = (mode: ThemeMode) => {
    const code = theme?.[mode]?.code
    return { ...(code ? { code } : {}), colors: themeColors(theme, mode) }
  }
  const modes = theme ? THEME_MODES.filter((mode) => theme[mode] !== undefined) : THEME_MODES
  const file = {
    kettuTheme: THEME_FORMAT,
    name: theme?.name ?? 'My Theme',
    ...(theme?.author ? { author: theme.author } : {}),
    ...(theme?.version ? { version: theme.version } : {}),
    ...(theme?.fonts ? { fonts: theme.fonts } : {}),
    ...Object.fromEntries(modes.map((mode) => [mode, variant(mode)])),
  }
  return `${JSON.stringify(file, null, 2)}\n`
}
