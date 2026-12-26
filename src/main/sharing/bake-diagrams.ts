// Converts live diagram references in a document (`document.md`) or slide deck (`slides.json`)
// into static PNG pictures before publishing. Published bundles never contain `kettu://artifact/`
// links, diagram artifact IDs, or unreferenced diagram pages.

import { readFile } from 'node:fs/promises'
import {
  deckDiagramRefs,
  LIMITS,
  parseDeck,
  slideSize,
  type Deck,
  type Slide,
  type SlideElement,
} from '@shared/artifact-slides'
import { CONTENT_ENTRIES, type ArtifactTypeInfo } from '@shared/artifact-types'
import {
  diagramFallbackCopy,
  diagramRefKey,
  markdownDiagramRefs,
  rewriteMarkdownDiagramRefs,
  type ResolvedEmbeddedDiagrams,
} from '@shared/diagram-embed'
import type { ArtifactContentFile, ArtifactEmbeddedDiagramsResult } from '@shared/host-control'
import type { Locale } from '@shared/locale'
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
  statusOf: (id: string, page?: string) => string | undefined,
  fallback: { diagram: string; unavailable: string; tooMany: string },
): Slide {
  const unavailableText = (id: string, page: string | undefined, alt?: string): string =>
    statusOf(id, page) === 'too_many' ? fallback.tooMany : alt?.trim() || fallback.unavailable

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
      text: unavailableText(element.diagram, element.page, element.alt),
      align: 'center',
      valign: 'middle',
    }
  })

  if (slide.layout === 'diagram') {
    const path = bakedPath(slide.diagram, slide.page)
    if (path) {
      const rest = { ...slide } as Record<string, unknown>
      delete rest.diagram
      delete rest.page
      delete rest.boxes
      const boxes = remapBoxes(slide.boxes, 'diagram', 'image')
      return {
        ...(rest as Omit<typeof slide, 'layout' | 'diagram' | 'page' | 'boxes'>),
        layout: 'image',
        image: path,
        alt: slide.alt?.trim() || slide.title?.trim() || fallback.diagram,
        ...(boxes ? { boxes } : {}),
        ...(elements ? { elements } : {}),
      }
    }
    const { width, height } = slideSize(aspect)
    const fallbackElements: SlideElement[] = []
    if (slide.title?.trim()) {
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
      text: unavailableText(slide.diagram, slide.page, slide.alt),
      size: 24,
      align: 'center',
      valign: 'middle',
    })
    if (elements) fallbackElements.push(...elements)
    return {
      layout: 'blank',
      elements: fallbackElements.slice(0, LIMITS.elements),
      ...(slide.notes ? { notes: slide.notes } : {}),
    }
  }

  if (slide.layout === 'bullets' && slide.diagram) {
    const path = bakedPath(slide.diagram, slide.page)
    const rest = { ...slide } as Record<string, unknown>
    delete rest.diagram
    delete rest.page
    delete rest.alt
    delete rest.boxes
    const base = rest as Omit<typeof slide, 'diagram' | 'page' | 'alt' | 'boxes'>
    if (path) {
      const boxes = remapBoxes(slide.boxes, 'diagram', 'image')
      return {
        ...base,
        image: path,
        ...(slide.alt ? { alt: slide.alt } : {}),
        ...(boxes ? { boxes } : {}),
        ...(elements ? { elements } : {}),
      }
    }
    const nextBoxes = slide.boxes ? { ...slide.boxes } : undefined
    if (nextBoxes) delete nextBoxes.diagram
    return {
      ...base,
      ...(nextBoxes && Object.keys(nextBoxes).length > 0 ? { boxes: nextBoxes } : {}),
      ...(elements ? { elements } : {}),
    }
  }

  return elements ? { ...slide, elements } : slide
}

function entryHasDiagramRefs(type: 'document' | 'slides', entryText: string): boolean {
  if (type === 'document') return markdownDiagramRefs(entryText).length > 0
  const parsed = parseDeck(entryText)
  return 'deck' in parsed && deckDiagramRefs(parsed.deck).length > 0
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
  locale?: Locale
}): Promise<BakedPublishedDiagrams | null> {
  if (
    Object.keys(input.embedded.snapshots).length === 0 &&
    !entryHasDiagramRefs(input.type, input.entryText)
  ) {
    return null
  }
  const fallbackCopy = diagramFallbackCopy(input.locale)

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
        const snap = input.embedded.snapshots[key]
        if (baked) {
          const label = safeMarkdownAlt(entry.alt || snap?.title || fallbackCopy.diagram)
          return `![${label}](${baked})`
        }
        if (snap?.status === 'too_many') {
          return `*(${safeMarkdownAlt(fallbackCopy.tooMany)})*`
        }
      }
      const fallback = safeMarkdownAlt(entry.alt || fallbackCopy.unavailable)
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
  const statusOf = (id: string, page?: string): string | undefined =>
    input.embedded.snapshots[diagramRefKey({ id, ...(page ? { page } : {}) })]?.status
  const nextDeck: Deck = {
    ...parsed.deck,
    slides: parsed.deck.slides.map((slide) =>
      bakeSlide(slide, parsed.deck.aspect, bakedPath, statusOf, fallbackCopy),
    ),
  }
  return { entryText: JSON.stringify(nextDeck, null, 2), extraFiles }
}

export interface PreparedPublishedDiagrams {
  entryPath: string
  entryBytes: Buffer
  extraFiles: PageFile[]
  /** Fingerprint of the embedded diagrams baked into this publish, empty if none were valid refs. */
  diagramsDigest: string
}

/**
 * Resolves and bakes embedded diagrams for a document or slide artifact before publishing.
 * Refuses to publish raw diagram references whenever resolution or rasterization is unavailable.
 */
export async function preparePublishedDiagrams(input: {
  id: string
  version: number
  type: ArtifactTypeInfo | null | undefined
  files: ArtifactContentFile[]
  embeddedDiagrams?: (id: string, version: number | null) => Promise<ArtifactEmbeddedDiagramsResult>
  rasterize?: DiagramRasterizer
  locale?: Locale
}): Promise<PreparedPublishedDiagrams | null> {
  if (input.type?.name !== 'document' && input.type?.name !== 'slides') return null
  const entryPath = CONTENT_ENTRIES[input.type.name]
  const entryFile = input.files.find((f) => f.path === entryPath)
  if (!entryFile) return null
  const entryText = await readFile(entryFile.file, 'utf8')
  if (!entryHasDiagramRefs(input.type.name, entryText)) return null

  if (!input.embeddedDiagrams || !input.rasterize) {
    throw new SharingError(
      'unavailable',
      'Could not prepare embedded diagrams for publishing because diagram rendering is unavailable.',
    )
  }
  const embedded = await input.embeddedDiagrams(input.id, input.version)
  if (embedded.kind === 'not_found') {
    throw new SharingError(
      'not_found',
      'Could not prepare embedded diagrams because this artifact version is no longer available.',
    )
  }
  if (embedded.kind === 'unsupported') {
    throw new SharingError(
      'unavailable',
      'Could not prepare embedded diagrams because this host does not support embedded diagrams yet.',
    )
  }
  if (embedded.kind !== 'resolved') {
    throw new SharingError('unavailable', 'Could not prepare embedded diagrams for publishing.')
  }
  const baked = await bakePublishedDiagrams({
    type: input.type.name,
    entryText,
    existingPaths: new Set(input.files.map((f) => f.path)),
    embedded: embedded.resolved,
    rasterize: input.rasterize,
    locale: input.locale,
  })
  if (!baked) return null
  return {
    entryPath,
    entryBytes: Buffer.from(baked.entryText, 'utf8'),
    extraFiles: baked.extraFiles,
    diagramsDigest: embedded.resolved.digest,
  }
}
