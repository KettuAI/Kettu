// The order and the widths of a page's table. Widths come from what every row says, not from the
// rows that are drawn, so no column moves while the table is scrolled or read again.

import type {
  PluginTableBlock,
  PluginTableCell,
  PluginTableColumn,
  PluginTableRow,
  PluginTableSort,
  PluginValue,
} from '@shared/plugin-page'
import { isAmount, valueText } from './value-text'

export function cellOf(row: PluginTableRow, column: PluginTableColumn): PluginTableCell | null {
  const cell = row.cells[column.key]
  if (cell === undefined) return null
  return typeof cell === 'object' ? cell : { value: cell }
}

function compare(a: PluginValue, b: PluginValue, words: Intl.Collator): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b
  // Numbers stand before words in a column that has both.
  if (typeof a === 'number') return -1
  if (typeof b === 'number') return 1
  return words.compare(a, b)
}

/** The rows in an order of the user's; those with nothing in the column stay last. */
export function sortedRows(
  rows: readonly PluginTableRow[],
  { column, descending }: PluginTableSort,
  locale: string,
): PluginTableRow[] {
  const words = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' })
  const value = (row: PluginTableRow): PluginValue | null => {
    const cell = row.cells[column]
    const of = typeof cell === 'object' ? cell.value : cell
    return of === undefined || of === '' ? null : of
  }
  return [...rows].sort((a, b) => {
    const [left, right] = [value(a), value(b)]
    if (left === null || right === null) return Number(left === null) - Number(right === null)
    const order = compare(left, right, words)
    return descending ? -order : order
  })
}

export interface DrawnColumn extends PluginTableColumn {
  /** Whether it stands at the end of its room, as amounts do. */
  end: boolean
  /** Characters it is given room for. */
  chars: number
}

const LEAST = 6
const MOST = 34

/** Characters as wide as a digit: a Chinese one takes two. */
function widthOf(text: string): number {
  let width = 0
  for (const char of text.slice(0, 80)) width += char > '\u2e7f' ? 2 : 1
  return width
}

export function drawnColumns({ columns, rows }: PluginTableBlock): DrawnColumn[] {
  return columns.map((column) => {
    // Room for the heading and its arrow.
    let chars = Math.max(LEAST, widthOf(column.label) + (column.sortable ? 3 : 1))
    let numbers = 0
    let words = 0
    for (const row of rows) {
      const cell = cellOf(row, column)
      if (!cell) continue
      if (typeof cell.value === 'number') numbers += 1
      else if (cell.value !== '') words += 1
      if (chars >= MOST) continue
      const own =
        widthOf(valueText(cell.value, column, 0)) + (cell.tone ? 2 : 0) + (cell.icon ? 3 : 0)
      chars = Math.max(chars, own, cell.note ? widthOf(cell.note) * 0.9 : 0)
    }
    const end = column.align
      ? column.align === 'end'
      : numbers > 0 && words === 0 && isAmount(column)
    // A word may be cut and read in full by pointing at it; an amount may not.
    return { ...column, end, chars: numbers > 0 ? chars + 1 : Math.min(MOST, chars) }
  })
}
