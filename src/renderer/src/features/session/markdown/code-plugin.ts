import {
  bundledLanguages,
  bundledLanguagesInfo,
  bundledThemes,
  createHighlighter,
  type BundledLanguage,
  type BundledTheme,
  type GrammarState,
  type Highlighter,
  type LanguageRegistration,
  type SpecialLanguage,
  type ThemedToken,
  type ThemeRegistrationAny,
} from 'shiki'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import { normalizeCodeLanguage } from '@shared/code-language'
import type {
  CodeHighlighterPlugin,
  CodePluginOptions,
  HighlightOptions,
  HighlightResult,
  ThemeInput,
} from '@streamdown/code'
import {
  createTokenizer,
  plainResult,
  shouldOffloadToWorker,
  themeName,
  tooLargeForHighlight,
  type CodeHighlightJob,
  type CodeHighlightJobResult,
} from './code-highlight-shared'
import CodeHighlightWorker from './code-highlight-worker?worker'

const CHARS_PER_COST = 64
const MAX_STREAM_PREFIXES = 8
const BUILTIN_PLAIN_LANGS = new Set(['text', 'plaintext', 'txt', 'ansi'])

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
  return normalizeCodeLanguage(language, ALIASES)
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

interface WorkerPendingJob {
  id: number | null
  key: string
  code: string
  lang: string
  light: string
  dark: string
  themes: [ThemeInput, ThemeInput]
  callbacks: Set<(result: HighlightResult) => void>
}

const engine = createJavaScriptRegexEngine({ forgiving: true })
const tokenizer = createTokenizer()
let sharedHighlighterPromise: Promise<Highlighter> | null = null
let sharedHighlighter: Highlighter | null = null
const loadedThemes = new Set<string>()
const loadedLangs = new Set<string>(['text', 'plaintext', 'txt'])
const loadingThemes = new Map<string, Promise<void>>()
const loadingLangs = new Map<string, Promise<void>>()

const tokenCache = new Map<string, CacheEntry>()
let totalCost = 0
const streamPrefixes: StreamPrefix[] = []

// Web Worker 懒加载单例、已发送资源集合与在途任务去重表。
let workerInstance: Worker | null = null
let workerDisabled = false
let nextWorkerJobId = 1
const workerSentLangs = new Set<string>()
const workerSentThemes = new Set<string>()
const workerJobsById = new Map<number, WorkerPendingJob>()
const workerJobsByKey = new Map<string, WorkerPendingJob>()
let workerFactoryOverride: (() => Worker) | null = null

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

function putStreamPrefix(entry: StreamPrefix): void {
  streamPrefixes.push(entry)
  if (streamPrefixes.length > MAX_STREAM_PREFIXES) {
    streamPrefixes.splice(0, streamPrefixes.length - MAX_STREAM_PREFIXES)
  }
}

function hasMatchingStreamPrefix(lang: string, light: string, dark: string, code: string): boolean {
  for (let i = streamPrefixes.length - 1; i >= 0; i--) {
    const entry = streamPrefixes[i]!
    if (entry.lang !== lang || entry.light !== light || entry.dark !== dark) continue
    if (entry.lastCode === code) return true
    if (entry.prefix.length > 0 && code.startsWith(entry.prefix)) return true
  }
  return false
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
    return tokenizer.tokenize(highlighter, code, lang, light, dark)
  }
  if (!isIncomplete) {
    const previous = takeMatchingStreamPrefix(lang, light, dark, code)
    if (!previous) {
      return tokenizer.tokenize(highlighter, code, lang, light, dark)
    }
    if (code === previous.lastCode) {
      return previous.lastResult
    }
    if (previous.prefix.length === 0) {
      return tokenizer.tokenize(highlighter, code, lang, light, dark)
    }
    const rest = code.slice(previous.prefix.length)
    const tail = tokenizer.tokenize(highlighter, rest, lang, light, dark, previous.grammarState)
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
    const chunk = tokenizer.tokenize(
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
  const tail = tokenizer.tokenize(
    highlighter,
    code.slice(lastNewline),
    lang,
    light,
    dark,
    grammarState,
  )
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

function highlightOnMainAsync(
  key: string,
  code: string,
  lang: string,
  light: string,
  dark: string,
  themes: readonly [ThemeInput, ThemeInput],
  isIncomplete: boolean,
  callbacks: Iterable<(result: HighlightResult) => void>,
): void {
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
      for (const cb of callbacks) cb(result)
    })
    .catch((error: unknown) => {
      console.error('[CodePlugin] Failed to highlight code:', error)
    })
}

async function resolveThemeReg(theme: ThemeInput): Promise<ThemeRegistrationAny | null> {
  if (typeof theme !== 'string') return theme as ThemeRegistrationAny
  const loader = bundledThemes[theme as BundledTheme]
  if (!loader) return null
  const mod = await loader()
  return mod.default
}

async function resolveLangRegs(lang: string): Promise<LanguageRegistration[] | null> {
  if (BUILTIN_PLAIN_LANGS.has(lang) || !SUPPORTED.has(lang)) return null
  const loader = bundledLanguages[lang as BundledLanguage]
  if (!loader) return null
  const mod = await loader()
  return Array.isArray(mod.default) ? mod.default : [mod.default]
}

function disposeWorker(): void {
  if (workerInstance) {
    workerInstance.terminate()
    workerInstance = null
  }
  workerSentLangs.clear()
  workerSentThemes.clear()
}

function failAllWorkerJobs(): void {
  const pending = [...workerJobsByKey.values()]
  workerJobsById.clear()
  workerJobsByKey.clear()
  for (const job of pending) {
    highlightOnMainAsync(
      job.key,
      job.code,
      job.lang,
      job.light,
      job.dark,
      job.themes,
      false,
      job.callbacks,
    )
  }
}

function getWorker(): Worker | null {
  if (workerDisabled) return null
  if (workerInstance) return workerInstance
  if (!workerFactoryOverride && typeof Worker !== 'function') return null
  try {
    const worker = workerFactoryOverride ? workerFactoryOverride() : new CodeHighlightWorker()
    worker.onmessage = (event: MessageEvent<CodeHighlightJobResult>) => {
      const { id, result, error } = event.data
      const job = workerJobsById.get(id)
      if (!job) return
      workerJobsById.delete(id)
      workerJobsByKey.delete(job.key)
      if (result) {
        setCached(job.key, job.code, result)
        for (const cb of job.callbacks) cb(result)
      } else {
        console.warn('[CodePlugin] Worker highlight failed, falling back to main thread:', error)
        highlightOnMainAsync(
          job.key,
          job.code,
          job.lang,
          job.light,
          job.dark,
          job.themes,
          false,
          job.callbacks,
        )
      }
    }
    worker.onerror = () => {
      workerDisabled = true
      disposeWorker()
      failAllWorkerJobs()
    }
    workerInstance = worker
    return worker
  } catch {
    workerDisabled = true
    return null
  }
}

function dispatchWorkerJob(worker: Worker, job: WorkerPendingJob): void {
  const needLang = !BUILTIN_PLAIN_LANGS.has(job.lang) && !workerSentLangs.has(job.lang)
  const missingThemes: ThemeInput[] = []
  if (!workerSentThemes.has(job.light)) missingThemes.push(job.themes[0])
  if (job.dark !== job.light && !workerSentThemes.has(job.dark)) missingThemes.push(job.themes[1])

  const sendNow = (langRegs?: LanguageRegistration[], themeRegs?: ThemeRegistrationAny[]) => {
    if (workerInstance !== worker || !workerJobsByKey.has(job.key)) return
    const id = nextWorkerJobId++
    job.id = id
    workerJobsById.set(id, job)
    const payload: CodeHighlightJob = {
      id,
      code: job.code,
      lang: job.lang,
      light: job.light,
      dark: job.dark,
      ...(langRegs && langRegs.length > 0 ? { langRegs } : {}),
      ...(themeRegs && themeRegs.length > 0 ? { themeRegs } : {}),
    }
    try {
      worker.postMessage(payload)
      if (langRegs && langRegs.length > 0) workerSentLangs.add(job.lang)
      if (themeRegs && themeRegs.length > 0) {
        for (const reg of themeRegs) {
          const name =
            typeof reg === 'object' && reg !== null && 'name' in reg ? reg.name : undefined
          if (typeof name === 'string') workerSentThemes.add(name)
        }
      }
    } catch {
      workerJobsById.delete(id)
      workerJobsByKey.delete(job.key)
      workerDisabled = true
      disposeWorker()
      highlightOnMainAsync(
        job.key,
        job.code,
        job.lang,
        job.light,
        job.dark,
        job.themes,
        false,
        job.callbacks,
      )
    }
  }

  // 语言与主题均已发往 Worker 缓存时直接同步派发，零异步微任务开销。
  if (!needLang && missingThemes.length === 0) {
    sendNow()
    return
  }

  void Promise.all([
    needLang ? resolveLangRegs(job.lang) : Promise.resolve(null),
    Promise.all(missingThemes.map(resolveThemeReg)),
  ])
    .then(([langRegs, resolvedThemes]) => {
      const themeRegs = resolvedThemes.filter((t): t is ThemeRegistrationAny => t !== null)
      sendNow(langRegs ?? undefined, themeRegs.length > 0 ? themeRegs : undefined)
    })
    .catch(() => {
      if (!workerJobsByKey.has(job.key)) return
      workerJobsByKey.delete(job.key)
      highlightOnMainAsync(
        job.key,
        job.code,
        job.lang,
        job.light,
        job.dark,
        job.themes,
        false,
        job.callbacks,
      )
    })
}

function offloadToWorker(
  key: string,
  code: string,
  lang: string,
  light: string,
  dark: string,
  themes: readonly [ThemeInput, ThemeInput],
  callback: (result: HighlightResult) => void,
): boolean {
  const worker = getWorker()
  if (!worker) return false
  const existing = workerJobsByKey.get(key)
  if (existing) {
    existing.callbacks.add(callback)
    return true
  }
  const job: WorkerPendingJob = {
    id: null,
    key,
    code,
    lang,
    light,
    dark,
    themes: [themes[0], themes[1]],
    callbacks: new Set([callback]),
  }
  workerJobsByKey.set(key, job)
  dispatchWorkerJob(worker, job)
  return true
}

/**
 * 供 Streamdown 使用的共享单实例 Shiki 高亮插件：
 * - 跨语言共享单个引擎并有界管理缓存；
 * - 流式代码块走增量行前缀复用，小块保留主线程同步零闪烁；
 * - 未命中缓存的大型静态代码块（>= 80 行或 >= 4 KB）自动下沉 `shiki/core` 轻核 Worker，
 *   按需复用主线程拆包的语言与主题 JSON，避免主线程掉帧且零包体膨胀。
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

      // 大型静态未缓存代码块且无流式前缀可复用时，优先卸载到 Web Worker，避免阻塞主线程。
      if (
        !isIncomplete &&
        callback &&
        shouldOffloadToWorker(code) &&
        !hasMatchingStreamPrefix(lang, light, dark, code) &&
        offloadToWorker(key, code, lang, light, dark, themes, callback)
      ) {
        return null
      }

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

      highlightOnMainAsync(
        key,
        code,
        lang,
        light,
        dark,
        themes,
        isIncomplete,
        callback ? [callback] : [],
      )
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
  setWorkerFactory: (factory: (() => Worker) | null) => {
    disposeWorker()
    workerJobsById.clear()
    workerJobsByKey.clear()
    workerDisabled = false
    workerFactoryOverride = factory
  },
  clear: () => {
    tokenCache.clear()
    totalCost = 0
    streamPrefixes.length = 0
    tokenizer.reset()
    disposeWorker()
    workerJobsById.clear()
    workerJobsByKey.clear()
    workerDisabled = false
    workerFactoryOverride = null
  },
}
