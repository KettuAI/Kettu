import { describe, expect, it } from 'vitest'
import { cellName, readCsvWorkbook } from '@shared/artifact-sheet'
import { csvCells, csvOver } from '@shared/sheet-csv'
import { Grid, sortColumnOffset } from '@renderer/viewers/sheet/grid'

interface SortCall {
  column: number
  ascending: boolean
}

function invokeGridSort(
  area: { startRow: number; endRow: number; startColumn: number; endColumn: number },
  activeCell: { startRow: number; endRow: number; startColumn: number; endColumn: number } | null,
  format: 'sort-asc' | 'sort-desc',
): SortCall {
  const calls: SortCall[] = []
  const fakeRange = {
    getRange: () => area,
    getColumn: () => area.startColumn,
    getCellStyle: () => null,
    sort(spec: SortCall) {
      calls.push(spec)
      return fakeRange
    },
  }
  const fakeGrid = Object.create(Grid.prototype) as {
    book: {
      getActiveRange(): typeof fakeRange
      getActiveCell(): { getRange(): NonNullable<typeof activeCell> } | null
    }
    api: Record<string, unknown>
    format(f: 'sort-asc' | 'sort-desc', color: string | null): void
  }
  fakeGrid.book = {
    getActiveRange: () => fakeRange,
    getActiveCell: () => (activeCell ? { getRange: () => activeCell } : null),
  }
  fakeGrid.api = {}
  fakeGrid.format(format, null)
  expect(calls).toHaveLength(1)
  return calls[0]!
}

describe('sheet sort column offset (#13498)', () => {
  it('computes sort column offset relative to the selected range start column', () => {
    expect(sortColumnOffset({ startColumn: 0, endColumn: 2 }, { startColumn: 0 })).toBe(0)
    expect(sortColumnOffset({ startColumn: 1, endColumn: 3 }, { startColumn: 1 })).toBe(0)
    expect(sortColumnOffset({ startColumn: 1, endColumn: 3 }, { startColumn: 2 })).toBe(1)
    expect(sortColumnOffset({ startColumn: 1, endColumn: 3 }, { startColumn: 3 })).toBe(2)
    expect(sortColumnOffset({ startColumn: 1, endColumn: 1 }, { startColumn: 1 })).toBe(0)
    expect(sortColumnOffset({ startColumn: 2, endColumn: 4 }, null)).toBe(0)
    expect(sortColumnOffset({ startColumn: 2, endColumn: 4 }, undefined)).toBe(0)
    expect(sortColumnOffset({ startColumn: 2, endColumn: 4 }, { startColumn: 0 })).toBe(0)
    expect(sortColumnOffset({ startColumn: 2, endColumn: 4 }, { startColumn: 5 })).toBe(0)
  })

  it('sorts B2:D4 by the active B column (not C) and writes the expected order to synced CSV', () => {
    const sourceCsv = [
      'Ref0,Key,Value,Team',
      'Ref1,Zulu,20,Green',
      'Ref2,Alpha,30,Red',
      'Ref3,Lima,10,Green',
      '',
    ].join('\n')
    const { book } = readCsvWorkbook(sourceCsv, 'orders')
    const sheet = book.sheets[0]!
    const area = { startRow: 1, endRow: 3, startColumn: 1, endColumn: 3 } // B2:D4
    const activeB2 = { startRow: 1, endRow: 1, startColumn: 1, endColumn: 1 }

    const spec = invokeGridSort(area, activeB2, 'sort-asc')
    expect(spec).toEqual({ column: 0, ascending: true })

    // Mirrors Univer 1.6 FRangeSheetsSortMixin.sort: colIndex = spec.column + range.startColumn.
    const resolvedCol = spec.column + area.startColumn
    expect(resolvedCol).toBe(1) // Column B (Key)

    const rowIndices = [1, 2, 3]
    const sortedRows = [...rowIndices].sort((a, b) => {
      const va = String(sheet.cells[cellName({ row: a, col: resolvedCol })] ?? '')
      const vb = String(sheet.cells[cellName({ row: b, col: resolvedCol })] ?? '')
      return spec.ascending ? va.localeCompare(vb) : vb.localeCompare(va)
    })
    const nextCells = { ...sheet.cells }
    sortedRows.forEach((srcRow, idx) => {
      const dstRow = area.startRow + idx
      for (let col = area.startColumn; col <= area.endColumn; col++) {
        nextCells[cellName({ row: dstRow, col })] = sheet.cells[cellName({ row: srcRow, col })]!
      }
    })
    const nextSheet = { ...sheet, cells: nextCells }
    const syncedCsv = csvOver(sourceCsv, csvCells({ sheets: [nextSheet] }, nextSheet))
    expect(syncedCsv).toBe(
      [
        'Ref0,Key,Value,Team',
        'Ref1,Alpha,30,Red',
        'Ref2,Lima,10,Green',
        'Ref3,Zulu,20,Green',
        '',
      ].join('\n'),
    )
  })

  it('passes relative offset for non-first active column and descending sort', () => {
    const area = { startRow: 1, endRow: 3, startColumn: 1, endColumn: 3 } // B2:D4
    const activeC2 = { startRow: 1, endRow: 1, startColumn: 2, endColumn: 2 }
    expect(invokeGridSort(area, activeC2, 'sort-desc')).toEqual({ column: 1, ascending: false })
  })
})
