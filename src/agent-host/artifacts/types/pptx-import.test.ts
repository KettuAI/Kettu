import PptxGenJS from 'pptxgenjs'
import { describe, expect, it } from 'vitest'
import { parseDeck, type Deck, type SlideElement } from '@shared/artifact-slides'
import { htmlText, mapPresentation, type PptxPresentation } from '@shared/pptx-deck'
import { pptxDeck } from './pptx-import'
import { slidesPptx } from './pptx'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
const PNG_URL = `data:image/png;base64,${PNG.toString('base64')}`

function near(
  element: SlideElement | undefined,
  box: { x: number; y: number; w: number; h: number },
) {
  expect(element).toBeDefined()
  for (const key of ['x', 'y', 'w', 'h'] as const) {
    expect(Math.abs(element![key] - box[key])).toBeLessThan(1.5)
  }
}

describe('htmlText', () => {
  it('reads paragraphs as lines and the first run as the look', () => {
    const read = htmlText(
      '<p style="text-align: center;"><span style="color: #1B1E23;font-size: 24pt;font-weight: bold;font-style: italic;">A &amp; B</span></p><p><span>second<br/>line</span></p>',
      2,
    )
    expect(read.text).toBe('A & B\nsecond\nline')
    expect(read.style).toEqual({
      size: 48,
      color: '#1b1e23',
      bold: true,
      italic: true,
      align: 'center',
    })
  })

  it('marks a list as bullets', () => {
    const read = htmlText(
      '<ul><li><p><span>one</span></p></li><li><p><span>two</span></p></li></ul>',
      1,
    )
    expect(read).toEqual({ text: 'one\ntwo', style: { bullets: true } })
  })
})

describe('mapPresentation', () => {
  const base = { id: '', order: 0, rotate: 0, isFlipH: false, isFlipV: false }
  const presentation = {
    size: { width: 720, height: 405 },
    slides: [
      {
        fill: { type: 'color', value: '#112233' },
        note: 'Say hello',
        layoutElements: [],
        elements: [
          {
            ...base,
            type: 'text',
            name: 'Title 1',
            left: 36,
            top: 18,
            width: 360,
            height: 45,
            content: '<p><span style="font-size: 30pt;">Hello</span></p>',
            vAlign: 'mid',
            fill: null,
            borderWidth: 0,
          },
          {
            ...base,
            type: 'group',
            left: 100,
            top: 100,
            width: 200,
            height: 100,
            elements: [
              {
                ...base,
                type: 'image',
                left: 10,
                top: 20,
                width: 50,
                height: 50,
                base64: PNG_URL,
              },
            ],
          },
          {
            ...base,
            type: 'chart',
            chartType: 'barChart',
            left: 400,
            top: 200,
            width: 200,
            height: 100,
            colors: [],
            data: [
              {
                key: 'Sales',
                values: [
                  { x: '0', y: 3 },
                  { x: '1', y: 5 },
                ],
                xlabels: { '0': 'Q1', '1': 'Q2' },
              },
            ],
          },
          { ...base, type: 'video', left: 0, top: 0, width: 10, height: 10, ref: '', blob: '' },
          {
            ...base,
            type: 'image',
            left: 0,
            top: 0,
            width: 10,
            height: 10,
            base64: 'data:image/x-emf;base64,AAAA',
          },
        ],
      },
    ],
  } as unknown as PptxPresentation

  it('places what it can map, scaled from points to the slide', () => {
    const { deck, images, report } = mapPresentation(presentation)
    const slide = deck.slides[0]!
    expect(slide.layout).toBe('blank')
    expect(slide.notes).toBe('Say hello')
    const [ground, title, picture, chart] = slide.elements!
    expect(ground).toEqual({
      type: 'shape',
      x: 0,
      y: 0,
      w: 1280,
      h: 720,
      shape: 'rect',
      fill: '#112233',
    })
    expect(title).toMatchObject({ type: 'text', text: 'Hello', role: 'title', valign: 'middle' })
    near(title, { x: 64, y: 32, w: 640, h: 80 })
    expect((title as { size: number }).size).toBeCloseTo(53.3, 1)
    // A group's children lie within it.
    expect(picture).toMatchObject({ type: 'image', image: images[0]!.path })
    near(picture, { x: 195.56, y: 213.33, w: 88.89, h: 88.89 })
    expect(chart).toEqual(
      expect.objectContaining({
        type: 'table',
        rows: [
          ['', 'Sales'],
          ['Q1', '3'],
          ['Q2', '5'],
        ],
      }),
    )
    expect(report).toEqual({ pictures: 0, tables: 1, dropped: 2 })
    const files = new Set(images.map((image) => image.path))
    expect(parseDeck(JSON.stringify(deck), files)).toHaveProperty('deck')
  })

  it('takes a 4:3 deck as 4:3', () => {
    const { deck } = mapPresentation({ size: { width: 720, height: 540 }, slides: [] })
    expect(deck.aspect).toBe('4:3')
    expect(deck.slides).toEqual([{ layout: 'blank', elements: [] }])
  })
})

describe('PowerPoint round trip', () => {
  it('keeps the parts and elements the user placed', async () => {
    const deck: Deck = {
      slides: [
        {
          layout: 'bullets',
          title: 'Moved title',
          bullets: ['One', 'Two'],
          boxes: {
            title: { x: 200, y: 300, w: 600, h: 100 },
            bullets: { x: 100, y: 450, w: 900, h: 200 },
          },
          elements: [
            { type: 'text', x: 900, y: 40, w: 300, h: 60, text: 'Note', size: 32, bold: true },
            { type: 'shape', x: 40, y: 600, w: 120, h: 80, shape: 'ellipse', fill: '#d9590f' },
            { type: 'image', x: 1000, y: 500, w: 100, h: 100, image: 'images/dot.png' },
          ],
          notes: 'Speak',
        },
      ],
    }
    const bytes = await slidesPptx('Deck', deck, new Map([['images/dot.png', PNG]]))
    const back = await pptxDeck(bytes)
    const elements = back.deck.slides[0]!.elements!
    const textOf = (words: string) =>
      elements.find((e) => (e.type === 'text' || e.type === 'shape') && e.text?.includes(words))
    near(textOf('Moved title'), { x: 200, y: 300, w: 600, h: 100 })
    near(textOf('One'), { x: 100, y: 450, w: 900, h: 200 })
    const note = textOf('Note')
    near(note, { x: 900, y: 40, w: 300, h: 60 })
    expect(note).toMatchObject({ bold: true })
    expect((note as { size: number }).size).toBeCloseTo(32, 0)
    near(
      elements.find((e) => e.type === 'shape' && e.shape === 'ellipse'),
      { x: 40, y: 600, w: 120, h: 80 },
    )
    near(
      elements.find((e) => e.type === 'image'),
      { x: 1000, y: 500, w: 100, h: 100 },
    )
    expect(back.deck.slides[0]!.notes).toBe('Speak')
    const files = new Set(back.images.map((image) => image.path))
    expect(parseDeck(JSON.stringify(back.deck), files)).toHaveProperty('deck')
  })

  it('names the categories of a chart by their labels, written in levels or not', async () => {
    const pptx = new PptxGenJS()
    const slide = pptx.addSlide()
    slide.addChart(
      pptx.ChartType.bar,
      [
        { name: 'Sales', labels: ['Q1', 'Q2'], values: [3, 5] },
        { name: 'Cost', labels: ['Q1', 'Q2'], values: [1, 2] },
      ],
      { x: 1, y: 1, w: 4, h: 3 },
    )
    const bytes = (await pptx.write({ outputType: 'uint8array' })) as Uint8Array
    const { deck } = await pptxDeck(bytes)
    const table = deck.slides[0]!.elements!.find((e) => e.type === 'table')
    expect(table).toMatchObject({
      rows: [
        ['', 'Sales', 'Cost'],
        ['Q1', '3', '1'],
        ['Q2', '5', '2'],
      ],
    })
  })
})
