// A sheet or a deck an agent gives as one office file, turned into the content its type stores.

import type { OfficeLossKind } from '@shared/artifact-office-file'
import { SHEET_LIMITS } from '@shared/artifact-sheet'
import { CONTENT_ENTRIES } from '@shared/artifact-types'
import { readSheetFile, readSlidesFile } from './import'

/** What an agent is told of rather than left without: it can split the file. */
const PAST_LIMITS: readonly OfficeLossKind[] = ['rows', 'columns', 'cells', 'sheets', 'texts']

/**
 * A sheet given as one .csv or .xlsx file instead of its workbook.json: the file converted in its
 * place, as the type takes its content. Returns why it cannot be, for the agent, or null.
 */
export async function sheetFromFile(
  sizes: Map<string, number>,
  changed: Map<string, Buffer | null>,
): Promise<string | null> {
  const entry = CONTENT_ENTRIES.sheet
  const given = [...changed].filter(([path, bytes]) => bytes && /\.(?:csv|xlsx)$/i.test(path)) as [
    string,
    Buffer,
  ][]
  if (given.length === 0 || changed.get(entry)) return null
  if (given.length > 1) return `Give one .csv or .xlsx file for a sheet, not ${given.length}.`
  const [path, bytes] = given[0]!
  const read = await readSheetFile(path, bytes)
  const over =
    read && 'failed' in read
      ? read.failed === 'too_large'
      : read?.lost?.some(({ kind }) => PAST_LIMITS.includes(kind))
  if (over) {
    return `${path} is over the most a sheet holds: ${SHEET_LIMITS.sheets} sheets, ${SHEET_LIMITS.rows} rows, ${SHEET_LIMITS.columns} columns, ${SHEET_LIMITS.cells} filled cells and 20 MiB.`
  }
  if (!read || 'failed' in read) {
    return `${path} could not be read as ${path.toLowerCase().endsWith('.csv') ? 'UTF-8 CSV' : 'an Excel workbook'}.`
  }
  const data = Buffer.from(read.files[0]!.data)
  changed.delete(path)
  sizes.delete(path)
  changed.set(entry, data)
  sizes.set(entry, data.length)
  return null
}

/**
 * A deck given as one .pptx file instead of its slides.json: the file converted in its place, its
 * pictures added under images/, as the type takes its content. Returns why it cannot be, or null.
 */
export async function slidesFromFile(
  sizes: Map<string, number>,
  changed: Map<string, Buffer | null>,
): Promise<string | null> {
  const entry = CONTENT_ENTRIES.slides
  const given = [...changed].filter(([path, bytes]) => bytes && /\.pptx$/i.test(path)) as [
    string,
    Buffer,
  ][]
  if (given.length === 0 || changed.get(entry)) return null
  if (given.length > 1) return `Give one .pptx file for a deck, not ${given.length}.`
  const [path, bytes] = given[0]!
  const read = await readSlidesFile(path, bytes)
  if (!read || 'failed' in read) {
    return read && 'failed' in read && read.failed === 'too_large'
      ? `${path} holds more pictures than a version can.`
      : `${path} could not be read as a PowerPoint file.`
  }
  changed.delete(path)
  sizes.delete(path)
  for (const file of read.files) {
    const data = Buffer.from(file.data)
    changed.set(file.path, data)
    sizes.set(file.path, data.length)
  }
  return null
}
