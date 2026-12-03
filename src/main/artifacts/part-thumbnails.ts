// What a thumbnail of one part of a version shows and the name it is kept under: a canvas frame,
// a slide, a document in one theme, a workbook's sheet, or a web page's file. The name says what
// the image is drawn from, so a part a new version leaves alone keeps its image.

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { documentSections } from '@shared/artifact-changes'
import { isHtmlPath } from '@shared/artifact-files'
import { parseWorkbook } from '@shared/artifact-sheet'
import { parseDeck } from '@shared/artifact-slides'
import { CONTENT_ENTRIES } from '@shared/artifact-types'
import { THUMBNAIL_HEIGHT, THUMBNAIL_WIDTH, type ThumbnailPart } from '@shared/artifacts'
import { CANVAS_FILE, parseCanvasDoc } from '@shared/canvas-doc'
import type { ArtifactContentFile, ArtifactContentResult } from '@shared/host-control'

export interface Size {
  width: number
  height: number
}

/**
 * What a type's viewer draws for a part's thumbnail: one slide, the document in one theme, or one
 * sheet of a workbook.
 */
export interface ViewerPart {
  slide?: number
  theme?: 'light' | 'dark'
  sheet?: number
  /** A document's section by its slug, drawn from its heading down. */
  section?: string
}

/**
 * Raised when captures change how they draw, such as with scrollbars hidden, so images kept on disk
 * under a content's hash alone are drawn again.
 */
export const CAPTURE_LOOK = 2

/** How a content file of this computer is named: its hash. */
const CONTENT_FILE = /^([0-9a-f]{64})\.html$/

type FoundContent = Extract<ArtifactContentResult, { kind: 'found' }>

/** What a part's thumbnail renders, and the name it is kept under, which says what it shows. */
export type PartPlan = { name: string } & (
  { kind: 'frame'; file: string; size: Size } | { kind: 'viewer'; viewer: ViewerPart }
)

/** What a file holds: its hash, read from its name when it is this computer's, else its bytes'. */
async function contentKey(file: ArtifactContentFile): Promise<string> {
  const named = CONTENT_FILE.exec(path.basename(file.file))
  if (named) return named[1]!
  return createHash('sha256')
    .update(await readFile(file.file))
    .digest('hex')
}

function digest(parts: readonly (string | number)[]): string {
  return createHash('sha256').update(parts.join('\0'), 'utf8').digest('hex')
}

/**
 * How to draw a part of a found version, or null when it has no such part. A frame is named by
 * its own file, the files every frame shares and its size; a slide by its own content, the deck's
 * look and its pictures; a document's theme by the version and the theme. A type's are named with
 * the app's version too, since its viewer comes with the app.
 */
export async function partPlan(
  found: FoundContent,
  part: ThumbnailPart,
  appVersion: string,
): Promise<PartPlan | null> {
  const byPath = new Map(found.files.map((file) => [file.path, file]))
  const text = async (filePath: string): Promise<string | null> => {
    const file = byPath.get(filePath)
    return file ? readFile(file.file, 'utf8') : null
  }
  const sharedFiles = async (skip: string | null = null): Promise<string[]> => {
    const shared: string[] = []
    for (const file of found.files.toSorted((a, b) => (a.path < b.path ? -1 : 1))) {
      if (isHtmlPath(file.path) || file.path === CANVAS_FILE || file.path === skip) continue
      shared.push(file.path, await contentKey(file))
    }
    return shared
  }
  if ('file' in part) {
    // A web page alone: a canvas's frames and a type's content have parts of their own.
    const own = byPath.get(part.file)
    if (found.type || byPath.has(CANVAS_FILE) || !own || !isHtmlPath(part.file)) return null
    const size = { width: THUMBNAIL_WIDTH, height: THUMBNAIL_HEIGHT }
    return {
      kind: 'frame',
      file: part.file,
      size,
      name: digest([
        CAPTURE_LOOK,
        'file',
        part.file,
        await contentKey(own),
        ...(await sharedFiles()),
      ]),
    }
  }
  if ('frame' in part) {
    const json = await text(CANVAS_FILE)
    if (json === null) return null
    const page = parseCanvasDoc(json).pages.find((p) => p.id === part.frame)
    const own = page ? byPath.get(page.file) : undefined
    if (!page || !own) return null
    const shared = await sharedFiles()
    const size = { width: page.width, height: page.height }
    return {
      kind: 'frame',
      file: page.file,
      size,
      name: digest([
        CAPTURE_LOOK,
        'frame',
        page.file,
        await contentKey(own),
        ...shared,
        size.width,
        size.height,
      ]),
    }
  }
  const type = found.type
  if (!type) return null
  if ('section' in part) {
    if (type.name !== 'document') return null
    const markdown = await text(CONTENT_ENTRIES.document)
    const section =
      markdown === null
        ? undefined
        : documentSections(markdown).find((s) => s.slug === part.section)
    if (markdown === null || !section) return null
    // What it draws is the section and what follows it, with the pictures they may show.
    return {
      kind: 'viewer',
      viewer: { theme: part.theme, section: part.section },
      name: digest([
        'section',
        part.section,
        markdown.slice(section.from),
        ...(await sharedFiles(CONTENT_ENTRIES.document)),
        type.format,
        part.theme,
        appVersion,
      ]),
    }
  }
  if ('theme' in part) {
    if (type.name !== 'document') return null
    return {
      kind: 'viewer',
      viewer: { theme: part.theme },
      name: digest(['document', found.key, type.format, part.theme, appVersion]),
    }
  }
  if ('sheet' in part) {
    if (type.name !== 'sheet') return null
    const json = await text(CONTENT_ENTRIES.sheet)
    const parsed = json === null ? null : parseWorkbook(json)
    if (!parsed || !('book' in parsed) || !parsed.book.sheets[part.sheet]) return null
    return {
      kind: 'viewer',
      viewer: { sheet: part.sheet },
      name: digest(['sheet', found.key, type.format, part.sheet, appVersion]),
    }
  }
  if (type.name !== 'slides') return null
  const json = await text(CONTENT_ENTRIES.slides)
  const parsed = json === null ? null : parseDeck(json)
  if (!parsed || !('deck' in parsed)) return null
  const { deck } = parsed
  const slide = deck.slides[part.slide - 1]
  if (!slide) return null
  const pictures: string[] = []
  const named = [
    ...Object.values(slide),
    ...(slide.elements ?? []).map((element) => (element.type === 'image' ? element.image : null)),
  ]
  for (const value of named) {
    const file = typeof value === 'string' ? byPath.get(value) : undefined
    if (file) pictures.push(file.path, await contentKey(file))
  }
  return {
    kind: 'viewer',
    viewer: { slide: part.slide },
    name: digest([
      'slide',
      JSON.stringify(slide),
      deck.theme ?? '',
      deck.aspect ?? '',
      ...pictures,
      type.format,
      appVersion,
    ]),
  }
}
