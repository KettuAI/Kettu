// A Word file as a document artifact: mammoth reads the file into its tree of paragraphs, runs,
// tables, pictures and notes, which is written out as the document's Markdown. Fonts, colors,
// page layout, headers and footers, comments and tracked changes have no place in it; pictures of
// kinds a document cannot show are left out and counted. Loaded with the first import.

import { append } from '@shared/append'
import mammoth from 'mammoth'
import { imageInfo } from '@shared/image-info'

/** The parts of mammoth's document tree the mapping reads. */
export type DocxElement =
  | { type: 'document'; children: DocxElement[]; notes?: DocxNotes }
  | {
      type: 'paragraph'
      children: DocxElement[]
      styleId?: string | null
      styleName?: string | null
      numbering?: { level: string | number; isOrdered: boolean } | null
    }
  | {
      type: 'run'
      children: DocxElement[]
      isBold?: boolean
      isItalic?: boolean
      isStrikethrough?: boolean
      verticalAlignment?: string
    }
  | { type: 'text'; value: string }
  | { type: 'tab' }
  | { type: 'break'; breakType: string }
  | { type: 'checkbox'; checked: boolean }
  | { type: 'hyperlink'; children: DocxElement[]; href?: string; anchor?: string }
  | { type: 'image'; altText?: string; contentType?: string }
  | { type: 'noteReference'; noteType: string; noteId: string }
  | { type: 'table'; children: DocxElement[] }
  | { type: 'tableRow'; children: DocxElement[]; isHeader?: boolean }
  | { type: 'tableCell'; children: DocxElement[]; colSpan?: number; rowSpan?: number }
  | { type: string; children?: DocxElement[] }

export interface DocxNotes {
  resolve(reference: { noteType: string; noteId: string }): { body: DocxElement[] } | null
}

export interface DocxImportReport {
  /** Pictures left out: of kinds a document cannot show, such as EMF, or unreadable. */
  pictures: number
}

export interface DocxImport {
  markdown: string
  images: { path: string; data: Uint8Array }[]
  report: DocxImportReport
}

interface Marks {
  bold: boolean
  italic: boolean
  strike: boolean
}

const PLAIN: Marks = { bold: false, italic: false, strike: false }

/** Characters Markdown would read as syntax inside a line. */
function escapeText(text: string): string {
  return text.replace(/[\\`*_[\]<>~$|]/g, (c) => `\\${c}`)
}

/** A line that would start a heading, quote, list, rule or table row as written. */
function escapeStart(line: string): string {
  return line
    .replace(
      /^(\s*)(#{1,6}(?:\s|$)|>|[-+](?:\s|$)|=+\s*$)/,
      (_, space, mark) => `${space}\\${mark}`,
    )
    .replace(/^(\s*\d+)([.)])(\s|$)/, '$1\\$2$3')
}

function safeLink(href: string | undefined): string | null {
  if (!href) return null
  return /^(?:https?:|mailto:)/i.test(href) ? href.replace(/[()\s]/g, encodeURIComponent) : null
}

function headingLevel(paragraph: { styleId?: string | null; styleName?: string | null }): number {
  const name = paragraph.styleName ?? ''
  if (/^title$/i.test(name) || paragraph.styleId === 'Title') return 1
  const named =
    /^heading\s*([1-6])$/i.exec(name) ?? /^Heading([1-6])$/.exec(paragraph.styleId ?? '')
  return named ? Number(named[1]) : 0
}

function isQuote(paragraph: { styleId?: string | null; styleName?: string | null }): boolean {
  return /quote/i.test(paragraph.styleName ?? '') || /quote/i.test(paragraph.styleId ?? '')
}

/**
 * Writes a mammoth document tree as Markdown. `images` holds the path each picture element was
 * saved under; a picture without one is left out.
 */
export class DocxMarkdown {
  private readonly footnotes: string[] = []
  private readonly noteNumbers = new Map<string, number>()

  constructor(
    private readonly notes: DocxNotes | undefined,
    private readonly images: ReadonlyMap<DocxElement, string>,
  ) {}

  write(document: DocxElement): string {
    const blocks = this.blocks('children' in document ? (document.children ?? []) : [])
    const out = blocks.join('\n\n')
    const notes = this.footnotes.join('\n')
    return `${[out, notes].filter((part) => part !== '').join('\n\n')}\n`.replace(/^\n$/, '')
  }

  /** Block elements as Markdown blocks; list items that follow each other make one block. */
  private blocks(elements: DocxElement[]): string[] {
    const blocks: string[] = []
    let list: string[] | null = null
    // The marker of each open list level, for the indent of the levels under it.
    let widths: number[] = []
    let counters: number[] = []
    for (const element of elements) {
      if (element.type === 'paragraph') {
        const paragraph = element as Extract<DocxElement, { type: 'paragraph' }>
        const numbering = paragraph.numbering
        if (numbering && headingLevel(paragraph) === 0) {
          const level = Math.min(8, Math.max(0, Number(numbering.level) || 0))
          widths = widths.slice(0, level + 1)
          counters = counters.slice(0, level + 1)
          for (let i = 0; i < level; i++) widths[i] ??= 2
          counters[level] = (counters[level] ?? 0) + 1
          const marker = numbering.isOrdered ? `${counters[level]}.` : '-'
          widths[level] = marker.length + 1
          const indent = ' '.repeat(widths.slice(0, level).reduce((sum, w) => sum + w, 0))
          const text = this.inline(paragraph.children, true)
          const lines = text.split('\n')
          const item =
            `${indent}${marker} ${lines[0]}` +
            lines
              .slice(1)
              .map((line) => `\n${indent}${' '.repeat(marker.length + 1)}${line}`)
              .join('')
          if (list) list.push(item)
          else {
            list = [item]
            blocks.push('')
          }
          blocks[blocks.length - 1] = list.join('\n')
          continue
        }
        list = null
        widths = []
        counters = []
        const block = this.paragraph(paragraph)
        if (block !== '') blocks.push(block)
      } else if (element.type === 'table') {
        list = null
        widths = []
        counters = []
        const table = this.table(element.children ?? [])
        if (table !== '') blocks.push(table)
      } else if ('children' in element && element.children) {
        // A frame or content control around blocks.
        append(blocks, this.blocks(element.children))
      }
    }
    return blocks
  }

  private paragraph(paragraph: Extract<DocxElement, { type: 'paragraph' }>): string {
    const text = this.inline(paragraph.children, false)
    if (text.trim() === '') return ''
    const level = headingLevel(paragraph)
    if (level > 0) return `${'#'.repeat(level)} ${text.replace(/\n/g, ' ')}`
    const lines = text.split('\n').map(escapeStart)
    if (isQuote(paragraph)) return lines.map((line) => `> ${line}`).join('\n')
    return lines.join('\\\n')
  }

  /** A GitHub table; its first row is the header row, as GitHub tables need one. */
  private table(rows: DocxElement[]): string {
    const grid = this.grid(rows)
    const width = Math.max(0, ...grid.map((row) => row.length))
    if (width === 0) return ''
    const line = (cells: string[]) =>
      `| ${Array.from({ length: width }, (_, i) => cells[i] ?? '').join(' | ')} |`
    return [
      line(grid[0]!),
      `|${' --- |'.repeat(width)}`,
      ...grid.slice(1).map((row) => line(row)),
    ].join('\n')
  }

  /** The text of a table's cells by row and column; a merged cell leaves the rest it covers empty. */
  private grid(rows: DocxElement[]): string[][] {
    const grid: string[][] = []
    // The first row each column is free in again: mammoth drops the cells a merged one continues in.
    const freeFrom: number[] = []
    for (const row of rows) {
      if (row.type !== 'tableRow') continue
      const cells: string[] = []
      for (const cell of (row as Extract<DocxElement, { type: 'tableRow' }>).children) {
        if (cell.type !== 'tableCell') continue
        while ((freeFrom[cells.length] ?? 0) > grid.length) cells.push('')
        const parts = (cell.children ?? [])
          .map((child) =>
            child.type === 'paragraph'
              ? this.inline((child as { children: DocxElement[] }).children, false)
              : child.type === 'table'
                ? this.cellsText(child)
                : '',
          )
          .filter((part) => part.trim() !== '')
        const { colSpan, rowSpan } = cell as Extract<DocxElement, { type: 'tableCell' }>
        const end = grid.length + Math.max(1, rowSpan ?? 1)
        freeFrom[cells.length] = end
        cells.push(parts.join(' ').replace(/\n/g, ' ').trim())
        const span = Math.max(1, colSpan ?? 1)
        for (let i = 1; i < span; i++) {
          freeFrom[cells.length] = end
          cells.push('')
        }
      }
      grid.push(cells)
    }
    return grid
  }

  /** A table on one line, for a footnote: a document's footnote is a single line of text. */
  private rowsText(rows: DocxElement[]): string {
    return this.grid(rows)
      .filter((cells) => cells.some((cell) => cell !== ''))
      .map((cells) => cells.join(' \\| ').trim())
      .join('; ')
  }

  /** The text of a table inside a cell, its cells one after another. */
  private cellsText(table: DocxElement): string {
    const texts: string[] = []
    const walk = (element: DocxElement): void => {
      if (element.type === 'paragraph') {
        texts.push(this.inline((element as { children: DocxElement[] }).children, false))
      } else if ('children' in element && element.children) element.children.forEach(walk)
    }
    walk(table)
    return texts.filter((text) => text.trim() !== '').join(' ')
  }

  /**
   * A paragraph's runs as Markdown text; a line break is `\n`. Marks are opened and closed around
   * spans of runs that share them, so `**a****b**` never happens.
   */
  private inline(children: DocxElement[], listItem: boolean): string {
    const pieces: { text: string; marks: Marks; raw: boolean }[] = []
    let first = true
    const visit = (element: DocxElement, marks: Marks): void => {
      switch (element.type) {
        case 'run': {
          const run = element as Extract<DocxElement, { type: 'run' }>
          const next = {
            bold: marks.bold || !!run.isBold,
            italic: marks.italic || !!run.isItalic,
            strike: marks.strike || !!run.isStrikethrough,
          }
          for (const child of run.children) visit(child, next)
          return
        }
        case 'text':
          pieces.push({ text: escapeText((element as { value: string }).value), marks, raw: false })
          break
        case 'tab':
          pieces.push({ text: ' ', marks, raw: false })
          break
        case 'break':
          if ((element as { breakType: string }).breakType === 'line') {
            pieces.push({ text: '\n', marks: PLAIN, raw: true })
          }
          break
        case 'checkbox':
          // At a list item's start it makes a task list item; elsewhere it has no Markdown.
          if (listItem && first) {
            pieces.push({
              text: (element as { checked: boolean }).checked ? '[x] ' : '[ ] ',
              marks: PLAIN,
              raw: true,
            })
          }
          break
        case 'hyperlink': {
          const link = element as Extract<DocxElement, { type: 'hyperlink' }>
          const href = safeLink(link.href)
          const text = this.inline(link.children, false).replace(/\n/g, ' ')
          if (text.trim() === '') break
          pieces.push({ text: href ? `[${text}](${href})` : text, marks: PLAIN, raw: true })
          break
        }
        case 'image': {
          const path = this.images.get(element)
          if (!path) break
          const alt = escapeText((element as { altText?: string }).altText ?? '').replace(
            /\s+/g,
            ' ',
          )
          pieces.push({ text: `![${alt}](${path})`, marks: PLAIN, raw: true })
          break
        }
        case 'noteReference': {
          const reference = element as Extract<DocxElement, { type: 'noteReference' }>
          const n = this.note(reference)
          if (n !== null) pieces.push({ text: `[^${n}]`, marks: PLAIN, raw: true })
          break
        }
        default:
          if ('children' in element && element.children) {
            for (const child of element.children) visit(child, marks)
          }
      }
      first = false
    }
    for (const child of children) visit(child, PLAIN)
    return joinMarked(pieces).replace(/ +\n/g, '\n').trim()
  }

  private note(reference: { noteType: string; noteId: string }): number | null {
    const key = `${reference.noteType}-${reference.noteId}`
    const known = this.noteNumbers.get(key)
    if (known !== undefined) return known
    const note = this.notes?.resolve(reference)
    if (!note) return null
    const n = this.noteNumbers.size + 1
    this.noteNumbers.set(key, n)
    const text = note.body
      .map((block) =>
        block.type === 'paragraph'
          ? this.inline((block as { children: DocxElement[] }).children, false)
          : block.type === 'table'
            ? this.rowsText((block as { children: DocxElement[] }).children)
            : '',
      )
      .filter((part) => part.trim() !== '')
      .join(' ')
      .replace(/\n/g, ' ')
    this.footnotes.push(`[^${n}]: ${text}`)
    return n
  }
}

/** Joins pieces, wrapping each span of equal marks once; spaces stay outside the marks. */
function joinMarked(pieces: { text: string; marks: Marks; raw: boolean }[]): string {
  let out = ''
  let i = 0
  while (i < pieces.length) {
    const marks = pieces[i]!.marks
    let text = ''
    while (i < pieces.length && sameMarks(pieces[i]!.marks, marks)) text += pieces[i++]!.text
    const open = (marks.bold ? '**' : '') + (marks.italic ? '*' : '') + (marks.strike ? '~~' : '')
    if (open === '' || text.trim() === '') {
      out += text
      continue
    }
    const close = [...open].reverse().join('')
    const lead = /^\s*/.exec(text)![0]
    const trail = /\s*$/.exec(text)![0]
    out += `${lead}${open}${text.trim()}${close}${trail}`
  }
  return out
}

function sameMarks(a: Marks, b: Marks): boolean {
  return a.bold === b.bold && a.italic === b.italic && a.strike === b.strike
}

const IMAGE_EXTENSIONS = { png: 'png', jpeg: 'jpg', gif: 'gif' } as const

/** The pictures of the tree, saved as `images/image-<n>.<ext>` in the order they appear. */
async function collectImages(
  document: DocxElement,
): Promise<{ paths: Map<DocxElement, string>; files: DocxImport['images']; dropped: number }> {
  const paths = new Map<DocxElement, string>()
  const files: DocxImport['images'] = []
  let dropped = 0
  const elements: DocxElement[] = []
  const walk = (element: DocxElement): void => {
    if (element.type === 'image') elements.push(element)
    if ('children' in element && element.children) element.children.forEach(walk)
  }
  walk(document)
  for (const element of elements) {
    let bytes: Uint8Array
    try {
      bytes = new Uint8Array(
        await (element as unknown as { readAsBuffer(): Promise<Buffer> }).readAsBuffer(),
      )
    } catch {
      dropped++
      continue
    }
    const info = imageInfo(bytes)
    if (!info) {
      dropped++
      continue
    }
    const path = `images/image-${files.length + 1}.${IMAGE_EXTENSIONS[info.type]}`
    paths.set(element, path)
    files.push({ path, data: bytes })
  }
  return { paths, files, dropped }
}

/** The Word file's Markdown and pictures, with what was left out. */
export async function docxDocument(bytes: Uint8Array): Promise<DocxImport> {
  let tree = null as DocxElement | null
  await mammoth.convertToHtml(
    { buffer: Buffer.from(bytes) },
    {
      // Only the tree is wanted: pictures are read below, not as data URIs for HTML.
      convertImage: mammoth.images.imgElement(async () => ({ src: '' })),
      externalFileAccess: false,
      transformDocument: (document: DocxElement) => {
        tree = document
        return document
      },
    },
  )
  if (!tree) throw new Error('The file holds no document')
  const document: DocxElement = tree
  const images = await collectImages(document)
  const notes = 'notes' in document ? document.notes : undefined
  const markdown = new DocxMarkdown(notes, images.paths).write(document)
  return { markdown, images: images.files, report: { pictures: images.dropped } }
}
