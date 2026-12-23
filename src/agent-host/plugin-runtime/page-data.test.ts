import { describe, expect, it } from 'vitest'
import { PLUGIN_PAGE_LIMITS } from '@shared/plugin-page'
import { parsePage, parseTableAsks } from './page-data'
import { ViewDataError } from './view-data'

function page(blocks: unknown, rest: object = {}) {
  const left: string[] = []
  const { view, images } = parsePage(
    { blocks, ...rest },
    { views: new Set(['main']), leftOut: (what) => void left.push(what) },
  )
  return { blocks: view.blocks, view, images, left }
}

const heading = (text = 'x') => ({ type: 'heading', text })

describe('a page a plugin answers', () => {
  it('leaves out what does not fit, names it and keeps the rest', () => {
    const { blocks, left } = page([
      heading('First'),
      { type: 'marquee', text: 'x' },
      null,
      'text',
      { type: 'text' },
      { type: 'chart', chart: 'line', labels: ['a', 'b'], series: [{ name: 's', values: [1] }] },
      { type: 'chart', chart: 'bar', labels: ['a'], series: [{ name: 's', values: ['1'] }] },
      { type: 'stats', items: [{ label: 'n', value: Number.NaN }] },
      { type: 'stats', items: [{ label: 'n', value: 1, format: 'date', unit: 'x' }, {}] },
      { type: 'progress', done: 5, total: 0 },
      { type: 'form', fields: [], submit: { id: 'go', label: 'Go', open: { view: 'main' } } },
      { type: 'buttons', actions: [{ id: 'a', label: 'A', open: { view: 'elsewhere' } }] },
      { type: 'tabs', tabs: [{ id: 'a', label: 'A', blocks: [{ type: 'nope' }, heading('In')] }] },
      { type: 'divider' },
    ])
    expect(blocks.map((block) => block.type)).toEqual(['heading', 'tabs', 'divider'])
    expect(blocks[1]).toMatchObject({ tabs: [{ blocks: [{ type: 'heading', text: 'In' }] }] })
    expect(left[0]).toBe('blocks[1].type is "marquee", no block Kettu draws')
    expect(left).toHaveLength(12)
  })

  it('refuses only an answer that is no page', () => {
    expect(() => page('text')).toThrow(ViewDataError)
    expect(() => page(undefined)).toThrow('blocks must be a list')
    const { view, left } = page([heading()], { refreshSeconds: 1, scope: 'x' })
    expect(view.refreshSeconds).toBe(5)
    expect(view.scope).toBeUndefined()
    expect(left).toHaveLength(1)
  })

  it('counts blocks, rows and depth over the whole page, however they are nested', () => {
    const { blocks: most } = PLUGIN_PAGE_LIMITS
    const wide = page([
      { type: 'columns', columns: [{ blocks: Array.from({ length: 200 }, () => heading()) }] },
      ...Array.from({ length: 200 }, () => heading()),
    ])
    const inside = wide.blocks[0]!
    expect(inside.type === 'columns' && inside.columns[0]!.blocks.length).toBe(200)
    expect(wide.blocks.length + 200).toBe(most)
    expect(wide.left).toHaveLength(1)

    let deep: unknown = heading('Deepest')
    for (let i = 0; i < 40; i += 1) deep = { type: 'disclosure', title: 'x', blocks: [deep] }
    const { blocks, left } = page([deep, heading('After')])
    expect(JSON.stringify(blocks)).not.toContain('Deepest')
    expect(blocks.at(-1)).toMatchObject({ text: 'After' })
    expect(left[0]).toContain('blocks deep')

    const rows = Array.from({ length: 1_500 }, (_, i) => ({ id: `${i}`, cells: { a: i } }))
    const table = { type: 'table', columns: [{ key: 'a' }], rows }
    const tables = page(Array.from({ length: 7 }, () => table)).blocks
    const counts = tables.map((block) => (block.type === 'table' ? block.rows.length : -1))
    expect(counts).toEqual([1_000, 1_000, 1_000, 1_000, 1_000, 0, 0])
    expect(tables[0]).toMatchObject({ truncated: true })
  })

  it('takes over nothing a script puts beside the fields it knows', () => {
    const cells = JSON.parse('{"__proto__": {"polluted": true}, "name": "x", "extra": "y"}')
    const { blocks } = page([
      {
        type: 'table',
        html: '<img onerror=alert(1)>',
        columns: [{ key: 'name', style: 'x' }, { key: 'toString' }],
        rows: [{ id: 'r', cells, onClick: 'x' }],
      },
    ])
    expect(blocks).toEqual([
      {
        type: 'table',
        columns: [
          { key: 'name', label: '' },
          { key: 'toString', label: '' },
        ],
        rows: [{ id: 'r', cells: { name: 'x' } }],
      },
    ])
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined()
  })

  it('names where a picture comes from and refuses every other place', () => {
    const image = (src: unknown) => page([{ type: 'image', alt: 'x', src }])
    expect(image('./assets/map.png').images[0]!.source).toEqual({
      from: 'package',
      path: 'assets/map.png',
    })
    expect(image('https://a.example/x.png').images[0]!.source.from).toBe('address')
    for (const src of ['../secret.png', '/etc/passwd', 'a/../../b', 'file:///etc/passwd', 'a\\b']) {
      expect(image(src).images, src).toEqual([])
    }
    expect(image('javascript:alert(1)').left[0]).toContain('must be a https:// address')
  })

  it('asks for an id where paging needs one, and for one block each', () => {
    const table = {
      type: 'table',
      columns: [{ key: 'a' }],
      rows: [],
      paging: { page: 2, pages: 9 },
    }
    expect(page([table]).blocks).toEqual([])
    expect(
      page([
        { ...table, id: 'runs' },
        { ...heading(), id: 'runs' },
      ]),
    ).toMatchObject({
      blocks: [{ id: 'runs', paging: { page: 2, pages: 9 } }],
      left: ['blocks[1].id is used by another block'],
    })
  })

  it('reads what a window asks of the tables', () => {
    expect(
      parseTableAsks(
        { runs: { page: 3, sort: { column: 'at', descending: true }, x: 1 } },
        'tables',
      ),
    ).toEqual({ runs: { page: 3, sort: { column: 'at', descending: true } } })
    for (const bad of [{ 'a b': {} }, { a: { page: 0 } }, { a: { page: 1.5 } }, { a: 1 }, []]) {
      expect(() => parseTableAsks(bad, 'tables'), JSON.stringify(bad)).toThrow(ViewDataError)
    }
  })
})
