// How Search reads text: without case or accents. The host and the window share it, so what the
// host finds is what the window marks.

interface Folded {
  text: string
  /** For each character of `text`, where it starts in the original; one more for the end. */
  from: number[]
}

const ASCII_SIMPLE_LOWER = 'I'.toLocaleLowerCase() === 'i'

function isFastFoldable(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80 || (code >= 0x4e00 && code <= 0x9fff)) continue
    return false
  }
  return true
}

function foldChar(char: string): string {
  return char.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase()
}

/** The text without case and accents, remembering where each character came from. */
export function fold(text: string): Folded {
  if (text.length === 0) return { text: '', from: [0] }
  if (isFastFoldable(text)) {
    const folded = ASCII_SIMPLE_LOWER ? text.toLowerCase() : text.toLocaleLowerCase()
    const from = new Array<number>(text.length + 1)
    for (let i = 0; i <= text.length; i++) from[i] = i
    return { text: folded, from }
  }
  let folded = ''
  const from: number[] = []
  let at = 0
  for (const char of text) {
    const next = foldChar(char)
    for (let i = 0; i < next.length; i++) from.push(at)
    folded += next
    at += char.length
  }
  from.push(at)
  return { text: folded, from }
}

/** The text as matching reads it: no case, no accents. */
export function foldText(text: string): string {
  if (text.length === 0) return ''
  if (isFastFoldable(text)) {
    return ASCII_SIMPLE_LOWER ? text.toLowerCase() : text.toLocaleLowerCase()
  }
  return fold(text).text
}

/**
 * `foldText` of a long text in one pass, which is several times faster and, without the mapping
 * back, enough to tell whether words occur in it.
 */
export function foldBulk(text: string): string {
  if (text.length === 0) return ''
  if (isFastFoldable(text)) {
    return ASCII_SIMPLE_LOWER ? text.toLowerCase() : text.toLocaleLowerCase()
  }
  const stripped = text.normalize('NFD').replace(/\p{M}/gu, '')
  // Whole-string toLocaleLowerCase maps word-final Greek Sigma (U+03A3) to final sigma (U+03C2),
  // whereas per-character foldText/queryWords maps it to medial sigma (U+03C3).
  if (stripped.includes('\u03a3')) return fold(text).text
  return stripped.toLocaleLowerCase()
}

/** The words of a query, folded. */
export function queryWords(query: string): string[] {
  return foldText(query).split(/\s+/).filter(Boolean)
}

/** A Search query needs at least this many characters, of every word together. */
const CONVERSATION_QUERY_MIN = 2

/** Maximum highlighted or counted match spans per message entry. */
export const MAX_MATCH_SPANS = 2_000

/** A half-open character span `[start, end)` inside folded text. */
export interface TextSpan {
  start: number
  end: number
}

/** Whether the words of a query are enough to search the conversations for. */
export function longEnough(words: readonly string[]): boolean {
  return Array.from(words.join('')).length >= CONVERSATION_QUERY_MIN
}

function uniqueWords(words: readonly string[]): string[] {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const word of words) {
    if (word === '' || seen.has(word)) continue
    seen.add(word)
    unique.push(word)
  }
  return unique
}

/**
 * Finds all spans matching any of `words` in `foldedText`, in document order.
 * Matches for a single word are non-overlapping; overlapping matches from distinct words merge
 * into one span so highlighting and stepping treat them as a single occurrence.
 */
export function matchSpans(
  foldedText: string,
  words: readonly string[],
  limit = MAX_MATCH_SPANS,
): TextSpan[] {
  const unique = uniqueWords(words)
  if (unique.length === 0 || limit <= 0) return []
  const out: TextSpan[] = []
  if (unique.length === 1) {
    const word = unique[0]!
    for (
      let at = foldedText.indexOf(word, 0);
      at !== -1 && out.length < limit;
      at = foldedText.indexOf(word, at + word.length)
    ) {
      out.push({ start: at, end: at + word.length })
    }
    return out
  }
  const positions = unique.map((word) => foldedText.indexOf(word, 0))
  while (true) {
    let best = -1
    let bestPos = Infinity
    for (let i = 0; i < unique.length; i++) {
      const pos = positions[i]!
      if (pos !== -1 && pos < bestPos) {
        bestPos = pos
        best = i
      }
    }
    if (best === -1) break
    const word = unique[best]!
    const end = bestPos + word.length
    const prev = out.at(-1)
    if (prev && bestPos < prev.end) {
      if (end > prev.end) prev.end = end
    } else {
      if (out.length >= limit) break
      out.push({ start: bestPos, end })
    }
    positions[best] = foldedText.indexOf(word, end)
  }
  return out
}

/**
 * Counts how many matching spans `matchSpans(foldedText, words, limit)` would return without
 * allocating span objects.
 */
export function countMatchSpans(
  foldedText: string,
  words: readonly string[],
  limit = MAX_MATCH_SPANS,
): number {
  const unique = uniqueWords(words)
  if (unique.length === 0 || limit <= 0) return 0
  if (unique.length === 1) {
    const word = unique[0]!
    let count = 0
    for (
      let at = foldedText.indexOf(word, 0);
      at !== -1 && count < limit;
      at = foldedText.indexOf(word, at + word.length)
    ) {
      count++
    }
    return count
  }
  const positions = unique.map((word) => foldedText.indexOf(word, 0))
  let count = 0
  let prevEnd = -1
  while (true) {
    let best = -1
    let bestPos = Infinity
    for (let i = 0; i < unique.length; i++) {
      const pos = positions[i]!
      if (pos !== -1 && pos < bestPos) {
        bestPos = pos
        best = i
      }
    }
    if (best === -1) break
    const word = unique[best]!
    const end = bestPos + word.length
    if (bestPos < prevEnd) {
      if (end > prevEnd) prevEnd = end
    } else {
      if (count >= limit) break
      count++
      prevEnd = end
    }
    positions[best] = foldedText.indexOf(word, end)
  }
  return count
}
