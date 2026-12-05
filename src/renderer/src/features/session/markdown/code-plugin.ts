import {
  bundledLanguages,
  bundledLanguagesInfo,
  createHighlighter,
  type BundledLanguage,
  type BundledTheme,
  type GrammarState,
  type Highlighter,
  type SpecialLanguage,
  type ThemedToken,
  type ThemeRegistrationAny,
  type ThemeRegistrationResolved,
} from 'shiki'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import type {
  CodeHighlighterPlugin,
  CodePluginOptions,
  HighlightOptions,
  HighlightResult,
  ThemeInput,
} from '@streamdown/code'

const CHARS_PER_COST = 64
// 跳过超大粘贴块的 TextMate 正则分词，避免阻塞主线程与堆内存膨胀。
const MAX_HIGHLIGHT_CHARS = 60_000
const MAX_HIGHLIGHT_LINES = 1_500
const MAX_STREAM_PREFIXES = 8

// 与 @shikijs/vscode-textmate FontStyle 位掩码保持一致。
const FONT_ITALIC = 1
const FONT_BOLD = 2
const FONT_UNDERLINE = 4
const FONT_STRIKETHROUGH = 8

const isWebClient = (): boolean =>
  typeof window !== 'undefined' &&
  (window as { kettu?: { client?: string } }).kettu?.client === 'web'

const ALIASES: Record<string, BundledLanguage> = Object.fromEntries(
  bundledLanguagesInfo.flatMap((info) =>
    (info.aliases ?? []).map((alias) => [alias, info.id as BundledLanguage]),
  ),
)

const SUPPORTED = new Set<string>(Object.keys(bundledLanguages))

function normalizeLanguage(language: string): string {
  const lowered = language.trim().toLowerCase()
  return ALIASES[lowered] ?? lowered
}

function themeName(theme: ThemeInput): string {
  return typeof theme === 'string' ? theme : (theme.name ?? 'custom')
}

function cacheKey(code: string, language: string, light: string, dark: string): string {
  return `${language}:${light}:${dark}\n${code}`
}

function tokenCost(code: string, result: HighlightResult): number {
  let cost = result.tokens.length + Math.ceil(code.length / CHARS_PER_COST)
  for (const line of result.tokens) cost += line.length
  return cost
}

interface CacheEntry {
  cost: number
  result: HighlightResult
}

interface StreamPrefix {
  lang: string
  light: string
  dark: string
  prefix: string
  rows: ThemedToken[][]
  grammarState: GrammarState | undefined
  lastCode: string
  lastResult: HighlightResult
}

const engine = createJavaScriptRegexEngine({ forgiving: true })
let sharedHighlighterPromise: Promise<Highlighter> | null = null
let sharedHighlighter: Highlighter | null = null
const loadedThemes = new Set<string>()
const loadedLangs = new Set<string>(['text', 'plaintext', 'txt'])
const loadingThemes = new Map<string, Promise<void>>()
const loadingLangs = new Map<string, Promise<void>>()

const tokenCache = new Map<string, CacheEntry>()
let totalCost = 0
const streamPrefixes: StreamPrefix[] = []
// 按 (highlighter, light, dark) 缓存同构主题判定：等价时存 darkThemeName，不等价时存 null。
let equivalentThemesCache = new WeakMap<Highlighter, Map<string, string | null>>()

function cacheLimits(): { maxEntries: number; maxCost: number } {
  return isWebClient() ? { maxEntries: 120, maxCost: 24_000 } : { maxEntries: 240, maxCost: 60_000 }
}

function getCached(key: string): HighlightResult | undefined {
  const entry = tokenCache.get(key)
  if (!entry) return undefined
  tokenCache.delete(key)
  tokenCache.set(key, entry)
  return entry.result
}

function removeCached(key: string): void {
  const entry = tokenCache.get(key)
  if (!entry) return
  tokenCache.delete(key)
  totalCost -= entry.cost
}

function setCached(key: string, code: string, result: HighlightResult): void {
  removeCached(key)
  const cost = tokenCost(code, result)
  const { maxEntries, maxCost } = cacheLimits()
  if (cost > maxCost) return
  tokenCache.set(key, { cost, result })
  totalCost += cost
  while ((totalCost > maxCost || tokenCache.size > maxEntries) && tokenCache.size > 1) {
    const oldest = tokenCache.keys().next().value
    if (oldest === undefined) break
    removeCached(oldest)
  }
}

function shiftOffsets(lines: ThemedToken[][], delta: number): void {
  if (delta === 0) return
  for (const line of lines) {
    for (const token of line) token.offset += delta
  }
}

function plainResult(code: string): HighlightResult {
  const rawLines = code.split('\n')
  const tokens: ThemedToken[][] = []
  let offset = 0
  for (const line of rawLines) {
    tokens.push(line.length > 0 ? [{ content: line, offset }] : [])
    offset += line.length + 1
  }
  return { tokens, fg: undefined, bg: undefined }
}

function tooLargeForHighlight(code: string): boolean {
  if (code.length > MAX_HIGHLIGHT_CHARS) return true
  let lines = 1
  for (let i = code.indexOf('\n'); i !== -1; i = code.indexOf('\n', i + 1)) {
    if (++lines > MAX_HIGHLIGHT_LINES) return true
  }
  return false
}

function getSharedHighlighter(): Promise<Highlighter> {
  if (!sharedHighlighterPromise) {
    sharedHighlighterPromise = createHighlighter({ themes: [], langs: [], engine }).then((h) => {
      sharedHighlighter = h
      return h
    })
  }
  return sharedHighlighterPromise
}

async function ensureTheme(highlighter: Highlighter, theme: ThemeInput): Promise<void> {
  const name = themeName(theme)
  if (loadedThemes.has(name)) return
  let pending = loadingThemes.get(name)
  if (!pending) {
    pending = highlighter
      .loadTheme(theme as BundledTheme | ThemeRegistrationAny)
      .then(() => {
        loadedThemes.add(name)
      })
      .finally(() => {
        loadingThemes.delete(name)
      })
    loadingThemes.set(name, pending)
  }
  await pending
}

async function ensureLanguage(highlighter: Highlighter, language: string): Promise<void> {
  if (loadedLangs.has(language) || !SUPPORTED.has(language)) return
  let pending = loadingLangs.get(language)
  if (!pending) {
    pending = highlighter
      .loadLanguage(language as BundledLanguage)
      .then(() => {
        loadedLangs.add(language)
      })
      .finally(() => {
        loadingLangs.delete(language)
      })
    loadingLangs.set(language, pending)
  }
  await pending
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

function getEquivalentDarkThemeName(
  highlighter: Highlighter,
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

function tokenize(
  highlighter: Highlighter,
  code: string,
  lang: BundledLanguage | SpecialLanguage,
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

function putStreamPrefix(entry: StreamPrefix): void {
  streamPrefixes.push(entry)
  if (streamPrefixes.length > MAX_STREAM_PREFIXES) {
    streamPrefixes.splice(0, streamPrefixes.length - MAX_STREAM_PREFIXES)
  }
}

function takeMatchingStreamPrefix(
  lang: string,
  light: string,
  dark: string,
  code: string,
): StreamPrefix | undefined {
  let bestPrefixIdx = -1
  let bestPrefixLen = 0
  let bestSingleIdx = -1
  let bestSingleLen = 0
  for (let i = streamPrefixes.length - 1; i >= 0; i--) {
    const entry = streamPrefixes[i]!
    if (entry.lang !== lang || entry.light !== light || entry.dark !== dark) continue
    // 完全命中上一帧流式代码时立即返回，实现零次分词复用。
    if (entry.lastCode === code) {
      return streamPrefixes.splice(i, 1)[0]
    }
    if (entry.prefix.length > 0) {
      if (entry.prefix.length > bestPrefixLen && code.startsWith(entry.prefix)) {
        bestPrefixIdx = i
        bestPrefixLen = entry.prefix.length
      }
    } else if (entry.lastCode.length > bestSingleLen && code.startsWith(entry.lastCode)) {
      bestSingleIdx = i
      bestSingleLen = entry.lastCode.length
    }
  }
  const bestIdx = bestPrefixIdx >= 0 ? bestPrefixIdx : bestSingleIdx
  if (bestIdx < 0) return undefined
  return streamPrefixes.splice(bestIdx, 1)[0]
}

function highlightWith(
  highlighter: Highlighter,
  code: string,
  language: string,
  light: string,
  dark: string,
  isIncomplete: boolean,
): HighlightResult {
  const lang = (loadedLangs.has(language) || language === 'ansi' ? language : 'text') as
    BundledLanguage | SpecialLanguage
  // ANSI 依赖跨行转义状态且无 grammarState，跳过流式前缀复用，走整段分词。
  if (lang === 'ansi') {
    return tokenize(highlighter, code, lang, light, dark)
  }
  if (!isIncomplete) {
    const previous = takeMatchingStreamPrefix(lang, light, dark, code)
    if (!previous) {
      return tokenize(highlighter, code, lang, light, dark)
    }
    if (code === previous.lastCode) {
      return previous.lastResult
    }
    if (previous.prefix.length === 0) {
      return tokenize(highlighter, code, lang, light, dark)
    }
    const rest = code.slice(previous.prefix.length)
    const tail = tokenize(highlighter, rest, lang, light, dark, previous.grammarState)
    shiftOffsets(tail.tokens, previous.prefix.length)
    return { ...tail, tokens: previous.rows.concat(tail.tokens) }
  }
  // 仅流式代码块保留增量行前缀，并限制在小型 LRU 槽位内。
  const previous = takeMatchingStreamPrefix(lang, light, dark, code)
  if (previous && code === previous.lastCode) {
    putStreamPrefix(previous)
    return previous.lastResult
  }
  let prefix = previous ? previous.prefix : ''
  let rows = previous ? previous.rows : []
  let grammarState = previous?.grammarState
  const lastNewline = code.lastIndexOf('\n') + 1
  if (lastNewline > prefix.length) {
    const chunk = tokenize(
      highlighter,
      code.slice(prefix.length, lastNewline),
      lang,
      light,
      dark,
      grammarState,
    )
    const completed = chunk.tokens
    completed.pop()
    shiftOffsets(completed, prefix.length)
    rows = rows.concat(completed)
    grammarState = chunk.grammarState
    prefix = code.slice(0, lastNewline)
  }
  const tail = tokenize(highlighter, code.slice(lastNewline), lang, light, dark, grammarState)
  shiftOffsets(tail.tokens, lastNewline)
  const result: HighlightResult = { ...tail, tokens: rows.concat(tail.tokens) }
  putStreamPrefix({
    lang,
    light,
    dark,
    prefix,
    rows,
    grammarState,
    lastCode: code,
    lastResult: result,
  })
  return result
}

/**
 * Shared single-instance Shiki code plugin for Streamdown.
 * Unlike `@streamdown/code`, which creates one Shiki highlighter per language/theme pair and keeps
 * up to 5,000 blocks / 300,000 tokens plus unbounded prefix caches, this shares one highlighter
 * across all languages and bounds both caches.
 */
export function createCodePlugin(options: CodePluginOptions = {}): CodeHighlighterPlugin {
  const defaultThemes: [ThemeInput, ThemeInput] = options.themes ?? ['github-light', 'github-dark']
  return {
    name: 'shiki',
    type: 'code-highlighter',
    supportsLanguage(language: BundledLanguage) {
      return SUPPORTED.has(normalizeLanguage(language))
    },
    getSupportedLanguages() {
      return Array.from(SUPPORTED) as BundledLanguage[]
    },
    getThemes() {
      return defaultThemes
    },
    highlight(
      { code, language, themes, isIncomplete = false }: HighlightOptions,
      callback?: (result: HighlightResult) => void,
    ): HighlightResult | null {
      if (tooLargeForHighlight(code)) return plainResult(code)
      const normalized = normalizeLanguage(language)
      const lang = SUPPORTED.has(normalized) ? normalized : 'text'
      const light = themeName(themes[0])
      const dark = themeName(themes[1])
      const key = cacheKey(code, lang, light, dark)
      const cached = getCached(key)
      if (cached) return cached

      if (
        sharedHighlighter &&
        loadedThemes.has(light) &&
        loadedThemes.has(dark) &&
        loadedLangs.has(lang)
      ) {
        const result = highlightWith(sharedHighlighter, code, lang, light, dark, isIncomplete)
        if (!isIncomplete) setCached(key, code, result)
        return result
      }

      void getSharedHighlighter()
        .then(async (highlighter) => {
          await Promise.all([
            ensureTheme(highlighter, themes[0]),
            ensureTheme(highlighter, themes[1]),
            ensureLanguage(highlighter, lang),
          ])
          let result = getCached(key)
          if (!result) {
            result = highlightWith(highlighter, code, lang, light, dark, isIncomplete)
            if (!isIncomplete) setCached(key, code, result)
          }
          callback?.(result)
        })
        .catch((error: unknown) => {
          console.error('[CodePlugin] Failed to highlight code:', error)
        })
      return null
    },
  }
}

/** 仅用于测试的缓存与内部状态检查辅助对象。 */
export const _codePluginCacheForTests = {
  size: () => tokenCache.size,
  cost: () => totalCost,
  streamPrefixCount: () => streamPrefixes.length,
  getHighlighter: () => sharedHighlighter,
  highlightWith,
  clear: () => {
    tokenCache.clear()
    totalCost = 0
    streamPrefixes.length = 0
    equivalentThemesCache = new WeakMap()
  },
}
