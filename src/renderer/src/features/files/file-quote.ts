// A passage selected in a file of the Files pane, as the composer quotes it: where it lies in the
// file, then its text or a structured summary when over the limit, so the agent gets focused
// context instead of a huge wall of code.

import type { Text } from '@codemirror/state'
import { QUOTE_LIMIT, quoteBlock } from '@renderer/features/session/entries/quote-block'
import { rootFileDisplayPath } from './multi-root'

export interface FilePassage {
  /** The first and last line it covers, from 1; null for a passage of rendered Markdown. */
  lines: [number, number] | null
  text: string
  column?: number
  /** Rendered Markdown's words, quoted as prose under the lines of the blocks they lie in. */
  prose?: boolean
}

export interface FileReviewPayload {
  projectPath?: string
  root?: string
  path: string
  startLine: number
  endLine: number
  text: string
  comment: string
}

const HEAD_PREVIEW_LINES = 6
const TAIL_PREVIEW_LINES = 4
const MAX_SYMBOLS = 8

// Common top-level declaration patterns across TS/JS, Go, Rust, Python, Java, C-family and Markdown.
const SYMBOL_PATTERNS: readonly RegExp[] = [
  /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?(?:class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\(|[A-Za-z_$][\w$]*\s*=>|function\b)/,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl|mod)\s+([A-Za-z_]\w*)/,
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/,
  /^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/,
  /^\s*#{1,3}\s+(.+?)\s*$/,
]

/** Formats `path#Lstart` or `path#Lstart-end`. */
export function lineRef(path: string, [start, end]: [number, number]): string {
  return `${path}#L${start}${end > start ? `-${end}` : ''}`
}

/**
 * The passage `from`-`to` selects in `doc`, without the line breaks at its ends, and the lines it
 * covers. Null when it holds only white space, or is the whole file, which goes as the file.
 */
export function selectedPassage(doc: Text, from: number, to: number): FilePassage | null {
  if (from === 0 && to === doc.length) return null
  const raw = doc.sliceString(from, to, '\n')
  const head = /^\n*/.exec(raw)![0].length
  const tail = /\n*$/.exec(raw)![0].length
  // A line break the file mixes in stays in its line, as the editor keeps it.
  const text = raw.slice(head, raw.length - tail).replace(/\r+$/gm, '')
  if (!text.trim()) return null
  return { lines: [doc.lineAt(from).number + head, doc.lineAt(to).number - tail], text }
}

// Sent quotes have no column. Multiline selections end the first row at the newline.
function excerptColumn(row: string, text: string): number {
  const newline = text.indexOf('\n')
  if (newline >= 0) return row.length - newline
  const column = row.indexOf(text)
  return column === row.lastIndexOf(text) ? column : -1
}

/** A stale or ambiguous passage can reveal its line without selecting unrelated code. */
export function passageSelection(
  doc: Text,
  target: number,
  excerpt?: { column?: number; text: string },
) {
  const line = Math.min(Math.max(Number.isFinite(target) ? Math.trunc(target) : 1, 1), doc.lines)
  const row = doc.line(line)
  if (line === target && excerpt?.text) {
    const column = excerpt.column ?? excerptColumn(row.text, excerpt.text)
    const anchor = row.from + column
    const head = anchor + excerpt.text.length
    if (
      anchor >= row.from &&
      anchor <= row.to &&
      head <= doc.length &&
      doc.sliceString(anchor, head, '\n') === excerpt.text
    )
      return { line, selection: { anchor, head } }
  }
  return { line, selection: { anchor: row.from } }
}

/** Extracts whole lines `startLine..endLine` (1-based, inclusive) from `doc`. */
export function linesPassage(doc: Text, startLine: number, endLine: number): FilePassage | null {
  if (doc.lines === 0) return null
  const lo = Math.min(Math.max(Math.min(startLine, endLine), 1), doc.lines)
  const hi = Math.min(Math.max(Math.max(startLine, endLine), 1), doc.lines)
  const from = doc.line(lo).from
  const to = doc.line(hi).to
  const text = doc.sliceString(from, to, '\n').replace(/\r+$/gm, '')
  return { lines: [lo, hi], text }
}

/** Extracts representative declaration names from a code passage for long-range summaries. */
function extractSymbols(lines: readonly string[]): string[] {
  const seen = new Set<string>()
  const names: string[] = []
  for (const line of lines) {
    for (const pattern of SYMBOL_PATTERNS) {
      const match = pattern.exec(line)
      const symbol = match?.[1]?.trim()
      if (symbol && !seen.has(symbol)) {
        seen.add(symbol)
        names.push(symbol)
        break
      }
    }
    if (names.length >= MAX_SYMBOLS) break
  }
  return names
}

/**
 * Summarizes a passage whose text exceeds `limit`: states its line and character counts, lists
 * detected symbols, and keeps a short head/tail excerpt so the agent can read the file directly.
 */
export function summarizePassage(
  path: string,
  lines: [number, number],
  text: string,
  limit = QUOTE_LIMIT,
): string {
  const [start, end] = lines
  const rows = text.split('\n')
  const lineCount = Math.max(rows.length, end - start + 1)
  const symbols = extractSymbols(rows)
  const metaParts = [
    `${lineCount} lines`,
    `${text.length} chars (over ${limit}-char inline limit)`,
    ...(symbols.length > 0 ? [`symbols: ${symbols.join(', ')}`] : []),
  ]
  let excerpt: string
  if (rows.length > HEAD_PREVIEW_LINES + TAIL_PREVIEW_LINES + 1) {
    const omitted = rows.length - HEAD_PREVIEW_LINES - TAIL_PREVIEW_LINES
    excerpt = [
      ...rows.slice(0, HEAD_PREVIEW_LINES),
      `// ... ${omitted} lines omitted (read ${lineRef(path, lines)}) ...`,
      ...rows.slice(-TAIL_PREVIEW_LINES),
    ].join('\n')
  } else {
    excerpt = text.slice(0, Math.min(480, Math.floor(limit / 2))).trimEnd() + '\n…'
  }
  // Guard against extremely long single-line minified text blowing up the summary excerpt.
  const maxExcerpt = Math.max(240, Math.min(900, Math.floor(limit * 0.6)))
  if (excerpt.length > maxExcerpt) {
    excerpt = `${excerpt.slice(0, maxExcerpt).trimEnd()}\n…`
  }
  const fence = ticks(excerpt, 3)
  const info = `${fenceLanguage(path) || 'text'} startLine=${start}`
  return `${inlineCode(lineRef(path, lines))}\nSummary (${metaParts.join(' · ')}):\n${fence}${info}\n${excerpt}\n${fence}`
}

/** The quote of a passage of the file `path`, relative to the project, for the composer. */
export function fileQuote(
  path: string,
  { lines, text, prose }: FilePassage,
  limit = QUOTE_LIMIT,
): string {
  // Rendered Markdown is prose, quoted as a passage of a reply is.
  if (!lines || prose)
    return `${inlineCode(lines ? lineRef(path, lines) : path)}\n${quoteBlock(text)}`
  if (text.length > limit) return summarizePassage(path, lines, text, limit)
  const [start] = lines
  const where = lineRef(path, lines)
  // Code keeps its lines and indentation only in a fence; a quote reads it as prose. The thread
  // numbers the fence's lines from `startLine`, as the file does, which needs a language before it.
  return `${inlineCode(where)}\n${fencedPassage(path, text, start)}`
}

/** A paste outside the source workspace keeps the code but has no local line target. */
export function fencedPassage(path: string, text: string, start?: number): string {
  const fence = ticks(text, 3)
  const info = (fenceLanguage(path) || 'text') + (start ? ` startLine=${start}` : '')
  return `${fence}${info}\n${text}\n${fence}`
}

/**
 * The first and last line, from 1, that the text from `from` to `to` covers, as the blocks of a
 * rendered Markdown file a selection lies in; a line break ending the span adds no line.
 */
export function spanLines(text: string, from: number, to: number): [number, number] {
  const lineAt = (at: number) => {
    let line = 1
    for (let i = text.indexOf('\n'); i >= 0 && i < at; i = text.indexOf('\n', i + 1)) line++
    return line
  }
  const start = Math.max(0, Math.min(from, text.length))
  const end = Math.max(start, Math.min(to, text.length))
  let last = end
  while (last > start && (text[last - 1] === '\n' || text[last - 1] === '\r')) last--
  return [lineAt(start), lineAt(Math.max(start, last - 1))]
}

/** The passage from `from` to `to` in the plain text of a file, without the line breaks at its ends. */
export function textPassage(text: string, from: number, to: number): FilePassage | null {
  const raw = text.slice(from, to)
  const head = /^[\r\n]*/.exec(raw)![0].length
  const words = raw.slice(head).replace(/[\r\n]+$/, '')
  if (!words.trim()) return null
  return { lines: spanLines(text, from + head, to), text: words.replace(/\r$/gm, '') }
}

/** Formats a 1-based line range as `L12` or `L12–L18`; null for rendered Markdown passages. */
export function formatPassageLines(lines: [number, number] | null): string | null {
  if (!lines) return null
  const [start, end] = lines
  return end > start ? `L${start}\u2013L${end}` : `L${start}`
}

/**
 * Formats a selection-anchored note using the same file quote representation, so only the
 * selected passage and the user's note are sent to the active agent.
 */
export function fileNoteMessage(path: string, passage: FilePassage, note: string): string {
  const quote = fileQuote(path, passage)
  const trimmed = note.trim()
  return trimmed ? `${quote}\n\n${trimmed}` : quote
}

/** A passage over the quote limit, cut at the end of a line where it can be. */
export function clipPassageText(text: string): string {
  if (text.length <= QUOTE_LIMIT) return text
  const cut = text.lastIndexOf('\n', QUOTE_LIMIT)
  return cut > 0 ? `${text.slice(0, cut)}\n…` : `${text.slice(0, QUOTE_LIMIT)}…`
}

/** Formats one or more file review items into a single structured message for the session. */
export function formatFileReviewsPrompt(
  reviews: readonly FileReviewPayload[],
  limit = QUOTE_LIMIT,
): string {
  return reviews
    .map((item) => {
      const quoted = fileQuote(
        rootFileDisplayPath(item.root, item.path, item.projectPath),
        { lines: [item.startLine, item.endLine], text: item.text },
        limit,
      )
      return `${quoted}\n\n${item.comment.trim()}`
    })
    .join('\n\n')
}

/** Backticks one longer than the longest run in `text`, so none of it closes them. */
function ticks(text: string, least: number): string {
  let longest = 0
  for (const run of text.matchAll(/`+/g)) longest = Math.max(longest, run[0].length)
  return '`'.repeat(Math.max(least, longest + 1))
}

function inlineCode(text: string): string {
  const mark = ticks(text, 1)
  const pad = text.includes('`') ? ' ' : ''
  return `${mark}${pad}${text}${pad}${mark}`
}

/**
 * The fence's language, by the file's extension as code blocks name most languages; none for the
 * languages the thread draws instead of showing their code.
 */
function fenceLanguage(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
  if (extension === 'svg') return 'xml'
  return /^[a-z0-9+#-]+$/.test(extension) && extension !== 'mermaid' && extension !== 'math'
    ? extension
    : ''
}
