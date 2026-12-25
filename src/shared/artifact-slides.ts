// The slides type's content: a deck in `slides.json`, each slide a layout and its text, with
// pictures under `images/`. A slide may also hold elements placed by hand, and its layout's parts
// may be moved off where the layout puts them. Read alike by the host, which checks and exports
// it, and by the viewer.

import { isImagePath } from './artifact-document'
import {
  diagramRefKey,
  isValidDiagramId,
  isValidDiagramPageId,
  type DiagramRef,
} from './diagram-embed'

export const SLIDE_LAYOUTS = [
  'title',
  'section',
  'bullets',
  'two-column',
  'image',
  'diagram',
  'quote',
  'stats',
  'table',
  'blank',
] as const

export type SlideLayout = (typeof SLIDE_LAYOUTS)[number]

export const DECK_THEMES = ['light', 'dark'] as const
export type DeckTheme = (typeof DECK_THEMES)[number]

export const DECK_ASPECTS = ['16:9', '4:3'] as const
export type DeckAspect = (typeof DECK_ASPECTS)[number]

/** A point, or one with points of its own under it. */
export type Bullet = string | { text: string; bullets: string[] }

export interface Column {
  heading?: string
  text?: string
  bullets?: Bullet[]
}

export interface Stat {
  value: string
  label?: string
}

/** A place on the slide in its own CSS pixels, from its top left, as `slideSize` measures it. */
export interface SlideBox {
  x: number
  y: number
  w: number
  h: number
}

export const TEXT_ALIGNS = ['left', 'center', 'right'] as const
export const TEXT_VALIGNS = ['top', 'middle', 'bottom'] as const
export const SHAPES = ['rect', 'round-rect', 'ellipse', 'line'] as const
export type ShapeKind = (typeof SHAPES)[number]

/** How an element's text is set; left out, it takes the deck's own look. */
export interface TextStyle {
  /** In the slide's CSS pixels. */
  size?: number
  bold?: boolean
  italic?: boolean
  /** As `#rrggbb`. */
  color?: string
  align?: (typeof TEXT_ALIGNS)[number]
  valign?: (typeof TEXT_VALIGNS)[number]
  /** Each line of the text a point of a list. */
  bullets?: boolean
}

/** Something placed on a slide by hand or brought in from PowerPoint, over the layout's parts. */
export type SlideElement = SlideBox &
  (
    | (TextStyle & {
        type: 'text'
        text: string
        /** The slide's title, which names it in the Slides card, links and changes. */
        role?: 'title'
      })
    | { type: 'image'; image: string; alt?: string }
    | { type: 'diagram'; diagram: string; page?: string; alt?: string }
    | (TextStyle & {
        type: 'shape'
        shape: ShapeKind
        fill?: string
        line?: string
        text?: string
      })
    | { type: 'table'; rows: string[][]; size?: number }
  )

export type SlideElementType = SlideElement['type']

/** The parts of each layout that can be moved and resized, named as `boxes` names them. */
export const LAYOUT_PARTS: Readonly<Record<SlideLayout, readonly string[]>> = {
  title: ['title', 'subtitle'],
  section: ['title', 'subtitle'],
  bullets: ['title', 'bullets', 'image', 'diagram'],
  'two-column': ['title', 'left', 'right'],
  image: ['title', 'image', 'caption'],
  diagram: ['title', 'diagram', 'caption'],
  quote: ['quote', 'attribution'],
  stats: ['title', 'stats'],
  table: ['title', 'table'],
  blank: [],
}

interface SlideBase {
  /** What the presenter says, which only the export's notes carry. */
  notes?: string
  /**
   * Where the layout's parts lie once one was moved by hand: every part then lies at its box
   * instead of where the layout puts it.
   */
  boxes?: Partial<Record<string, SlideBox>>
  elements?: SlideElement[]
}

export type Slide = SlideBase &
  (
    | { layout: 'title'; title: string; subtitle?: string }
    | { layout: 'section'; title: string; subtitle?: string }
    | {
        layout: 'bullets'
        title: string
        bullets: Bullet[]
        image?: string
        diagram?: string
        page?: string
        alt?: string
      }
    | { layout: 'two-column'; title?: string; left: Column; right: Column }
    | { layout: 'image'; title?: string; image: string; alt: string; caption?: string }
    | {
        layout: 'diagram'
        title?: string
        diagram: string
        page?: string
        alt?: string
        caption?: string
      }
    | { layout: 'quote'; quote: string; attribution?: string }
    | { layout: 'stats'; title?: string; stats: Stat[] }
    | { layout: 'table'; title?: string; columns: string[]; rows: string[][] }
    | { layout: 'blank' }
  )

export interface Deck {
  title?: string
  theme?: DeckTheme
  aspect?: DeckAspect
  slides: Slide[]
}

export const LIMITS = {
  slides: 200,
  title: 200,
  text: 1500,
  bullet: 500,
  bullets: 12,
  subBullets: 8,
  stats: 4,
  columns: 8,
  rows: 20,
  cell: 300,
  notes: 5000,
  elements: 60,
  elementText: 3000,
  tableRows: 30,
  tableColumns: 12,
  /** How far off the slide a box may lie and how large it may be, in the slide's pixels. */
  boxPx: 5000,
  minSize: 4,
  maxSize: 400,
} as const

/** The fields each layout takes besides `layout` and `notes`, the required ones first. */
export const LAYOUT_FIELDS: Readonly<
  Record<SlideLayout, { required: readonly string[]; optional: readonly string[] }>
> = {
  title: { required: ['title'], optional: ['subtitle'] },
  section: { required: ['title'], optional: ['subtitle'] },
  bullets: { required: ['title', 'bullets'], optional: ['image', 'diagram', 'page', 'alt'] },
  'two-column': { required: ['left', 'right'], optional: ['title'] },
  image: { required: ['image', 'alt'], optional: ['title', 'caption'] },
  diagram: { required: ['diagram'], optional: ['title', 'page', 'alt', 'caption'] },
  quote: { required: ['quote'], optional: ['attribution'] },
  stats: { required: ['stats'], optional: ['title'] },
  table: { required: ['columns', 'rows'], optional: ['title'] },
  blank: { required: [], optional: [] },
}

/** The fields every slide takes besides its layout's. */
const SLIDE_FIELDS = ['layout', 'notes', 'boxes', 'elements'] as const

/**
 * The colors a deck is drawn in, the same in the viewer and the exports, so a slide looks as it
 * will in PowerPoint whatever the app's color mode.
 */
export const DECK_PALETTES: Readonly<
  Record<
    DeckTheme,
    {
      background: string
      text: string
      muted: string
      accent: string
      surface: string
      line: string
    }
  >
> = {
  light: {
    background: '#ffffff',
    text: '#1b1e23',
    muted: '#5d6672',
    accent: '#d9590f',
    surface: '#f3f4f6',
    line: '#dde0e5',
  },
  dark: {
    background: '#16181c',
    text: '#f2f3f5',
    muted: '#a4abb5',
    accent: '#ff8d4d',
    surface: '#22252b',
    line: '#363a41',
  },
}

/** Colors offered for text and fills beside the deck's own, readable on either theme. */
export const DECK_SWATCHES = ['#1f6feb', '#1a7f37', '#cf222e', '#8250df', '#bf8700'] as const

/** The text size of an element that sets none, in the slide's pixels. */
export const ELEMENT_TEXT_SIZE = 28
/** A table element's text size when it sets none. */
export const ELEMENT_TABLE_SIZE = 20

/** A slide's size in CSS pixels, which the viewer lays it out at and scales. */
export function slideSize(aspect: DeckAspect | undefined): { width: number; height: number } {
  return aspect === '4:3' ? { width: 960, height: 720 } : { width: 1280, height: 720 }
}

type Problems = string[]
const MAX_PROBLEMS = 20

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function chars(text: string): number {
  return [...text].length
}

class Check {
  readonly problems: Problems = []

  add(problem: string): void {
    if (this.problems.length < MAX_PROBLEMS) this.problems.push(problem)
  }

  text(value: unknown, at: string, max: number, required: boolean): string | undefined {
    if (value === undefined) {
      if (required) this.add(`${at} is missing; give it as text.`)
      return undefined
    }
    if (typeof value !== 'string') {
      this.add(`${at} must be text.`)
      return undefined
    }
    if (required && value.trim() === '') this.add(`${at} must not be empty.`)
    if (chars(value) > max) this.add(`${at} is longer than ${max} characters; shorten it.`)
    return value
  }

  fields(value: Record<string, unknown>, at: string, allowed: readonly string[]): void {
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) {
        this.add(`${at} has an unknown field "${key}"; it takes ${allowed.join(', ')}.`)
      }
    }
  }

  image(value: unknown, at: string, images: ReadonlySet<string> | null): void {
    if (typeof value !== 'string')
      return void this.add(`${at} must be a path such as images/chart.png.`)
    if (!isImagePath(value)) {
      this.add(`${at} must be a PNG, JPEG or GIF file under images/, such as images/chart.png.`)
    } else if (images && !images.has(value)) {
      this.add(`${at} names ${value}, which is not a file of the artifact; add it in files.`)
    }
  }

  diagram(value: unknown, at: string): void {
    if (!isValidDiagramId(value)) {
      this.add(`${at} must be a diagram artifact id such as art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3.`)
    }
  }

  diagramPage(value: unknown, at: string): void {
    if (value === undefined) return
    if (!isValidDiagramPageId(value)) {
      this.add(`${at} must be a diagram page id (1 to 64 letters, digits, _ or -).`)
    }
  }

  bullets(value: unknown, at: string, max: number, nested: boolean): void {
    if (!Array.isArray(value) || value.length === 0) {
      return void this.add(`${at} must be a list of 1 to ${max} points.`)
    }
    if (value.length > max)
      this.add(`${at} has ${value.length} points; a slide holds at most ${max}.`)
    value.forEach((item: unknown, i) => {
      const where = `${at}[${i}]`
      if (typeof item === 'string' || !nested) {
        this.text(item, where, LIMITS.bullet, true)
        return
      }
      if (!isObject(item)) return void this.add(`${where} must be text, or {text, bullets}.`)
      this.fields(item, where, ['text', 'bullets'])
      this.text(item.text, `${where}.text`, LIMITS.bullet, true)
      this.bullets(item.bullets, `${where}.bullets`, LIMITS.subBullets, false)
    })
  }
}

/**
 * The deck in `text`, or what is wrong with it, each problem naming where, as `slides[2].title`.
 * `images` is the set of the version's pictures, which a slide may name; null skips that check.
 */
export function parseDeck(
  text: string,
  images: ReadonlySet<string> | null = null,
): { deck: Deck } | { problems: Problems } {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    return { problems: [`slides.json is not valid JSON: ${(error as Error).message}.`] }
  }
  const check = new Check()
  if (!isObject(value)) return { problems: ['slides.json must hold an object with a slides list.'] }
  check.fields(value, 'The deck', ['title', 'theme', 'aspect', 'slides'])
  check.text(value.title, 'title', LIMITS.title, false)
  if (value.theme !== undefined && !(DECK_THEMES as readonly unknown[]).includes(value.theme)) {
    check.add(`theme must be one of ${DECK_THEMES.join(', ')}.`)
  }
  if (value.aspect !== undefined && !(DECK_ASPECTS as readonly unknown[]).includes(value.aspect)) {
    check.add(`aspect must be one of ${DECK_ASPECTS.join(', ')}.`)
  }
  const slides = value.slides
  if (!Array.isArray(slides) || slides.length === 0) {
    check.add(`slides must be a list of 1 to ${LIMITS.slides} slides.`)
  } else {
    if (slides.length > LIMITS.slides) {
      check.add(`The deck has ${slides.length} slides; it holds at most ${LIMITS.slides}.`)
    }
    slides.forEach((slide: unknown, i) => checkSlide(check, slide, `slides[${i}]`, images))
  }
  return check.problems.length > 0
    ? { problems: check.problems }
    : { deck: value as unknown as Deck }
}

function checkSlide(
  check: Check,
  slide: unknown,
  at: string,
  images: ReadonlySet<string> | null,
): void {
  if (!isObject(slide)) return void check.add(`${at} must be an object with a layout.`)
  const layout = slide.layout
  if (!(SLIDE_LAYOUTS as readonly unknown[]).includes(layout)) {
    return void check.add(`${at}.layout must be one of ${SLIDE_LAYOUTS.join(', ')}.`)
  }
  const fields = LAYOUT_FIELDS[layout as SlideLayout]
  check.fields(slide, `${at} (${String(layout)})`, [
    ...SLIDE_FIELDS,
    ...fields.required,
    ...fields.optional,
  ])
  check.text(slide.notes, `${at}.notes`, LIMITS.notes, false)
  if (slide.boxes !== undefined)
    checkBoxes(check, slide.boxes, `${at}.boxes`, layout as SlideLayout)
  if (slide.elements !== undefined) checkElements(check, slide.elements, `${at}.elements`, images)
  const text = (key: string, max: number = LIMITS.title) =>
    check.text(slide[key], `${at}.${key}`, max, fields.required.includes(key))
  switch (layout as SlideLayout) {
    case 'title':
    case 'section':
      text('title')
      text('subtitle', LIMITS.text)
      break
    case 'bullets':
      text('title')
      check.bullets(slide.bullets, `${at}.bullets`, LIMITS.bullets, true)
      if (slide.image !== undefined && slide.diagram !== undefined) {
        check.add(`${at} cannot hold both image and diagram; choose one.`)
      }
      if (slide.image !== undefined) check.image(slide.image, `${at}.image`, images)
      if (slide.diagram !== undefined) check.diagram(slide.diagram, `${at}.diagram`)
      if (slide.page !== undefined) {
        if (slide.diagram === undefined) {
          check.add(`${at}.page names a diagram page; give diagram too, or leave page out.`)
        } else {
          check.diagramPage(slide.page, `${at}.page`)
        }
      }
      if (slide.alt !== undefined && slide.image === undefined && slide.diagram === undefined) {
        check.add(`${at}.alt describes an image or diagram; give one too, or leave alt out.`)
      }
      text('alt', LIMITS.text)
      break
    case 'two-column':
      text('title')
      for (const side of ['left', 'right'] as const)
        checkColumn(check, slide[side], `${at}.${side}`)
      break
    case 'image':
      text('title')
      check.image(slide.image, `${at}.image`, images)
      text('alt', LIMITS.text)
      text('caption', LIMITS.text)
      break
    case 'diagram':
      text('title')
      check.diagram(slide.diagram, `${at}.diagram`)
      check.diagramPage(slide.page, `${at}.page`)
      text('alt', LIMITS.text)
      text('caption', LIMITS.text)
      break
    case 'quote':
      text('quote', LIMITS.text)
      text('attribution')
      break
    case 'stats': {
      text('title')
      const stats = slide.stats
      if (!Array.isArray(stats) || stats.length === 0 || stats.length > LIMITS.stats) {
        check.add(`${at}.stats must be a list of 1 to ${LIMITS.stats} figures.`)
        break
      }
      stats.forEach((stat: unknown, i) => {
        const where = `${at}.stats[${i}]`
        if (!isObject(stat)) return void check.add(`${where} must be {value, label}.`)
        check.fields(stat, where, ['value', 'label'])
        check.text(stat.value, `${where}.value`, LIMITS.cell, true)
        check.text(stat.label, `${where}.label`, LIMITS.cell, false)
      })
      break
    }
    case 'blank':
      break
    case 'table': {
      text('title')
      const columns = slide.columns
      if (!Array.isArray(columns) || columns.length === 0 || columns.length > LIMITS.columns) {
        check.add(`${at}.columns must be a list of 1 to ${LIMITS.columns} headings.`)
        break
      }
      columns.forEach((column: unknown, i) =>
        check.text(column, `${at}.columns[${i}]`, LIMITS.cell, false),
      )
      const rows = slide.rows
      if (!Array.isArray(rows) || rows.length > LIMITS.rows) {
        check.add(`${at}.rows must be a list of at most ${LIMITS.rows} rows.`)
        break
      }
      rows.forEach((row: unknown, r) => {
        if (!Array.isArray(row) || row.length !== columns.length) {
          return void check.add(`${at}.rows[${r}] must be a list of ${columns.length} cells.`)
        }
        row.forEach((cell: unknown, c) =>
          check.text(cell, `${at}.rows[${r}][${c}]`, LIMITS.cell, false),
        )
      })
      break
    }
  }
}

function checkColumn(check: Check, column: unknown, at: string): void {
  if (!isObject(column))
    return void check.add(`${at} must be {heading, text} or {heading, bullets}.`)
  check.fields(column, at, ['heading', 'text', 'bullets'])
  check.text(column.heading, `${at}.heading`, LIMITS.title, false)
  check.text(column.text, `${at}.text`, LIMITS.text, false)
  if (column.bullets !== undefined)
    check.bullets(column.bullets, `${at}.bullets`, LIMITS.bullets, true)
  if (column.text === undefined && column.bullets === undefined) {
    check.add(`${at} needs text or bullets.`)
  }
}

const HEX = /^#[0-9a-fA-F]{6}$/

function checkBox(check: Check, value: Record<string, unknown>, at: string): void {
  for (const key of ['x', 'y', 'w', 'h'] as const) {
    const n = value[key]
    const sized = key === 'w' || key === 'h'
    if (typeof n !== 'number' || !Number.isFinite(n)) {
      check.add(`${at}.${key} must be a number of pixels.`)
    } else if (sized ? n <= 0 || n > LIMITS.boxPx : Math.abs(n) > LIMITS.boxPx) {
      check.add(
        sized
          ? `${at}.${key} must be more than 0 and at most ${LIMITS.boxPx}.`
          : `${at}.${key} must lie between -${LIMITS.boxPx} and ${LIMITS.boxPx}.`,
      )
    }
  }
}

function checkBoxes(check: Check, value: unknown, at: string, layout: SlideLayout): void {
  const parts = LAYOUT_PARTS[layout]
  if (!isObject(value)) return void check.add(`${at} must be an object of boxes by part.`)
  if (parts.length === 0) return void check.add(`${at} is not taken by a ${layout} slide.`)
  check.fields(value, at, parts)
  for (const part of parts) {
    const box = value[part]
    if (box === undefined) continue
    if (!isObject(box)) {
      check.add(`${at}.${part} must be {x, y, w, h}.`)
      continue
    }
    check.fields(box, `${at}.${part}`, ['x', 'y', 'w', 'h'])
    checkBox(check, box, `${at}.${part}`)
  }
}

const BOX_FIELDS = ['x', 'y', 'w', 'h'] as const
const STYLE_FIELDS = ['size', 'bold', 'italic', 'color', 'align', 'valign', 'bullets'] as const
const ELEMENT_FIELDS: Readonly<Record<SlideElementType, readonly string[]>> = {
  text: [...BOX_FIELDS, 'type', 'text', 'role', ...STYLE_FIELDS],
  image: [...BOX_FIELDS, 'type', 'image', 'alt'],
  diagram: [...BOX_FIELDS, 'type', 'diagram', 'page', 'alt'],
  shape: [...BOX_FIELDS, 'type', 'shape', 'fill', 'line', 'text', ...STYLE_FIELDS],
  table: [...BOX_FIELDS, 'type', 'rows', 'size'],
}

function checkSize(check: Check, value: unknown, at: string): void {
  if (value === undefined) return
  if (typeof value !== 'number' || !(value >= LIMITS.minSize && value <= LIMITS.maxSize)) {
    check.add(`${at} must be a size in pixels from ${LIMITS.minSize} to ${LIMITS.maxSize}.`)
  }
}

function checkColor(check: Check, value: unknown, at: string): void {
  if (value !== undefined && (typeof value !== 'string' || !HEX.test(value))) {
    check.add(`${at} must be a color as #rrggbb.`)
  }
}

function checkStyle(check: Check, value: Record<string, unknown>, at: string): void {
  checkSize(check, value.size, `${at}.size`)
  for (const key of ['bold', 'italic', 'bullets'] as const) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') {
      check.add(`${at}.${key} must be true or false.`)
    }
  }
  checkColor(check, value.color, `${at}.color`)
  if (value.align !== undefined && !(TEXT_ALIGNS as readonly unknown[]).includes(value.align)) {
    check.add(`${at}.align must be one of ${TEXT_ALIGNS.join(', ')}.`)
  }
  if (value.valign !== undefined && !(TEXT_VALIGNS as readonly unknown[]).includes(value.valign)) {
    check.add(`${at}.valign must be one of ${TEXT_VALIGNS.join(', ')}.`)
  }
}

function checkElements(
  check: Check,
  value: unknown,
  at: string,
  images: ReadonlySet<string> | null,
): void {
  if (!Array.isArray(value)) return void check.add(`${at} must be a list of elements.`)
  if (value.length > LIMITS.elements) {
    check.add(`${at} has ${value.length} elements; a slide holds at most ${LIMITS.elements}.`)
  }
  value.forEach((element: unknown, i) => {
    const where = `${at}[${i}]`
    if (!isObject(element)) return void check.add(`${where} must be an object with a type.`)
    const type = element.type as SlideElementType
    const fields = ELEMENT_FIELDS[type]
    if (!Object.hasOwn(ELEMENT_FIELDS, type) || !fields) {
      return void check.add(
        `${where}.type must be one of ${Object.keys(ELEMENT_FIELDS).join(', ')}.`,
      )
    }
    check.fields(element, `${where} (${type})`, fields)
    checkBox(check, element, where)
    switch (type) {
      case 'text':
        check.text(element.text, `${where}.text`, LIMITS.elementText, false)
        if (element.text === undefined) check.add(`${where}.text is missing; give it as text.`)
        if (element.role !== undefined && element.role !== 'title') {
          check.add(`${where}.role can only be title.`)
        }
        checkStyle(check, element, where)
        break
      case 'image':
        check.image(element.image, `${where}.image`, images)
        check.text(element.alt, `${where}.alt`, LIMITS.text, false)
        break
      case 'diagram':
        check.diagram(element.diagram, `${where}.diagram`)
        check.diagramPage(element.page, `${where}.page`)
        check.text(element.alt, `${where}.alt`, LIMITS.text, false)
        break
      case 'shape':
        if (!(SHAPES as readonly unknown[]).includes(element.shape)) {
          check.add(`${where}.shape must be one of ${SHAPES.join(', ')}.`)
        }
        checkColor(check, element.fill, `${where}.fill`)
        checkColor(check, element.line, `${where}.line`)
        check.text(element.text, `${where}.text`, LIMITS.elementText, false)
        checkStyle(check, element, where)
        break
      case 'table': {
        const rows = element.rows
        if (!Array.isArray(rows) || rows.length === 0 || rows.length > LIMITS.tableRows) {
          check.add(`${where}.rows must be a list of 1 to ${LIMITS.tableRows} rows.`)
          break
        }
        const width = Array.isArray(rows[0]) ? rows[0].length : 0
        if (width === 0 || width > LIMITS.tableColumns) {
          check.add(`${where}.rows must each hold 1 to ${LIMITS.tableColumns} cells.`)
          break
        }
        rows.forEach((row: unknown, r) => {
          if (!Array.isArray(row) || row.length !== width) {
            return void check.add(`${where}.rows[${r}] must be a list of ${width} cells.`)
          }
          row.forEach((cell: unknown, c) =>
            check.text(cell, `${where}.rows[${r}][${c}]`, LIMITS.cell, false),
          )
        })
        checkSize(check, element.size, `${where}.size`)
        break
      }
    }
  })
}

/** The pictures a deck shows, by path. */
export function deckImages(deck: Deck): string[] {
  return deck.slides.flatMap((slide) => [
    ...((slide.layout === 'bullets' || slide.layout === 'image') && slide.image
      ? [slide.image]
      : []),
    ...(slide.elements ?? []).flatMap((element) =>
      element.type === 'image' ? [element.image] : [],
    ),
  ])
}

/** Every diagram artifact reference a slide holds, with its location label. */
export function slideDiagramRefs(slide: Slide, atPrefix = ''): { ref: DiagramRef; at: string }[] {
  const out: { ref: DiagramRef; at: string }[] = []
  if ((slide.layout === 'diagram' || slide.layout === 'bullets') && slide.diagram) {
    out.push({
      ref: { id: slide.diagram, ...(slide.page !== undefined ? { page: slide.page } : {}) },
      at: atPrefix ? `${atPrefix}.diagram` : 'diagram',
    })
  }
  slide.elements?.forEach((element, i) => {
    if (element.type !== 'diagram') return
    out.push({
      ref: { id: element.diagram, ...(element.page !== undefined ? { page: element.page } : {}) },
      at: atPrefix ? `${atPrefix}.elements[${i}].diagram` : `elements[${i}].diagram`,
    })
  })
  return out
}

/** Every unique diagram reference a deck holds, in first-seen order. */
export function deckDiagramRefs(deck: Deck): DiagramRef[] {
  const seen = new Set<string>()
  const refs: DiagramRef[] = []
  deck.slides.forEach((slide, i) => {
    for (const { ref } of slideDiagramRefs(slide, `slides[${i}]`)) {
      const key = diagramRefKey(ref)
      if (seen.has(key)) continue
      seen.add(key)
      refs.push(ref)
    }
  })
  return refs
}

/** The text of a slide's title: its layout's title, or the element marked as its title. */
export function slideTitleText(slide: Slide): string | null {
  if ('title' in slide && slide.title) return slide.title
  const element = slide.elements?.find((e) => e.type === 'text' && e.role === 'title')
  return element?.type === 'text' && element.text.trim() ? element.text : null
}

/** A bullet's text and the points under it. */
export function bulletParts(bullet: Bullet): { text: string; bullets: string[] } {
  return typeof bullet === 'string' ? { text: bullet, bullets: [] } : bullet
}
