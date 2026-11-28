// Which of a Markdown table's columns hold numbers, so they line up on the right, and which hold
// wrapping text or long code/paths, with a compact or wide readable floor.

export type ProseColumnKind = 'compact' | 'wide'

interface HastNode {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

// A count, an amount or a measure: an optional sign or currency, digits with separators, a
// fraction, and a short unit such as %, ms, KB or x.
const NUMBER = /^[+\-−±~≈]?\s?[$€£¥]?\d[\d,_\u2009 ]*(?:\.\d+)?\s?(?:%|[a-zA-Zµ]{1,3}|×)?$/

function textOf(node: HastNode): string {
  if (node.type === 'text') return node.value ?? ''
  if (node.tagName === 'br') return '\n'
  return (node.children ?? []).map(textOf).join('')
}

function elements(node: HastNode | undefined, tag: string): HastNode[] {
  return (node?.children ?? []).filter((child) => child.tagName === tag)
}

function alignOf(cell: HastNode): unknown {
  const props = cell.properties ?? {}
  if (props.align) return props.align
  const style = typeof props.style === 'string' ? props.style : ''
  return /text-align\s*:/.test(style) ? style : null
}

/** How many body rows and columns the table has. */
export function tableSize(table: HastNode | undefined): { rows: number; columns: number } {
  const rows = elements(table, 'tbody').flatMap((body) => elements(body, 'tr'))
  const header = elements(table, 'thead').flatMap((head) => elements(head, 'tr'))[0]
  const columns = Math.max(
    elements(header, 'th').length,
    ...rows.map((row) => elements(row, 'td').length),
  )
  return { rows: rows.length, columns }
}

/**
 * The indexes of the columns whose body cells are all numbers, empty cells aside, leaving out a
 * column the Markdown aligns itself.
 */
export function numericColumns(table: HastNode | undefined): number[] {
  const rows = elements(table, 'tbody').flatMap((body) => elements(body, 'tr'))
  const width = tableSize(table).columns
  const numeric: number[] = []
  for (let column = 0; column < width; column++) {
    const cells = rows.map((row) => elements(row, 'td')[column]).filter(Boolean)
    if (cells.some((cell) => alignOf(cell))) continue
    const values = cells.map((cell) => textOf(cell).trim()).filter((value) => value !== '')
    if (values.length > 0 && values.every((value) => NUMBER.test(value))) numeric.push(column)
  }
  return numeric
}

// Past PROSE_WIDTH character widths a breakable cell is more than a short label and wraps; a
// double-width CJK character or fullwidth mark counts as two. Very long unbroken tokens (such as
// file paths or URLs past UNBROKEN_WRAP_WIDTH) also wrap when the table runs out of room, instead
// of stealing width and squeezing neighboring columns into vertical strips. Columns past
// WIDE_PROSE_WIDTH get a wider minimum measure so multi-column prose stays readable.
const PROSE_WIDTH = 24
const UNBROKEN_WRAP_WIDTH = 36
const WIDE_PROSE_WIDTH = 52
const WIDE_CHARS =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/gu

function visualWidth(text: string): { width: number; wide: number } {
  const wide = text.match(WIDE_CHARS)?.length ?? 0
  return { width: text.length + wide, wide }
}

function classifyCell(cell: HastNode | undefined): ProseColumnKind | null {
  if (!cell) return null
  const lines = textOf(cell)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
  if (lines.length === 0) return null

  let totalWidth = 0
  let maxLineWidth = 0
  let hasBreak = lines.length > 1
  for (const line of lines) {
    const { width, wide } = visualWidth(line)
    totalWidth += width
    if (width > maxLineWidth) maxLineWidth = width
    if (wide > 0 || /\s/.test(line)) hasBreak = true
  }

  const wraps = (totalWidth > PROSE_WIDTH && hasBreak) || maxLineWidth > UNBROKEN_WRAP_WIDTH
  if (!wraps) return null
  return totalWidth > WIDE_PROSE_WIDTH || maxLineWidth > WIDE_PROSE_WIDTH ? 'wide' : 'compact'
}

/**
 * Classifies columns that should wrap by their widest body cell: `compact` for short phrases and
 * medium paths, `wide` for long paragraphs, multi-line notes or long inline-code lists.
 */
export function proseColumnKinds(table: HastNode | undefined): Map<number, ProseColumnKind> {
  const rows = elements(table, 'tbody').flatMap((body) => elements(body, 'tr'))
  const width = tableSize(table).columns
  const kinds = new Map<number, ProseColumnKind>()
  for (let column = 0; column < width; column++) {
    let kind: ProseColumnKind | null = null
    for (const row of rows) {
      const cellKind = classifyCell(elements(row, 'td')[column])
      if (cellKind === 'wide') {
        kind = 'wide'
        break
      }
      if (cellKind === 'compact') kind = 'compact'
    }
    if (kind !== null) kinds.set(column, kind)
  }
  return kinds
}

/** The indexes of the columns that wrap instead of staying on one line. */
export function proseColumns(table: HastNode | undefined): number[] {
  return [...proseColumnKinds(table).keys()]
}

interface TableCellLike {
  hasAttribute(name: string): boolean
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  toggleAttribute(name: string, force?: boolean): boolean
}

interface TableLike {
  rows: ArrayLike<{ cells: ArrayLike<TableCellLike> }>
}

/** Applies numeric and prose sizing attributes to every header and body cell in place. */
export function applyTableColumnMarks(
  table: TableLike,
  numeric: readonly number[],
  prose: ReadonlyMap<number, ProseColumnKind>,
): void {
  const numericSet = new Set(numeric)
  for (let r = 0; r < table.rows.length; r++) {
    const cells = table.rows[r]!.cells
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i]!
      const isNum = numericSet.has(i)
      if (cell.hasAttribute('data-numeric') !== isNum) cell.toggleAttribute('data-numeric', isNum)
      const proseKind = prose.get(i) ?? null
      if (proseKind !== null) {
        if (cell.getAttribute('data-prose') !== proseKind) {
          cell.setAttribute('data-prose', proseKind)
        }
      } else if (cell.hasAttribute('data-prose')) {
        cell.removeAttribute('data-prose')
      }
    }
  }
}
