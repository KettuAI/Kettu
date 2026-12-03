import { describe, expect, it } from 'vitest'
import { type CanvasDoc, CANVAS_FORMAT } from '@shared/canvas-doc'
import { jsonPathAt, partialJson, type WriteBase, writePlace, writeTarget } from './writing'

const ID = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'

/** Every prefix of `text`, as a stream would bring it. */
function prefixes(text: string): string[] {
  return Array.from({ length: text.length + 1 }, (_, n) => text.slice(0, n))
}

describe('the prefix of a streamed JSON text', () => {
  it('reads every prefix without throwing and ends on the whole value', () => {
    const value = { id: ID, edits: [{ old_text: 'a "b"\n', new_text: 'café \\ ok', n: -1.5 }] }
    const text = JSON.stringify(value)
    for (const prefix of prefixes(text)) expect(() => partialJson(prefix)).not.toThrow()
    expect(partialJson(text)).toEqual({ value, open: null })
  })

  it('cuts the last string where the text ends and says where it is', () => {
    expect(partialJson('{"id":"art_1","edits":[{"old_text":"Pinned ro')).toEqual({
      value: { id: 'art_1', edits: [{ old_text: 'Pinned ro' }] },
      open: ['edits', 0, 'old_text'],
    })
  })

  it('leaves out a key, number or literal that has not fully arrived', () => {
    expect(partialJson('{"a":1,"pa').value).toEqual({ a: 1 })
    expect(partialJson('{"a":12').value).toEqual({})
    expect(partialJson('{"a":tr').value).toEqual({})
    expect(partialJson('{"a":true,').value).toEqual({ a: true })
  })

  it('keeps an escape cut in half out of the text', () => {
    expect(partialJson('{"a":"x\\').value).toEqual({ a: 'x' })
    expect(partialJson('{"a":"x\\u00').value).toEqual({ a: 'x' })
  })
})

describe('the target of a write call', () => {
  it('waits for the artifact id', () => {
    const { value, open } = partialJson('{"base_version":3,"id":"art_01J9')
    expect(writeTarget('update_artifact', value, open)).toBeNull()
    expect(writeTarget('create_artifact', { title: 'x' })).toBeNull()
  })

  it('follows the edit arriving now, its old text only once whole', () => {
    const half = partialJson(
      `{"id":"${ID}","edits":[{"old_text":"one","new_text":"1"},{"old_text":"tw`,
    )
    expect(writeTarget('update_artifact', half.value, half.open)).toEqual({
      id: ID,
      path: null,
      replacing: null,
      text: null,
      frame: null,
    })
    const writing = partialJson(
      `{"id":"${ID}","edits":[{"path":"a.html","old_text":"two","new_text":"Pinned ro`,
    )
    expect(writeTarget('update_artifact', writing.value, writing.open)).toMatchObject({
      path: 'a.html',
      replacing: 'two',
      text: 'Pinned ro',
    })
  })

  it('takes a whole file, the entry page or a canvas frame', () => {
    expect(
      writeTarget('update_artifact', { id: ID, files: [{ path: 'b.html', content: '<p>' }] }),
    ).toMatchObject({ path: 'b.html', text: '<p>' })
    expect(writeTarget('update_artifact', { id: ID, html: '<h1>' })).toMatchObject({
      path: 'index.html',
      text: '<h1>',
    })
    expect(
      writeTarget('update_artifact', {
        id: ID,
        canvas: [{ op: 'add', object: { type: 'page', id: 'f-2' } }],
      }),
    ).toMatchObject({ frame: 'f-2' })
  })
})

describe('the path at an offset of a JSON text', () => {
  it('names the slide and the cell an offset is in', () => {
    const deck = JSON.stringify({ slides: [{ title: 'A' }, { title: 'B', bullets: ['x', 'y'] }] })
    expect(jsonPathAt(deck, deck.indexOf('"y"') + 1)).toEqual(['slides', 1, 'bullets', 1])
    const book = JSON.stringify({ sheets: [{ name: 'S', cells: { D4: 1, D5: '=D4*2' } }] })
    expect(jsonPathAt(book, book.indexOf('=D4'))).toEqual(['sheets', 0, 'cells', 'D5'])
  })
})

function base(files: Record<string, string>, extra: Partial<WriteBase> = {}): WriteBase {
  return { type: null, canvas: null, text: (path) => files[path] ?? null, ...extra }
}

describe('where a write lands', () => {
  const target = { id: ID, path: null, replacing: null, text: null, frame: null }

  it('finds the document section and paragraph that hold the replaced text', () => {
    const md =
      '# Plan\n\nIntro.\n\n## Rollout\n\nFirst we test.\n\nShip behind the flag.\n\n## Open questions\n\nNone.\n'
    const doc = base({ 'document.md': md }, { type: 'document' })
    expect(writePlace(doc, { ...target, replacing: 'behind the flag' })).toEqual({
      place: {
        kind: 'section',
        slug: 'rollout',
        paragraph: { number: 2, slug: 'ship-behind-the-flag' },
      },
      path: 'document.md',
    })
    expect(writePlace(doc, { ...target, replacing: '## Rollout' }).place).toEqual({
      kind: 'section',
      slug: 'rollout',
    })
    expect(writePlace(doc, { ...target, replacing: 'not there' }).place).toBeNull()
    expect(writePlace(doc, { ...target, path: 'document.md', text: '# All' }).place).toBeNull()
  })

  it('finds the slide by its place and title', () => {
    const json = JSON.stringify({
      slides: [
        { layout: 'title', title: 'Q4 review' },
        { layout: 'bullets', title: 'Rows: before and after', bullets: ['One slot at the end'] },
      ],
    })
    expect(
      writePlace(base({ 'slides.json': json }, { type: 'slides' }), {
        ...target,
        replacing: 'One slot',
      }).place,
    ).toEqual({ kind: 'slide', number: 2, slug: 'rows-before-and-after' })
  })

  it('spans the cells a sheet write names, on the sheet it is in', () => {
    const json = JSON.stringify({
      sheets: [
        { name: 'Summary', cells: { A1: 'x' } },
        { name: 'Q4', cells: { D4: 6300, D5: 8300, D6: 3100 } },
      ],
    })
    const sheet = base({ 'workbook.json': json }, { type: 'sheet' })
    expect(
      writePlace(sheet, {
        ...target,
        replacing: '"D4":6300',
        text: '"D4": 6400, "D5": 8300, "D6": 3,1',
      }).place,
    ).toEqual({ kind: 'range', sheet: 'Q4', range: 'D4:D6' })
    expect(writePlace(sheet, { ...target, replacing: '8300' }).place).toEqual({
      kind: 'range',
      sheet: 'Q4',
      range: 'D5',
    })
  })

  it('takes a canvas frame by its file and a web page by its file', () => {
    const canvas: CanvasDoc = {
      format: CANVAS_FORMAT,
      canvases: [],
      pages: [
        {
          id: 'f-1',
          canvas: 'c',
          name: 'Home',
          file: 'home.html',
          x: 0,
          y: 0,
          width: 1,
          height: 1,
          locked: false,
        },
      ],
      notes: [],
    }
    expect(writePlace(base({}, { canvas }), { ...target, path: 'home.html' }).place).toEqual({
      kind: 'frame',
      id: 'f-1',
    })
    expect(writePlace(base({}, { canvas }), { ...target, path: 'other.html' }).place).toBeNull()
    expect(writePlace(base({}), { ...target, path: 'about.html' }).place).toEqual({
      kind: 'file',
      path: 'about.html',
    })
  })
})
