// What an Office file of a project holds, counted before it is opened as an artifact: read by the
// same conversion the opening runs, so the counts say what will come in, be converted or be left
// out. The parts the conversion skips are counted from the file's own archive.

import path from 'node:path'
import type JSZip from 'jszip'
import { officeLosses, type OfficeLoss, type OfficeSummary } from '@shared/artifact-office-file'
import type { Workbook } from '@shared/artifact-sheet'
import type { PptxImport } from '@shared/pptx-deck'
import { HostError } from '../errors'
import { t } from '../i18n'
import { convertSheetFile, type SheetRead } from './import'

/** Headings and tables in a document's Markdown, outside code blocks. */
export function markdownCounts(markdown: string): { headings: number; tables: number } {
  let headings = 0
  let tables = 0
  let fenced = false
  for (const line of markdown.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
    if (fenced) continue
    if (/^#{1,6} /.test(line)) headings++
    else if (/^\|(?:\s*:?-{3,}:?\s*\|)+\s*$/.test(line)) tables++
  }
  return { headings, tables }
}

/** Sheets, formulas, merged ranges and charts a workbook holds. */
export function workbookCounts(book: Workbook): {
  sheets: number
  formulas: number
  merges: number
  charts: number
} {
  let formulas = 0
  let merges = 0
  let charts = 0
  for (const sheet of book.sheets) {
    merges += sheet.merges?.length ?? 0
    charts += sheet.charts?.length ?? 0
    for (const cell of Object.values(sheet.cells)) {
      const formula =
        typeof cell === 'string'
          ? cell.startsWith('=')
          : typeof cell === 'object' && cell !== null && typeof cell.f === 'string'
      if (formula) formulas++
    }
  }
  return { sheets: book.sheets.length, formulas, merges, charts }
}

/** What a deck read from a PowerPoint file holds, and what of the file it changed or left out. */
export function deckSummary(read: PptxImport): Extract<OfficeSummary, { format: 'pptx' }> {
  const pictures = new Set<string>()
  let notes = 0
  for (const slide of read.deck.slides) {
    if (slide.notes) notes++
    if ('image' in slide && typeof slide.image === 'string') pictures.add(slide.image)
    for (const element of slide.elements ?? []) {
      if (element.type === 'image') pictures.add(element.image)
    }
  }
  return {
    format: 'pptx',
    slides: read.deck.slides.length,
    pictures: pictures.size,
    notes,
    asPictures: read.report.pictures,
    asTables: read.report.tables,
    dropped: read.report.dropped,
  }
}

/** How many times `pattern` matches in the text of the entries `names` picks. */
async function countIn(zip: JSZip, names: (name: string) => boolean, pattern: RegExp) {
  let count = 0
  for (const entry of Object.values(zip.files)) {
    if (entry.dir || !names(entry.name)) continue
    count += (await entry.async('string')).match(pattern)?.length ?? 0
  }
  return count
}

async function loadZip(bytes: Uint8Array): Promise<JSZip> {
  const { default: Zip } = await import('jszip')
  return Zip.loadAsync(bytes)
}

const has = (zip: JSZip, pattern: RegExp) => Object.keys(zip.files).some((n) => pattern.test(n))

/** What of a Word file a document has no place for. */
export async function docxLeftOut(
  bytes: Uint8Array,
): Promise<{ headers: boolean; comments: number; changes: boolean }> {
  const zip = await loadZip(bytes)
  const body = (await zip.file('word/document.xml')?.async('string')) ?? ''
  return {
    headers: has(zip, /^word\/(header|footer)\d*\.xml$/),
    comments: await countIn(zip, (n) => n === 'word/comments.xml', /<w:comment\b/g),
    changes: /<w:(ins|del)\b/.test(body),
  }
}

/** Charts and pictures an Excel file draws over its sheets. */
export async function xlsxDrawings(
  bytes: Uint8Array,
): Promise<{ charts: number; pictures: number }> {
  const zip = await loadZip(bytes)
  const drawings = (n: string) => /^xl\/drawings\/drawing\d+\.xml$/.test(n)
  return {
    charts: await countIn(zip, drawings, /<c:chart\b/g),
    pictures: await countIn(zip, drawings, /<xdr:pic\b/g),
  }
}

/** The sheet an Excel or CSV file opens as; throws the reason when it would not open. */
async function sheetOf(file: string, bytes: Uint8Array): Promise<SheetRead> {
  const read = await convertSheetFile(file, bytes)
  if (read && !('failed' in read)) return read
  if (read?.failed === 'too_large') {
    throw new HostError('invalid_params', t('artifacts.fileTooLarge'))
  }
  throw new Error(`${file} does not read as a sheet`)
}

/** The summary of the file `file` names, from its bytes; throws when it does not read. */
export async function officeSummary(file: string, bytes: Uint8Array): Promise<OfficeSummary> {
  const extension = path.posix.extname(file).toLowerCase()
  if (extension === '.docx') {
    const { docxDocument } = await import('./types/docx-import')
    const read = await docxDocument(bytes)
    return {
      format: 'docx',
      ...markdownCounts(read.markdown),
      pictures: read.images.length,
      droppedPictures: read.report.pictures,
      ...(await docxLeftOut(bytes)),
    }
  }
  if (extension === '.pptx') {
    const { pptxDeck } = await import('./types/pptx-import')
    return deckSummary(await pptxDeck(bytes))
  }
  if (extension === '.xlsx') {
    const { book, lost } = await sheetOf(file, bytes)
    const counts = workbookCounts(book)
    const drawn = await xlsxDrawings(bytes)
    return {
      format: 'xlsx',
      ...counts,
      droppedCharts: Math.max(0, drawn.charts - counts.charts),
      droppedPictures: drawn.pictures,
      lost,
    }
  }
  if (extension === '.csv') {
    const { book, lost } = await sheetOf(file, bytes)
    const sheet = book.sheets[0]
    let rows = 0
    let columns = 0
    for (const address of Object.keys(sheet?.cells ?? {})) {
      const match = /^([A-Z]+)(\d+)$/.exec(address)
      if (!match) continue
      rows = Math.max(rows, Number(match[2]))
      columns = Math.max(columns, columnNumber(match[1]!))
    }
    return { format: 'csv', rows, columns, lost }
  }
  throw new Error(`${file} is no Word, PowerPoint, Excel or CSV file`)
}

/**
 * What of the file opening it leaves out that saving back would remove; only sheets count it.
 * `before` is for a sheet opened before what is hidden and protected was kept, which has neither.
 */
export async function officeFileLost(
  file: string,
  bytes: Uint8Array,
  before = false,
): Promise<OfficeLoss[]> {
  if (!/\.(?:xlsx|csv)$/i.test(file)) return []
  const { book, lost } = await sheetOf(file, bytes)
  if (!before) return lost
  const counts = Object.fromEntries(lost.map(({ kind, count }) => [kind, count]))
  counts.hidden ??= 0
  counts.protection = (counts.protection ?? 0) + (book.protection ? 1 : 0)
  for (const { hidden, hiddenRows = [], hiddenColumns = [], protection } of book.sheets) {
    counts.hidden += (hidden ? 1 : 0) + hiddenRows.length + hiddenColumns.length
    counts.protection += protection ? 1 : 0
  }
  return officeLosses(counts)
}

function columnNumber(letters: string): number {
  let n = 0
  for (const letter of letters) n = n * 26 + letter.charCodeAt(0) - 64
  return n
}
