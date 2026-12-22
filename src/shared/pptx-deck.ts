// A PowerPoint file, as pptxtojson reads it, as a slides deck: every slide a blank one with its
// text, pictures, shapes and tables placed where they were, its notes kept. What the deck format
// has no element for becomes a picture when the file carries one for it, a chart becomes a table
// of its numbers, and the rest is left out and counted. The host imports with it and the Files
// pane previews with it.

import type {
  Element as PptxElement,
  Fill as PptxFill,
  Slide as PptxSlide,
  TableCell as PptxCell,
} from 'pptxtojson/dist/index.js'
import JSZip from 'jszip'
import {
  LIMITS,
  slideSize,
  type Deck,
  type DeckAspect,
  type ShapeKind,
  type Slide,
  type SlideBox,
  type SlideElement,
  type TextStyle,
} from '@shared/artifact-slides'
import { imageInfo } from './image-info'
import { child, children, find, findAll, parseXml, readText, relations } from './office-xml'

/** What became of what the file held that the deck format has no element for. */
export interface PptxImportReport {
  /** Elements brought in as pictures, such as equations. */
  pictures: number
  /** Charts brought in as tables of their numbers. */
  tables: number
  /** Elements left out: video, sound, pictures of kinds a deck cannot show, shapes it cannot draw. */
  dropped: number
}

export interface PptxImport {
  deck: Deck
  images: { path: string; data: Uint8Array }[]
  report: PptxImportReport
}

/** What pptxtojson reads from a file, as far as the mapping uses it. */
export interface PptxPresentation {
  slides: PptxSlide[]
  size: { width: number; height: number }
}

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

function decode(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]+));/g, (all, d, h, n) => {
    if (n !== undefined) return NAMED[n.toLowerCase()] ?? all
    const code = d !== undefined ? Number(d) : parseInt(h, 16)
    if (code === 0 || (code >= 0xd800 && code <= 0xdfff) || code > 0x10ffff) return all
    return String.fromCodePoint(code)
  })
}

function clip(text: string, max: number): string {
  const chars = Array.from(text)
  return chars.length > max ? chars.slice(0, max).join('') : text
}

function color(value: string | undefined | null): string | undefined {
  if (!value) return undefined
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(value)
  if (short)
    return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toLowerCase()
  const long = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(value)
  return long ? `#${long[1]!.toLowerCase()}` : undefined
}

/** A run of text's look, as the first styled run of an HTML fragment of pptxtojson's sets it. */
interface TextRead {
  text: string
  style: TextStyle
}

/**
 * The plain text of one of pptxtojson's HTML fragments, a paragraph a line, and the look of its
 * first run. `scale` turns its points into the slide's pixels.
 */
export function htmlText(html: string, scale: number): TextRead {
  const lines: string[] = []
  let line = ''
  let bullets = false
  const style: TextStyle = {}
  let styled = false
  let align: string | undefined
  for (const token of html.match(/<[^>]*>|[^<]+/g) ?? []) {
    if (!token.startsWith('<')) {
      line += decode(token)
      continue
    }
    const tag = /^<\/?\s*([a-zA-Z0-9]+)/.exec(token)?.[1]?.toLowerCase()
    const closing = token.startsWith('</')
    if (tag === 'br') line += '\n'
    else if (tag === 'li' && !closing) bullets = true
    else if (tag === 'p' && closing) {
      lines.push(line)
      line = ''
    } else if (tag === 'p' && !closing && align === undefined) {
      align = /text-align:\s*(left|center|right|justify)/i.exec(token)?.[1]?.toLowerCase()
    } else if (tag === 'span' && !closing && !styled) {
      const css = /style="([^"]*)"/i.exec(token)?.[1] ?? ''
      const size = /font-size:\s*([\d.]+)pt/i.exec(css)?.[1]
      if (size) style.size = Number(size) * scale
      const fill = color(/(?:^|;)\s*color:\s*(#[0-9a-fA-F]{3,8})/i.exec(css)?.[1])
      if (fill) style.color = fill
      if (/font-weight:\s*(bold|[6-9]00)/i.test(css)) style.bold = true
      if (/font-style:\s*italic/i.test(css)) style.italic = true
      styled = true
    }
  }
  if (line !== '') lines.push(line)
  if (align === 'center' || align === 'right') style.align = align
  if (bullets) style.bullets = true
  if (style.size !== undefined) {
    style.size = Math.min(
      LIMITS.maxSize,
      Math.max(LIMITS.minSize, Math.round(style.size * 10) / 10),
    )
  }
  return { text: lines.join('\n').replace(/\s+$/, ''), style }
}

const VALIGN: Record<string, TextStyle['valign']> = { up: 'top', mid: 'middle', down: 'bottom' }

const SHAPE_KINDS: Record<string, ShapeKind> = {
  rect: 'rect',
  roundRect: 'round-rect',
  ellipse: 'ellipse',
  line: 'line',
  straightConnector1: 'line',
}

function dataBytes(url: string | undefined): Uint8Array | null {
  const match = /^data:[^;,]*;base64,(.*)$/s.exec(url ?? '')
  if (!match) return null
  try {
    return Uint8Array.from(atob(match[1]!), (char) => char.charCodeAt(0))
  } catch {
    return null
  }
}

class Mapper {
  readonly report: PptxImportReport = { pictures: 0, tables: 0, dropped: 0 }
  readonly images: { path: string; data: Uint8Array }[] = []
  private readonly width: number
  private readonly height: number

  constructor(
    private readonly sx: number,
    private readonly sy: number,
    aspect: DeckAspect,
    private readonly labels: PptxChartLabels,
  ) {
    const size = slideSize(aspect)
    this.width = size.width
    this.height = size.height
  }

  private box(left: number, top: number, width: number, height: number): SlideBox {
    const clamp = (n: number) => Math.max(-LIMITS.boxPx, Math.min(LIMITS.boxPx, n))
    const size = (n: number) => Math.max(1, Math.min(LIMITS.boxPx, n))
    const round = (n: number) => Math.round(n * 100) / 100
    return {
      x: round(clamp((Number.isFinite(left) ? left : 0) * this.sx)),
      y: round(clamp((Number.isFinite(top) ? top : 0) * this.sy)),
      w: round(size((Number.isFinite(width) ? width : 0) * this.sx)),
      h: round(size((Number.isFinite(height) ? height : 0) * this.sy)),
    }
  }

  /** A picture's bytes as a file of the deck, or null for a kind a deck cannot show. */
  private picture(url: string | undefined, slide: number): string | null {
    const data = dataBytes(url)
    const info = data ? imageInfo(data) : null
    if (!data || !info) return null
    const path = `images/slide-${slide}-${this.images.length + 1}.${info.type === 'jpeg' ? 'jpg' : info.type}`
    this.images.push({ path, data })
    return path
  }

  private fillPicture(fill: PptxFill | null | undefined, slide: number): string | null {
    return fill?.type === 'image' ? this.picture(fill.value.base64, slide) : null
  }

  private fillColor(fill: PptxFill | null | undefined): string | undefined {
    if (fill?.type === 'color') return color(fill.value)
    if (fill?.type === 'gradient') return color(fill.value.colors[0]?.color)
    return undefined
  }

  private cell(cell: PptxCell): string {
    return clip(htmlText(cell.text ?? '', this.sx).text.replace(/\n/g, ' '), LIMITS.cell)
  }

  /** The slide's elements from pptxtojson's, at `dx`, `dy` in points within their container. */
  elements(found: readonly PptxElement[], slide: number, dx = 0, dy = 0): SlideElement[] {
    const out: SlideElement[] = []
    const ordered = [...found].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    for (const element of ordered) {
      const at = this.box(element.left + dx, element.top + dy, element.width, element.height)
      switch (element.type) {
        case 'group':
        case 'diagram':
          out.push(...this.elements(element.elements, slide, element.left + dx, element.top + dy))
          break
        case 'text':
        case 'shape': {
          const read = htmlText(element.content ?? '', this.sx)
          const text = clip(read.text, LIMITS.elementText)
          const style: TextStyle = { ...read.style }
          const valign = VALIGN[element.vAlign]
          if (valign && valign !== 'top') style.valign = valign
          const picture = this.fillPicture(element.fill, slide)
          if (picture) {
            out.push({ type: 'image', ...at, image: picture })
            this.report.pictures++
          }
          const kind = element.type === 'shape' ? SHAPE_KINDS[element.shapType] : 'rect'
          const fill = picture ? undefined : this.fillColor(element.fill)
          const line = element.borderWidth > 0 ? color(element.borderColor) : undefined
          if ((fill || line) && kind) {
            out.push({
              type: 'shape',
              ...at,
              shape: kind,
              ...(fill && { fill }),
              ...(line && { line }),
              ...(text.trim() && { text, ...style }),
            })
          } else if (text.trim()) {
            const titled = /^(title|ctrtitle|标题)/i.test(element.name ?? '')
            out.push({ type: 'text', ...at, text, ...style, ...(titled && { role: 'title' }) })
          } else if (!picture && element.type === 'shape' && !kind && (fill || line)) {
            this.report.dropped++
          }
          break
        }
        case 'image': {
          const path = this.picture(element.base64, slide)
          if (path) out.push({ type: 'image', ...at, image: path })
          else this.report.dropped++
          break
        }
        case 'math': {
          const path = this.picture(element.picBase64, slide)
          if (path) {
            out.push({
              type: 'image',
              ...at,
              image: path,
              alt: clip(element.latex ?? '', LIMITS.text),
            })
            this.report.pictures++
          } else if (element.text?.trim()) {
            out.push({ type: 'text', ...at, text: clip(element.text, LIMITS.elementText) })
          } else {
            this.report.dropped++
          }
          break
        }
        case 'table': {
          const rows = (element.data ?? [])
            .slice(0, LIMITS.tableRows)
            .map((row) => row.slice(0, LIMITS.tableColumns).map((cell) => this.cell(cell)))
          const width = Math.max(0, ...rows.map((row) => row.length))
          if (width === 0) {
            this.report.dropped++
            break
          }
          out.push({
            type: 'table',
            ...at,
            rows: rows.map((row) => [...row, ...Array<string>(width - row.length).fill('')]),
          })
          break
        }
        case 'chart': {
          const rows =
            'data' in element && Array.isArray(element.data)
              ? chartRows(element, this.labels.get(chartKey(slide, element.id)))
              : null
          if (rows) {
            out.push({ type: 'table', ...at, rows })
            this.report.tables++
          } else {
            this.report.dropped++
          }
          break
        }
        default:
          this.report.dropped++
      }
    }
    return out
  }

  slide(found: PptxSlide, number: number): Slide {
    const elements: SlideElement[] = []
    const background = this.fillPicture(found.fill, number)
    const ground = { x: 0, y: 0, w: this.width, h: this.height }
    if (background) {
      elements.push({ type: 'image', ...ground, image: background })
    } else {
      const fill = this.fillColor(found.fill)
      if (fill && fill !== '#ffffff')
        elements.push({ type: 'shape', ...ground, shape: 'rect', fill })
    }
    elements.push(...this.elements(found.layoutElements ?? [], number))
    elements.push(...this.elements(found.elements ?? [], number))
    markTitle(elements, this.height)
    if (elements.length > LIMITS.elements) this.report.dropped += elements.length - LIMITS.elements
    const notes = clip(htmlText(found.note ?? '', 1).text.trim(), LIMITS.notes)
    return {
      layout: 'blank',
      elements: elements.slice(0, LIMITS.elements),
      ...(notes && { notes }),
    }
  }
}

/**
 * Marks the slide's title when no text was named as one: the largest text in its top third, so
 * the slide is named by it in the Slides card and in links.
 */
function markTitle(elements: SlideElement[], height: number): void {
  if (elements.some((e) => e.type === 'text' && e.role === 'title')) return
  let best: Extract<SlideElement, { type: 'text' }> | null = null
  for (const element of elements) {
    if (element.type !== 'text' || element.y > height / 3 || !element.text.trim()) continue
    if (element.text.length > 200) continue
    if (!best || (element.size ?? 0) > (best.size ?? 0)) best = element
  }
  if (best) best.role = 'title'
}

/** A chart's numbers as rows: a heading of its series, then a row for each of its categories. */
function chartRows(
  chart: Extract<PptxElement, { type: 'chart' }>,
  labels: Readonly<Record<string, string>> | undefined,
): string[][] | null {
  if (
    !('data' in chart) ||
    chart.chartType === 'scatterChart' ||
    chart.chartType === 'bubbleChart'
  ) {
    return null
  }
  const series = (
    chart.data as {
      key: string
      values: { x: string; y: number }[]
      xlabels?: Record<string, string>
    }[]
  ).slice(0, LIMITS.tableColumns - 1)
  // A series leaves out the points it has no value for, so they are matched by their category's
  // place, and a category no series has a value for keeps its row.
  const points = series.map((s) => new Map(s.values.map((value) => [value.x, value.y])))
  if (points.every((ys) => ys.size === 0)) return null
  const places = [
    ...new Set([
      ...points.flatMap((ys) => [...ys.keys()]),
      ...series.flatMap((s) => Object.keys(s.xlabels ?? {})),
      ...Object.keys(labels ?? {}),
    ]),
  ].sort((a, b) => Number(a) - Number(b))
  const rows = [['', ...series.map((s) => clip(String(s.key ?? ''), LIMITS.cell))]]
  for (const x of places.slice(0, LIMITS.tableRows - 1)) {
    // A category is named by the series' labels, its value only being its place.
    const named = series.find((s) => s.xlabels?.[x] !== undefined)?.xlabels?.[x]
    rows.push([
      clip(String(named ?? labels?.[x] ?? x ?? ''), LIMITS.cell),
      ...points.map((ys) => String(ys.get(x) ?? '')),
    ])
  }
  return rows
}

/** A chart's category labels by point index, keyed by slide number and the chart's shape id. */
export type PptxChartLabels = ReadonlyMap<string, Readonly<Record<string, string>>>

const chartKey = (slide: number, id: string) => `${slide}:${id}`

/**
 * The category labels of the file's charts, read from their own parts: pptxtojson names categories
 * only when a chart keeps them in one level, and many programs write them in levels.
 */
export async function pptxChartLabels(bytes: Uint8Array): Promise<PptxChartLabels> {
  const out = new Map<string, Record<string, string>>()
  let zip: JSZip
  try {
    zip = await JSZip.loadAsync(bytes)
  } catch {
    return out
  }
  const presentation = 'ppt/presentation.xml'
  const xml = await readText(zip, presentation)
  const rels = await relations(zip, presentation)
  const parts = children(child(xml ? parseXml(xml) : null, 'sldIdLst'), 'sldId').flatMap((s) => {
    const part = rels.get(s.attrs.id ?? '')
    return part ? [part] : []
  })
  for (const [index, part] of parts.slice(0, LIMITS.slides).entries()) {
    const slideXml = await readText(zip, part)
    const slide = slideXml ? parseXml(slideXml) : null
    if (!slide) continue
    const slideRels = await relations(zip, part)
    for (const frame of findAll(slide, 'graphicFrame')) {
      const id = find(frame, 'cNvPr')?.attrs.id
      const chartPart = slideRels.get(find(frame, 'chart')?.attrs.id ?? '')
      const chartXml = id && chartPart ? await readText(zip, chartPart) : null
      const cat = child(find(chartXml ? parseXml(chartXml) : null, 'ser'), 'cat')
      // The first level of several is the one beside the axis.
      const level = find(cat, 'lvl') ?? cat
      const labels: Record<string, string> = {}
      for (const pt of findAll(level, 'pt')) {
        const v = child(pt, 'v')
        if (pt.attrs.idx !== undefined && v) labels[pt.attrs.idx] = v.text
      }
      if (id && Object.keys(labels).length > 0) out.set(chartKey(index + 1, id), labels)
    }
  }
  return out
}

/** The deck pptxtojson's reading of a file makes, with the pictures it names. */
export function mapPresentation(
  found: PptxPresentation,
  labels: PptxChartLabels = new Map(),
): PptxImport {
  const width = found.size?.width || 720
  const height = found.size?.height || 405
  const ratio = width / height
  const aspect: DeckAspect = Math.abs(ratio - 4 / 3) < Math.abs(ratio - 16 / 9) ? '4:3' : '16:9'
  const size = slideSize(aspect)
  const mapper = new Mapper(size.width / width, size.height / height, aspect, labels)
  const slides = found.slides.slice(0, LIMITS.slides).map((slide, i) => mapper.slide(slide, i + 1))
  if (slides.length === 0) slides.push({ layout: 'blank', elements: [] })
  return {
    deck: { ...(aspect === '4:3' && { aspect }), slides },
    images: mapper.images,
    report: mapper.report,
  }
}
