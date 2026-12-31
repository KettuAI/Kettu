import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseWorkbook, type Workbook } from '@shared/artifact-sheet'
import { sheetCsv } from '@shared/sheet-csv'
import { readImport, readSheetFile } from './import'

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

  it('keeps oversized CSV formulas as text without dropping the sheet', async () => {
    const limit = `=${'x'.repeat(8_191)}`
    const over = `${limit}x`
    const long = `=${'x'.repeat(39_999)}`
    const csv = `${limit},"${over}",${long},42`
    const book = await imported('Data.csv', csv)
    expect(book.sheets[0]!.cells).toEqual({
      A1: limit,
      B1: { v: over },
      C1: { v: long.slice(0, 32_767) },
      D1: 42,
    })
    const parse = (A1: unknown) =>
      parseWorkbook(JSON.stringify({ sheets: [{ name: 'Data', cells: { A1 } }] }))
    expect(parse(over)).toHaveProperty('problems')
    expect(parse({ f: over })).toHaveProperty('problems')
    expect(parse({ v: long })).toHaveProperty('problems')
    expect(await read('Data.csv', csv)).toMatchObject({
      lost: [
        { kind: 'texts', count: 1 },
        { kind: 'formulas', count: 2 },
      ],
    })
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

describe('readImport folder path validation', () => {
  const temps: string[] = []

  afterEach(async () => {
    await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  async function makeFolder(files: Record<string, string>): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-import-test-'))
    temps.push(dir)
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(dir, ...rel.split('/'))
      await mkdir(path.dirname(full), { recursive: true })
      await writeFile(full, body, 'utf8')
    }
    return dir
  }

  it
    .skipIf(process.platform === 'win32')
    .each([
      'CON.html',
      'nul.txt',
      'assets/PRN.png',
      'COM1/data.json',
      'aux .txt',
      'COM\u00b9.txt',
      'CONIN$.txt',
    ])('rejects folder containing Windows reserved path %s', async (badPath) => {
    const dir = await makeFolder({
      'index.html': '<h1>Hi</h1>',
      [badPath]: 'x',
    })
    expect(await readImport(dir)).toEqual({ failed: 'bad_name' })
  })

  it('allows normal short non-ASCII file names in imported folders', async () => {
    const dir = await makeFolder({
      'index.html': '<h1>Hi</h1>',
      '说明.txt': 'hello',
    })
    const result = await readImport(dir)
    expect('failed' in result).toBe(false)
    if (!('failed' in result)) {
      expect(result.files.map((f) => f.path).sort()).toEqual(['index.html', '说明.txt'])
    }
  })
})
