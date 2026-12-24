import { describe, expect, it } from 'vitest'
import { jsonText } from './json-text'
import {
  codeRows,
  findInCode,
  lineStarts,
  MAX_FOUND,
  MAX_LINE_CHARS,
  type CodeRows,
} from './long-code'
import { runSlice, runSliced, type Sliced } from './time-slices'

function finish<T>(work: Sliced<T>): { value: T; stops: number } {
  for (let stops = 0; ; stops++) {
    const step = work.next()
    if (step.done) return { value: step.value, stops }
  }
}

const rowsOf = (text: string, columns: number, whole: number[] = []): CodeRows =>
  codeRows(text, lineStarts(text), columns, new Set(whole))
const shown = (text: string, rows: CodeRows): string[] =>
  Array.from({ length: rows.count }, (_, i) => {
    const { from, to } = rows.row(i)
    return text.slice(from, to)
  })

describe('jsonText', () => {
  it('writes what JSON.stringify does', () => {
    const value = [
      { a: 1, b: null, c: true, d: 'x\n"y" \u4f60', e: [], f: {}, g: [[], [1, [2]]], h: undefined },
      'text',
      -0.5,
      null,
      { nested: { deep: [{ list: [1, 2, { x: 'y' }] }] } },
    ]
    expect(finish(jsonText(value)).value).toBe(JSON.stringify(value, null, 2))
    for (const plain of [[], {}, 'a', 3, null]) {
      expect(finish(jsonText(plain)).value).toBe(JSON.stringify(plain, null, 2))
    }
  })

  it('writes the stand-in of an object, and stops on the way through a long value', () => {
    const value = { a: { cut: 5 }, b: Array.from({ length: 20_000 }, (_, i) => ({ i })) }
    const work = jsonText(value, (v) => ('cut' in v ? '5 left out' : null))
    const { value: text, stops } = finish(work)
    expect(text).toBe(JSON.stringify({ ...value, a: '5 left out' }, null, 2))
    expect(stops).toBeGreaterThan(20)
  })
})

describe('runSliced', () => {
  it('gives short work back at once, and long work later, unless it is stopped', async () => {
    const got: string[] = []
    runSliced(jsonText([1]), (text) => got.push(text))
    expect(got).toEqual(['[\n  1\n]'])

    // Only the test lets the work end, so no slice can finish it early, however slow the machine.
    let released = false
    function* slow(): Sliced<string> {
      while (!released) yield
      return 'slow'
    }
    expect(runSlice(slow(), 1)).toBeNull()
    runSliced(slow(), () => got.push('stopped'))()
    await new Promise<void>((resolve) => {
      runSliced(slow(), (text) => {
        got.push(text)
        resolve()
      })
      expect(got).toHaveLength(1)
      released = true
    })
    // Work that was not stopped would have come first: its timer was set earlier.
    expect(got).toEqual(['[\n  1\n]', 'slow'])
  })
})

describe('codeRows', () => {
  it('gives each line a row, and none to the break that ends the text', () => {
    for (const text of ['a\n\nbc', 'a\n\nbc\n']) {
      const rows = rowsOf(text, 40)
      expect(shown(text, rows)).toEqual(['a', '', 'bc'])
      expect(rows.row(2)).toEqual({ line: 2, first: true, from: 3, to: 5, cut: 0 })
    }
    expect(rowsOf('', 40).count).toBe(1)
  })

  it('wraps at a space, or within a word longer than half a row, and loses no character', () => {
    const text = 'one two three four\nabcdefghijklmnopqrstuvwxyz\nlast'
    const rows = rowsOf(text, 10)
    expect(shown(text, rows)).toEqual([
      'one two ',
      'three four',
      'abcdefghij',
      'klmnopqrst',
      'uvwxyz',
      'last',
    ])
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '\n') continue
      const { from, to } = rows.row(rows.rowOf(i))
      expect(i >= from && i < to).toBe(true)
    }
  })

  it('counts wide characters and tabs so that a row fits, and never splits a character', () => {
    expect(shown('你好世界', rowsOf('你好世界', 4))).toEqual(['你好', '世界'])
    expect(shown('\t\ta', rowsOf('\t\ta', 10))).toEqual(['\t', '\ta'])
    const text = '😀😀😀'
    expect(shown(text, rowsOf(text, 3))).toEqual(['😀', '😀', '😀'])
  })

  it('cuts a very long line, says how much is left out, and shows it all when asked', () => {
    const long = 'x'.repeat(MAX_LINE_CHARS + 500)
    const text = `a\n${long}\nb`
    const rows = rowsOf(text, 100)
    expect(rows.count).toBe(1 + MAX_LINE_CHARS / 100 + 1 + 1)
    const cut = rows.row(rows.count - 2)
    expect(cut).toMatchObject({ line: 1, first: false, cut: 500 })
    expect(cut.from).toBe(cut.to)
    const hidden = 2 + MAX_LINE_CHARS + 20
    expect(rows.cutAt(hidden)).toBe(1)
    expect(rows.rowOf(hidden)).toBe(rows.count - 2)
    expect(rows.cutAt(5)).toBeNull()

    const whole = rowsOf(text, 100, [1])
    expect(whole.cutAt(hidden)).toBeNull()
    expect(whole.count).toBe(1 + (MAX_LINE_CHARS + 500) / 100 + 1)
  })
})

describe('findInCode', () => {
  it('finds in the whole text in any case, taking the query as it is written', () => {
    const text = `{"a.b": 1}\n${'filler line\n'.repeat(60_000)}{"A.B": 2, "axb": 3}`
    const { value, stops } = finish(findInCode(text, 'a.b"'))
    expect(value.map(({ from, to }) => text.slice(from, to))).toEqual(['a.b"', 'A.B"'])
    expect(stops).toBeGreaterThan(1)
  })

  it('finds what lies across two steps once, and overlapping places once', () => {
    const at = (1 << 18) - 2
    const text = `${' '.repeat(at)}needle and more`
    expect(finish(findInCode(text, 'needle')).value).toEqual([{ from: at, to: at + 6 }])
    expect(finish(findInCode('aaaa', 'aa')).value).toHaveLength(2)
    expect(finish(findInCode('a'.repeat((1 << 18) + 9), 'aaaa')).value).toHaveLength(
      Math.min(MAX_FOUND + 1, 65_538),
    )
  })
})
