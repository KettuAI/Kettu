// A slides artifact as a PowerPoint file: each layout placed on the slide in the deck's colors,
// its parts where the user moved them, the elements placed by hand, and the presenter's notes.
// Loaded with the first export.

import PptxGenJS from 'pptxgenjs'
import {
  bulletParts,
  DECK_PALETTES,
  ELEMENT_TABLE_SIZE,
  ELEMENT_TEXT_SIZE,
  slideSize,
  type Bullet,
  type Column,
  type Deck,
  type Slide,
  type SlideBox,
  type SlideElement,
  type TextStyle,
} from '@shared/artifact-slides'
import {
  diagramFallbackCopy,
  diagramRefKey,
  type DiagramExportPictures,
} from '@shared/diagram-embed'
import { currentLocale } from '../../i18n'
import { t } from '../../i18n'
import { imageInfo } from '@shared/image-info'

/** The slide's width in inches; its height follows the deck's aspect. */
const WIDTH = 10
const MARGIN = 0.6
const FONT = 'Arial'
const BODY = 18
const TITLE_TOP = 0.4
const TITLE_HEIGHT = 0.9
const BODY_TOP = 1.45
/** The accent bar over a cover's title and the gap under it, as the viewer draws them, in px. */
const ACCENT_PX = 8
const ACCENT_GAP_PX = 20

const SHAPE_TYPES = {
  rect: 'rect',
  'round-rect': 'roundRect',
  ellipse: 'ellipse',
  line: 'line',
} as const

type PptxSlide = ReturnType<PptxGenJS['addSlide']>
type Palette = (typeof DECK_PALETTES)['light']
type Box = { x: number; y: number; w: number; h: number }

const hex = (color: string): string => color.replace('#', '').toUpperCase()

function bulletRuns(bullets: readonly Bullet[], palette: Palette): PptxGenJS.TextProps[] {
  return bullets.flatMap((bullet) => {
    const { text, bullets: under } = bulletParts(bullet)
    return [
      { text, options: { bullet: true, breakLine: true, color: hex(palette.text) } },
      ...under.map((point) => ({
        text: point,
        options: {
          bullet: true,
          indentLevel: 1,
          breakLine: true,
          fontSize: BODY - 2,
          color: hex(palette.muted),
        },
      })),
    ]
  })
}

class Builder {
  readonly height: number
  /** Inches in one of the slide's pixels. */
  private readonly inch: number
  /** The parts of the slide being added that the user placed, in inches. */
  private placed: Partial<Record<string, Box>> = {}

  constructor(
    private readonly pptx: PptxGenJS,
    private readonly palette: Palette,
    private readonly images: ReadonlyMap<string, Uint8Array>,
    aspect: Deck['aspect'],
    private readonly diagrams?: DiagramExportPictures,
  ) {
    this.height = aspect === '4:3' ? 7.5 : 5.625
    this.inch = WIDTH / slideSize(aspect).width
  }

  private box(box: SlideBox): Box {
    return {
      x: box.x * this.inch,
      y: box.y * this.inch,
      w: box.w * this.inch,
      h: box.h * this.inch,
    }
  }

  /** A text size in the slide's pixels as points. */
  private pt(px: number): number {
    return Math.round(px * this.inch * 72 * 10) / 10
  }

  /** Where a part lies: where the user put it, or else where the layout does. */
  private at(part: string, layout: Box): Box {
    return this.placed[part] ?? layout
  }

  private title(slide: PptxSlide, text: string | undefined): void {
    if (!text) return
    slide.addText(text, {
      ...this.at('title', {
        x: MARGIN,
        y: TITLE_TOP,
        w: WIDTH - 2 * MARGIN,
        h: TITLE_HEIGHT,
      }),
      fontFace: FONT,
      fontSize: 28,
      bold: true,
      color: hex(this.palette.text),
      valign: 'middle',
      fit: 'shrink',
    })
  }

  private accent(slide: PptxSlide, x: number, y: number, w = 0.8): void {
    slide.addShape(this.pptx.ShapeType.rect, {
      x,
      y,
      w,
      h: 0.06,
      fill: { color: hex(this.palette.accent) },
      line: { color: hex(this.palette.accent), width: 0 },
    })
  }

  /** The picture fitted inside the box and centred, or its alt text when it cannot be read. */
  private picture(slide: PptxSlide, path: string, alt: string, box: Box): void {
    const bytes = this.images.get(path)
    const info = bytes ? imageInfo(bytes) : null
    if (!bytes || !info || info.width === 0 || info.height === 0) {
      slide.addText(alt, {
        ...box,
        fontFace: FONT,
        fontSize: 14,
        color: hex(this.palette.muted),
        align: 'center',
      })
      return
    }
    const scale = Math.min(box.w / info.width, box.h / info.height)
    const w = info.width * scale
    const h = info.height * scale
    slide.addImage({
      data: `image/${info.type};base64,${Buffer.from(bytes).toString('base64')}`,
      x: box.x + (box.w - w) / 2,
      y: box.y + (box.h - h) / 2,
      w,
      h,
      altText: alt,
    })
  }

  /** An embedded diagram rendered to PNG, fitted inside `box` and centred. */
  private diagramPicture(
    slide: PptxSlide,
    diagramId: string,
    page: string | undefined,
    alt: string,
    box: Box,
  ): void {
    const key = diagramRefKey({ id: diagramId, ...(page ? { page } : {}) })
    const pic = this.diagrams?.[key]
    const bytes = pic?.pngBase64 ? Buffer.from(pic.pngBase64, 'base64') : undefined
    const info = bytes ? imageInfo(bytes) : null
    if (!bytes || !info || info.width === 0 || info.height === 0) {
      slide.addText(alt || pic?.title || diagramFallbackCopy(currentLocale()).unavailable, {
        ...box,
        fontFace: FONT,
        fontSize: 14,
        color: hex(this.palette.muted),
        align: 'center',
        valign: 'middle',
      })
      return
    }
    const scale = Math.min(box.w / info.width, box.h / info.height)
    const w = info.width * scale
    const h = info.height * scale
    slide.addImage({
      data: `image/${info.type};base64,${bytes.toString('base64')}`,
      x: box.x + (box.w - w) / 2,
      y: box.y + (box.h - h) / 2,
      w,
      h,
      altText: alt || pic?.title || 'diagram',
    })
  }

  private column(slide: PptxSlide, column: Column, box: Box): void {
    const runs: PptxGenJS.TextProps[] = []
    if (column.heading) {
      runs.push({
        text: column.heading,
        options: { bold: true, fontSize: 20, breakLine: true, color: hex(this.palette.text) },
      })
    }
    if (column.text) {
      runs.push({ text: column.text, options: { breakLine: true, color: hex(this.palette.text) } })
    }
    if (column.bullets) runs.push(...bulletRuns(column.bullets, this.palette))
    slide.addText(runs, {
      ...box,
      fontFace: FONT,
      fontSize: BODY,
      valign: 'top',
      paraSpaceAfter: 6,
    })
  }

  private styled(style: TextStyle): PptxGenJS.TextPropsOptions {
    return {
      fontFace: FONT,
      fontSize: this.pt(style.size ?? ELEMENT_TEXT_SIZE),
      bold: style.bold ?? false,
      italic: style.italic ?? false,
      color: hex(style.color ?? this.palette.text),
      align: style.align ?? 'left',
      valign: style.valign ?? 'top',
    }
  }

  private lines(text: string, style: TextStyle): PptxGenJS.TextProps[] {
    return text.split('\n').map((line) => ({
      text: line,
      options: { breakLine: true, ...(style.bullets && { bullet: true }) },
    }))
  }

  private element(slide: PptxSlide, element: SlideElement): void {
    const box = this.box(element)
    switch (element.type) {
      case 'text':
        slide.addText(this.lines(element.text, element), { ...box, ...this.styled(element) })
        return
      case 'image':
        this.picture(slide, element.image, element.alt ?? '', box)
        return
      case 'diagram':
        this.diagramPicture(slide, element.diagram, element.page, element.alt ?? '', box)
        return
      case 'shape': {
        const shape = this.pptx.ShapeType[SHAPE_TYPES[element.shape]]
        const look = {
          fill: element.fill ? { color: hex(element.fill) } : { type: 'none' as const },
          line: element.line
            ? { color: hex(element.line), width: 1 }
            : element.shape === 'line'
              ? { color: hex(this.palette.text), width: 1 }
              : { type: 'none' as const },
        }
        if (element.text) {
          slide.addText(this.lines(element.text, element), {
            ...box,
            ...this.styled({ align: 'center', valign: 'middle', ...element }),
            shape,
            ...look,
          })
        } else {
          slide.addShape(shape, { ...box, ...look } as PptxGenJS.ShapeProps)
        }
        return
      }
      case 'table': {
        const columns = element.rows[0]?.length ?? 1
        slide.addTable(
          element.rows.map((row) => row.map((text) => ({ text }))),
          {
            x: box.x,
            y: box.y,
            w: box.w,
            colW: Array.from({ length: columns }, () => box.w / columns),
            fontFace: FONT,
            fontSize: this.pt(element.size ?? ELEMENT_TABLE_SIZE),
            color: hex(this.palette.text),
            border: { type: 'solid', pt: 0.75, color: hex(this.palette.line) },
            autoPage: false,
          },
        )
      }
    }
  }

  add(source: Slide): void {
    const { palette, height } = this
    const slide = this.pptx.addSlide()
    slide.background = { color: hex(palette.background) }
    this.placed = Object.fromEntries(
      Object.entries(source.boxes ?? {}).flatMap(([part, box]) =>
        box ? [[part, this.box(box)]] : [],
      ),
    )
    const inner = WIDTH - 2 * MARGIN
    const body: Box = { x: MARGIN, y: BODY_TOP, w: inner, h: height - BODY_TOP - 0.5 }
    switch (source.layout) {
      case 'title':
      case 'section': {
        const cover = source.layout === 'title'
        const top = height * (cover ? 0.34 : 0.4)
        const moved = this.placed.title
        const offset = (ACCENT_PX + ACCENT_GAP_PX) * this.inch
        this.accent(slide, moved?.x ?? MARGIN, moved?.y ?? top - 0.2)
        slide.addText(source.title, {
          ...(moved
            ? { x: moved.x, y: moved.y + offset, w: moved.w, h: Math.max(0.2, moved.h - offset) }
            : { x: MARGIN, y: top, w: inner, h: 1.2 }),
          fontFace: FONT,
          fontSize: cover ? 40 : 34,
          bold: true,
          color: hex(palette.text),
          valign: 'top',
          fit: 'shrink',
        })
        if (source.subtitle) {
          slide.addText(source.subtitle, {
            ...this.at('subtitle', { x: MARGIN, y: top + 1.25, w: inner, h: 0.9 }),
            fontFace: FONT,
            fontSize: 20,
            color: hex(palette.muted),
            valign: 'top',
          })
        }
        break
      }
      case 'bullets': {
        this.title(slide, source.title)
        const hasVisual = Boolean(source.image || source.diagram)
        const half = hasVisual ? inner / 2 - 0.15 : inner
        slide.addText(bulletRuns(source.bullets, palette), {
          ...this.at('bullets', { ...body, w: half }),
          fontFace: FONT,
          fontSize: BODY,
          valign: 'top',
          paraSpaceAfter: 8,
          fit: 'shrink',
        })
        if (source.image) {
          this.picture(
            slide,
            source.image,
            source.alt ?? '',
            this.at('image', { ...body, x: MARGIN + half + 0.3, w: half }),
          )
        } else if (source.diagram) {
          this.diagramPicture(
            slide,
            source.diagram,
            source.page,
            source.alt ?? '',
            this.at('diagram', { ...body, x: MARGIN + half + 0.3, w: half }),
          )
        }
        break
      }
      case 'two-column': {
        this.title(slide, source.title)
        const top = source.title ? body : { ...body, y: TITLE_TOP, h: height - TITLE_TOP - 0.5 }
        const half = inner / 2 - 0.2
        this.column(slide, source.left, this.at('left', { ...top, w: half }))
        this.column(
          slide,
          source.right,
          this.at('right', { ...top, x: MARGIN + half + 0.4, w: half }),
        )
        break
      }
      case 'image': {
        this.title(slide, source.title)
        const top = source.title ? BODY_TOP : TITLE_TOP
        const bottom = source.caption ? 0.9 : 0.4
        this.picture(
          slide,
          source.image,
          source.alt,
          this.at('image', { x: MARGIN, y: top, w: inner, h: height - top - bottom }),
        )
        if (source.caption) {
          slide.addText(source.caption, {
            ...this.at('caption', { x: MARGIN, y: height - 0.8, w: inner, h: 0.4 }),
            fontFace: FONT,
            fontSize: 12,
            color: hex(palette.muted),
            align: 'center',
          })
        }
        break
      }
      case 'diagram': {
        this.title(slide, source.title)
        const top = source.title ? BODY_TOP : TITLE_TOP
        const bottom = source.caption ? 0.9 : 0.4
        this.diagramPicture(
          slide,
          source.diagram,
          source.page,
          source.alt ?? '',
          this.at('diagram', { x: MARGIN, y: top, w: inner, h: height - top - bottom }),
        )
        if (source.caption) {
          slide.addText(source.caption, {
            ...this.at('caption', { x: MARGIN, y: height - 0.8, w: inner, h: 0.4 }),
            fontFace: FONT,
            fontSize: 12,
            color: hex(palette.muted),
            align: 'center',
          })
        }
        break
      }
      case 'quote':
        slide.addText(`“${source.quote}”`, {
          ...this.at('quote', {
            x: MARGIN + 0.4,
            y: height * 0.25,
            w: inner - 0.8,
            h: height * 0.4,
          }),
          fontFace: FONT,
          fontSize: 30,
          italic: true,
          color: hex(palette.text),
          align: 'center',
          valign: 'middle',
          fit: 'shrink',
        })
        if (source.attribution) {
          slide.addText(`— ${source.attribution}`, {
            ...this.at('attribution', { x: MARGIN, y: height * 0.68, w: inner, h: 0.5 }),
            fontFace: FONT,
            fontSize: 16,
            color: hex(palette.muted),
            align: 'center',
          })
        }
        break
      case 'stats': {
        this.title(slide, source.title)
        const area = this.at('stats', { x: MARGIN, y: height * 0.4, w: inner, h: 1.6 })
        const width = area.w / source.stats.length
        const valueH = area.h * 0.625
        source.stats.forEach((stat, i) => {
          const x = area.x + i * width
          slide.addText(stat.value, {
            x,
            y: area.y,
            w: width,
            h: valueH,
            fontFace: FONT,
            fontSize: 44,
            bold: true,
            color: hex(palette.accent),
            align: 'center',
            fit: 'shrink',
          })
          if (stat.label) {
            slide.addText(stat.label, {
              x,
              y: area.y + valueH,
              w: width,
              h: area.h - valueH,
              fontFace: FONT,
              fontSize: 16,
              color: hex(palette.muted),
              align: 'center',
              valign: 'top',
            })
          }
        })
        break
      }
      case 'table': {
        this.title(slide, source.title)
        const border = { type: 'solid' as const, pt: 0.75, color: hex(palette.line) }
        const header = source.columns.map((text) => ({
          text,
          options: { bold: true, fill: { color: hex(palette.surface) } },
        }))
        const rows = source.rows.map((row) => row.map((text) => ({ text })))
        const area = this.at('table', {
          x: MARGIN,
          y: source.title ? BODY_TOP : TITLE_TOP,
          w: inner,
          h: height - BODY_TOP - 0.5,
        })
        slide.addTable([header, ...rows], {
          x: area.x,
          y: area.y,
          w: area.w,
          colW: Array.from({ length: source.columns.length }, () => area.w / source.columns.length),
          fontFace: FONT,
          fontSize: source.rows.length > 10 ? 11 : 14,
          color: hex(palette.text),
          border,
          autoPage: false,
        })
        break
      }
      case 'blank':
        break
    }
    for (const element of source.elements ?? []) this.element(slide, element)
    if (source.notes) slide.addNotes(source.notes)
  }
}

/** The deck's PowerPoint file. `images` holds the version's pictures by path. */
export async function slidesPptx(
  title: string,
  deck: Deck,
  images: ReadonlyMap<string, Uint8Array>,
  diagrams?: DiagramExportPictures,
): Promise<Uint8Array> {
  const pptx = new PptxGenJS()
  pptx.layout = deck.aspect === '4:3' ? 'LAYOUT_4x3' : 'LAYOUT_16x9'
  pptx.title = deck.title ?? title
  pptx.author = 'Kettu'
  const builder = new Builder(
    pptx,
    DECK_PALETTES[deck.theme ?? 'light'],
    images,
    deck.aspect,
    diagrams,
  )
  for (const slide of deck.slides) builder.add(slide)
  const written = await pptx.write({ outputType: 'nodebuffer' })
  if (!(written instanceof Uint8Array)) throw new Error(t('artifacts.pptxNoBytes'))
  return new Uint8Array(written)
}
