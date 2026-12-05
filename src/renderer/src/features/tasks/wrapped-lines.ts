// A chart's text breaks between words: at spaces, and in CJK text between the words
// Intl.Segmenter finds, where the browser alone would break between any two characters.
const CJK = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/u
const OPENING = /[([{\uff08\u300c\u300e\u300a\u3008\u3010\u3014\u201c\u2018]$/u
let segmenter: Intl.Segmenter | undefined
let measure: CanvasRenderingContext2D | null | undefined
let cachedFontFamily: string | null = null
let cachedFontAt = 0
const CACHE_LIMIT = 1000
const phraseCache = new Map<string, string[]>()
const widthCache = new Map<string, number>()
const linesCache = new Map<string, number>()

function remember<V>(cache: Map<string, V>, key: string, value: V): V {
  if (cache.size >= CACHE_LIMIT) cache.clear()
  cache.set(key, value)
  return value
}

/**
 * `text` as the runs a line must not break inside, each with the spaces after it. A run ends at a
 * space, or between two CJK words, unless the next line would start with punctuation or this one
 * end on an opening mark. Drawn with `Phrase`, the browser breaks the same way.
 */
export function phraseRuns(text: string): string[] {
  const hit = phraseCache.get(text)
  if (hit) return hit
  segmenter ??= new Intl.Segmenter(undefined, { granularity: 'word' })
  const runs: string[] = []
  let run = ''
  let prev: Intl.SegmentData | undefined
  for (const part of segmenter.segment(text)) {
    if (prev && breaksBetween(prev, part)) {
      runs.push(run)
      run = ''
    }
    run += part.segment
    prev = part
  }
  if (run) runs.push(run)
  return remember(phraseCache, text, runs)
}

function breaksBetween(prev: Intl.SegmentData, next: Intl.SegmentData): boolean {
  if (/^\s/u.test(next.segment)) return false
  if (/\s$/u.test(prev.segment)) return true
  if (!next.isWordLike || OPENING.test(prev.segment)) return false
  return CJK.test(prev.segment.slice(-1)) || CJK.test(next.segment.slice(0, 1))
}

/** 读取并短时缓存根字体名，避免二分测量循环里高频触发同步 getComputedStyle 重排。 */
function fontFamily(): string {
  const now = performance.now()
  if (cachedFontFamily !== null && now - cachedFontAt < 2_000) return cachedFontFamily
  cachedFontFamily =
    getComputedStyle(document.documentElement).getPropertyValue('--font-sans').trim() ||
    'sans-serif'
  cachedFontAt = now
  return cachedFontFamily
}

/** The canvas set to the interface face at `size` px and `weight`, or null without one. */
function measureIn(size: number, weight: number): CanvasRenderingContext2D | null {
  measure ??= document.createElement('canvas').getContext('2d')
  if (!measure) return null
  measure.font = `${weight} ${size}px ${fontFamily()}`
  return measure
}

/**
 * The lines `text` takes at `width` px in the interface face at `size` px and `weight`, broken
 * between the runs `phraseRuns` gives, so a step's tile can be made tall enough for its words.
 */
export function wrappedLines(text: string, size: number, weight: number, width: number): number {
  if (width <= 0) return 1
  const family = fontFamily()
  const key = `${family}|${weight}|${size}|${Math.round(width)}|${text}`
  const hit = linesCache.get(key)
  if (hit !== undefined) return hit
  const context = measureIn(size, weight)
  if (!context) return 1
  let lines = 1
  let line = 0
  for (const word of phraseRuns(text)) {
    const full = context.measureText(word).width
    if (line > 0 && line + context.measureText(word.trimEnd()).width > width) {
      lines++
      line = full
    } else line += full
  }
  return remember(linesCache, key, lines)
}

/** How wide `text` is on one line in the interface face at `size` px and `weight`. */
export function textWidth(text: string, size: number, weight: number): number {
  const family = fontFamily()
  const key = `${family}|${weight}|${size}|${text}`
  const hit = widthCache.get(key)
  if (hit !== undefined) return hit
  const value = measureIn(size, weight)?.measureText(text).width ?? 0
  return remember(widthCache, key, value)
}
