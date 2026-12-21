// GFM table preprocessing helpers for inline math containing unescaped `|` pipes (such as
// `$|\det A|=1$` or `$|\lambda|=1$`) and closed single-block HTML captions immediately followed
// by a GFM table without a blank line.

import { BLOCKQUOTE_FENCE, closesFence, openingFence } from './markdown-code-fence'

/**
 * Unicode noncharacter placeholder used to shield unescaped `|` inside inline math on GFM table
 * rows while GFM table splitting runs, then restored back to `|` in the parsed AST.
 */
export const TABLE_MATH_PIPE_MASK = '\uFDD0'

const DOLLAR_BLOCK_OPEN = /^ {0,3}\$\$/
const DOLLAR_BLOCK_CLOSE = /\$\$[ \t]*$/
const LIST_ITEM_LINE = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/
const ATX_HEADING_LINE = /^ {0,3}#{1,6}(?:[ \t]|$)/
const THEMATIC_BREAK_LINE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/
const HTML_COMMENT_OPEN = /^ {0,3}<!--/
const HTML_RAW_BLOCK_OPEN = /^ {0,3}<(pre|script|style)(?=[\s>]|$)/i
const DELIMITER_CELL_RE = /^[ \t]*:?-{1,}:?[ \t]*$/

// Block-level caption/heading HTML tags that commonly precede a GFM table without a blank line.
const CAPTION_HTML_OPEN_LINE = /^ {0,3}<(p|div|center|h[1-6]|figcaption|caption)(?=[\s>]|$)/i
const CAPTION_HTML_CLOSE_END = /<\/(?:p|div|center|h[1-6]|figcaption|caption)>[ \t]*$/i
const HTML_TAG_TOKEN_RE = /<(\/?)([A-Za-z][A-Za-z0-9-]*)(?:\s[^<>]*)?(\/?)>/g
const HTML_VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
])

const CURRENCY_LEFT_RE = /^\d[\d,]*(?:\.\d+)?[kKmMbB%]?[ \t]*$/
const MATH_SIGNAL_RE = /[\\=<>^_(){}[\]+*/]/

type RawHtmlKind = 'comment' | 'pre' | 'script' | 'style'

interface QuoteSplit {
  prefix: string
  depth: number
  content: string
}

interface MathSpanCandidate {
  start: number
  end: number
  kind: 'dollar' | 'doubleDollar' | 'paren' | 'bracket'
  pipes: number[]
  inner: string
}

/** Active GFM table state tracked across consecutive lines. */
export interface ActiveTableState {
  quoteDepth: number
  colCount: number
}

/** Incremental scan state for `maskTableMathPipesIncremental`. */
export interface TableMathState {
  input: string
  live: boolean
  output: string
  /** True once `|` has appeared and the scanner tracks blocks/tables across chunks. */
  active: boolean
  settledInput: string
  settledOutput: string
  fence: string | null
  inDollarBlock: boolean
  rawHtml: RawHtmlKind | null
  inList: boolean
  blankBefore: boolean
  table: ActiveTableState | null
}

function indentOf(line: string): number {
  let width = 0
  for (const ch of line) {
    if (ch === ' ') width += 1
    else if (ch === '\t') width += 4 - (width % 4)
    else break
  }
  return width
}

function stripEol(line: string): { body: string; eol: string } {
  if (line.endsWith('\r\n')) return { body: line.slice(0, -2), eol: '\r\n' }
  if (line.endsWith('\n')) return { body: line.slice(0, -1), eol: '\n' }
  return { body: line, eol: '' }
}

/** Splits optional leading blockquote markers (`>`) from a line body. */
function splitBlockquote(body: string): QuoteSplit {
  let i = 0
  let depth = 0
  while (i < body.length) {
    let j = i
    let spaces = 0
    while (j < body.length && body[j] === ' ' && spaces < 3) {
      j += 1
      spaces += 1
    }
    if (body[j] === '>') {
      depth += 1
      j += 1
      if (body[j] === ' ' || body[j] === '\t') j += 1
      i = j
      continue
    }
    break
  }
  return { prefix: body.slice(0, i), depth, content: body.slice(i) }
}

function opensDollarBlock(content: string): boolean {
  const open = DOLLAR_BLOCK_OPEN.exec(content)
  if (!open) return false
  return !content.slice(open[0].length).includes('$$')
}

function closesDollarBlock(content: string): boolean {
  return DOLLAR_BLOCK_CLOSE.test(content)
}

function opensRawHtmlBlock(content: string): RawHtmlKind | null {
  if (HTML_COMMENT_OPEN.test(content)) {
    return content.includes('-->') ? null : 'comment'
  }
  const match = HTML_RAW_BLOCK_OPEN.exec(content)
  if (!match) return null
  const tag = match[1]!.toLowerCase() as 'pre' | 'script' | 'style'
  return new RegExp(`</${tag}\\s*>`, 'i').test(content) ? null : tag
}

function closesRawHtmlBlock(content: string, kind: RawHtmlKind): boolean {
  if (kind === 'comment') return content.includes('-->')
  return new RegExp(`</${kind}\\s*>`, 'i').test(content)
}

/**
 * Returns the column count if `content` (already stripped of blockquote prefix and EOL) is a valid
 * GFM table delimiter row, or `null` otherwise.
 */
export function isTableDelimiterRow(content: string): number | null {
  if (indentOf(content) >= 4) return null
  const trimmed = content.trim()
  if (trimmed.length === 0) return null
  // Per GFM spec, at least one `|` or `:` must appear so `---` stays a setext/thematic break.
  if (!trimmed.includes('|') && !trimmed.includes(':')) return null
  let inner = trimmed
  if (inner.startsWith('|')) inner = inner.slice(1)
  if (inner.endsWith('|')) inner = inner.slice(0, -1)
  if (inner.length === 0) return null
  const cells = inner.split('|')
  for (const cell of cells) {
    if (!DELIMITER_CELL_RE.test(cell)) return null
  }
  return cells.length
}

/**
 * Counts the number of GFM table cells on `content` (stripped of blockquote prefix and EOL),
 * matching `micromark-extension-gfm-table` escaping rules (`\|` and `\\`).
 */
export function countTableRowCells(content: string): number {
  const trimmed = content.trim()
  if (trimmed.length === 0) return 0
  const unescapedPipes: number[] = []
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!
    if (ch === '\\') {
      const next = trimmed[i + 1]
      if (next === '\\' || next === '|') i += 1
      continue
    }
    if (ch === '|') unescapedPipes.push(i)
  }
  // A line with only a single pipe and nothing else is not a valid GFM table header row.
  if (trimmed === '|') return 0
  let first = 0
  let last = unescapedPipes.length - 1
  if (first <= last && unescapedPipes[first] === 0) first += 1
  if (first <= last && unescapedPipes[last] === trimmed.length - 1) last -= 1
  const internalPipes = last >= first ? last - first + 1 : 0
  return internalPipes + 1
}

function isHorizontalSpace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t'
}

function isAsciiDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '9'
}

/**
 * Checks whether `content[start]` (`$`) opens a closed Pandoc single-dollar inline math span
 * within the same cell (no unescaped `|` or backtick before the closing `$`).
 */
function hasSameCellSingleDollar(content: string, start: number): boolean {
  if (content[start] !== '$') return false
  const next = content[start + 1]
  if (next === undefined || next === '$' || next === '`' || isHorizontalSpace(next)) return false
  for (let j = start + 1; j < content.length; j++) {
    const ch = content[j]!
    if (ch === '`' || ch === '|') return false
    if (ch === '\\') {
      if (j + 1 < content.length && content[j + 1] !== '`') j += 1
      continue
    }
    if (ch === '$') {
      if (isHorizontalSpace(content[j - 1])) return false
      const after = content[j + 1]
      if (after === '$' || isAsciiDigit(after)) return false
      return true
    }
  }
  return false
}

/** Returns whether a `$...$` candidate crossing `|` looks like two currency cells accidentally joined. */
function looksLikeCurrencyCrossCell(inner: string): boolean {
  const firstPipe = inner.indexOf('|')
  if (firstPipe === -1) return false
  // Currency literals do not contain TeX backslashes or structural math syntax.
  if (MATH_SIGNAL_RE.test(inner)) return false
  const before = inner.slice(0, firstPipe)
  const after = inner.slice(firstPipe + 1)
  if (!CURRENCY_LEFT_RE.test(before)) return false
  // Require whitespace around the pipe (typical `| $5 | 100$ |` cell padding) or trailing digits.
  return (
    (before.endsWith(' ') || before.endsWith('\t')) &&
    (after.startsWith(' ') || after.startsWith('\t'))
  )
}

/** Returns whether a single-dollar span crossing `|` has clear mathematical syntax on sparse rows. */
function hasStrongMathPipeSignal(inner: string): boolean {
  if (MATH_SIGNAL_RE.test(inner)) return true
  const trimmed = inner.trim()
  // Absolute value / norm / conditional notation directly touching a pipe (e.g. `$|x|$`, `$|a|b|$`).
  if (trimmed.startsWith('|') || trimmed.endsWith('|')) return true
  // Tight pipe without surrounding whitespace (e.g. `$a|b$`, `$x|y$`).
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '|' && !isHorizontalSpace(inner[i - 1]) && !isHorizontalSpace(inner[i + 1])) {
      return true
    }
  }
  return false
}

/**
 * Scans a single GFM table row (stripped of blockquote prefix and EOL) and masks unescaped `|`
 * inside closed inline math spans (`$...$`, `$$...$$`, `\(...\)`, `\[...\]`) with
 * `TABLE_MATH_PIPE_MASK`. Leaves inline code spans, escaped `\|`, and currency `$` literals intact.
 */
export function maskTableRowMathPipes(
  content: string,
  colCount: number,
  isHeader = false,
): { output: string; masked: boolean } {
  if (!content.includes('|') || content.includes(TABLE_MATH_PIPE_MASK)) {
    return { output: content, masked: false }
  }
  if (!content.includes('$') && !content.includes('\\(') && !content.includes('\\[')) {
    return { output: content, masked: false }
  }

  const rawCells = countTableRowCells(content)
  if (isHeader && rawCells <= colCount) {
    return { output: content, masked: false }
  }

  const candidates: MathSpanCandidate[] = []
  let i = 0
  while (i < content.length) {
    const ch = content[i]!

    // 1. Backslash: check `\(...\)` or `\[...\]` inline math, otherwise skip escaped char.
    if (ch === '\\') {
      const next = content[i + 1]
      if (next === '(' || next === '[') {
        const closer = next === '(' ? ')' : ']'
        const pipes: number[] = []
        let matchedEnd = -1
        for (let j = i + 2; j < content.length; j++) {
          const c = content[j]!
          if (c === '`') break
          if (c === '\\') {
            if (content[j + 1] === closer) {
              if (j > i + 2) matchedEnd = j + 2
              break
            }
            // Skip escaped pairs (`\\`, `\|`, `\cmd` first char) so `\\)` never closes early,
            // `\|` is not masked, and `\\|` leaves `|` visible on the next iteration.
            if (j + 1 < content.length && content[j + 1] !== '`') j += 1
            continue
          }
          if (c === '|') pipes.push(j)
        }
        if (matchedEnd !== -1) {
          if (pipes.length > 0) {
            candidates.push({
              start: i,
              end: matchedEnd,
              kind: next === '(' ? 'paren' : 'bracket',
              pipes,
              inner: content.slice(i + 2, matchedEnd - 2),
            })
          }
          i = matchedEnd
          continue
        }
        i += 2
        continue
      }
      i += next !== undefined ? 2 : 1
      continue
    }

    // 2. Inline code spans: skip matching backtick runs within the same table cell so `$` inside
    // code spans never triggers math detection. Unescaped `|` ends a cell in GFM before code spans.
    if (ch === '`') {
      let runLen = 1
      while (i + runLen < content.length && content[i + runLen] === '`') runLen += 1
      let matchedEnd = -1
      for (let j = i + runLen; j < content.length;) {
        const c = content[j]!
        if (c === '\\' && (content[j + 1] === '|' || content[j + 1] === '\\')) {
          j += 2
          continue
        }
        if (c === '|') break
        if (c === '`') {
          let closeLen = 1
          while (j + closeLen < content.length && content[j + closeLen] === '`') closeLen += 1
          if (closeLen === runLen) {
            matchedEnd = j + closeLen
            break
          }
          j += closeLen
          continue
        }
        j += 1
      }
      i = matchedEnd !== -1 ? matchedEnd : i + runLen
      continue
    }

    // 3. Inline `$$...$$` or Pandoc single-dollar `$...$`.
    if (ch === '$') {
      let dLen = 1
      while (i + dLen < content.length && content[i + dLen] === '$') dLen += 1
      if (dLen >= 3) {
        i += dLen
        continue
      }
      if (dLen === 2) {
        const pipes: number[] = []
        let matchedEnd = -1
        for (let j = i + 2; j < content.length; j++) {
          const c = content[j]!
          if (c === '`') break
          if (c === '\\') {
            if (j + 1 < content.length && content[j + 1] !== '`') j += 1
            continue
          }
          if (c === '$' && content[j + 1] === '$' && content[j + 2] !== '$') {
            if (j > i + 2) matchedEnd = j + 2
            break
          }
          if (c === '|') pipes.push(j)
        }
        if (matchedEnd !== -1) {
          if (pipes.length > 0) {
            candidates.push({
              start: i,
              end: matchedEnd,
              kind: 'doubleDollar',
              pipes,
              inner: content.slice(i + 2, matchedEnd - 2),
            })
          }
          i = matchedEnd
          continue
        }
        i += 2
        continue
      }

      // Single `$` by Pandoc / replyMath rule.
      const firstAfter = content[i + 1]
      if (
        firstAfter === undefined ||
        firstAfter === '$' ||
        firstAfter === '`' ||
        isHorizontalSpace(firstAfter)
      ) {
        i += 1
        continue
      }
      const pipes: number[] = []
      let matchedEnd = -1
      for (let j = i + 1; j < content.length; j++) {
        const c = content[j]!
        if (c === '`') break
        if (c === '\\') {
          if (j + 1 < content.length && content[j + 1] !== '`') j += 1
          continue
        }
        if (c === '$') {
          if (isHorizontalSpace(content[j - 1])) break
          const after = content[j + 1]
          if (after === '$' || isAsciiDigit(after)) break
          // Prevent an unclosed currency `$` in an earlier cell from stealing the opening `$` of
          // a self-contained same-cell math span (e.g. `| $5|$x$ |`).
          if (pipes.length > 0 && content[j - 1] === '|' && hasSameCellSingleDollar(content, j)) {
            break
          }
          matchedEnd = j + 1
          break
        }
        if (c === '|') pipes.push(j)
      }
      if (matchedEnd !== -1) {
        if (pipes.length > 0) {
          candidates.push({
            start: i,
            end: matchedEnd,
            kind: 'dollar',
            pipes,
            inner: content.slice(i + 1, matchedEnd - 1),
          })
        }
        i = matchedEnd
        continue
      }
      i += 1
      continue
    }

    i += 1
  }

  if (candidates.length === 0) return { output: content, masked: false }

  // Select which candidate spans to mask while protecting cross-cell currency literals.
  const selectedPipes: number[] = []
  const deferredCurrency: MathSpanCandidate[] = []

  for (const cand of candidates) {
    if (cand.kind !== 'dollar') {
      selectedPipes.push(...cand.pipes)
      continue
    }
    if (looksLikeCurrencyCrossCell(cand.inner)) {
      deferredCurrency.push(cand)
      continue
    }
    if (rawCells <= colCount && !hasStrongMathPipeSignal(cand.inner)) {
      continue
    }
    selectedPipes.push(...cand.pipes)
  }

  // Only accept a currency-shaped span like `$2 | 6$` when the row still has excess pipes and
  // masking it restores the expected column count.
  if (deferredCurrency.length > 0) {
    let remainingExcess = rawCells - selectedPipes.length - colCount
    for (const cand of deferredCurrency) {
      if (remainingExcess >= cand.pipes.length) {
        selectedPipes.push(...cand.pipes)
        remainingExcess -= cand.pipes.length
      }
    }
  }

  if (selectedPipes.length === 0) return { output: content, masked: false }

  const masked = replaceAtIndices(content, selectedPipes, TABLE_MATH_PIPE_MASK)
  if (isHeader && countTableRowCells(masked) !== colCount) {
    return { output: content, masked: false }
  }
  return { output: masked, masked: true }
}

function replaceAtIndices(text: string, indices: readonly number[], replacement: string): string {
  const sorted = [...indices].sort((a, b) => a - b)
  let out = ''
  let last = 0
  for (const idx of sorted) {
    out += text.slice(last, idx) + replacement
    last = idx + 1
  }
  out += text.slice(last)
  return out
}

/** Replaces every `TABLE_MATH_PIPE_MASK` placeholder with `|`. */
export function restoreTableMathPipeString(value: string): string {
  return value.includes(TABLE_MATH_PIPE_MASK) ? value.replaceAll(TABLE_MATH_PIPE_MASK, '|') : value
}

/** Checks whether a line is a valid GFM table header for `colCount` (with or without math pipe masking). */
function prepareHeaderLine(
  body: string,
  colCount: number,
  expectedQuoteDepth: number,
): { body: string; masked: boolean } | null {
  const split = splitBlockquote(body)
  if (split.depth !== expectedQuoteDepth) return null
  if (indentOf(split.content) >= 4) return null
  if (split.content.trim().length === 0) return null
  const masked = maskTableRowMathPipes(split.content, colCount, true)
  if (countTableRowCells(masked.output) !== colCount) return null
  return { body: split.prefix + masked.output, masked: masked.masked }
}

/**
 * Checks whether a single line (or short sequence of lines starting with a block caption/heading
 * tag) is a self-contained balanced HTML block that ends on its last line with a closing tag such
 * as `</p>`, `</div>`, `</center>`, `</h1..6>`, `</figcaption>`, or `</caption>`.
 */
function isBalancedClosedCaptionHtml(blockText: string): boolean {
  const trimmed = blockText.trimEnd()
  if (!CAPTION_HTML_OPEN_LINE.test(trimmed) || !CAPTION_HTML_CLOSE_END.test(trimmed)) return false
  if (HTML_COMMENT_OPEN.test(trimmed) || HTML_RAW_BLOCK_OPEN.test(trimmed)) return false
  const stack: string[] = []
  let closedAtEnd = false
  HTML_TAG_TOKEN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = HTML_TAG_TOKEN_RE.exec(trimmed)) !== null) {
    const isClose = match[1] === '/'
    const tag = match[2]!.toLowerCase()
    const isSelfClose = match[3] === '/' || HTML_VOID_TAGS.has(tag)
    if (isClose) {
      let found = -1
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k] === tag) {
          found = k
          break
        }
      }
      if (found === -1) return false
      stack.length = found
      closedAtEnd = stack.length === 0 && match.index + match[0].length === trimmed.length
    } else if (!isSelfClose) {
      stack.push(tag)
      closedAtEnd = false
    }
  }
  return stack.length === 0 && closedAtEnd
}

/**
 * Given a CommonMark `HTMLBlock` slice, returns the byte offset where a balanced closed HTML
 * caption block (`<p align="center">...</p>`, `<center>...</center>`, `<div align="center">...</div>`,
 * etc.) ends immediately before a GFM table (header + delimiter row), or `null` if none.
 */
export function splitClosedHtmlBeforeTable(htmlBlockText: string): {
  htmlEnd: number
  tableStart: number
} | null {
  if (!htmlBlockText.includes('|') || !CAPTION_HTML_OPEN_LINE.test(htmlBlockText)) return null
  const lines = htmlBlockText.split(/(?<=\n)/)
  if (lines.length < 3) return null
  let offset = 0
  for (let i = 0; i < lines.length - 2; i++) {
    const line = lines[i]!
    const { body } = stripEol(line)
    offset += line.length
    if (!CAPTION_HTML_CLOSE_END.test(body)) continue
    const prefixText = htmlBlockText.slice(0, offset)
    if (!isBalancedClosedCaptionHtml(prefixText)) continue
    const headerLine = stripEol(lines[i + 1]!).body
    const delimLine = stripEol(lines[i + 2]!).body
    const delimSplit = splitBlockquote(delimLine)
    if (delimSplit.depth !== 0) continue
    const colCount = isTableDelimiterRow(delimSplit.content)
    if (colCount === null) continue
    if (prepareHeaderLine(headerLine, colCount, 0) !== null) {
      const htmlEnd = offset - (line.endsWith('\r\n') ? 2 : line.endsWith('\n') ? 1 : 0)
      return { htmlEnd, tableStart: offset }
    }
  }
  return null
}

function lineInterruptsTable(content: string): boolean {
  if (content.trim() === '') return true
  if (openingFence(content) !== null) return true
  if (opensDollarBlock(content)) return true
  if (ATX_HEADING_LINE.test(content)) return true
  if (THEMATIC_BREAK_LINE.test(content)) return true
  if (LIST_ITEM_LINE.test(content)) return true
  if (HTML_COMMENT_OPEN.test(content) || HTML_RAW_BLOCK_OPEN.test(content)) return true
  return false
}

function scanTableMath(
  tail: string,
  live: boolean,
  initialFence: string | null,
  initialInDollarBlock: boolean,
  initialRawHtml: RawHtmlKind | null,
  initialInList: boolean,
  initialBlankBefore: boolean,
  initialTable: ActiveTableState | null,
): {
  tailOut: string
  settledEnd: number
  settledTailOut: string
  settledFence: string | null
  settledInDollarBlock: boolean
  settledRawHtml: RawHtmlKind | null
  settledInList: boolean
  settledBlankBefore: boolean
  settledTable: ActiveTableState | null
} {
  const lines = tail.split(/(?<=\n)/)
  let tailOut = ''
  let fence = initialFence
  let inDollarBlock = initialInDollarBlock
  let rawHtml = initialRawHtml
  let inList = initialInList
  let blankBefore = initialBlankBefore
  let table = initialTable
  let consumed = 0
  let canSettle = true
  let settledEnd = 0
  let settledTailOut = ''
  let settledFence = initialFence
  let settledInDollarBlock = initialInDollarBlock
  let settledRawHtml = initialRawHtml
  let settledInList = initialInList
  let settledBlankBefore = initialBlankBefore
  let settledTable = initialTable

  const settle = () => {
    settledEnd = consumed
    settledTailOut = tailOut
    settledFence = fence
    settledInDollarBlock = inDollarBlock
    settledRawHtml = rawHtml
    settledInList = inList
    settledBlankBefore = blankBefore
    settledTable = table
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const { body, eol } = stripEol(line)

    if (fence !== null) {
      tailOut += line
      consumed += line.length
      if (closesFence(body, fence, BLOCKQUOTE_FENCE)) {
        fence = null
        blankBefore = false
      }
      if (canSettle && line.endsWith('\n')) settle()
      continue
    }

    if (inDollarBlock) {
      tailOut += line
      consumed += line.length
      const split = splitBlockquote(body)
      if (closesDollarBlock(split.content)) {
        inDollarBlock = false
        blankBefore = false
      }
      if (canSettle && line.endsWith('\n')) settle()
      continue
    }

    if (rawHtml !== null) {
      tailOut += line
      consumed += line.length
      if (closesRawHtmlBlock(body, rawHtml)) {
        rawHtml = null
        blankBefore = false
      }
      if (canSettle && line.endsWith('\n')) settle()
      continue
    }

    const split = splitBlockquote(body)
    const blank = split.content.trim() === ''

    // Active GFM table body rows.
    if (table !== null) {
      if (
        split.depth === table.quoteDepth &&
        !blank &&
        !lineInterruptsTable(split.content) &&
        indentOf(split.content) < 4
      ) {
        const masked = maskTableRowMathPipes(split.content, table.colCount, false)
        tailOut += split.prefix + masked.output + eol
        consumed += line.length
        blankBefore = false
        if (canSettle && line.endsWith('\n')) settle()
        continue
      }
      table = null
    }

    if (blank) {
      tailOut += line
      consumed += line.length
      if (line.endsWith('\n')) {
        blankBefore = true
        if (canSettle) settle()
      } else {
        canSettle = false
      }
      continue
    }

    const fenceOpen = openingFence(body, BLOCKQUOTE_FENCE)
    if (fenceOpen !== null) {
      fence = fenceOpen
      if (split.depth === 0 && indentOf(split.content) === 0 && blankBefore) inList = false
      blankBefore = false
      tailOut += line
      consumed += line.length
      if (canSettle && line.endsWith('\n')) settle()
      continue
    }

    if (opensDollarBlock(split.content)) {
      inDollarBlock = true
      if (split.depth === 0 && indentOf(split.content) === 0 && blankBefore) inList = false
      blankBefore = false
      tailOut += line
      consumed += line.length
      if (canSettle && line.endsWith('\n')) settle()
      continue
    }

    if (split.depth === 0) {
      const htmlOpen = opensRawHtmlBlock(split.content)
      if (htmlOpen !== null) {
        rawHtml = htmlOpen
        if (indentOf(split.content) === 0 && blankBefore) inList = false
        blankBefore = false
        tailOut += line
        consumed += line.length
        if (canSettle && line.endsWith('\n')) settle()
        continue
      }
    }

    const wasBlankBefore = blankBefore
    if (split.depth === 0) {
      if (LIST_ITEM_LINE.test(split.content)) inList = true
      else if (indentOf(split.content) === 0 && wasBlankBefore) inList = false
    }
    const indentedCode = split.depth === 0 && wasBlankBefore && !inList && indentOf(body) >= 4
    blankBefore = false

    // Separate a self-contained closed HTML caption line from an immediately following GFM table.
    if (
      !indentedCode &&
      split.depth === 0 &&
      CAPTION_HTML_OPEN_LINE.test(body) &&
      CAPTION_HTML_CLOSE_END.test(body) &&
      isBalancedClosedCaptionHtml(body)
    ) {
      if (i + 2 < lines.length) {
        const nextHeader = stripEol(lines[i + 1]!).body
        const nextDelim = stripEol(lines[i + 2]!).body
        const delimSplit = splitBlockquote(nextDelim)
        const colCount = delimSplit.depth === 0 ? isTableDelimiterRow(delimSplit.content) : null
        if (colCount !== null && prepareHeaderLine(nextHeader, colCount, 0) !== null) {
          tailOut += line + (eol || '\n')
          consumed += line.length
          if (canSettle && line.endsWith('\n') && (!live || lines[i + 2]!.endsWith('\n'))) {
            settle()
          } else if (live && !lines[i + 2]!.endsWith('\n')) {
            canSettle = false
          }
          continue
        }
        if (live && !lines[i + 2]!.endsWith('\n')) {
          // Delimiter candidate on lines[i + 2] is still streaming and may complete next chunk.
          canSettle = false
        }
      } else if (live) {
        // Hold back until enough following lines arrive to confirm whether a table follows.
        canSettle = false
      }
    }

    // Detect a GFM table starting at lines[i] (header) + lines[i + 1] (delimiter).
    if (!indentedCode && i + 1 < lines.length) {
      const nextLine = lines[i + 1]!
      const nextStrip = stripEol(nextLine)
      const nextSplit = splitBlockquote(nextStrip.body)
      const colCount =
        nextSplit.depth === split.depth ? isTableDelimiterRow(nextSplit.content) : null
      if (colCount !== null) {
        const prepared = prepareHeaderLine(body, colCount, split.depth)
        if (prepared !== null) {
          tailOut += prepared.body + eol + nextLine
          consumed += line.length + nextLine.length
          table = { quoteDepth: split.depth, colCount }
          i += 1
          if (canSettle && nextLine.endsWith('\n')) settle()
          continue
        }
      }
      if (live && !nextLine.endsWith('\n')) {
        canSettle = false
      }
    } else if (live && !indentedCode && i + 1 === lines.length) {
      // The last line could become a table header once the next chunk brings a delimiter row.
      canSettle = false
    }

    tailOut += line
    consumed += line.length
    if (
      canSettle &&
      line.endsWith('\n') &&
      (!live || (i + 1 < lines.length && lines[i + 1]!.endsWith('\n')))
    ) {
      settle()
    }
  }

  return {
    tailOut,
    settledEnd,
    settledTailOut,
    settledFence,
    settledInDollarBlock,
    settledRawHtml,
    settledInList,
    settledBlankBefore,
    settledTable,
  }
}

/**
 * Incremental version of `maskTableMathPipes`: reuses the settled prefix from `previous` while
 * `markdown` only grows, scanning only the unsettled tail on each streaming frame.
 */
export function maskTableMathPipesIncremental(
  markdown: string,
  live: boolean,
  previous?: TableMathState,
  trustedAppend = false,
): TableMathState {
  if (previous && previous.input === markdown && previous.live === live) return previous

  if (
    previous &&
    !previous.active &&
    markdown.length >= previous.input.length &&
    (trustedAppend || markdown.startsWith(previous.input))
  ) {
    if (markdown.indexOf('|', previous.input.length) === -1) {
      return {
        input: markdown,
        live,
        output: markdown,
        active: false,
        settledInput: '',
        settledOutput: '',
        fence: null,
        inDollarBlock: false,
        rawHtml: null,
        inList: false,
        blankBefore: true,
        table: null,
      }
    }
  }

  if (
    previous &&
    previous.active &&
    previous.settledInput.length > 0 &&
    markdown.length >= previous.settledInput.length &&
    (trustedAppend || markdown.startsWith(previous.settledInput))
  ) {
    const baseOffset = previous.settledInput.length
    const tail = markdown.slice(baseOffset)
    const scanned = scanTableMath(
      tail,
      live,
      previous.fence,
      previous.inDollarBlock,
      previous.rawHtml,
      previous.inList,
      previous.blankBefore,
      previous.table,
    )
    const output = previous.settledOutput + scanned.tailOut
    if (!live) {
      return {
        input: markdown,
        live,
        output,
        active: true,
        settledInput: '',
        settledOutput: '',
        fence: null,
        inDollarBlock: false,
        rawHtml: null,
        inList: false,
        blankBefore: true,
        table: null,
      }
    }
    const settledInput =
      scanned.settledEnd > 0
        ? markdown.slice(0, baseOffset + scanned.settledEnd)
        : previous.settledInput
    const settledOutput =
      scanned.settledEnd > 0
        ? previous.settledOutput + scanned.settledTailOut
        : previous.settledOutput
    return {
      input: markdown,
      live,
      output,
      active: true,
      settledInput,
      settledOutput,
      fence: scanned.settledEnd > 0 ? scanned.settledFence : previous.fence,
      inDollarBlock: scanned.settledEnd > 0 ? scanned.settledInDollarBlock : previous.inDollarBlock,
      rawHtml: scanned.settledEnd > 0 ? scanned.settledRawHtml : previous.rawHtml,
      inList: scanned.settledEnd > 0 ? scanned.settledInList : previous.inList,
      blankBefore: scanned.settledEnd > 0 ? scanned.settledBlankBefore : previous.blankBefore,
      table: scanned.settledEnd > 0 ? scanned.settledTable : previous.table,
    }
  }

  if (!markdown.includes('|')) {
    return {
      input: markdown,
      live,
      output: markdown,
      active: false,
      settledInput: '',
      settledOutput: '',
      fence: null,
      inDollarBlock: false,
      rawHtml: null,
      inList: false,
      blankBefore: true,
      table: null,
    }
  }

  const scanned = scanTableMath(markdown, live, null, false, null, false, true, null)
  return {
    input: markdown,
    live,
    output: scanned.tailOut,
    active: true,
    settledInput: live && scanned.settledEnd > 0 ? markdown.slice(0, scanned.settledEnd) : '',
    settledOutput: live && scanned.settledEnd > 0 ? scanned.settledTailOut : '',
    fence: live && scanned.settledEnd > 0 ? scanned.settledFence : null,
    inDollarBlock: live && scanned.settledEnd > 0 ? scanned.settledInDollarBlock : false,
    rawHtml: live && scanned.settledEnd > 0 ? scanned.settledRawHtml : null,
    inList: live && scanned.settledEnd > 0 ? scanned.settledInList : false,
    blankBefore: live && scanned.settledEnd > 0 ? scanned.settledBlankBefore : true,
    table: live && scanned.settledEnd > 0 ? scanned.settledTable : null,
  }
}

/**
 * Masks unescaped `|` pipes inside inline math spans on GFM table rows with `TABLE_MATH_PIPE_MASK`
 * and separates closed single-line HTML captions immediately preceding a GFM table.
 */
export function maskTableMathPipes(markdown: string): string {
  return maskTableMathPipesIncremental(markdown, false).output
}
