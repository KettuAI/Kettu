// What an .xlsx file says of its sheets that ExcelJS neither reads nor writes in full: their
// protection, rows of no height, and whether the rows a sheet does not list are hidden.

import JSZip from 'jszip'
import { readText } from '@shared/office-xml'
import { SHEET_LIMITS, type Workbook, type WorkbookSheet } from '@shared/artifact-sheet'
import {
  BOOK_PROTECTION,
  isProtection,
  SHEET_PROTECTION,
  type Protection,
} from '@shared/sheet-protection'
import { hiddenSpans } from '@shared/sheet-lines'
import { sheetParts } from '@shared/xlsx-read'

export interface SheetSettings {
  /** Rows the file does not list are hidden, as when every row past the content is. */
  restHidden: boolean
  /** Rows of no height, by number from 1, which are as good as hidden. */
  flat: Set<number>
  protection?: Protection
  /** How much of its protection a workbook cannot say, such as ranges opened to some users. */
  unread: number
}

export interface XlsxSettings {
  protection?: Protection
  unread: number
  /** By the sheet's name in the file. */
  sheets: Map<string, SheetSettings>
}

/** The attributes of the first element `name` in `xml`; null when there is none. */
function attributes(xml: string, name: string): Record<string, string> | null {
  const tag = new RegExp(`<(?:\\w+:)?${name}(\\s[^>]*?)?/?>`).exec(xml)
  if (!tag) return null
  const found = (tag[1] ?? '').matchAll(/([\w:]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)
  return Object.fromEntries([...found].map(([, key, a, b]) => [key!, a ?? b!]))
}

function protectionIn(
  xml: string,
  name: string,
  names: readonly string[],
): { protection?: Protection; unread: number } {
  const found = attributes(xml, name)
  if (!found) return { unread: 0 }
  return isProtection(found, names) ? { protection: found, unread: 0 } : { unread: 1 }
}

const FLAT_ROW = /<(?:\w+:)?row(?=\s)(?=[^>]*\sht="0(?:\.0+)?")[^>]*\sr="(\d+)"/g

export async function readXlsxSettings(bytes: Uint8Array): Promise<XlsxSettings> {
  const zip = await JSZip.loadAsync(bytes)
  const book = (await readText(zip, 'xl/workbook.xml')) ?? ''
  const sheets = new Map<string, SheetSettings>()
  for (const { name, part } of await sheetParts(zip)) {
    const xml = (await readText(zip, part)) ?? ''
    // The cells, most of the file, hold neither.
    const head = xml.slice(0, Math.max(0, xml.indexOf('sheetData')))
    const rest = xml.slice(Math.max(0, xml.lastIndexOf('sheetData')))
    const { protection, unread } = protectionIn(rest, 'sheetProtection', SHEET_PROTECTION)
    sheets.set(name, {
      flat: new Set([...xml.matchAll(FLAT_ROW)].map((row) => Number(row[1]))),
      restHidden: /^(?:1|true)$/.test(attributes(head, 'sheetFormatPr')?.zeroHeight ?? ''),
      ...(protection && { protection }),
      unread: unread + (attributes(rest, 'protectedRange') ? 1 : 0),
    })
  }
  const { protection, unread } = protectionIn(book, 'workbookProtection', BOOK_PROTECTION)
  return {
    ...(protection && { protection }),
    unread: unread + (attributes(book, 'fileSharing') ? 1 : 0),
    sheets,
  }
}

/**
 * The row, from 0, from which on a sheet's file hides every one Excel has; null when some show. A
 * sheet has no content past its limit of rows, so hiding any there hides all that follow: listing
 * them one by one would take as many as a million.
 */
export function hiddenToEnd(sheet: WorkbookSheet): number | null {
  const past = hiddenSpans(sheet, 'rows').find((span) => span.to >= SHEET_LIMITS.rows)
  return past ? Math.min(past.from, SHEET_LIMITS.rows) : null
}

export function hasXlsxSettings(book: Workbook): boolean {
  return (
    !!book.protection ||
    book.sheets.some((sheet) => sheet.protection || hiddenToEnd(sheet) !== null)
  )
}

const element = (name: string, protection: Protection) =>
  `<${name}${Object.entries(protection)
    .map(([key, value]) => ` ${key}="${value}"`)
    .join('')}/>`

/** The worksheet ExcelJS wrote for `sheet`, with its protection and its hidden end. */
export function withSheetSettings(xml: string, sheet: WorkbookSheet): string {
  let out = xml
  if (hiddenToEnd(sheet) !== null) {
    out = out.replace(/<sheetFormatPr\b/, () => '<sheetFormatPr zeroHeight="1"')
  }
  const { protection } = sheet
  if (protection) {
    out = out.replace(
      /<\/sheetData>|<sheetData\/>/,
      (end) => `${end}${element('sheetProtection', protection)}`,
    )
  }
  return out
}

/** The `xl/workbook.xml` ExcelJS wrote, with the workbook's protection. */
export function withBookSettings(xml: string, book: Workbook): string {
  const { protection } = book
  if (!protection) return xml
  return xml.replace(
    /<bookViews\b|<sheets\b/,
    (next) => `${element('workbookProtection', protection)}${next}`,
  )
}
