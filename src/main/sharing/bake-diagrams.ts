// Converts live diagram references in a document (`document.md`) or slide deck (`slides.json`)
// into static PNG pictures before publishing. Published bundles never contain `kettu://artifact/`
// links, diagram artifact IDs, or unreferenced diagram pages.

import {
  parseDeck,
  slideSize,
  type Deck,
  type Slide,
  type SlideElement,
} from '@shared/artifact-slides'
import {
  diagramRefKey,
  rewriteMarkdownDiagramRefs,
  type ResolvedEmbeddedDiagrams,
} from '@shared/diagram-embed'
import { SharingError, type PageFile } from './provider'

export type DiagramRasterizer = (
  svg: string,
  width: number,
  height: number,
) => Promise<Uint8Array | null>

export interface BakedPublishedDiagrams {
  entryText: string
  extraFiles: PageFile[]
}

function safeMarkdownAlt(text: string): string {
  return text
    .replace(/[\r\n]+/g, ' ')
    .replace(/[[\]]/g, '')
    .trim()
}

function remapBoxes(boxes: Slide['boxes'], from: 'diagram', to: 'image'): Slide['boxes'] {
  if (!boxes || !boxes[from]) return boxes
  const next = { ...boxes }
  next[to] = next[from]
  delete next[from]
  return next
}

function bakeSlide(
  slide: Slide,
  aspect: Deck['aspect'],
  bakedPath: (id: string, page?: string) => string | null,
): Slide {
  const elements: SlideElement[] | undefined = slide.elements?.map((element): SlideElement => {
    if (element.type !== 'diagram') return element
    const path = bakedPath(element.diagram, element.page)
    if (path) {
      return {
        type: 'image',
        x: element.x,
        y: element.y,
        w: element.w,
        h: element.h,
        image: path,
        ...(element.alt ? { alt: element.alt } : {}),
      }
    }
    return {
      type: 'text',
      x: element.x,
      y: element.y,
      w: element.w,
      h: element.h,
      text: element.alt || 'Diagram unavailable',
      align: 'center',
      valign: 'middle',
    }
  })

  if (slide.layout === 'diagram') {
    const path = bakedPath(slide.diagram, slide.page)
    if (path) {
      const { diagram: _d, page: _p, ...rest } = slide
      const boxes = remapBoxes(rest.boxes, 'diagram', 'image')
      return {
        ...rest,
        layout: 'image',
        image: path,
        alt: slide.alt || slide.title || 'Diagram',
        ...(boxes ? { boxes } : {}),
        ...(elements ? { elements } : {}),
      }
    }
    const { width, height } = slideSize(aspect)
    const fallbackElements: SlideElement[] = []
    if (slide.title) {
      fallbackElements.push({
        type: 'text',
        role: 'title',
        x: 96,
        y: 64,
        w: width - 192,
        h: 100,
        text: slide.title,
        size: 44,
        bold: true,
      })
    }
    fallbackElements.push({
      type: 'text',
      x: 96,
      y: Math.round(height * 0.42),
      w: width - 192,
      h: 120,
      text: slide.alt || 'Diagram unavailable',
      size: 24,
      align: 'center',
      valign: 'middle',
    })
    if (elements) fallbackElements.push(...elements)
    return {
      layout: 'blank',
      elements: fallbackElements,
      ...(slide.notes ? { notes: slide.notes } : {}),
    }
  }

  if (slide.layout === 'bullets' && slide.diagram) {
    const path = bakedPath(slide.diagram, slide.page)
    const { diagram: _d, page: _p, ...rest } = slide
    if (path) {
      const boxes = remapBoxes(rest.boxes, 'diagram', 'image')
      return {
        ...rest,
        image: path,
        ...(slide.alt ? { alt: slide.alt } : {}),
        ...(boxes ? { boxes } : {}),
        ...(elements ? { elements } : {}),
      }
    }
    const nextBoxes = rest.boxes ? { ...rest.boxes } : undefined
    if (nextBoxes) delete nextBoxes.diagram
    return {
      ...rest,
      ...(nextBoxes && Object.keys(nextBoxes).length > 0 ? { boxes: nextBoxes } : {}),
      ...(elements ? { elements } : {}),
    }
  }

  return elements ? { ...slide, elements } : slide
}

/**
 * Rasterizes ready embedded diagrams to PNGs under `images/` and rewrites `entryText` so no live
 * diagram reference, artifact ID, or unreferenced page survives into the published copy.
 */
export async function bakePublishedDiagrams(input: {
  type: 'document' | 'slides'
  entryText: string
  existingPaths: ReadonlySet<string>
  embedded: ResolvedEmbeddedDiagrams
  rasterize: DiagramRasterizer
}): Promise<BakedPublishedDiagrams | null> {
  if (Object.keys(input.embedded.snapshots).length === 0) return null

  const taken = new Set(input.existingPaths)
  let counter = 0
  const nextPath = (): string => {
    while (true) {
      counter += 1
      const candidate = `images/kettu-diagram-${counter}.png`
      if (!taken.has(candidate)) {
        taken.add(candidate)
        return candidate
      }
    }
  }

  const extraFiles: PageFile[] = []
  const bakedPathByKey = new Map<string, string>()

  for (const svgEntry of input.embedded.svgs) {
    const png = await input.rasterize(svgEntry.svg, svgEntry.width, svgEntry.height)
    if (!png) {
      throw new SharingError('failed', 'Could not draw an embedded diagram for publishing.')
    }
    const filePath = nextPath()
    bakedPathByKey.set(svgEntry.key, filePath)
    extraFiles.push({ path: filePath, bytes: Buffer.from(png) })
  }

  if (input.type === 'document') {
    const rewritten = rewriteMarkdownDiagramRefs(input.entryText, (entry) => {
      if (entry.ref) {
        const key = diagramRefKey(entry.ref)
        const baked = bakedPathByKey.get(key)
        if (baked) {
          const snap = input.embedded.snapshots[key]
          const label = safeMarkdownAlt(entry.alt || snap?.title || 'Diagram')
          return `![${label}](${baked})`
        }
      }
      const fallback = safeMarkdownAlt(entry.alt || 'Diagram unavailable')
      return `*(${fallback})*`
    })
    return { entryText: rewritten, extraFiles }
  }

  const parsed = parseDeck(input.entryText)
  if ('problems' in parsed) {
    throw new SharingError('failed', 'Could not read slides for publishing.')
  }
  const bakedPath = (id: string, page?: string): string | null =>
    bakedPathByKey.get(diagramRefKey({ id, ...(page ? { page } : {}) })) ?? null
  const nextDeck: Deck = {
    ...parsed.deck,
    slides: parsed.deck.slides.map((slide) => bakeSlide(slide, parsed.deck.aspect, bakedPath)),
  }
  return { entryText: JSON.stringify(nextDeck, null, 2), extraFiles }
}
