// The charts of a workbook the Files pane previews: read from the file and drawn from the values
// its cells were saved with, as the sheet shows them.

import { chartData, columnName, parseCell, type ChartData, type SheetChart } from './artifact-sheet'
import type { WorkbookSheet } from './artifact-sheet'
import { readXlsxParts, type UnreadChart } from './xlsx-read'

/** What this needs of a sheet SheetJS parsed with dense cells. */
export interface ParsedSheet {
  '!cols'?: ({ wpx?: number; hidden?: boolean } | null | undefined)[]
  '!rows'?: ({ hpx?: number; hidden?: boolean } | null | undefined)[]
  '!data'?: ({ v?: unknown } | null | undefined)[][]
}

/** A chart of a sheet, at the cell its top left corner is over; without data when it did not read. */
export type PreviewChart = { row: number; col: number } & (
  { chart: SheetChart; data: ChartData } | { chart: UnreadChart; data: null }
)

/** A sheet's column widths and row heights as a workbook keeps them, which place its charts. */
function sizesOf(name: string, sheet: ParsedSheet): WorkbookSheet {
  const columns: Record<string, number> = {}
  const rows: Record<string, number> = {}
  sheet['!cols']?.forEach((col, i) => {
    const px = col?.hidden ? 0 : col?.wpx
    if (px !== undefined) columns[columnName(i)] = px
  })
  sheet['!rows']?.forEach((row, i) => {
    const px = row?.hidden ? 0 : row?.hpx
    if (px !== undefined) rows[String(i + 1)] = px
  })
  return { name, cells: {}, columns, rows }
}

/** The charts of each sheet in `sheets`; a sheet that was not parsed, as a hidden one, is not there. */
export async function previewCharts(
  bytes: Uint8Array,
  sheets: Record<string, ParsedSheet | undefined>,
): Promise<Map<string, PreviewChart[]>> {
  const parsed = new Map(
    Object.entries(sheets).flatMap(([name, sheet]) => (sheet ? [[name, sheet] as const] : [])),
  )
  const sizes = new Map([...parsed].map(([name, sheet]) => [name, sizesOf(name, sheet)]))
  const out = new Map<string, PreviewChart[]>()
  for (const [name, { charts = [], unread = [] }] of await readXlsxParts(bytes, sizes)) {
    const sheet = parsed.get(name)
    const hidden = {
      row: (row: number) => sheet?.['!rows']?.[row]?.hidden === true,
      column: (col: number) => sheet?.['!cols']?.[col]?.hidden === true,
    }
    const shown: PreviewChart[] = []
    for (const chart of charts) {
      const at = parseCell(chart.at)
      const data = chartData(
        chart,
        (cell) => {
          const v = sheet?.['!data']?.[cell.row]?.[cell.col]?.v
          return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? v : null
        },
        hidden,
      )
      if (at && data) shown.push({ ...at, chart, data })
    }
    for (const chart of unread) {
      const at = parseCell(chart.at)
      if (at) shown.push({ ...at, chart, data: null })
    }
    if (shown.length > 0) out.set(name, shown)
  }
  return out
}
