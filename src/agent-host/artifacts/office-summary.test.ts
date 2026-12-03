import {
  Document,
  Header,
  HeadingLevel,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
} from 'docx'
import { describe, expect, it } from 'vitest'
import type { Workbook } from '@shared/artifact-sheet'
import type { PptxImport } from '@shared/pptx-deck'
import { deckSummary, markdownCounts, officeSummary, workbookCounts } from './office-summary'
import { workbookXlsx } from './types/xlsx'

const BOOK: Workbook = {
  sheets: [
    {
      name: 'Q4',
      cells: { A1: 'Team', B1: 4, B2: '=B1*2', B3: { f: '=SUM(B1:B2)', v: 12 }, A6: 'Notes' },
      merges: ['A6:C6', 'A7:B8'],
    },
    { name: 'Notes', cells: { A1: 'plain' } },
  ],
}

describe('office summaries', () => {
  it('counts headings and tables in Markdown, not inside code blocks', () => {
    const markdown = [
      '# Plan',
      'Text with a # in it.',
      '## Budget',
      '| a | b |',
      '| --- | --- |',
      '| 1 | 2 |',
      '```',
      '# not a heading',
      '| --- |',
      '```',
      '###### Last',
    ].join('\n')
    expect(markdownCounts(markdown)).toEqual({ headings: 3, tables: 1 })
  })

  it('counts sheets, formulas written either way, merges and charts', () => {
    expect(workbookCounts(BOOK)).toEqual({ sheets: 2, formulas: 2, merges: 2, charts: 0 })
  })

  it('counts a deck’s slides, distinct pictures, notes and what it changed', () => {
    const read = {
      deck: {
        slides: [
          {
            layout: 'blank',
            notes: 'Say hello',
            elements: [
              { type: 'image', image: 'images/a.png', x: 0, y: 0, w: 1, h: 1 },
              { type: 'image', image: 'images/a.png', x: 0, y: 0, w: 1, h: 1 },
            ],
          },
          { layout: 'image', title: 'Shot', image: 'images/b.png' },
          { layout: 'blank', elements: [] },
        ],
      },
      images: [],
      report: { pictures: 1, tables: 2, dropped: 3 },
    } as unknown as PptxImport
    expect(deckSummary(read)).toEqual({
      format: 'pptx',
      slides: 3,
      pictures: 2,
      notes: 1,
      asPictures: 1,
      asTables: 2,
      dropped: 3,
    })
  })

  it('reads an Excel file through the conversion that opens it', async () => {
    const bytes = await workbookXlsx('Q4', BOOK)
    expect(await officeSummary('finance/q4.xlsx', bytes)).toEqual({
      format: 'xlsx',
      sheets: 2,
      formulas: 2,
      merges: 2,
      charts: 0,
      droppedCharts: 0,
      droppedPictures: 0,
    })
  })

  it('reads a Word file and notes the headers it leaves out', async () => {
    const doc = new Document({
      sections: [
        {
          headers: { default: new Header({ children: [new Paragraph('Confidential')] }) },
          children: [
            new Paragraph({ text: 'Plan', heading: HeadingLevel.HEADING_1 }),
            new Paragraph({ children: [new TextRun('Body')] }),
            new Paragraph({ text: 'Costs', heading: HeadingLevel.HEADING_2 }),
            new Table({
              rows: [
                new TableRow({
                  children: [
                    new TableCell({ children: [new Paragraph('a')] }),
                    new TableCell({ children: [new Paragraph('b')] }),
                  ],
                }),
              ],
            }),
          ],
        },
      ],
    })
    const bytes = new Uint8Array(await Packer.toBuffer(doc))
    expect(await officeSummary('plan.DOCX', bytes)).toEqual({
      format: 'docx',
      headings: 2,
      tables: 1,
      pictures: 0,
      droppedPictures: 0,
      headers: true,
      comments: 0,
      changes: false,
    })
  })

  it('counts a CSV file’s rows and columns, and refuses one that is not UTF-8', async () => {
    const csv = new TextEncoder().encode('a,b,c\n1,2,3\n4,5\n')
    expect(await officeSummary('data.csv', csv)).toEqual({ format: 'csv', rows: 3, columns: 3 })
    await expect(officeSummary('data.csv', new Uint8Array([0xff, 0xfe, 0x00]))).rejects.toThrow()
  })

  it('refuses a file that is no Office file', async () => {
    await expect(officeSummary('notes.txt', new Uint8Array())).rejects.toThrow()
    await expect(officeSummary('broken.pptx', new Uint8Array([1, 2, 3]))).rejects.toThrow()
  })
})
