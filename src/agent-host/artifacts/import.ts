// Reads what the user chose to import as an artifact, an HTML file, a folder with an
// `index.html`, an Excel or CSV file made into a sheet, or a PowerPoint file made into slides:
// its files, its title and its pages.

import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  ARTIFACT_ENTRY,
  ARTIFACT_PATH_CHARS,
  artifactPathProblem,
  caseClash,
  DISK_FILE_BYTES,
  isHtmlPath,
  VERSION_BYTES,
  VERSION_FILES,
} from '@shared/artifact-files'
import { ARTIFACT_TITLE_CHARS, type ArtifactImportFailure } from '@shared/artifacts'
import { CANVAS_FILE, CanvasError, missingPageFiles, parseCanvasDoc } from '@shared/canvas-doc'
import { isCanvasOverview } from '@shared/canvas-overview'
import { parseWorkbook, readCsvWorkbook, workbookText, type Workbook } from '@shared/artifact-sheet'
import { parseDeck } from '@shared/artifact-slides'
import type { OfficeLoss } from '@shared/artifact-office-file'
import { CONTENT_ENTRIES, type ArtifactTypeName } from '@shared/artifact-types'
import { t } from '../i18n'
import { countPages } from './pages'

export type ImportRead =
  | {
      files: { path: string; data: Uint8Array }[]
      title: string
      pages: number
      /** The type it is made from, for a file a type converts. */
      type?: ArtifactTypeName
      /** What converting the file left out or changed, for the first version's note. */
      note?: string | null
      /** For an Excel or CSV file, the content of it the sheet does not hold. */
      lost?: OfficeLoss[]
    }
  | { failed: Exclude<ArtifactImportFailure, 'unavailable'> }

/** The entries a folder's walk looks at, files and folders, before it gives up. */
const MAX_ENTRIES = 10_000

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

function decodeEntities(text: string): string {
  return text.replace(
    /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]+));/g,
    (all, dec, hex, name) => {
      if (name !== undefined) return NAMED_ENTITIES[name.toLowerCase()] ?? all
      const code = dec !== undefined ? Number(dec) : parseInt(hex, 16)
      // Zero, surrogates and anything past Unicode are not characters.
      if (code === 0 || (code >= 0xd800 && code <= 0xdfff) || code > 0x10ffff) return all
      return String.fromCodePoint(code)
    },
  )
}

/** The text of the first `<title>` element, tidied; empty when there is none. */
function pageTitle(html: string): string {
  const match = /<title(?:\s[^>]*)?>([\s\S]*?)<\/title\s*>/i.exec(html)
  return match ? decodeEntities(match[1]!).replace(/\s+/g, ' ').trim() : ''
}

/** The first `ARTIFACT_TITLE_CHARS` code points of `text`. */
function clip(text: string): string {
  return Array.from(text).slice(0, ARTIFACT_TITLE_CHARS).join('').trim()
}

/**
 * An artifact's title for a file or folder: its page's `<title>`, else `name`, the file's name
 * without its extension or the folder's, else "Untitled"; 1 to 120 code points, as the service
 * allows.
 */
export function importTitle(html: string, name: string): string {
  const named = clip(pageTitle(html))
  if (named !== '') return named
  const base = clip(name.replace(/\s+/g, ' ').trim())
  return base !== '' ? base : 'Untitled'
}

function text(bytes: Uint8Array): string | null {
  try {
    // The decoder drops a leading BOM.
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

/** What the user chose as an artifact would hold it, or why it cannot be one. */
export async function readImport(chosen: string): Promise<ImportRead> {
  let info
  try {
    info = await stat(chosen)
  } catch {
    return { failed: 'unreadable' }
  }
  if (info.isDirectory()) return readFolder(chosen)
  if (!info.isFile()) return { failed: 'unreadable' }
  if (info.size > DISK_FILE_BYTES) return { failed: 'too_large' }
  let bytes: Buffer
  try {
    bytes = await readFile(chosen)
  } catch {
    return { failed: 'unreadable' }
  }
  // The file may have grown since the stat.
  if (bytes.length > DISK_FILE_BYTES) return { failed: 'too_large' }
  const sheet = (await readSheetFile(chosen, bytes)) ?? (await readSlidesFile(chosen, bytes))
  if (sheet) return sheet
  const html = text(bytes)
  if (html === null) return { failed: 'not_utf8' }
  return {
    files: [{ path: ARTIFACT_ENTRY, data: bytes }],
    title: importTitle(html, path.parse(chosen).name),
    pages: countPages(html),
  }
}

interface Found {
  path: string
  file: string
}

/**
 * The files under `root` by their paths in the artifact, skipping hidden ones, symbolic links
 * and anything else that is not a file or a folder; or why they cannot be an artifact's.
 */
async function listFolder(root: string): Promise<Found[] | { failed: 'too_many' | 'bad_name' }> {
  const found: Found[] = []
  let entries = 0
  const walk = async (dir: string, prefix: string): Promise<'too_many' | 'bad_name' | null> => {
    if (prefix.length > ARTIFACT_PATH_CHARS) return 'bad_name'
    const listed = await readdir(dir, { withFileTypes: true })
    listed.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of listed) {
      if (entry.name.startsWith('.')) continue
      if (++entries > MAX_ENTRIES) return 'too_many'
      const at = `${prefix}${entry.name}`
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        const failed = await walk(file, `${at}/`)
        if (failed) return failed
      } else if (entry.isFile()) {
        if (artifactPathProblem(at) !== null) return 'bad_name'
        // Allow one extra slot so an exported max-size canvas carrying Kettu's generated overview
        // `index.html` can be stripped in `readFolder` before enforcing `VERSION_FILES`.
        if (found.length > VERSION_FILES) return 'too_many'
        found.push({ path: at, file })
      }
    }
    return null
  }
  const failed = await walk(root, '')
  if (failed) return { failed }
  return caseClash(found.map((f) => f.path)) ? { failed: 'bad_name' } : found
}

async function readFolder(root: string): Promise<ImportRead> {
  let listed
  try {
    listed = await listFolder(root)
  } catch {
    return { failed: 'unreadable' }
  }
  if (!Array.isArray(listed)) return listed
  if (!listed.some((f) => f.path === ARTIFACT_ENTRY || f.path === CANVAS_FILE)) {
    return { failed: 'no_index' }
  }
  const files: { path: string; data: Uint8Array }[] = []
  let total = 0
  let html = ''
  for (const { path: at, file } of listed) {
    let bytes: Buffer
    try {
      const info = await stat(file)
      if (info.size > DISK_FILE_BYTES || total + info.size > VERSION_BYTES) {
        return { failed: 'too_large' }
      }
      bytes = await readFile(file)
    } catch {
      return { failed: 'unreadable' }
    }
    total += bytes.length
    if (bytes.length > DISK_FILE_BYTES || total > VERSION_BYTES) return { failed: 'too_large' }
    if (isHtmlPath(at)) {
      const decoded = text(bytes)
      if (decoded === null) return { failed: 'not_utf8' }
      if (at === ARTIFACT_ENTRY) html = decoded
    }
    files.push({ path: at, data: bytes })
  }
  const title = importTitle(html, path.basename(root))
  const canvas = files.find((f) => f.path === CANVAS_FILE)
  if (!canvas) {
    if (files.length > VERSION_FILES) return { failed: 'too_many' }
    return { files, title, pages: countPages(html) }
  }
  // A canvas is checked as any write of it is; the overview Kettu wrote when it went out is not
  // part of it, while a page of its own may be named index.html.
  const kept = isCanvasOverview(html) ? files.filter((f) => f.path !== ARTIFACT_ENTRY) : files
  if (kept.length > VERSION_FILES) return { failed: 'too_many' }
  try {
    const doc = parseCanvasDoc(text(canvas.data) ?? '')
    if (missingPageFiles(doc, (at) => kept.some((f) => f.path === at)).length > 0) {
      return { failed: 'bad_canvas' }
    }
    return { files: kept, title, pages: doc.pages.length }
  } catch (error) {
    if (error instanceof CanvasError) return { failed: 'bad_canvas' }
    throw error
  }
}

export interface SheetRead {
  book: Workbook
  /** The workbook as `workbook.json` holds it. */
  data: Uint8Array
  lost: OfficeLoss[]
  hiddenSheets: number
}

/**
 * The workbook an Excel or CSV file makes, with what of the file it does not hold; null for any
 * other file. It is checked as any write of a workbook is.
 */
export async function convertSheetFile(
  chosen: string,
  bytes: Uint8Array,
): Promise<SheetRead | { failed: 'not_utf8' | 'unreadable' | 'too_large' } | null> {
  const { name, ext } = path.parse(chosen)
  const extension = ext.toLowerCase()
  if (extension !== '.xlsx' && extension !== '.csv') return null
  let read: { book: Workbook; lost: OfficeLoss[]; hiddenSheets?: number }
  if (extension === '.csv') {
    const csv = text(bytes)
    if (csv === null) return { failed: 'not_utf8' }
    read = readCsvWorkbook(csv, name)
  } else {
    try {
      const { xlsxWorkbook } = await import('./types/xlsx')
      read = await xlsxWorkbook(bytes)
    } catch {
      return { failed: 'unreadable' }
    }
  }
  const written = workbookText(read.book)
  if ('problems' in parseWorkbook(written)) return { failed: 'unreadable' }
  const data = new TextEncoder().encode(written)
  if (data.length > DISK_FILE_BYTES) return { failed: 'too_large' }
  return { book: read.book, data, lost: read.lost, hiddenSheets: read.hiddenSheets ?? 0 }
}

/**
 * An Excel or CSV file as a sheet, its title its file name, with a note of how much of it was left
 * out; null for any other file.
 */
export async function readSheetFile(chosen: string, bytes: Uint8Array): Promise<ImportRead | null> {
  const read = await convertSheetFile(chosen, bytes)
  if (!read || 'failed' in read) return read
  const { name, base } = path.parse(chosen)
  const dropped = read.lost.reduce((sum, loss) => sum + loss.count, 0)
  return {
    files: [{ path: CONTENT_ENTRIES.sheet, data: read.data }],
    title: importTitle('', name),
    pages: 1,
    type: 'sheet',
    lost: read.lost,
    ...(dropped > 0 && { note: importNote(base, { pictures: 0, tables: 0, dropped }) }),
  }
}

/**
 * A PowerPoint file as slides, its title its file name, with a note of what it could not bring in
 * as it was; null for any other file. The deck made from it is checked as any write of one is.
 */
export async function readSlidesFile(
  chosen: string,
  bytes: Uint8Array,
): Promise<ImportRead | null> {
  const { name, ext } = path.parse(chosen)
  if (ext.toLowerCase() !== '.pptx') return null
  let read: Awaited<ReturnType<typeof import('./types/pptx-import').pptxDeck>>
  try {
    const { pptxDeck } = await import('./types/pptx-import')
    read = await pptxDeck(bytes)
  } catch {
    return { failed: 'unreadable' }
  }
  const written = `${JSON.stringify(read.deck, null, 2)}\n`
  const images = new Set(read.images.map((image) => image.path))
  if ('problems' in parseDeck(written, images)) return { failed: 'unreadable' }
  const files = [
    { path: CONTENT_ENTRIES.slides, data: new TextEncoder().encode(written) },
    ...read.images,
  ]
  let total = 0
  for (const file of files) {
    total += file.data.length
    if (file.data.length > DISK_FILE_BYTES || total > VERSION_BYTES) return { failed: 'too_large' }
  }
  if (files.length > VERSION_FILES) return { failed: 'too_many' }
  return {
    files,
    title: importTitle('', name),
    pages: read.deck.slides.length,
    type: 'slides',
    note: importNote(`${name}${ext}`, read.report),
  }
}

/**
 * A Word file as a document, its title its file name, with a note of the pictures it could not
 * bring in; null for any other file.
 */
export async function readDocumentFile(
  chosen: string,
  bytes: Uint8Array,
): Promise<ImportRead | null> {
  const { name, ext } = path.parse(chosen)
  if (ext.toLowerCase() !== '.docx') return null
  let read: Awaited<ReturnType<typeof import('./types/docx-import').docxDocument>>
  try {
    const { docxDocument } = await import('./types/docx-import')
    read = await docxDocument(bytes)
  } catch {
    return { failed: 'unreadable' }
  }
  const files = [
    { path: CONTENT_ENTRIES.document, data: new TextEncoder().encode(read.markdown) },
    ...read.images,
  ]
  let total = 0
  for (const file of files) {
    total += file.data.length
    if (file.data.length > DISK_FILE_BYTES || total > VERSION_BYTES) return { failed: 'too_large' }
  }
  if (files.length > VERSION_FILES) return { failed: 'too_many' }
  return {
    files,
    title: importTitle('', name),
    pages: 1,
    type: 'document',
    note: importNote(`${name}${ext}`, { pictures: 0, tables: 0, dropped: read.report.pictures }),
  }
}

/** The first version's note: the file it came from, and what of it changed on the way in. */
export function importNote(
  file: string,
  report: { pictures: number; tables: number; dropped: number },
): string {
  const parts = [t('artifacts.importedFrom', { file })]
  if (report.pictures > 0) parts.push(t('artifacts.importedPictures', { count: report.pictures }))
  if (report.tables > 0) parts.push(t('artifacts.importedTables', { count: report.tables }))
  if (report.dropped > 0) parts.push(t('artifacts.importedDropped', { count: report.dropped }))
  return Array.from(parts.join(' · ')).slice(0, 200).join('')
}
