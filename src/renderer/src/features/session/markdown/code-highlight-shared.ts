import type {
  GrammarState,
  HighlighterGeneric,
  LanguageRegistration,
  SpecialLanguage,
  ThemedToken,
  ThemeRegistrationAny,
  ThemeRegistrationResolved,
} from 'shiki/core'
import type { HighlightResult, ThemeInput } from '@streamdown/code'

// 跳过超大粘贴块的 TextMate 正则分词，避免阻塞主线程与堆内存膨胀。
export const MAX_HIGHLIGHT_CHARS = 60_000
export const MAX_HIGHLIGHT_LINES = 1_500

// 达到该规模且未命中缓存的静态大代码块下沉 Web Worker 异步分词，避免主线程掉帧；
// 更小的代码块保留在主线程同步完成以保证零闪烁。
export const WORKER_MIN_CHARS = 4_000
export const WORKER_MIN_LINES = 80

// Per-task synchronous highlight budget (ms) before overflow cache-miss blocks offload to the worker.
export const SYNC_HIGHLIGHT_BUDGET_MS = 6

// 与 @shikijs/vscode-textmate FontStyle 位掩码保持一致。
const FONT_ITALIC = 1
const FONT_BOLD = 2
const FONT_UNDERLINE = 4
const FONT_STRIKETHROUGH = 8

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyHighlighter = HighlighterGeneric<any, any>

export interface CodeHighlightJob {
  id: number
  code: string
  lang: string
  light: string
  dark: string
  /** 首次向 Worker 发送该语言时附带的纯 JSON 语法定义（已包含全部依赖语言）。 */
  langRegs?: LanguageRegistration[]
  /** 首次向 Worker 发送主题时附带的纯 JSON 主题定义。 */
  themeRegs?: ThemeRegistrationAny[]
}

export interface CodeHighlightJobResult {
  id: number
  result?: HighlightResult
  error?: string
}

export function themeName(theme: ThemeInput): string {
  return typeof theme === 'string' ? theme : (theme.name ?? 'custom')
}

export function plainResult(code: string): HighlightResult {
  const rawLines = code.split('\n')
  const tokens: ThemedToken[][] = []
  let offset = 0
  for (const line of rawLines) {
    tokens.push(line.length > 0 ? [{ content: line, offset }] : [])
    offset += line.length + 1
  }
  return { tokens, fg: undefined, bg: undefined }
}

export function tooLargeForHighlight(code: string): boolean {
  if (code.length > MAX_HIGHLIGHT_CHARS) return true
  let lines = 1
  for (let i = code.indexOf('\n'); i !== -1; i = code.indexOf('\n', i + 1)) {
    if (++lines > MAX_HIGHLIGHT_LINES) return true
  }
  return false
}

/** 判断静态代码块是否大到适合下沉至 Web Worker 异步高亮。 */
export function shouldOffloadToWorker(code: string): boolean {
  if (code.length >= WORKER_MIN_CHARS) return true
  let lines = 1
  for (let i = code.indexOf('\n'); i !== -1; i = code.indexOf('\n', i + 1)) {
    if (++lines >= WORKER_MIN_LINES) return true
  }
  return false
}

function sameStringRecord(
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined,
): boolean {
  if (a === b) return true
  const keysA = a ? Object.keys(a) : []
  const keysB = b ? Object.keys(b) : []
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!b || !Object.prototype.hasOwnProperty.call(b, key) || a![key] !== b[key]) return false
  }
  return true
}

function sameScope(a: string | string[] | undefined, b: string | string[] | undefined): boolean {
  if (a === b) return true
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function sameThemeSettings(
  a: ThemeRegistrationResolved['settings'],
  b: ThemeRegistrationResolved['settings'],
): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const ruleA = a[i]!
    const ruleB = b[i]!
    if (!sameScope(ruleA.scope, ruleB.scope)) return false
    const styleA = ruleA.settings
    const styleB = ruleB.settings
    if (styleA === styleB) continue
    if (!styleA || !styleB) return false
    if (
      styleA.foreground !== styleB.foreground ||
      styleA.background !== styleB.background ||
      styleA.fontStyle !== styleB.fontStyle
    ) {
      return false
    }
  }
  return true
}

function sameAnsiColors(
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined,
): boolean {
  if (a === b) return true
  if (a) {
    for (const key of Object.keys(a)) {
      if (key.startsWith('terminal.ansi') && b?.[key] !== a[key]) return false
    }
  }
  if (b) {
    for (const key of Object.keys(b)) {
      if (key.startsWith('terminal.ansi') && a?.[key] !== b[key]) return false
    }
  }
  return true
}

function toDualToken(token: ThemedToken): ThemedToken {
  const htmlStyle: Record<string, string> = {}
  const { color, bgColor, fontStyle } = token
  const italic = fontStyle ? (fontStyle & FONT_ITALIC) !== 0 : false
  const bold = fontStyle ? (fontStyle & FONT_BOLD) !== 0 : false
  const underline = fontStyle ? (fontStyle & FONT_UNDERLINE) !== 0 : false
  const strike = fontStyle ? (fontStyle & FONT_STRIKETHROUGH) !== 0 : false
  const decoration =
    underline && strike
      ? 'underline line-through'
      : underline
        ? 'underline'
        : strike
          ? 'line-through'
          : undefined

  // 对齐 Shiki 4.5 flatTokenVariants 默认输出（defaultColor='light'，cssVariablePrefix='--shiki-'）。
  if (color) htmlStyle.color = color
  if (bgColor) htmlStyle['background-color'] = bgColor
  if (italic) htmlStyle['--shiki-light-font-style'] = 'italic'
  if (bold) htmlStyle['--shiki-light-font-weight'] = 'bold'
  if (decoration) htmlStyle['--shiki-light-text-decoration'] = decoration

  if (color) htmlStyle['--shiki-dark'] = color
  if (bgColor) htmlStyle['--shiki-dark-bg'] = bgColor
  if (italic) htmlStyle['--shiki-dark-font-style'] = 'italic'
  if (bold) htmlStyle['--shiki-dark-font-weight'] = 'bold'
  if (decoration) htmlStyle['--shiki-dark-text-decoration'] = decoration

  return {
    content: token.content,
    explanation: token.explanation,
    offset: token.offset,
    htmlStyle,
  }
}

function mirrorGrammarState(
  grammarState: GrammarState | undefined,
  lightName: string,
  darkName: string,
): GrammarState | undefined {
  if (!grammarState || lightName === darkName) return grammarState
  const internal = grammarState as GrammarState & { _stacks?: Record<string, unknown> }
  if (internal._stacks && !(darkName in internal._stacks)) {
    internal._stacks[darkName] = grammarState.getInternalStack(lightName)
  }
  return grammarState
}

/** 构造可供 Web Worker `postMessage` 安全传输的纯结果对象（剥离带原型方法的 `grammarState`）。 */
export function stripNonCloneableFields(result: HighlightResult): HighlightResult {
  return {
    tokens: result.tokens,
    fg: result.fg,
    bg: result.bg,
    themeName: result.themeName,
    rootStyle: result.rootStyle,
  }
}

/**
 * 同构双主题单遍分词辅助器（零 `shiki` 内置语言/主题包依赖，供主线程与轻核 Worker 复用）。
 */
export function createTokenizer() {
  let equivalentThemesCache = new WeakMap<AnyHighlighter, Map<string, string | null>>()

  function getEquivalentDarkThemeName(
    highlighter: AnyHighlighter,
    light: string,
    dark: string,
  ): string | null {
    if (!light || !dark) return null
    if (light === dark) return light
    if (light === 'none' || dark === 'none') return null

    let cache = equivalentThemesCache.get(highlighter)
    if (!cache) {
      cache = new Map()
      equivalentThemesCache.set(highlighter, cache)
    }
    const key = `${light}\0${dark}`
    const cached = cache.get(key)
    if (cached !== undefined) return cached

    const lightTheme = highlighter.getTheme(light)
    const darkTheme = highlighter.getTheme(dark)
    const equivalent =
      lightTheme === darkTheme ||
      (lightTheme.fg === darkTheme.fg &&
        lightTheme.bg === darkTheme.bg &&
        sameStringRecord(lightTheme.colorReplacements, darkTheme.colorReplacements) &&
        sameThemeSettings(lightTheme.settings, darkTheme.settings) &&
        sameAnsiColors(lightTheme.colors, darkTheme.colors))
    const result = equivalent ? darkTheme.name : null
    cache.set(key, result)
    return result
  }

  function tokenize(
    highlighter: AnyHighlighter,
    code: string,
    lang: string | SpecialLanguage,
    light: string,
    dark: string,
    grammarState?: GrammarState,
  ): HighlightResult {
    const equivalentDarkName = getEquivalentDarkThemeName(highlighter, light, dark)
    if (equivalentDarkName === null) {
      return highlighter.codeToTokens(code, { lang, themes: { light, dark }, grammarState })
    }
    // 同构双主题仅对 light 执行单遍分词，再映射为与原生双主题逐字段等价的结果。
    const single = highlighter.codeToTokens(code, { lang, theme: light, grammarState })
    const fgVal = single.fg || 'inherit'
    const bgVal = single.bg || 'inherit'
    const lightThemeName = single.themeName ?? light
    const darkThemeName = light === dark ? lightThemeName : equivalentDarkName
    return {
      tokens: single.tokens.map((line) => line.map(toDualToken)),
      fg: `${fgVal};--shiki-dark:${fgVal}`,
      bg: `${bgVal};--shiki-dark-bg:${bgVal}`,
      themeName: `shiki-themes ${lightThemeName} ${darkThemeName}`,
      rootStyle: undefined,
      grammarState: mirrorGrammarState(single.grammarState, lightThemeName, darkThemeName),
    }
  }

  function reset(): void {
    equivalentThemesCache = new WeakMap()
  }

  return { tokenize, reset }
}
