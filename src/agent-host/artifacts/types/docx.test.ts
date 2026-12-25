import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import { documentDocx } from './docx'

function decodeXml(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

async function readDocxTables(markdown: string): Promise<{ tables: string[][][]; xml: string }> {
  const bytes = await documentDocx('Table check', markdown, new Map())
  const zip = await JSZip.loadAsync(bytes)
  const xml = await zip.file('word/document.xml')!.async('string')
  const tables: string[][][] = []
  for (const tblMatch of xml.matchAll(/<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>/g)) {
    const rows: string[][] = []
    for (const trMatch of tblMatch[0].matchAll(/<w:tr\b[^>]*>[\s\S]*?<\/w:tr>/g)) {
      const cells: string[] = []
      for (const tcMatch of trMatch[0].matchAll(/<w:tc\b[^>]*>[\s\S]*?<\/w:tc>/g)) {
        const parts: string[] = []
        for (const tMatch of tcMatch[0].matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)) {
          parts.push(decodeXml(tMatch[1]!))
        }
        cells.push(parts.join(''))
      }
      rows.push(cells)
    }
    tables.push(rows)
  }
  return { tables, xml }
}

describe('documentDocx table column alignment', () => {
  it('preserves leading, interior and trailing blank cells in their columns', async () => {
    const md = [
      '| Item | Paid | Due |',
      '| --- | --- | --- |',
      '| A | | 90 |',
      '| B | 10 | 80 |',
      '| C | 70 | |',
      '| | 20 | 60 |',
    ].join('\n')

    const { tables } = await readDocxTables(md)
    expect(tables).toEqual([
      [
        ['Item', 'Paid', 'Due'],
        ['A', '', '90'],
        ['B', '10', '80'],
        ['C', '70', ''],
        ['', '20', '60'],
      ],
    ])
  })

  it('preserves consecutive blanks, compact pipes and blank header cells', async () => {
    const md = [
      '| | Paid | | Due |',
      '| --- | --- | --- | --- |',
      '||||90|',
      '| | | | |',
      '| A | | | 90 |',
      '| | | 20 | |',
    ].join('\n')

    const { tables } = await readDocxTables(md)
    expect(tables).toEqual([
      [
        ['', 'Paid', '', 'Due'],
        ['', '', '', '90'],
        ['', '', '', ''],
        ['A', '', '', '90'],
        ['', '', '20', ''],
      ],
    ])
  })

  it('handles tables without outer pipes and inside blockquotes', async () => {
    const md = [
      'Item | Paid | Due',
      '--- | --- | ---',
      'A | | 90',
      'A | 10 |',
      '| | 20 | 60',
      '',
      '> | Item | Paid | Due |',
      '> | --- | --- | --- |',
      '> | A | | 90 |',
    ].join('\n')

    const { tables } = await readDocxTables(md)
    expect(tables).toEqual([
      [
        ['Item', 'Paid', 'Due'],
        ['A', '', '90'],
        ['A', '10', ''],
        ['', '20', '60'],
      ],
      [
        ['Item', 'Paid', 'Due'],
        ['A', '', '90'],
      ],
    ])
  })

  it('does not split on escaped pipes or pipes inside inline code', async () => {
    const md = [
      '| Expr | Code | Value |',
      '| --- | --- | --- |',
      '| x \\| y | `a | b` | 90 |',
      '| x \\\\| | 90 |',
      '| | ``a | b`` | `a \\| b` |',
      '| `unclosed | | 90 |',
      '| # 1 | - item | > 5 |',
    ].join('\n')

    const { tables, xml } = await readDocxTables(md)
    expect(tables).toEqual([
      [
        ['Expr', 'Code', 'Value'],
        ['x | y', 'a | b', '90'],
        ['x \\', '', '90'],
        ['', 'a | b', 'a | b'],
        ['`unclosed', '', '90'],
        ['# 1', '- item', '> 5'],
      ],
    ])
    expect(xml).toContain('Consolas')
  })

  it('preserves inline formatting, links and entities beside blank cells', async () => {
    const md = [
      '| Item | Note | Total |',
      '| --- | --- | --- |',
      '| **Bold** | | [Pay](https://example.com) |',
      '| | R&amp;D | *90* |',
    ].join('\n')

    const { tables, xml } = await readDocxTables(md)
    expect(tables).toEqual([
      [
        ['Item', 'Note', 'Total'],
        ['Bold', '', 'Pay'],
        ['', 'R&D', '90'],
      ],
    ])
    expect(xml).toContain('<w:b/>')
    expect(xml).toContain('<w:i/>')
    expect(xml).toContain('<w:hyperlink')
  })
})
