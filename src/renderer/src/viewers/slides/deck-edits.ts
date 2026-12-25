// The changes the user makes to a deck's make-up by hand: elements put on a slide or taken off it,
// and slides added, copied, removed and put in another order. Pure, so the viewer only saves what
// they return.

import {
  DECK_PALETTES,
  LIMITS,
  slideSize,
  type Deck,
  type ShapeKind,
  type Slide,
  type SlideElement,
} from '@shared/artifact-slides'

/** What a new element is: its kind, and what it starts with. */
export type ElementSeed =
  | { type: 'text'; text: string }
  | { type: 'shape'; shape: ShapeKind }
  | { type: 'table' }
  | { type: 'image'; image: string; width: number; height: number }
  | { type: 'diagram'; diagram: string; page?: string; alt?: string }

const TEXT_BOX = { w: 480, h: 80 }
const SHAPE_BOX = { w: 240, h: 160 }
const TABLE = { columns: 3, rows: 3, row: 48, w: 600 }
/** How much of the slide a new picture may cover, at most, on each side. */
const PICTURE_SHARE = 0.6
const TITLE_SIZE = 48
/** How far a new element steps off one already where it would land, so it shows apart. */
const CASCADE = 24

/** A new element of `seed`'s kind, in the middle of a slide of `deck`. */
export function newElement(deck: Deck, seed: ElementSeed): SlideElement {
  const size = slideSize(deck.aspect)
  const centred = (w: number, h: number) => ({
    x: Math.round((size.width - w) / 2),
    y: Math.round((size.height - h) / 2),
    w: Math.round(w),
    h: Math.round(h),
  })
  switch (seed.type) {
    case 'text':
      return { type: 'text', text: seed.text, ...centred(TEXT_BOX.w, TEXT_BOX.h) }
    case 'shape':
      return {
        type: 'shape',
        shape: seed.shape,
        ...(seed.shape !== 'line' && { fill: DECK_PALETTES[deck.theme ?? 'light'].accent }),
        ...centred(SHAPE_BOX.w, seed.shape === 'line' ? 1 : SHAPE_BOX.h),
      }
    case 'table':
      return {
        type: 'table',
        rows: Array.from({ length: TABLE.rows }, () => Array<string>(TABLE.columns).fill('')),
        ...centred(TABLE.w, TABLE.rows * TABLE.row),
      }
    case 'image': {
      const fit = Math.min(
        1,
        (size.width * PICTURE_SHARE) / Math.max(1, seed.width),
        (size.height * PICTURE_SHARE) / Math.max(1, seed.height),
      )
      return {
        type: 'image',
        image: seed.image,
        ...centred(Math.max(1, seed.width * fit), Math.max(1, seed.height * fit)),
      }
    }
    case 'diagram':
      return {
        type: 'diagram',
        diagram: seed.diagram,
        ...(seed.page ? { page: seed.page } : {}),
        ...(seed.alt ? { alt: seed.alt } : {}),
        ...centred(Math.round(size.width * 0.64), Math.round(size.height * 0.56)),
      }
  }
}

/** A new slide to build by hand: blank, with a title to type over. */
export function newSlide(deck: Deck, title: string): Slide {
  const size = slideSize(deck.aspect)
  return {
    layout: 'blank',
    elements: [
      {
        type: 'text',
        role: 'title',
        text: title,
        x: 80,
        y: 60,
        w: size.width - 160,
        h: 90,
        size: TITLE_SIZE,
        bold: true,
      },
    ],
  }
}

function withSlides(deck: Deck, slides: Slide[]): Deck {
  return { ...deck, slides }
}

/** The deck with `element` on top of slide `index`, and its place there; null when it is full. */
export function withElement(
  deck: Deck,
  index: number,
  element: SlideElement,
): { deck: Deck; element: number } | null {
  const slide = deck.slides[index]
  if (!slide) return null
  const elements = slide.elements ?? []
  if (elements.length >= LIMITS.elements) return null
  let placed = element
  while (elements.some((e) => e.x === placed.x && e.y === placed.y)) {
    placed = { ...placed, x: placed.x + CASCADE, y: placed.y + CASCADE }
  }
  return {
    deck: withSlides(deck, deck.slides.with(index, { ...slide, elements: [...elements, placed] })),
    element: elements.length,
  }
}

/** The deck without element `element` of slide `index`; unchanged when there is none. */
export function withoutElement(deck: Deck, index: number, element: number): Deck {
  const slide = deck.slides[index]
  if (!slide?.elements?.[element]) return deck
  const elements = slide.elements.filter((_, i) => i !== element)
  const next: Slide = { ...slide, elements }
  if (elements.length === 0) delete next.elements
  return withSlides(deck, deck.slides.with(index, next))
}

/** The deck with `slide` after slide `after`, or first for -1; null when the deck is full. */
export function withSlide(deck: Deck, after: number, slide: Slide): Deck | null {
  if (deck.slides.length >= LIMITS.slides) return null
  const at = Math.min(Math.max(after + 1, 0), deck.slides.length)
  return withSlides(deck, deck.slides.toSpliced(at, 0, slide))
}

/** The deck with a copy of slide `index` after it; null when there is none or the deck is full. */
export function withCopy(deck: Deck, index: number): Deck | null {
  const slide = deck.slides[index]
  return slide ? withSlide(deck, index, structuredClone(slide)) : null
}

/** The deck without slide `index`; null for its last slide, since a deck holds at least one. */
export function withoutSlide(deck: Deck, index: number): Deck | null {
  if (deck.slides.length <= 1 || !deck.slides[index]) return null
  return withSlides(deck, deck.slides.toSpliced(index, 1))
}

/** The deck with slide `from` moved to stand at `to`; unchanged when either is out of range. */
export function withMove(deck: Deck, from: number, to: number): Deck {
  const count = deck.slides.length
  if (from === to || from < 0 || to < 0 || from >= count || to >= count) return deck
  const slides = [...deck.slides]
  const [moved] = slides.splice(from, 1)
  slides.splice(to, 0, moved!)
  return withSlides(deck, slides)
}

/** The extension a picture's bytes call for, or null for anything but a PNG, JPEG or GIF. */
export function pictureExtension(bytes: Uint8Array): 'png' | 'jpg' | 'gif' | null {
  const starts = (...head: number[]) => head.every((b, i) => bytes[i] === b)
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'png'
  if (starts(0xff, 0xd8, 0xff)) return 'jpg'
  if (starts(0x47, 0x49, 0x46, 0x38)) return 'gif'
  return null
}

/** Bytes as base64, as a picture goes to the host. */
export function base64Of(bytes: Uint8Array): string {
  let text = ''
  const chunk = 0x8000
  for (let at = 0; at < bytes.length; at += chunk) {
    text += String.fromCharCode(...bytes.subarray(at, at + chunk))
  }
  return btoa(text)
}
