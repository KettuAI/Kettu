// Exports of typed artifacts made on the host: a document to Word and Markdown, a deck to
// PowerPoint, a workbook to Excel and one of its sheets to CSV, a diagram's page to SVG and Mermaid. A deck's and a workbook's PDF is
// printed by a client that renders its viewer, and a diagram's PNG drawn by one.

import { isImagePath } from '@shared/artifact-document'
import {
  shownSheetIndex,
  parseSheetResults,
  parseWorkbook,
  withResults,
} from '@shared/artifact-sheet'
import { csvCells, csvOver, sheetCsv } from '@shared/sheet-csv'
import { parseDeck } from '@shared/artifact-slides'
import {
  type ArtifactExportFormat,
  CONTENT_ENTRIES,
  EXPORT_EXTENSIONS,
  type ExportedFile,
  isExportFormat,
} from '@shared/artifact-types'
import {
  diagramFallbackCopy,
  diagramRefKey,
  markdownDiagramRefs,
  rewriteMarkdownDiagramRefs,
  type DiagramExportPictures,
} from '@shared/diagram-embed'
import { currentLocale } from '../../i18n'
import { parseDiagram } from '@shared/diagram/format'
import { writeMermaid } from '@shared/diagram/mermaid-write'
import { diagramSvg } from '@shared/diagram/svg'
import { resolveEmbeddedDiagrams } from '../embedded-diagrams'
import type { ArtifactStore, FoundVersion } from '../store'

/** An export this host cannot make: of a plain artifact, or to a format the type has not. */
export class ExportError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ExportError'
  }
}

/** The formats the host converts to itself. */
export function exportsOnHost(format: ArtifactExportFormat): boolean {
  return format !== 'pdf' && format !== 'png'
}

/**
 * The version as `format`: one file named after its content, or for Markdown with pictures, the
 * content file and its pictures under their paths, to save in a folder.
 */
export async function exportVersion(
  store: ArtifactStore,
  found: FoundVersion,
  format: ArtifactExportFormat,
  /**
   * For CSV, the sheet to write, from 0; one that shows when it is hidden or past the last. For a
   * diagram, the page.
   */
  sheet = 0,
  /**
   * For a workbook, its formula cells' results as a viewer worked them out, since the host has no
   * formula engine and a version an agent wrote holds none; only the version's formula cells take
   * them.
   */
  results?: unknown,
  /**
   * For a document or slide deck, rendered pictures of its embedded diagrams (2x PNGs from the
   * desktop or web client).
   */
  diagrams?: DiagramExportPictures,
): Promise<ExportedFile[]> {
  const type = found.type
  if (!type) throw new ExportError(`${found.artifact.id} is not made from a type`)
  if (!isExportFormat(type.name, format) || !exportsOnHost(format)) {
    throw new ExportError(`A ${type.name} does not export to ${format} on the host`)
  }
  const entry = CONTENT_ENTRIES[type.name]
  const images = new Map<string, Uint8Array>()
  let text = ''
  for (const file of found.files) {
    if (file.path === entry) text = (await store.bytes(found, file)).toString('utf8')
    else if (isImagePath(file.path)) images.set(file.path, await store.bytes(found, file))
  }
  const name = `${entry.slice(0, entry.lastIndexOf('.'))}.${EXPORT_EXTENSIONS[format]}`
  const title = found.artifact.title
  switch (format) {
    case 'md': {
      let exportedText = text
      if (markdownDiagramRefs(text).length > 0) {
        const resolved = await resolveEmbeddedDiagrams(store, found)
        const svgByKey = new Map(resolved.svgs.map((entry) => [entry.key, entry]))
        const allocated = new Map<string, string>()
        let counter = 0
        const takePath = (ext: 'png' | 'svg'): string => {
          while (true) {
            counter += 1
            const candidate = `images/diagram-${counter}.${ext}`
            if (!images.has(candidate)) return candidate
          }
        }
        const copy = diagramFallbackCopy(currentLocale())
        exportedText = rewriteMarkdownDiagramRefs(text, (entry) => {
          if (!entry.ref) return `*(${entry.alt || copy.unavailable})*`
          const key = diagramRefKey(entry.ref)
          const existing = allocated.get(key)
          if (existing) {
            const label = entry.alt || resolved.snapshots[key]?.title || copy.diagram
            return `![${label}](${existing})`
          }
          const pic = diagrams?.[key]
          const svgEntry = svgByKey.get(key)
          if (pic?.pngBase64) {
            const target = takePath('png')
            images.set(target, Buffer.from(pic.pngBase64, 'base64'))
            allocated.set(key, target)
            return `![${entry.alt || pic.title || copy.diagram}](${target})`
          }
          if (svgEntry) {
            const target = takePath('svg')
            images.set(target, Buffer.from(svgEntry.svg, 'utf8'))
            allocated.set(key, target)
            return `![${entry.alt || svgEntry.title || copy.diagram}](${target})`
          }
          const fallback = entry.alt || resolved.snapshots[key]?.title || copy.unavailable
          return `*(${fallback})*`
        })
      }
      return [
        { path: entry, bytes: Buffer.from(exportedText, 'utf8') },
        ...[...images].map(([path, bytes]) => ({ path, bytes })),
      ]
    }
    case 'docx': {
      const { documentDocx } = await import('./docx')
      return [{ path: name, bytes: await documentDocx(title, text, images, diagrams) }]
    }
    case 'pptx': {
      const parsed = parseDeck(text)
      if ('problems' in parsed) throw new ExportError(parsed.problems.join(' '))
      const { slidesPptx } = await import('./pptx')
      return [{ path: name, bytes: await slidesPptx(title, parsed.deck, images, diagrams) }]
    }
    case 'xlsx':
    case 'csv': {
      const parsed = parseWorkbook(text)
      if ('problems' in parsed) throw new ExportError(parsed.problems.join(' '))
      const worked = results === undefined ? null : parseSheetResults(results, parsed.book)
      const book = worked ? withResults(parsed.book, worked) : parsed.book
      if (format === 'csv') {
        const shown = book.sheets[shownSheetIndex(book.sheets, book.sheets[sheet] ? sheet : 0)]!
        // A BOM tells Excel the file is UTF-8.
        return [{ path: name, bytes: Buffer.from(`\uFEFF${sheetCsv(book, shown)}`, 'utf8') }]
      }
      const { workbookXlsx } = await import('./xlsx')
      return [{ path: name, bytes: await workbookXlsx(title, book) }]
    }
    case 'svg':
    case 'mmd': {
      const parsed = parseDiagram(text)
      if ('problems' in parsed) throw new ExportError(parsed.problems.join(' '))
      const page = parsed.diagram.pages[sheet] ?? parsed.diagram.pages[0]!
      const made = format === 'svg' ? diagramSvg(page).svg : writeMermaid(page)
      return [{ path: name, bytes: Buffer.from(made, 'utf8') }]
    }
    default:
      throw new ExportError(`${format} is not made on the host`)
  }
}

/**
 * The version as the file it was opened from is written back. A CSV holds its hidden rows and
 * columns too, and keeps how `file`, the one it goes over, writes what is still the same.
 */
export async function savedVersion(
  store: ArtifactStore,
  found: FoundVersion,
  format: ArtifactExportFormat,
  file: Uint8Array | null,
): Promise<Uint8Array> {
  const entry =
    found.type?.name === 'sheet'
      ? found.files.find((each) => each.path === CONTENT_ENTRIES.sheet)
      : undefined
  if (format !== 'csv' || !entry) {
    return (await exportVersion(store, found, format))[0]!.bytes
  }
  const parsed = parseWorkbook((await store.bytes(found, entry)).toString('utf8'))
  if ('problems' in parsed) throw new ExportError(parsed.problems.join(' '))
  const was = file ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(file) : '\uFEFF'
  return Buffer.from(csvOver(was, csvCells(parsed.book, parsed.book.sheets[0]!)), 'utf8')
}
