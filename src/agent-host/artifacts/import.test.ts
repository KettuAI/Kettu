import { describe, expect, it } from 'vitest'
import { parseWorkbook, type Workbook } from '@shared/artifact-sheet'
import { sheetCsv } from '@shared/sheet-csv'
import { readSheetFile } from './import'

const read = (name: string, csv: string) => readSheetFile(name, new TextEncoder().encode(csv))

async function imported(name: string, csv: string): Promise<Workbook> {
  const result = await read(name, csv)
  if (!result || 'failed' in result) throw new Error(`not imported: ${result?.failed}`)
  const parsed = parseWorkbook(new TextDecoder().decode(result.files[0]!.data))
  if ('problems' in parsed) throw new Error(parsed.problems.join(' '))
  return parsed.book
}

describe('readSheetFile on a CSV file', () => {
  it('keeps every digit of integers past the safe range', async () => {
    const csv = '9007199254740992\r\n9007199254740993\r\n-9007199254740993\r\n'
    const book = await imported('IDs.csv', csv)
    expect(sheetCsv(book, book.sheets[0]!)).toBe(csv)
    const numbers = await imported('Numbers.csv', '9007199254740991,1.5,1e21')
    expect(numbers.sheets[0]!.cells).toEqual({
      ...{ A1: 9007199254740991, B1: 1.5 },
      C1: { v: 1e21, text: '1e21' },
    })
  })

  it('says what lies past the last column or row', async () => {
    const lost = async (csv: string) => {
      const result = await read('Data.csv', csv)
      return result && 'lost' in result ? result.lost : result
    }
    const last = await imported('Wide.csv', `${','.repeat(255)}data`)
    expect(last.sheets[0]!.cells).toEqual({ IV1: 'data' })
    expect(await lost(`${','.repeat(255)}data`)).toEqual([])
    expect(await lost(`${','.repeat(256)}data`)).toEqual([{ kind: 'columns', count: 1 }])
    expect(await lost(`${'\n'.repeat(9_999)}data`)).toEqual([])
    expect(await lost(`${'\n'.repeat(10_000)}data`)).toEqual([{ kind: 'rows', count: 1 }])
    expect(await lost('x'.repeat(32_768))).toEqual([{ kind: 'texts', count: 1 }])
    // Empty fields past the limit hold nothing to lose.
    expect(await lost(`a${','.repeat(300)}`)).toEqual([])
  })

  it('keeps leading zeros and plus signs', async () => {
    const csv = '007,+8613800000000,-0.5,0,0.25\r\n'
    const book = await imported('Codes.csv', csv)
    expect(sheetCsv(book, book.sheets[0]!)).toBe(csv)
    expect(book.sheets[0]!.cells).toMatchObject({ A1: '007', C1: -0.5, D1: 0, E1: 0.25 })
  })

  it('names the sheet validly however the file name is cut', async () => {
    const name = async (file: string) => (await imported(`${file}.csv`, '42')).sheets[0]!.name
    expect(await name(`${'a'.repeat(30)}'more`)).toBe('a'.repeat(30))
    expect(await name("' 'quoted' '")).toBe('quoted')
    expect(await name(`${'a'.repeat(30)}\u{1F600}`)).toBe('a'.repeat(30))
    expect(await name('History')).toBe('History_')
  })
})
