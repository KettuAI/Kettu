import { describe, expect, it } from 'vitest'
import { RUNTIME_VERSION } from '../artifact-capabilities'
import { parseSelectMessage } from './page-messages'
import { BOOK_TRACKED, parseBookReport } from './workbook-sheet'

const message = (book: unknown, extra: Record<string, unknown> = {}) => ({
  v: RUNTIME_VERSION,
  id: 'k1',
  kind: 'select',
  channel: 'channel-0001',
  selection: null,
  book,
  ...extra,
})

const box = { x: 88, y: -20, width: 92, height: 30 }
const selection = {
  range: 'B2:C4',
  cell: 'B2',
  input: '=SUM(A1:A3)',
  stats: { sum: 12, average: 4, count: 3 },
}
const layout = {
  t: 'layout',
  version: 3,
  sheets: ['Revenue', 'Costs'],
  sheet: 1,
  selection,
  places: [
    { key: 'sel', box },
    { key: 'p1', box: null },
  ],
}

describe("a sheet viewer's report", () => {
  it('passes its layout, a pick and a save as they are', () => {
    expect(parseBookReport(layout)).toEqual(layout)
    expect(parseBookReport({ ...layout, selection: null })).toEqual({ ...layout, selection: null })
    const pick = { t: 'pick', sheet: 0, range: 'A1:B2', text: 'Total', box }
    expect(parseBookReport(pick)).toEqual(pick)
    const save = { t: 'save', state: 'saved', version: 4, undo: true }
    expect(parseBookReport(save)).toEqual(save)
    expect(parseBookReport({ ...save, state: 'saving', version: null })).toEqual({
      ...save,
      state: 'saving',
      version: null,
    })
  })

  it('makes the text of a pick one line, capped', () => {
    const pick = parseBookReport({
      t: 'pick',
      sheet: 0,
      range: 'A1',
      text: `a\n\tb${'x'.repeat(400)}\u0000`,
      box,
    })
    expect(pick?.t === 'pick' && pick.text.startsWith('a b')).toBe(true)
    expect(pick?.t === 'pick' && pick.text.length).toBe(120)
  })

  it('passes a hovered changed cell with its texts on one line, and its leaving', () => {
    const hover = {
      t: 'hover',
      cell: 'D6',
      box,
      label: 'Relay, Dec',
      before: '$3,600',
      after: '$3,100',
    }
    expect(parseBookReport(hover)).toEqual(hover)
    expect(parseBookReport({ t: 'hover', cell: null })).toEqual({ t: 'hover', cell: null })
    const long = parseBookReport({ ...hover, before: `a\nb${'x'.repeat(400)}` })
    expect(long?.t === 'hover' && long.cell !== null && long.before.length).toBe(120)
    expect(long?.t === 'hover' && long.cell !== null && long.before.startsWith('a b')).toBe(true)
  })

  it('refuses a hover that is not one cell with its box and texts', () => {
    const hover = { t: 'hover', cell: 'D6', box, label: '', before: '', after: '' }
    expect(parseBookReport({ ...hover, cell: 'D6:E7' })).toBeNull()
    expect(parseBookReport({ ...hover, cell: 'd6' })).toBeNull()
    expect(parseBookReport({ ...hover, box: null })).toBeNull()
    expect(parseBookReport({ ...hover, before: 4 })).toBeNull()
    expect(parseBookReport({ ...hover, after: undefined })).toBeNull()
    expect(parseBookReport({ ...hover, label: { html: '<b>' } })).toBeNull()
  })

  it('refuses a report of any other shape', () => {
    expect(parseBookReport({ ...layout, version: 0 })).toBeNull()
    expect(parseBookReport({ ...layout, sheet: -1 })).toBeNull()
    expect(parseBookReport({ ...layout, sheet: 64 })).toBeNull()
    expect(parseBookReport({ ...layout, sheets: [] })).toBeNull()
    expect(parseBookReport({ ...layout, sheets: ['a/b'] })).toBeNull()
    expect(parseBookReport({ ...layout, sheets: ['x'.repeat(32)] })).toBeNull()
    expect(parseBookReport({ ...layout, places: [{ key: 'a b', box }] })).toBeNull()
    expect(parseBookReport({ ...layout, places: [{ key: 'p1', box: { x: 1 } }] })).toBeNull()
    expect(
      parseBookReport({
        ...layout,
        places: Array.from({ length: BOOK_TRACKED + 1 }, () => layout.places[0]),
      }),
    ).toBeNull()
    expect(parseBookReport({ ...layout, selection: { ...selection, range: 'b2' } })).toBeNull()
    expect(parseBookReport({ ...layout, selection: { ...selection, cell: 'B2:C3' } })).toBeNull()
    expect(
      parseBookReport({ ...layout, selection: { ...selection, range: 'A1:A99999' } }),
    ).toBeNull()
    expect(parseBookReport({ ...layout, selection: { ...selection, input: 4 } })).toBeNull()
    expect(
      parseBookReport({ ...layout, selection: { ...selection, input: 'x'.repeat(8193) } }),
    ).toBeNull()
    expect(
      parseBookReport({ ...layout, selection: { ...selection, stats: { sum: Infinity } } }),
    ).toBeNull()
    expect(parseBookReport({ t: 'pick', sheet: 0, range: 'A1', text: 3, box })).toBeNull()
    expect(parseBookReport({ t: 'pick', sheet: 0, range: 'IV1:ZZZ2', text: '', box })).toBeNull()
    expect(
      parseBookReport({ t: 'pick', sheet: 0, range: 'A1', text: '', box: { ...box, width: -1 } }),
    ).toBeNull()
    expect(parseBookReport({ t: 'save', state: 'done', version: 4, undo: false })).toBeNull()
    expect(parseBookReport({ t: 'save', state: 'saved', version: 0, undo: false })).toBeNull()
    expect(parseBookReport({ t: 'html', html: '<b>' })).toBeNull()
    expect(parseBookReport(null)).toBeNull()
  })

  it('comes in a select message alone, never with a pick, a key or another report', () => {
    expect(parseSelectMessage(message(layout))?.book).toEqual(layout)
    expect(parseSelectMessage(message({ t: 'nope' }))).toBeNull()
    expect(parseSelectMessage(message(layout, { key: 'Escape' }))).toBeNull()
    expect(
      parseSelectMessage(
        message(layout, { deck: { t: 'save', state: 'saved', version: 2, undo: false } }),
      ),
    ).toBeNull()
    expect(parseSelectMessage(message(layout, { pin: 2 }))).toBeNull()
  })
})
