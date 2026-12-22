import { expect, it } from 'vitest'
import { mapPresentation, type PptxPresentation } from './pptx-deck'

type Series = { key: string; values: { x: string; y: number }[]; xlabels: Record<string, string> }

const MONTHS = { 0: 'Jan', 1: 'Feb', 2: 'Mar' }
const series = (key: string, points: Record<string, number>, xlabels = MONTHS): Series => ({
  key,
  values: Object.entries(points).map(([x, y]) => ({ x, y })),
  xlabels,
})

/** The table a bar chart of these series, as pptxtojson reads them, becomes. */
function rows(...data: Series[]): string[][] | undefined {
  const chart = { type: 'chart', chartType: 'barChart', id: '2', data }
  const box = { left: 0, top: 0, width: 400, height: 200 }
  const { deck } = mapPresentation({
    slides: [{ elements: [{ ...chart, ...box }], layoutElements: [] }],
    size: { width: 960, height: 540 },
  } as unknown as PptxPresentation)
  const table = deck.slides[0]!.elements?.find((element) => element.type === 'table')
  return table?.type === 'table' ? table.rows : undefined
}

const FULL = series('S0', { 0: 0, 1: 1, 2: 2 })
const GAP = series('S1', { 0: 10, 2: 12 })

it('leaves a missing chart point empty at its own category', () => {
  expect(rows(FULL, GAP)).toEqual([
    ['', 'S0', 'S1'],
    ['Jan', '0', '10'],
    ['Feb', '1', ''],
    ['Mar', '2', '12'],
  ])
})

it('keeps every category when the first series misses one', () => {
  expect(rows(GAP, FULL)).toEqual([
    ['', 'S1', 'S0'],
    ['Jan', '10', '0'],
    ['Feb', '', '1'],
    ['Mar', '12', '2'],
  ])
  expect(rows(series('S', {}), GAP)?.[3]).toEqual(['Mar', '', '12'])
})

it('keeps the row of a category no series has a value for', () => {
  expect(rows(GAP)).toEqual([
    ['', 'S1'],
    ['Jan', '10'],
    ['Feb', ''],
    ['Mar', '12'],
  ])
})

it('orders categories by their place', () => {
  const labels = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i, `M${i}`]))
  const late = series('S0', { 10: 1 }, labels as typeof MONTHS)
  expect(rows(late, series('S1', { 2: 3 }, labels as typeof MONTHS))?.map((r) => r[0])).toEqual([
    '',
    ...Object.values(labels),
  ])
})

it('makes no table of a chart without values', () => {
  expect(rows(series('S0', {}))).toBeUndefined()
})
