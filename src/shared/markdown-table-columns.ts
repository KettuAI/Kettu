// How a chat Markdown table is laid out, and its data read from HAST. Widths are estimated from the
// text, so a session opens without a layout read; the browser shares out the real ones.

import { remoteImageLabel } from './markdown-image-label'
import { isWebImage } from './markdown-web-images'

/**
 * What a table does with the width it has:
 * - `fits`: every cell on one line, spread over the reply's width.
 * - `cuts`: a little too wide, so its longest column ends in an ellipsis.
 * - `slides`: scrolls sideways as a whole, a record a line.
 * - `wraps`: long text breaks into lines.
 */
export type TableFit = 'fits' | 'cuts' | 'slides' | 'wraps'

export interface TableColumn {
  numeric: boolean
  /** The longest column of a table that `cuts`, which gives way. */
  gives: boolean
  /** Paths and names, which are never cut: their ends tell them apart. */
  whole: boolean
  /** Its text breaks into lines in a table that `wraps`. */
  wraps: boolean
  /** The room its pictures ask for, whose own size is not known yet. */
  picturePx: number | null
}

export interface TablePlan {
  fit: TableFit
  columns: TableColumn[]
  /** The width it would take with every cell on one line. */
  naturalPx: number
  /** The least width of a column that wraps, which keeps text out of a thin strip. */
  wrapPx: number
}

export interface ExtractedTableData {
  headers: string[]
  rows: string[][]
}

export interface HastNode {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

/** The gap between two columns, and what a text column keeps from the numbers before it. */
export const COLUMN_GAP_PX = 24
export const AFTER_NUMBERS_PX = 16
// All in em of the text: the least a column is cut to before the table slides, the length from which
// a cell counts as a sentence, the least width of wrapping text in a reply, and in the enlarged view
// the least it keeps before the table slides and the measure it then gets.
const CUT_EM = 14
const SENTENCE_EM = 20
const WRAP_EM = 9
const NARROW_EM = 24
const MEASURE_EM = 40

// Matches counts, amounts, and metrics: optional sign/currency, separated digits, decimals, and short units.
const NUMBER_RE =
  /^[+\-\u2212\u00b1~\u2248]?\s?[$\u20ac\u00a3\u00a5]?\d[\d,_\u2009 ]*(?:\.\d+)?\s?(?:%|[a-zA-Z\u00b5]{1,3}|\u00d7)?$/

const WIDE_CHAR =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u

// One emoji as drawn, however many code points spell it: a flag, a keycap, or a character shown as
// an emoji with its VS16, skin tone and ZWJ parts. Digits, # and * alone, and text symbols such as
// U+2605, do not match. A regex, since not every runtime of the shared code has Intl.Segmenter.
const EMOJI_GLOBAL =
  /\p{Regional_Indicator}{2}|[0-9#*]\ufe0f\u20e3|(?:\p{Emoji_Presentation}(?!\ufe0e)|\p{Extended_Pictographic}(?=\ufe0f|\p{Emoji_Modifier}))(?:\ufe0f|\p{Emoji_Modifier})*(?:\u200d\p{Extended_Pictographic}(?:\ufe0f|\p{Emoji_Modifier})*)*/gu
// The widest an emoji draws at table text sizes, measured in Chromium with Apple Color Emoji:
// 1.25em to 1.29em from 11px to 16px, the same in bold.
const EMOJI_EM = 1.29
// Text stars, which ratings use too, come from the CJK fallback font at a full em.
const TEXT_STAR = /[\u2605\u2606]/
// Pictographs drawn as text take about as much. Signs that draw at 0.67em or less keep their
// width: copyright, registered, trademark, double exclamation, information, the up-down arrow and
// the small squares.
const TEXT_PICTOGRAPH =
  /(?![\u00a9\u00ae\u203c\u2122\u2139\u2195\u25aa\u25ab])\p{Extended_Pictographic}/u
// VS15 asks for the text form of the character before it and draws nothing itself.
const TEXT_SELECTOR = '\ufe0e'

/** A UUID or a long hash, of which a table shows the first characters. */
const LONG_ID =
  /\b(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{20,64})\b/g

/** An id as a table shows it. */
export const shortId = (id: string): string => `${id.slice(0, 8)}\u2026`

/** Splits text into its long ids and what is between them; null when it has none. */
export function splitLongIds(text: string): { text: string; isId: boolean }[] | null {
  if (text.length < 20) return null
  const parts: { text: string; isId: boolean }[] = []
  let at = 0
  for (const match of text.matchAll(LONG_ID)) {
    if (match.index > at) parts.push({ text: text.slice(at, match.index), isId: false })
    parts.push({ text: match[0], isId: true })
    at = match.index + match[0].length
  }
  if (parts.length === 0) return null
  if (at < text.length) parts.push({ text: text.slice(at), isId: false })
  return parts
}

const withShortIds = (text: string): string =>
  text.length < 20 ? text : text.replace(LONG_ID, shortId)

const INLINE_ATOM_TAGS = new Set(['code', 'a', 'img'])
const BOLD_TAGS = new Set(['strong', 'b'])

const LINK_ICON_OVERHEAD_PX = 24
// The room a picture asks for, whose own size is not known yet: two of them fit side by side next
// to a short label in the reply column. A `width` attribute asks for its own, up to the widest a
// reply shows a picture.
const PICTURE_PX = 260
const PICTURE_MAX_PX = 600

function remoteLabelOf(node: HastNode): string | null {
  return remoteImageLabel(node.properties?.src, node.properties?.alt)
}

function textOf(node: HastNode | undefined): string {
  if (!node) return ''
  if (node.type === 'text') return node.value ?? ''
  if (node.tagName === 'br') return '\n'
  if (node.tagName === 'img') {
    const alt = node.properties?.alt
    return remoteLabelOf(node) ?? (typeof alt === 'string' ? alt : '')
  }
  return (node.children ?? []).map(textOf).join('')
}

/** Whether an image is drawn as a picture, or as a box to load it from, and not as a link. */
const isPicture = (node: HastNode): boolean => isWebImage(node) || remoteLabelOf(node) === null

/** Whether a node holds an image drawn as a picture; a remote one in text is a link, so text. */
export function hasPicture(node: HastNode | undefined): boolean {
  if (!node) return false
  if (node.tagName === 'img') return isPicture(node)
  return (node.children ?? []).some(hasPicture)
}

function pictureWidthPx(node: HastNode): number {
  const given = /^(\d+(?:\.\d+)?)(?:px)?$/i.exec(String(node.properties?.width ?? '').trim())
  return given ? Math.min(Number(given[1]), PICTURE_MAX_PX) : PICTURE_PX
}

function elements(node: HastNode | undefined, tag: string): HastNode[] {
  return (node?.children ?? []).filter((child) => child.tagName === tag)
}

function explicitAlignOf(cell: HastNode | undefined): string | null {
  if (!cell) return null
  const props = cell.properties ?? {}
  if (typeof props.align === 'string' && props.align.trim() !== '') {
    return props.align.trim().toLowerCase()
  }
  const style = typeof props.style === 'string' ? props.style : ''
  const match = /text-align\s*:\s*([a-z-]+)/i.exec(style)
  return match ? match[1]!.toLowerCase() : null
}

function headerAndBodyRows(table: HastNode | undefined): {
  headerCells: HastNode[]
  bodyRows: HastNode[][]
  columns: number
} {
  const headerRow = elements(table, 'thead').flatMap((head) => elements(head, 'tr'))[0]
  const headerCells = elements(headerRow, 'th')
  const bodyRows = elements(table, 'tbody')
    .flatMap((body) => elements(body, 'tr'))
    .map((row) => elements(row, 'td'))
  const columns = Math.max(headerCells.length, ...bodyRows.map((row) => row.length), 0)
  return { headerCells, bodyRows, columns }
}

/** Counts body rows and maximum columns of a HAST table node. */
export function tableSize(table: HastNode | undefined): { rows: number; columns: number } {
  const { bodyRows, columns } = headerAndBodyRows(table)
  return { rows: bodyRows.length, columns }
}

/** Extracts clean flat headers and body rows directly from the HAST table node. */
export function extractTableDataFromNode(table: HastNode | undefined): ExtractedTableData | null {
  const { headerCells, bodyRows, columns } = headerAndBodyRows(table)
  if (columns === 0) return null
  const cleanCell = (cell: HastNode | undefined) =>
    textOf(cell)
      .replace(/\s*\n\s*/g, ' ')
      .trim()
  const headers = Array.from({ length: columns }, (_, i) => cleanCell(headerCells[i]))
  const rows = bodyRows.map((row) => Array.from({ length: columns }, (_, i) => cleanCell(row[i])))
  return { headers, rows }
}

/** Returns lowercase searchable text for each body row (indexed in tbody order). */
export function tableRowSearchIndex(table: HastNode | undefined): string[] {
  const { bodyRows } = headerAndBodyRows(table)
  return bodyRows.map((row) =>
    row
      .map((cell) => textOf(cell).trim())
      .join(' ')
      .toLowerCase(),
  )
}

/** Returns indices of columns whose non-empty body values are all numeric and lack explicit alignment. */
export function numericColumns(table: HastNode | undefined): number[] {
  const { bodyRows, columns } = headerAndBodyRows(table)
  const numeric: number[] = []
  for (let column = 0; column < columns; column++) {
    const cells = bodyRows.map((row) => row[column]).filter(Boolean)
    if (cells.some((cell) => explicitAlignOf(cell) !== null)) continue
    const values = cells.map((cell) => textOf(cell).trim()).filter((value) => value !== '')
    if (values.length > 0 && values.every((value) => NUMBER_RE.test(value))) numeric.push(column)
  }
  return numeric
}

function measureText(text: string, fontSize: number, mono: boolean, bold: boolean): number {
  let px = 0
  const scale = bold ? 1.05 : 1
  const monoSize = fontSize * 0.9
  const rest = text.replace(EMOJI_GLOBAL, () => {
    px += (mono ? monoSize : fontSize) * EMOJI_EM
    return ''
  })
  for (const ch of rest) {
    if (ch === TEXT_SELECTOR) continue
    if (WIDE_CHAR.test(ch)) {
      px += fontSize * (mono ? 0.98 : 1.02) * scale
    } else if (/\s/.test(ch)) {
      px += fontSize * 0.34
    } else if (mono) {
      px += monoSize * 0.6
    } else if (TEXT_STAR.test(ch) || TEXT_PICTOGRAPH.test(ch)) {
      px += fontSize * 1.02 * scale
    } else if (/[MWQO]/.test(ch)) {
      px += fontSize * 0.82 * scale
    } else if (/[A-Z0-9]/.test(ch)) {
      px += fontSize * 0.66 * scale
    } else if (/[mw]/.test(ch)) {
      px += fontSize * 0.78 * scale
    } else if (/[ilI.,:;'`!|()[\]]/.test(ch)) {
      px += fontSize * 0.34 * scale
    } else {
      px += fontSize * 0.58 * scale
    }
  }
  return px
}

interface CellWidth {
  linePx: number
  widestPx: number
  picturePx: number
}

const endLine = (width: CellWidth): void => {
  width.widestPx = Math.max(width.widestPx, width.linePx)
  width.linePx = 0
}

function addWidth(node: HastNode, fontSize: number, bold: boolean, width: CellWidth): void {
  if (node.type === 'text') {
    withShortIds(node.value ?? '')
      .split(/\r?\n/)
      .forEach((line, index) => {
        if (index > 0) endLine(width)
        width.linePx += measureText(line, fontSize, false, bold)
      })
    return
  }
  if (node.tagName === 'br') return endLine(width)
  if (node.tagName === 'img' && isPicture(node)) {
    const px = pictureWidthPx(node)
    width.linePx += px
    width.picturePx = Math.max(width.picturePx, px)
    return
  }
  // A remote image is the link it is drawn as; a link around a picture is as wide as the picture.
  if (node.tagName && INLINE_ATOM_TAGS.has(node.tagName) && !hasPicture(node)) {
    const text = withShortIds(textOf(node).trim())
    if (!text) return
    const mono = node.tagName === 'code'
    width.linePx += measureText(text, fontSize, mono, bold) + (mono ? 0 : LINK_ICON_OVERHEAD_PX)
    return
  }
  const inBold = bold || (node.tagName !== undefined && BOLD_TAGS.has(node.tagName))
  for (const child of node.children ?? []) addWidth(child, fontSize, inBold, width)
}

function measureCell(cell: HastNode | undefined, fontSize: number, bold = false): CellWidth {
  const width: CellWidth = { linePx: 0, widestPx: 0, picturePx: 0 }
  if (cell) addWidth(cell, fontSize, bold, width)
  endLine(width)
  return width
}

const isDate = (cell: HastNode): boolean => {
  const text = textOf(cell).trim()
  return text.length < 26 && /^\d{4}-\d{2}-\d{2}/.test(text)
}

const isName = (cell: HastNode): boolean => /^[!-~]*$/.test(textOf(cell).trim())

/**
 * Decides how a table is laid out in `roomPx`. `whole` is the enlarged view, where nothing is cut:
 * long text wraps, and the table slides rather than squeeze it into a thin strip.
 */
export function planTable(
  table: HastNode | undefined,
  roomPx: number,
  fontSizePx: number,
  whole = false,
): TablePlan {
  const { headerCells, bodyRows, columns: count } = headerAndBodyRows(table)
  const numeric = new Set(numericColumns(table))
  const columns = Array.from({ length: count }, (_, index) => {
    const cells = bodyRows.flatMap((row) => row[index] ?? [])
    const measured = cells.map((cell) => measureCell(cell, fontSizePx))
    const widths = measured.map((cell) => cell.widestPx).sort((a, b) => a - b)
    const nameWidth = measureCell(headerCells[index], fontSizePx, true).widestPx
    return {
      numeric: numeric.has(index),
      dates: cells.length > 0 && cells.every(isDate),
      whole: cells.length > 0 && cells.every(isName),
      // Two pixels more than the estimate, since a column that turns out wider makes it slide.
      widestPx: Math.ceil(Math.max(nameWidth, widths.at(-1) ?? 0)) + 2,
      usualPx: widths[Math.floor((widths.length - 1) * 0.6)] ?? 0,
      picturePx: Math.max(0, ...measured.map((cell) => cell.picturePx)),
    }
  })

  const gaps = columns.reduce((sum, column, index) => {
    const next = columns[index + 1]
    if (!next) return sum
    return sum + COLUMN_GAP_PX + (column.numeric && !next.numeric ? AFTER_NUMBERS_PX : 0)
  }, 0)
  const naturalPx = columns.reduce((sum, column) => sum + column.widestPx, gaps)
  const longest = columns.reduce(
    (best, column, index) =>
      !column.whole && column.widestPx > (columns[best]?.widestPx ?? 0) ? index : best,
    -1,
  )
  const over = naturalPx - roomPx
  const sentences =
    count <= 3 || columns.filter((column) => column.usualPx > SENTENCE_EM * fontSizePx).length > 1

  let fit: TableFit = 'fits'
  if (over > 0) {
    if (whole || sentences) fit = 'wraps'
    else {
      const column = columns[longest]
      const isCut = column?.picturePx === 0 && column.widestPx - over >= CUT_EM * fontSizePx
      fit = isCut ? 'cuts' : 'slides'
    }
  }

  let wrapPx = WRAP_EM * fontSizePx
  if (whole) {
    const narrowPx = NARROW_EM * fontSizePx
    const squeezed = columns.reduce(
      (sum, column) => sum + Math.min(column.widestPx, narrowPx),
      gaps,
    )
    if (squeezed <= roomPx) wrapPx = narrowPx
    else if (!sentences) wrapPx = Math.min(MEASURE_EM * fontSizePx, roomPx)
  }

  return {
    fit,
    naturalPx,
    wrapPx: Math.round(wrapPx),
    columns: columns.map((column, index) => ({
      numeric: column.numeric,
      gives: fit === 'cuts' && index === longest,
      whole: column.whole,
      wraps: fit === 'wraps' && !column.dates && column.widestPx > wrapPx,
      picturePx: column.picturePx > 0 ? Math.ceil(column.widestPx) : null,
    })),
  }
}

interface TableRowLike {
  cells: ArrayLike<{ toggleAttribute(name: string, force?: boolean): boolean }>
}

/** Marks the cells of each column with what the styles ask of it. */
export function markTableColumns(
  table: { rows: ArrayLike<TableRowLike> },
  columns: readonly TableColumn[],
  pinned: number | null,
): void {
  for (let r = 0; r < table.rows.length; r++) {
    const { cells } = table.rows[r]!
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i]!
      const column = columns[i]
      cell.toggleAttribute('data-numeric', column?.numeric ?? false)
      cell.toggleAttribute('data-gives', column?.gives ?? false)
      cell.toggleAttribute('data-whole', column?.whole ?? false)
      cell.toggleAttribute('data-wraps', column?.wraps ?? false)
      cell.toggleAttribute('data-pinned', i === pinned)
    }
  }
}
