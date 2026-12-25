import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import type { WorkbookSheet } from './artifact-sheet'
import { child, find, parseXml } from './office-xml'
import { pptxChartLabels } from './pptx-deck'
import { readXlsxParts } from './xlsx-read'

describe('parseXml CDATA handling', () => {
  it('merges CDATA containing markup characters into node text without creating child elements', () => {
    const root = parseXml('<a:t><![CDATA[Hello <World> & friends]]></a:t>')
    expect(root).toEqual({
      name: 't',
      attrs: {},
      children: [],
      text: 'Hello <World> & friends',
    })
  })

  it('does not terminate the parent element on closing tags inside CDATA', () => {
    const root = parseXml('<a:r><a:t><![CDATA[before </a:t> after]]></a:t></a:r>')
    expect(child(root, 't')).toEqual({
      name: 't',
      attrs: {},
      children: [],
      text: 'before </a:t> after',
    })
  })

  it('preserves entity references literally inside CDATA without decoding them', () => {
    const root = parseXml('<a:t><![CDATA[&amp; &lt; &gt; &quot; &apos; &#65; &#x41;]]></a:t>')
    expect(root?.text).toBe('&amp; &lt; &gt; &quot; &apos; &#65; &#x41;')
  })

  it('combines multiple CDATA sections and plain text in one element', () => {
    const root = parseXml(
      '<a:t>pre &amp; <![CDATA[<mid &amp;>]]> &lt;center&gt; <![CDATA[</a:t>]]> post</a:t>',
    )
    expect(root).toEqual({
      name: 't',
      attrs: {},
      children: [],
      text: 'pre & <mid &amp;> <center> </a:t> post',
    })
  })

  it('keeps comments and processing instructions inside CDATA and ignores CDATA inside comments', () => {
    const inCdata = parseXml('<a:t><![CDATA[<!-- not a comment --><?not-pi?>]]></a:t>')
    expect(inCdata?.text).toBe('<!-- not a comment --><?not-pi?>')

    const inComment = parseXml('<a:t><!-- <![CDATA[ --><a:x/>real</a:t>')
    expect(inComment?.text).toBe('real')
    expect(inComment?.children.map((c) => c.name)).toEqual(['x'])
  })

  it('handles empty CDATA sections cleanly', () => {
    const root = parseXml('<a:t><![CDATA[]]></a:t>')
    expect(root?.text).toBe('')
  })

  it('terminates in linear time without looping on unterminated CDATA in large input', () => {
    const single = parseXml('<a:t>keep<![CDATA[unterminated <tag> </a:t>')
    expect(single?.name).toBe('t')
    expect(single?.children).toEqual([])
    expect(single?.text).toBe('keep')

    const large = `<root><a:t>${'<![CDATA[unclosed '.repeat(20_000)}</a:t></root>`
    const start = performance.now()
    const parsed = parseXml(large)
    const elapsed = performance.now() - start
    expect(parsed?.name).toBe('root')
    expect(elapsed).toBeLessThan(200)
  })

  it('reads CDATA chart category labels in pptxChartLabels', async () => {
    const zip = new JSZip()
    zip.file(
      'ppt/presentation.xml',
      '<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>',
    )
    zip.file(
      'ppt/_rels/presentation.xml.rels',
      '<Relationships><Relationship Id="rId1" Type="t" Target="slides/slide1.xml"/></Relationships>',
    )
    zip.file(
      'ppt/slides/slide1.xml',
      '<p:sld xmlns:p="p" xmlns:c="c" xmlns:r="r"><p:cSld><p:spTree><p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="Chart 1"/></p:nvGraphicFramePr><a:graphic><a:graphicData><c:chart r:id="rId2"/></a:graphicData></a:graphic></p:graphicFrame></p:spTree></p:cSld></p:sld>',
    )
    zip.file(
      'ppt/slides/_rels/slide1.xml.rels',
      '<Relationships><Relationship Id="rId2" Type="t" Target="../charts/chart1.xml"/></Relationships>',
    )
    zip.file(
      'ppt/charts/chart1.xml',
      '<c:chartSpace xmlns:c="c"><c:chart><c:plotArea><c:barChart><c:ser><c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v><![CDATA[Q1 <2026> & Co]]></c:v></c:pt><c:pt idx="1"><c:v><![CDATA[Q2 </c:v> &amp; raw]]></c:v></c:pt></c:strCache></c:strRef></c:cat></c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>',
    )
    const bytes = new Uint8Array(await zip.generateAsync({ type: 'uint8array' }))
    const labels = await pptxChartLabels(bytes)
    expect(labels.get('1:4')).toEqual({
      '0': 'Q1 <2026> & Co',
      '1': 'Q2 </c:v> &amp; raw',
    })
  })

  it('reads CDATA chart titles in readXlsxParts', async () => {
    const zip = new JSZip()
    zip.file(
      'xl/workbook.xml',
      '<workbook xmlns:r="r"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>',
    )
    zip.file(
      'xl/_rels/workbook.xml.rels',
      '<Relationships><Relationship Id="rId1" Type="t" Target="worksheets/sheet1.xml"/></Relationships>',
    )
    zip.file(
      'xl/worksheets/sheet1.xml',
      '<worksheet xmlns:r="r"><drawing r:id="rId1"/></worksheet>',
    )
    zip.file(
      'xl/worksheets/_rels/sheet1.xml.rels',
      '<Relationships><Relationship Id="rId1" Type="t" Target="../drawings/drawing1.xml"/></Relationships>',
    )
    zip.file(
      'xl/drawings/drawing1.xml',
      '<xdr:wsDr xmlns:xdr="xdr" xmlns:a="a" xmlns:c="c" xmlns:r="r"><xdr:twoCellAnchor><xdr:from><xdr:col>3</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:to><xdr:col>8</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>10</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to><xdr:graphicFrame><a:graphic><a:graphicData><c:chart r:id="rId1"/></a:graphicData></a:graphic></xdr:graphicFrame></xdr:twoCellAnchor></xdr:wsDr>',
    )
    zip.file(
      'xl/drawings/_rels/drawing1.xml.rels',
      '<Relationships><Relationship Id="rId1" Type="t" Target="../charts/chart1.xml"/></Relationships>',
    )
    zip.file(
      'xl/charts/chart1.xml',
      '<c:chartSpace xmlns:c="c" xmlns:a="a"><c:chart><c:title><c:tx><c:rich><a:p><a:r><a:t><![CDATA[Sales <North> &amp; East]]></a:t></a:r></a:p></c:rich></c:tx></c:title><c:plotArea><c:barChart><c:barDir val="col"/><c:ser><c:tx><c:strRef><c:f>Data!$B$1</c:f></c:strRef></c:tx><c:cat><c:strRef><c:f>Data!$A$2:$A$3</c:f></c:strRef></c:cat><c:val><c:numRef><c:f>Data!$B$2:$B$3</c:f></c:numRef></c:val></c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>',
    )
    const bytes = new Uint8Array(await zip.generateAsync({ type: 'uint8array' }))
    const sheets = new Map<string, WorkbookSheet>([['Data', { name: 'Data', cells: {} }]])
    const parts = await readXlsxParts(bytes, sheets)
    expect(parts.get('Data')?.charts?.[0]?.title).toBe('Sales <North> &amp; East')

    const parsed = parseXml('<root><a:t><![CDATA[a < b]]></a:t></root>')
    expect(find(parsed, 't')?.text).toBe('a < b')
  })
})
