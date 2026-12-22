import JSZip from 'jszip'
import { expect, it } from 'vitest'
import { docxDocument } from './docx-import'

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

const p = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`
const tc = (text: string, properties = '') =>
  `<w:tc><w:tcPr>${properties}</w:tcPr>${text ? p(text) : '<w:p/>'}</w:tc>`
const table = (...rows: string[][]) =>
  `<w:tbl>${rows.map((cells) => `<w:tr>${cells.join('')}</w:tr>`).join('')}</w:tbl>`
const START = '<w:vMerge w:val="restart"/>'
const GOES_ON = '<w:vMerge/>'
const WIDE = '<w:gridSpan w:val="2"/>'

async function markdown(body: string, footnotes?: string): Promise<string> {
  const zip = new JSZip()
  zip.file(
    '[Content_Types].xml',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/></Types>',
  )
  const relations = (type: string, target: string) =>
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    `<Relationship Id="rId1" Type="${REL}/${type}" Target="${target}"/></Relationships>`
  zip.file('_rels/.rels', relations('officeDocument', 'word/document.xml'))
  zip.file('word/document.xml', `<w:document ${W}><w:body>${body}</w:body></w:document>`)
  if (footnotes !== undefined) {
    zip.file('word/_rels/document.xml.rels', relations('footnotes', 'footnotes.xml'))
    zip.file(
      'word/footnotes.xml',
      `<w:footnotes ${W}><w:footnote w:id="1">${footnotes}</w:footnote></w:footnotes>`,
    )
  }
  return (await docxDocument(await zip.generateAsync({ type: 'uint8array' }))).markdown
}

const INVOICE = '<w:p><w:r><w:t>Invoice</w:t><w:footnoteReference w:id="1"/></w:r></w:p>'

it('keeps the cells beside a vertically merged one in their columns', async () => {
  const body = table(
    [tc('Team'), tc('Sales')],
    [tc('West', START), tc('100')],
    [tc('', GOES_ON), tc('200')],
    [tc('East'), tc('300')],
  )
  expect(await markdown(body)).toBe(
    '| Team | Sales |\n| --- | --- |\n| West | 100 |\n|  | 200 |\n| East | 300 |\n',
  )
})

it('keeps columns around cells merged both ways and beside each other', async () => {
  const body = table(
    [tc('A'), tc('B'), tc('C'), tc('D')],
    [tc('a1'), tc('wide', WIDE + START), tc('d1', START)],
    [tc('a2'), tc('', WIDE + GOES_ON), tc('', GOES_ON)],
    [tc('a3', START), tc('', WIDE + GOES_ON), tc('d3')],
    [tc('', GOES_ON), tc('b4', START), tc('c4'), tc('d4')],
  )
  expect(await markdown(body)).toBe(
    [
      '| A | B | C | D |',
      '| --- | --- | --- | --- |',
      '| a1 | wide |  | d1 |',
      '| a2 |  |  |  |',
      '| a3 |  |  | d3 |',
      '|  | b4 | c4 | d4 |',
      '',
    ].join('\n'),
  )
})

it('keeps the rows of a table in a footnote, between its words', async () => {
  const sales = table(
    [tc('Team'), tc('Sales')],
    [tc('West', START), tc('100')],
    [tc('', GOES_ON), tc('200')],
  )
  expect(await markdown(INVOICE, p('Breakdown') + sales + p('After tax'))).toBe(
    'Invoice[^1]\n\n' + '[^1]: Breakdown Team \\| Sales; West \\| 100; \\| 200 After tax\n',
  )
})

it('writes a footnote of paragraphs on one line', async () => {
  expect(await markdown(INVOICE, p('One') + p('two'))).toBe('Invoice[^1]\n\n[^1]: One two\n')
})
