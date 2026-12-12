import type { BundledTheme, ThemeRegistration } from 'shiki'
import { THEME_MODES, themeVariant, type Theme, type ThemeMode } from '@shared/themes'
import {
  DEFAULT_CODE_THEMES,
  getResolvedCustomCodeTheme,
  isBundledCodeTheme,
  KETTU_CODE_THEMES,
  type CodeTheme,
  type CodeThemes,
  type KettuCodeTheme,
} from '@renderer/lib/theme-code-registry'
import { useThemesStore } from '@renderer/stores/themes'

export { DEFAULT_CODE_THEMES, KETTU_CODE_THEMES, type CodeTheme, type CodeThemes }

export const isCodeTheme = (id: string): id is BundledTheme => isBundledCodeTheme(id)

export const isKettuCodeTheme = (id: string): id is KettuCodeTheme =>
  id === KETTU_CODE_THEMES.light || id === KETTU_CODE_THEMES.dark

const syntax = (role: string) => `var(--syntax-${role})`
const PLAIN = 'var(--text-primary)'

// Scopes by the color they take; TextMate styles a token by the longest selector it starts with,
// so operators fall back to the plain text after `keyword`, and word operators back to keywords.
const RULES: [string, string[]][] = [
  [syntax('comment'), ['comment', 'punctuation.definition.comment', 'string.comment']],
  [
    syntax('keyword'),
    [
      'keyword',
      'storage',
      'storage.type',
      'storage.modifier',
      'keyword.operator.new',
      'keyword.operator.expression',
      'keyword.operator.word',
      'keyword.operator.logical.python',
      'variable.language',
      'entity.name.tag',
    ],
  ],
  [PLAIN, ['keyword.operator', 'punctuation', 'meta.brace', 'variable', 'variable.other']],
  [
    syntax('string'),
    [
      'string',
      'string.quoted',
      'string.template',
      'string.regexp',
      'punctuation.definition.string',
      'constant.other.symbol',
      'markup.inline.raw',
      'markup.raw',
      'markup.inserted',
      'markup.underline.link',
    ],
  ],
  [
    syntax('number'),
    [
      'constant.numeric',
      'constant.language',
      'constant.character',
      'constant.other',
      'support.constant',
      'variable.other.constant',
      'variable.other.enummember',
      'keyword.other.unit',
      'markup.deleted',
    ],
  ],
  [
    syntax('function'),
    [
      'entity.name.function',
      'support.function',
      'meta.function-call.generic',
      'entity.other.attribute-name',
      'markup.heading',
      'entity.name.section',
      'meta.diff.range',
      'meta.diff.header',
    ],
  ],
  [
    syntax('type'),
    [
      'entity.name.type',
      'entity.name.class',
      'entity.name.namespace',
      'entity.other.inherited-class',
      'support.type',
      'support.class',
      'storage.type.primitive',
    ],
  ],
]

/** A built-in code theme: the same six colors in both modes, which tokens.css sets per theme. */
export function kettuCodeTheme(mode: ThemeMode): ThemeRegistration {
  return {
    name: KETTU_CODE_THEMES[mode],
    type: mode,
    fg: PLAIN,
    bg: 'var(--bg-code-block)',
    colors: {
      'editor.foreground': PLAIN,
      'editor.background': 'var(--bg-code-block)',
      'editorLineNumber.foreground': syntax('comment'),
    },
    settings: [
      ...RULES.map(([foreground, scope]) => ({ scope, settings: { foreground } })),
      { scope: 'markup.bold', settings: { fontStyle: 'bold' } },
      { scope: 'markup.italic', settings: { fontStyle: 'italic' } },
    ],
  }
}

/** What Shiki and Streamdown take for a theme: its registration if custom/built in, else bundled id. */
export function codeThemeInput(theme: CodeTheme): BundledTheme | ThemeRegistration {
  const custom = getResolvedCustomCodeTheme(theme)
  if (custom) return custom
  if (isKettuCodeTheme(theme)) {
    return kettuCodeTheme(theme === KETTU_CODE_THEMES.dark ? 'dark' : 'light')
  }
  if (isCodeTheme(theme)) return theme
  return kettuCodeTheme('dark')
}

/** The themes code takes in each mode under a theme, or under the built-in one for null. */
export function codeThemes(theme: Theme | null): CodeThemes {
  const store = useThemesStore.getState()
  if (theme === store.shown) return store.codeThemes
  const [light, dark] = THEME_MODES.map((mode) => {
    const code = theme ? themeVariant(theme, mode)?.code : undefined
    return code !== undefined && isCodeTheme(code) ? code : DEFAULT_CODE_THEMES[mode]
  }) as [CodeTheme, CodeTheme]
  return { light, dark }
}

/** The shown theme's code themes; the same object while they stay the same. */
export function useCodeThemes(): CodeThemes {
  return useThemesStore((s) => s.codeThemes)
}
