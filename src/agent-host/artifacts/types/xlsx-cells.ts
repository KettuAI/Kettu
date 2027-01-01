// ExcelJS throws on drawings, comments and tables that are not laid out the way Excel writes them,
// such as in a file from Python's openpyxl. A workbook takes none of them from ExcelJS: charts are
// read from the file itself, and the rest is counted as left out, so ExcelJS gets a copy without.

import JSZip from 'jszip'

/** The elements of a sheet that lead to the parts `cellsOnly` takes out. */
export const PART_NODES = ['drawing', 'picture', 'tableParts']

/** Look for the tags, since both a sheet's code name and a filter value can contain sheetData. */
export function sheetMetadata(source: string): { head: string; rest: string } {
  // Comments, CDATA and processing instructions can contain text that looks like a tag.
  const xml = source.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>/g, '')
  const start = Math.max(0, xml.search(/<(?:[\w.-]+:)?sheetData[\s/>]/))
  const end = xml.search(/<\/(?:[\w.-]+:)?sheetData\s*>/)
  // An empty sheet can have a self-closing sheetData.
  return { head: xml.slice(0, start), rest: xml.slice(end < 0 ? start : end) }
}

const PART = /^xl\/(?:comments|drawings|media|tables|threadedComments)/
const SHEET_RELATIONS = /^xl\/worksheets\/_rels\/[^/]+\.rels$/
const RELATIONSHIP =
  /<(?:\w+:)?Relationship\s(?:"[^"]*"|'[^']*'|[^>"'])*>(?:\s*<\/(?:\w+:)?Relationship>)?/g
const LINK = /\bType\s*=\s*["'][^"']*\/hyperlink["']/

/** The file with its sheets' cells and links; the same bytes when it has nothing else. */
export async function cellsOnly(bytes: Uint8Array): Promise<Uint8Array> {
  const zip = await JSZip.loadAsync(bytes)
  const names = Object.keys(zip.files)
  const parts = names.filter((name) => PART.test(name))
  if (parts.length === 0) return bytes
  for (const name of names.filter((name) => SHEET_RELATIONS.test(name))) {
    const xml = await zip.file(name)!.async('string')
    zip.file(
      name,
      xml.replace(RELATIONSHIP, (tag) => (LINK.test(tag) ? tag : '')),
    )
  }
  for (const name of parts) zip.remove(name)
  // What did not change is copied as it is, still compressed.
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}
