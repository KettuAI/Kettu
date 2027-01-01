import { describe, expect, it } from 'vitest'
import {
  parseCsv,
  readCsvWorkbook,
  SHEET_LIMITS,
  type CellInput,
  type Workbook,
} from './artifact-sheet'
import { csvCells, csvOver, sheetCsv } from './sheet-csv'

const read = (csv: string): Workbook => readCsvWorkbook(csv, 'Data').book

/** The CSV file `csv` with its cells changed, saved over it. */
function saved(csv: string, edits: Record<string, CellInput> = {}): string {
  const book = read(csv)
  const sheet = { ...book.sheets[0]!, cells: { ...book.sheets[0]!.cells, ...edits } }
  return csvOver(csv, csvCells({ sheets: [sheet] }, sheet))
}

/** `csv` with its rows put in another order, each cell moved as the grid moves it. */
function reordered(csv: string, order: number[]): string {
  const { cells } = read(csv).sheets[0]!
  const moved = Object.entries(cells).map(([address, cell]) => {
    const [, column, row] = /^([A-Z]+)(\d+)$/.exec(address)!
    return [`${column}${order.indexOf(Number(row)) + 1}`, cell]
  })
  const sheet = { name: 'Data', cells: Object.fromEntries(moved) }
  return csvOver(csv, csvCells({ sheets: [sheet] }, sheet))
}

describe('a CSV file saved over', () => {
  const numbers = 'id,price\n1.10,1.50\n1e10,12e4\n1.0,.5\n5., 7 \n'

  it('keeps how numbers nobody changed are written', () => {
    const rows = parseCsv(saved(numbers, { A6: 'new', B6: 2.5 }))
    expect(rows).toEqual([...parseCsv(numbers), ['new', '2.5']])
    expect(read(numbers).sheets[0]!.cells).toMatchObject({ A2: { v: 1.1 }, B3: { v: 120000 } })
  })

  it('writes a changed number anew, and the old text once it is that number again', () => {
    expect(saved(numbers, { A2: { v: 1.2, text: '1.10' } })).toBe(numbers.replace('1.10', '1.2'))
    expect(saved(numbers, { A2: { v: 1.1, text: '1.10' } })).toBe(numbers)
  })

  it('moves the texts with their numbers', () => {
    expect(reordered('1.1\n1.10\n2.00\n', [3, 2, 1])).toBe('2.00\n1.10\n1.1\n')
  })

  it('is the same byte for byte when nothing changed', () => {
    for (const csv of [
      '\uFEFFa,b\r\n1.10,2\r\n',
      '"a","b"\n"1.10","x ""y"""\n',
      'a;b\n1,5;2\n',
      'a,b\r\n1,2\n3,4\r5,6',
      'a,b,,\n1,,,\n\n\n',
      'a\n\n"two\nlines",TRUE\n=A1+1,\' x\n',
      '',
      '\n',
      '-0,007,+5,9007199254740993\n',
      `=${'x'.repeat(SHEET_LIMITS.formula)}\n`,
    ]) {
      expect(saved(csv)).toBe(csv)
    }
  })

  it('changes only the field that was edited', () => {
    const csv = '\uFEFF"id","note"\r\n"1.10","a, b"\r\n2,plain,\n"3",=1+1'
    expect(saved(csv, { B2: 'c "d"' })).toBe(csv.replace('"a, b"', '"c ""d"""'))
    expect(saved(csv, { A2: 5 })).toBe(csv.replace('"1.10"', '"5"'))
    expect(saved(csv, { B4: { f: '=1+1', v: 2 } })).toBe(csv)
  })

  it('keeps the rows around one added or taken out', () => {
    const csv = '"a",1.0\n"b",2.0\n"c",3.0\n'
    const book = read(csv)
    const rows = csvCells(book, book.sheets[0]!)
    const added = [{ text: 'new', formula: null }]
    expect(csvOver(csv, rows.toSpliced(1, 0, added))).toBe('"a",1.0\nnew,\n"b",2.0\n"c",3.0\n')
    expect(csvOver(csv, rows.toSpliced(1, 1))).toBe('"a",1.0\n"c",3.0\n')
    const narrow = rows.map((row) => row.slice(0, 1))
    expect(csvOver(csv, narrow)).toBe('"a"\n"b"\n"c"\n')
    expect(csvOver('a,b\n1,2', [...rows, ...rows].slice(0, 1))).toBe('a,1.0')
  })

  it('fills the empty rows at its end before it adds any', () => {
    for (const end of ['\n', '\r\n']) {
      const csv = ['a,b', '1,2', ',', ''].join(end)
      expect(saved(csv, { A3: 3 })).toBe(['a,b', '1,2', '3,', ''].join(end))
      expect(saved(csv, { B2: 5, A3: 3, A4: 4 })).toBe(['a,b', '1,5', '3,', '4,', ''].join(end))
    }
    expect(saved('a,b\n1,2\n,\n"",\n,', { A4: 'x' })).toBe('a,b\n1,2\n,\n"x",\n,')
    expect(saved('a,b\n1,2\n\n\n', { A3: 3 })).toBe('a,b\n1,2\n3,\n\n')
    expect(saved('a,b\n1,2\n,\n', { A3: 1, B3: 2 })).toBe('a,b\n1,2\n1,2\n')
    expect(saved(',\n,\n', { A1: 'x' })).toBe('x,\n,\n')
  })

  it('leaves the empty rows at its end alone when a row is put in above the last', () => {
    const csv = 'a,b\n1,2\n3,4\n,\n'
    const book = read(csv)
    const rows = csvCells(book, book.sheets[0]!)
    const row = (...texts: string[]) => texts.map((text) => ({ text, formula: null }))
    const added = rows.toSpliced(1, 0, row('n', ''))
    expect(csvOver(csv, added)).toBe('a,b\nn,\n1,2\n3,4\n,\n')
    expect(csvOver(csv, added.with(3, row('3', '5')))).toBe('a,b\nn,\n1,2\n3,5\n,\n')
    expect(csvOver(csv, [...added, row('5', '')])).toBe('a,b\nn,\n1,2\n3,4\n5,\n')
  })

  it('ends a last line like the file did when rows follow it', () => {
    expect(saved('a,b\r\n1,2', { A3: 'x' })).toBe('a,b\r\n1,2\r\nx,')
  })
})

describe('a sheet exported as CSV', () => {
  it('takes each bound from the last content on that axis, ignoring style-only cells', () => {
    const cells = { C1: { f: '=1+1' }, A3: 0, D4: { s: { bold: true } } }
    const sheet = { name: 'Data', cells }
    expect(sheetCsv({ sheets: [sheet] }, sheet)).toBe(',,=1+1\r\n,,\r\n0,,\r\n')
  })

  it('exports and saves a CSV with 150,000 populated cells', () => {
    const csv = `${Array(20).fill('1').join(',')}\r\n`.repeat(7_500)
    const book = read(csv)
    const sheet = book.sheets[0]!
    expect(sheetCsv(book, sheet)).toBe(csv)

    sheet.cells.A1 = 2
    expect(csvOver(csv, csvCells(book, sheet))).toBe(csv.replace('1', '2'))
  })

  it('leaves out hidden rows and columns, which saving back keeps', () => {
    const cells = { A1: 'n', B1: 'secret', C1: 'v', A2: 'x', B2: 1, C2: 2, A3: 'y', C3: 3 }
    const sheet = { name: 'S', cells, hiddenRows: ['2'], hiddenColumns: ['B'] }
    expect(sheetCsv({ sheets: [sheet] }, sheet)).toBe('n,v\r\ny,3\r\n')
    expect(csvCells({ sheets: [sheet] }, sheet)).toHaveLength(3)
    const filter = { range: 'A1:C3', columns: { A: { values: ['x'] } } }
    expect(sheetCsv({ sheets: [] }, { name: 'S', cells, filter })).toBe('n,secret,v\r\nx,1,2\r\n')
  })

  it('prefixes text cells starting with spreadsheet formula triggers while keeping numbers and formulas', () => {
    const sheet = {
      name: 'S',
      cells: {
        A1: { v: '=1+1' },
        B1: '+2+2',
        C1: '-2+2',
        D1: '@SUM(A1:A2)',
        E1: '\tleading',
        F1: '\rleading',
        A2: '-12.5',
        B2: '+3',
        C2: '-1e5',
        D2: -12.5,
        E2: '=SUM(A1:A2)',
        F2: { f: '=1-5', v: -4 },
        A3: { f: '="=1+1"', v: '=1+1' },
        B3: '+1,2',
        C3: "'=already",
        D3: true,
        E3: 'plain',
        F3: { v: -12.5, text: '-12.50' },
      },
    }
    expect(sheetCsv({ sheets: [sheet] }, sheet)).toBe(
      [
        `'=1+1,'+2+2,'-2+2,'@SUM(A1:A2),'\tleading,"'\rleading"`,
        '-12.5,+3,-1e5,-12.5,=SUM(A1:A2),-4',
        `'=1+1,"'+1,2",'=already,TRUE,plain,-12.50`,
        '',
      ].join('\r\n'),
    )
  })

  it('guards only edited text when saving over existing CSV fields', () => {
    const csv = 'label,note\n+2+2,-2+2\n@SUM(A1),"\tindented"\n'
    expect(saved(csv)).toBe(csv)
    expect(saved(csv, { B2: { v: '=1+1' }, A3: '-foo' })).toBe(
      `label,note\n+2+2,'=1+1\n'-foo,"\tindented"\n`,
    )
  })

  it('guards new text and a formula replaced by identical text across saves', () => {
    const edits = {
      A1: { v: '=1+1' },
      B1: '+1-202-555-0100',
      C1: '-2+2',
      D1: '@SUM(A1)',
      A2: -42,
      B2: '+12',
      C2: { f: '=1+1' },
      D2: "'=already",
    }
    const csv = saved('"=1+1"\n', edits)
    expect(csv).toBe(`"'=1+1",'+1-202-555-0100,'-2+2,'@SUM(A1)\n-42,+12,=1+1,'=already\n`)
    const book = read(csv)
    const [texts, values] = csvCells(book, book.sheets[0]!)
    expect(texts!.every((cell) => cell.isText && cell.formula === null)).toBe(true)
    expect(values![2]!.formula).toBe('=1+1')
    expect(saved(csv, edits)).toBe(csv)
    expect(saved(csv)).toBe(csv)
  })
})
