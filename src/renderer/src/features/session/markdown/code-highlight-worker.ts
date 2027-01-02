// 基于 `shiki/core` 轻核的独立 Web Worker：仅加载主线程按需传入的纯 JSON 语言与主题定义，
// 避免将 200+ 种内置语言全部内联进 IIFE Worker 导致产物体积膨胀。

import { createHighlighterCoreSync, type HighlighterCore, type RegexEngine } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import {
  createTokenizer,
  stripNonCloneableFields,
  type CodeHighlightJob,
  type CodeHighlightJobResult,
} from './code-highlight-shared'

const scope = self as unknown as Worker
const tokenizer = createTokenizer()
let highlighter: HighlighterCore | null = null
const loadedLangs = new Set<string>(['text', 'plaintext', 'txt', 'ansi'])
const loadedThemes = new Set<string>()
/** What the page has not been told yet; it compiles the same rules while it is idle. */
const neededRules = new Set<string>()

const javascript = createJavaScriptRegexEngine({ forgiving: true })
const engine: RegexEngine = {
  ...javascript,
  createScanner(patterns) {
    for (const pattern of patterns) if (typeof pattern === 'string') neededRules.add(pattern)
    return javascript.createScanner(patterns)
  },
}

function getHighlighter(): HighlighterCore {
  if (!highlighter) {
    highlighter = createHighlighterCoreSync({
      engine,
      langs: [],
      themes: [],
    })
  }
  return highlighter
}

scope.onmessage = (event: MessageEvent<CodeHighlightJob>) => {
  const { id, code, lang, light, dark, langRegs, themeRegs } = event.data
  try {
    const instance = getHighlighter()
    if (themeRegs) {
      for (const reg of themeRegs) {
        const name = typeof reg === 'object' && reg !== null && 'name' in reg ? reg.name : undefined
        if (typeof name === 'string' && loadedThemes.has(name)) continue
        instance.loadThemeSync(reg)
        if (typeof name === 'string') loadedThemes.add(name)
      }
    }
    if (langRegs && langRegs.length > 0) {
      const fresh = langRegs.filter((reg) => !loadedLangs.has(reg.name))
      if (fresh.length > 0) {
        instance.loadLanguageSync(fresh)
        for (const reg of fresh) loadedLangs.add(reg.name)
      }
    }
    const effectiveLang = loadedLangs.has(lang) ? lang : 'text'
    const result = stripNonCloneableFields(
      tokenizer.tokenize(instance, code, effectiveLang, light, dark),
    )
    const response: CodeHighlightJobResult = { id, result, rules: [...neededRules] }
    scope.postMessage(response)
    neededRules.clear()
  } catch (error) {
    const response: CodeHighlightJobResult = {
      id,
      error: error instanceof Error ? error.message : String(error),
    }
    scope.postMessage(response)
  }
}
