import { Document, ExternalHyperlink, HeadingLevel, Packer, Paragraph, TextRun } from 'docx'
import { describe, expect, it } from 'vitest'
import { docxDocument, DocxMarkdown, type DocxElement, type DocxNotes } from './docx-import'

const text = (value: string): DocxElement => ({ type: 'text', value })
const run = (value: string, marks: Record<string, boolean> = {}): DocxElement => ({
  type: 'run',
  children: [text(value)],
  ...marks,
})
const p = (children: DocxElement[], props: Record<string, unknown> = {}): DocxElement =>
  ({ type: 'paragraph', children, ...props }) as DocxElement
const doc = (children: DocxElement[], notes?: DocxNotes): DocxElement => ({
  type: 'document',
  children,
  ...(notes && { notes }),
})
const write = (document: DocxElement, images = new Map<DocxElement, string>()) =>
  new DocxMarkdown(
    'notes' in document ? (document as { notes?: DocxNotes }).notes : undefined,
    images,
  ).write(document)

describe('DocxMarkdown', () => {
  it('writes headings, paragraphs and marks', () => {
    expect(
      write(
        doc([
          p([run('Relay notes')], { styleName: 'Title' }),
          p([run('Adding a node')], { styleName: 'heading 2' }),
          p([
            run('Drain '),
            run('first', { isBold: true }),
            run(', then ', {}),
            run('remove', { isItalic: true }),
            run(' it.'),
          ]),
          p([run('old', { isStrikethrough: true })]),
          p([]),
        ]),
      ),
    ).toBe('# Relay notes\n\n## Adding a node\n\nDrain **first**, then *remove* it.\n\n~~old~~\n')
  })

  it('wraps runs that share marks once and keeps spaces outside them', () => {
    expect(
      write(doc([p([run('a ', { isBold: true }), run('b', { isBold: true }), run('c')])])),
    ).toBe('**a b**c\n')
  })

  it('escapes what Markdown would read as syntax', () => {
    expect(
      write(doc([p([run('# not a heading *nor* $math$ | pipe')]), p([run('1. no list')])])),
    ).toBe('\\# not a heading \\*nor\\* \\$math\\$ \\| pipe\n\n1\\. no list\n')
  })

  it('writes nested bullet and numbered lists as one block', () => {
    const item = (value: string, level: number, isOrdered: boolean) =>
      p([run(value)], { numbering: { level: String(level), isOrdered } })
    expect(
      write(
        doc([
          item('One', 0, true),
          item('Two', 0, true),
          item('Inner', 1, false),
          item('Three', 0, true),
          p([run('After')]),
        ]),
      ),
    ).toBe('1. One\n2. Two\n   - Inner\n3. Three\n\nAfter\n')
  })

  it('makes a checkbox at an item start a task', () => {
    expect(
      write(
        doc([
          p([{ type: 'checkbox', checked: true }, run('Done')], {
            numbering: { level: '0', isOrdered: false },
          }),
        ]),
      ),
    ).toBe('- [x] Done\n')
  })

  it('writes tables with their first row as the header, spans padded', () => {
    const cell = (value: string, colSpan = 1): DocxElement =>
      ({ type: 'tableCell', colSpan, children: [p([run(value)])] }) as DocxElement
    const row = (cells: DocxElement[]): DocxElement => ({ type: 'tableRow', children: cells })
    expect(
      write(
        doc([
          {
            type: 'table',
            children: [
              row([cell('Region'), cell('Nodes')]),
              row([cell('Tokyo'), cell('2')]),
              row([cell('All', 2)]),
              row([cell('a|b'), cell('')]),
            ],
          },
        ]),
      ),
    ).toBe('| Region | Nodes |\n| --- | --- |\n| Tokyo | 2 |\n| All |  |\n| a\\|b |  |\n')
  })

  it('keeps web links and drops others to their text', () => {
    expect(
      write(
        doc([
          p([
            { type: 'hyperlink', href: 'https://kettu.sh/a b', children: [run('site')] },
            run(' and '),
            { type: 'hyperlink', href: 'javascript:alert(1)', children: [run('bad')] },
            run(' and '),
            { type: 'hyperlink', anchor: 'top', children: [run('top')] },
          ]),
        ]),
      ),
    ).toBe('[site](https://kettu.sh/a%20b) and bad and top\n')
  })

  it('shows saved pictures and leaves out the rest', () => {
    const kept: DocxElement = { type: 'image', altText: 'A chart' }
    const lost: DocxElement = { type: 'image', altText: 'EMF' }
    expect(
      write(
        doc([p([{ type: 'run', children: [kept, lost] }])]),
        new Map([[kept, 'images/image-1.png']]),
      ),
    ).toBe('![A chart](images/image-1.png)\n')
  })

  it('numbers footnotes in the order they are referenced', () => {
    const notes: DocxNotes = {
      resolve: ({ noteId }) => ({ body: [p([run(`Note ${noteId}`)])] }),
    }
    expect(
      write(
        doc(
          [
            p([
              run('A'),
              { type: 'noteReference', noteType: 'footnote', noteId: '7' },
              run(' B'),
              { type: 'noteReference', noteType: 'endnote', noteId: '2' },
            ]),
          ],
          notes,
        ),
      ),
    ).toBe('A[^1] B[^2]\n\n[^1]: Note 7\n[^2]: Note 2\n')
  })

  it('writes a line break as a hard break, and quotes', () => {
    expect(
      write(
        doc([
          p([run('one'), { type: 'break', breakType: 'line' }, run('two')]),
          p([run('said')], { styleName: 'Quote' }),
        ]),
      ),
    ).toBe('one\\\ntwo\n\n> said\n')
  })
})

describe('docxDocument', () => {
  it('reads a Word file into Markdown', async () => {
    const file = new Document({
      sections: [
        {
          children: [
            new Paragraph({ text: 'Plan', heading: HeadingLevel.HEADING_1 }),
            new Paragraph({
              children: [
                new TextRun('Ship '),
                new TextRun({ text: 'soon', bold: true }),
                new TextRun(' via '),
                new ExternalHyperlink({
                  link: 'https://kettu.sh',
                  children: [new TextRun('the site')],
                }),
              ],
            }),
          ],
        },
      ],
    })
    const bytes = new Uint8Array(await Packer.toBuffer(file))
    const read = await docxDocument(bytes)
    expect(read.markdown).toBe('# Plan\n\nShip **soon** via [the site](https://kettu.sh)\n')
    expect(read.images).toEqual([])
  })
})
