import { describe, expect, it } from 'vitest'
import { parseWorkbook, sheetCsv, type Workbook } from '@shared/artifact-sheet'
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
    expect(numbers.sheets[0]!.cells).toEqual({ A1: 9007199254740991, B1: 1.5, C1: 1e21 })
  })

  it('refuses a file with data past the last column or row', async () => {
    const last = await imported('Wide.csv', `${','.repeat(255)}data`)
    expect(last.sheets[0]!.cells).toEqual({ IV1: 'data' })
    expect(await read('Wide.csv', `${','.repeat(256)}data`)).toEqual({ failed: 'too_large' })
    expect(await read('Long.csv', `${'\n'.repeat(10_000)}data`)).toEqual({ failed: 'too_large' })
    // Empty fields past the limit hold nothing to lose.
    expect((await imported('Empty.csv', `a${','.repeat(300)}`)).sheets[0]!.cells).toEqual({
      A1: 'a',
    })
  })

  it('names the sheet validly however the file name is cut', async () => {
    const name = async (file: string) => (await imported(`${file}.csv`, '42')).sheets[0]!.name
    expect(await name(`${'a'.repeat(30)}'more`)).toBe('a'.repeat(30))
    expect(await name("' 'quoted' '")).toBe('quoted')
    expect(await name(`${'a'.repeat(30)}\u{1F600}`)).toBe('a'.repeat(30))
    expect(await name('History')).toBe('History_')
  })
})
