import { describe, expect, it } from 'vitest'
import {
  LIMITS,
  parseDeck,
  type Deck,
  type Slide,
  type SlideElement,
} from '@shared/artifact-slides'
import {
  base64Of,
  newElement,
  newSlide,
  pictureExtension,
  withCopy,
  withElement,
  withMove,
  withoutElement,
  withoutSlide,
  withSlide,
} from './deck-edits'

const titled = (title: string): Slide => ({ layout: 'title', title })
const deck = (...titles: string[]): Deck => ({ slides: titles.map(titled) })
const titles = (d: Deck) => d.slides.map((s) => ('title' in s ? s.title : s.layout))
const valid = (d: Deck, images: string[] = []) =>
  expect(parseDeck(JSON.stringify(d), new Set(images))).toHaveProperty('deck')

describe('elements', () => {
  it('puts a new element of every kind on top, inside the slide, as a valid deck', () => {
    let d = deck('A')
    for (const seed of [
      { type: 'text', text: 'Text' },
      { type: 'shape', shape: 'round-rect' },
      { type: 'shape', shape: 'line' },
      { type: 'table' },
      { type: 'image', image: 'images/a.png', width: 4000, height: 1000 },
    ] as const) {
      const added = withElement(d, 0, newElement(d, seed))!
      expect(added.element).toBe(d.slides[0]!.elements?.length ?? 0)
      d = added.deck
    }
    const elements = d.slides[0]!.elements!
    expect(elements.map((e) => e.type)).toEqual(['text', 'shape', 'shape', 'table', 'image'])
    for (const e of elements) {
      expect(e.x).toBeGreaterThanOrEqual(0)
      expect(e.x + e.w).toBeLessThanOrEqual(1280)
      expect(e.y + e.h).toBeLessThanOrEqual(720)
    }
    // Each lands apart from the one already where it would go.
    expect(new Set(elements.map((e) => `${e.x},${e.y}`)).size).toBe(elements.length)
    // A picture keeps its proportions as it shrinks to fit.
    const image = elements[4]!
    expect(image.w / image.h).toBeCloseTo(4, 1)
    valid(d, ['images/a.png'])
  })

  it('refuses an element on a full slide, and takes one off', () => {
    const element = newElement(deck('A'), { type: 'text', text: 'x' }) as Extract<
      SlideElement,
      { type: 'text' }
    >
    const full: Deck = {
      slides: [{ layout: 'blank', elements: Array(LIMITS.elements).fill(element) }],
    }
    expect(withElement(full, 0, element)).toBeNull()
    expect(withElement(deck('A'), 3, element)).toBeNull()

    const two = withElement(withElement(deck('A'), 0, element)!.deck, 0, {
      ...element,
      text: 'y',
    })!.deck
    const one = withoutElement(two, 0, 0)
    expect(one.slides[0]!.elements).toEqual([{ ...element, text: 'y', x: 424, y: 344 }])
    const none = withoutElement(one, 0, 0)
    expect(none.slides[0]).not.toHaveProperty('elements')
    expect(withoutElement(none, 0, 0)).toBe(none)
    valid(none)
  })
})

describe('slides', () => {
  it('adds a slide after another, or first, with a title to type over', () => {
    const d = deck('A', 'B')
    const added = withSlide(d, 0, newSlide(d, 'Title'))!
    expect(titles(added)).toEqual(['A', 'blank', 'B'])
    expect(added.slides[1]!.elements?.[0]).toMatchObject({ role: 'title', text: 'Title' })
    expect(titles(withSlide(d, -1, titled('Z'))!)).toEqual(['Z', 'A', 'B'])
    expect(titles(withSlide(d, 9, titled('Z'))!)).toEqual(['A', 'B', 'Z'])
    valid(added)
    const full: Deck = { slides: Array(LIMITS.slides).fill(titled('A')) }
    expect(withSlide(full, 0, titled('Z'))).toBeNull()
  })

  it('copies a slide after it, apart from the original', () => {
    const d: Deck = {
      slides: [
        { layout: 'blank', elements: [newElement(deck('A'), { type: 'text', text: 'x' })] },
        titled('B'),
      ],
    }
    const copied = withCopy(d, 0)!
    expect(copied.slides).toHaveLength(3)
    expect(copied.slides[1]).toEqual(copied.slides[0])
    expect(copied.slides[1]).not.toBe(copied.slides[0])
    expect(copied.slides[1]!.elements).not.toBe(copied.slides[0]!.elements)
    expect(withCopy(d, 5)).toBeNull()
  })

  it('removes a slide, but never the last one', () => {
    expect(titles(withoutSlide(deck('A', 'B', 'C'), 1)!)).toEqual(['A', 'C'])
    expect(withoutSlide(deck('A'), 0)).toBeNull()
    expect(withoutSlide(deck('A', 'B'), 2)).toBeNull()
  })

  it('moves a slide forward and back', () => {
    const d = deck('A', 'B', 'C', 'D')
    expect(titles(withMove(d, 0, 2))).toEqual(['B', 'C', 'A', 'D'])
    expect(titles(withMove(d, 3, 0))).toEqual(['D', 'A', 'B', 'C'])
    expect(withMove(d, 1, 1)).toBe(d)
    expect(withMove(d, 1, 4)).toBe(d)
    expect(titles(d)).toEqual(['A', 'B', 'C', 'D'])
  })
})

describe('pictureExtension', () => {
  it('names a picture by its bytes, not its file name', () => {
    expect(pictureExtension(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(
      'png',
    )
    expect(pictureExtension(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('jpg')
    expect(pictureExtension(new TextEncoder().encode('GIF89a'))).toBe('gif')
    expect(pictureExtension(new TextEncoder().encode('<svg'))).toBeNull()
  })
})

describe('base64Of', () => {
  it('encodes bytes past one chunk as the platform does', () => {
    const bytes = Uint8Array.from({ length: 0x8000 * 2 + 5 }, (_, i) => (i * 7) % 256)
    expect(base64Of(bytes)).toBe(Buffer.from(bytes).toString('base64'))
  })
})
