import { describe, expect, it } from 'vitest'
import type { ICellData, IWorkbookData } from '@univerjs/presets'
import { resolveCells, type Workbook } from '@shared/artifact-sheet'
import { univerData, workbookOf } from './univer-data'

const FACE = 'Inter'

/** What the grid saves of `cells`, row 1 from A on, as a workbook. */
function saved(...cells: ICellData[]): Workbook {
  const data = {
    id: 'workbook',
    sheetOrder: ['s'],
    styles: {},
    sheets: { s: { id: 's', name: 'Sheet1', cellData: { 0: { ...cells } } } },
  } as unknown as IWorkbookData
  return workbookOf(data, undefined, FACE, new Map())
}

const values = (book: Workbook) => resolveCells(book, book.sheets[0]!).map((cell) => cell.value)
const styles = (book: Workbook) => resolveCells(book, book.sheets[0]!).map((cell) => cell.style)

/** A cell as the grid keeps one edited in place: its text in `p`, each line ended by `\r`. */
function rich(dataStream: string, more: Partial<ICellData> = {}): ICellData {
  return { v: null, p: { id: 'd', documentStyle: {}, body: { dataStream } }, ...more } as ICellData
}

describe('a cell the grid keeps as rich text', () => {
  it('is saved with all of its lines', () => {
    expect(values(saved(rich('ONE\rTWO\r\n')))).toEqual(['ONE\nTWO'])
  })

  it('keeps empty lines, outer spaces and tabs, and drops only the end the grid adds', () => {
    const book = saved(rich('\r a\tb \r\r\r\n'), rich('\u8868\r\u683c\r\n'))
    expect(values(book)).toEqual(['\n a\tb \n\n', '\u8868\n\u683c'])
  })

  it('takes the text shown over a value left beside it, and text that looks like a number', () => {
    expect(values(saved(rich('1\r2\r\n', { v: '1' }), rich('007\r\n')))).toEqual(['1\n2', '007'])
  })

  it('leaves out the marks the grid keeps between the letters', () => {
    expect(values(saved(rich('a\u001fb\u001ec\b\r\n')))).toEqual(['abc'])
  })

  it('keeps the style of the whole cell and wraps, so its lines show again', () => {
    const book = saved(rich('ONE\rTWO\r\n', { s: { bl: 1 } }), rich('one\r\n', { s: { bl: 1 } }))
    expect(styles(book)).toEqual([{ bold: true, wrap: true }, { bold: true }])
    const again = univerData(book, FACE).sheets!['sheet-0']!.cellData![0]![0]!
    expect(again.v).toBe('ONE\nTWO')
  })

  it('keeps the formula of a cell that has one', () => {
    const [cell] = resolveCells(...((b) => [b, b.sheets[0]!] as const)(saved({ f: '=A2', v: 3 })))
    expect(cell).toMatchObject({ formula: '=A2', value: 3 })
  })
})
