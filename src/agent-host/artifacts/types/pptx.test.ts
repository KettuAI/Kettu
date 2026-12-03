import { describe, expect, it } from 'vitest'
import type { Deck, SlideElement } from '@shared/artifact-slides'
import { pptxDeck } from './pptx-import'
import { slidesPptx } from './pptx'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

function words(element: SlideElement): string {
  return element.type === 'text' || element.type === 'shape'
    ? (element.text ?? '')
    : element.type === 'table'
      ? element.rows.flat().join(' ')
      : ''
}

describe('PowerPoint export of a deck made by hand', () => {
  it('keeps the slides in their order and every kind of element with its look', async () => {
    const title = (text: string): SlideElement => ({
      type: 'text',
      role: 'title',
      text,
      x: 80,
      y: 60,
      w: 1120,
      h: 90,
      size: 48,
      bold: true,
    })
    const deck: Deck = {
      slides: [
        { layout: 'blank', elements: [title('Second made')] },
        {
          layout: 'blank',
          elements: [
            title('First made'),
            {
              type: 'text',
              text: 'One\nTwo',
              x: 100,
              y: 200,
              w: 500,
              h: 120,
              size: 24,
              italic: true,
              color: '#1f6feb',
              align: 'center',
              bullets: true,
            },
            {
              type: 'shape',
              shape: 'round-rect',
              fill: '#d9590f',
              text: 'Box',
              x: 700,
              y: 200,
              w: 240,
              h: 160,
            },
            {
              type: 'table',
              rows: [
                ['Plan', 'Price'],
                ['Pro', '$9'],
              ],
              x: 100,
              y: 420,
              w: 600,
              h: 96,
            },
            { type: 'image', image: 'images/a.png', x: 1000, y: 420, w: 120, h: 120 },
          ],
          notes: 'Say it',
        },
      ],
    }
    const back = await pptxDeck(await slidesPptx('Deck', deck, new Map([['images/a.png', PNG]])))
    const slides = back.deck.slides
    expect(slides).toHaveLength(2)
    expect(slides[0]!.elements!.map(words)).toContain('Second made')
    const elements = slides[1]!.elements!
    const holding = (text: string) => elements.find((e) => words(e).includes(text))
    expect(holding('First made')).toMatchObject({ bold: true })
    expect(holding('One')).toMatchObject({
      italic: true,
      color: '#1f6feb',
      align: 'center',
      bullets: true,
    })
    expect(holding('Box')).toMatchObject({ type: 'shape', shape: 'round-rect', fill: '#d9590f' })
    expect(holding('Pro')).toMatchObject({
      type: 'table',
      rows: [
        ['Plan', 'Price'],
        ['Pro', '$9'],
      ],
    })
    expect(elements.some((e) => e.type === 'image')).toBe(true)
    expect(slides[1]!.notes).toBe('Say it')
  })
})
