import { describe, expect, it } from 'vitest'
import { CARD_SAMPLES } from '../../../tools/fake-agent/card-samples'
import { markdownImages, markdownImagesToLinks } from '../artifact-document'
import { parseWorkbook, SHEET_LIMITS } from '../artifact-sheet'
import { ARTIFACT_TITLE_CHARS } from '../artifacts'
import { CONTENT_ENTRIES } from '../artifact-types'
import { diagramRefKey, markdownDiagramRefs } from '../diagram-embed'
import { validateGenUiHtml } from '../genui'
import { cardToArtifact } from './artifact'
import { parseReplyCard } from './parse'
import { replyTableMarkdown } from './plain'

const BLOCK = /```ui (\S+)\n([\s\S]*?)\n```/g
const samples = Object.values(CARD_SAMPLES).flatMap((reply) =>
  [...reply.matchAll(BLOCK)].map(([, name, source]) => ({ name: name!, source: source! })),
)

describe('cardToArtifact (#11955)', () => {
  it('converts every sample card into a valid artifact of its matching type', () => {
    expect(samples.length).toBeGreaterThanOrEqual(20)
    for (const { name, source } of samples) {
      const card = parseReplyCard(name, source, true)
      const built = cardToArtifact(card)
      expect(built.title.length).toBeGreaterThan(0)
      expect(built.title.length).toBeLessThanOrEqual(120)

      if (built.type === null) {
        expect(name).toBe('app')
        expect(built.entry).toBe('index.html')
        expect(validateGenUiHtml(built.content).ok).toBe(true)
      } else if (built.type === 'sheet') {
        expect(['table', 'chart']).toContain(name)
        expect(built.entry).toBe(CONTENT_ENTRIES.sheet)
        const parsed = parseWorkbook(built.content)
        expect('problems' in parsed ? parsed.problems : []).toEqual([])
      } else {
        expect(built.type).toBe('document')
        expect(built.entry).toBe(CONTENT_ENTRIES.document)
        expect(built.content.startsWith(`# ${built.title}\n`)).toBe(true)
        expect(markdownImages(built.content)).toEqual([])
        expect(
          markdownDiagramRefs(built.content).map((r) => r.ref && diagramRefKey(r.ref)),
        ).toEqual([])
      }
    }
  })

  it('builds a sheet workbook with numeric values, percentages, currency, and safe = text', () => {
    const card = parseReplyCard(
      'table',
      [
        'title: Q4 [Summary]: West/East',
        '| Team | Spend | Delta | Note |',
        '|---|---|---|---|',
        '| Core | $1,250.50 | -12.5% | =not a formula |',
        '| Web | $840 | +4% | steady |',
      ].join('\n'),
      true,
    )
    const built = cardToArtifact(card)
    expect(built.type).toBe('sheet')
    const parsed = parseWorkbook(built.content)
    if ('problems' in parsed) throw new Error(parsed.problems.join('; '))
    const sheet = parsed.book.sheets[0]!
    expect(sheet.name).toBe('Q4 Summary West East')
    expect(sheet.freeze).toEqual({ rows: 1 })
    expect(sheet.cells.B2).toEqual({ v: 1250.5, s: 'money' })
    expect(sheet.cells.C2).toEqual({ v: -0.125, s: 'percent' })
    expect(sheet.cells.D2).toEqual({ v: '=not a formula' })

    const usdForms = cardToArtifact({
      type: 'table',
      set: { title: 'USD forms' },
      outs: [],
      head: ['Unsigned', 'SignAfter', 'SignBefore', 'SignSpace', 'PaddedText'],
      rows: [['$5', '$ -5', '-$5', '-$ 5', `$${' '.repeat(32_000)}x`]],
      raw: null,
      text: null,
      done: true,
    })
    const start = performance.now()
    cardToArtifact({
      type: 'table',
      set: {},
      outs: [],
      head: ['Padded'],
      rows: [[`$${' '.repeat(32_000)}x`]],
      raw: null,
      text: null,
      done: true,
    })
    expect(performance.now() - start).toBeLessThan(20)
    const parsedUsd = parseWorkbook(usdForms.content)
    if ('problems' in parsedUsd) throw new Error(parsedUsd.problems.join('; '))
    const usdCells = parsedUsd.book.sheets[0]!.cells
    expect(usdCells.A2).toEqual({ v: 5, s: 'money' })
    expect(usdCells.B2).toEqual({ v: -5, s: 'money' })
    expect(usdCells.C2).toEqual({ v: -5, s: 'money' })
    expect(usdCells.D2).toEqual({ v: -5, s: 'money' })
    expect(usdCells.E2).toBe(`$${' '.repeat(32_000)}x`)
  })

  it('preserves unit-suffixed and multiplier strings verbatim instead of stripping units', () => {
    const card = parseReplyCard(
      'table',
      [
        'title: Timings and sizes',
        '| Step | Duration | Payload | Cost | Speedup |',
        '|---|---|---|---|---|',
        '| Parse | 500ms | 180 KB | $1.2M | 10x |',
        '| Build | 2s | 14 MB | $20/mo | 2.5x |',
      ].join('\n'),
      true,
    )
    const built = cardToArtifact(card)
    expect(built.type).toBe('sheet')
    const parsed = parseWorkbook(built.content)
    if ('problems' in parsed) throw new Error(parsed.problems.join('; '))
    const { cells } = parsed.book.sheets[0]!
    expect(cells.B2).toBe('500ms')
    expect(cells.B3).toBe('2s')
    expect(cells.C2).toBe('180 KB')
    expect(cells.C3).toBe('14 MB')
    expect(cells.D2).toBe('$1.2M')
    expect(cells.D3).toBe('$20/mo')
    expect(cells.E2).toBe('10x')
    expect(cells.E3).toBe('2.5x')
  })

  it('attaches a native sheet chart for supported chart kinds and omits it for scatter', () => {
    const bar = parseReplyCard(
      'chart',
      [
        'title: Latency',
        'kind: line',
        '| Day | P95 |',
        '|---|---|',
        '| Mon | 42 |',
        '| Tue | 39 |',
      ].join('\n'),
      true,
    )
    const builtBar = cardToArtifact(bar)
    const parsedBar = parseWorkbook(builtBar.content)
    if ('problems' in parsedBar) throw new Error(parsedBar.problems.join('; '))
    expect(parsedBar.book.sheets[0]?.charts).toEqual([
      { type: 'line', data: 'A1:B3', at: 'D2', title: 'Latency' },
    ])

    const scatter = parseReplyCard(
      'chart',
      ['kind: scatter', '| Name | X | Y |', '|---|---|---|', '| A | 1 | 2 |', '| B | 3 | 4 |'].join(
        '\n',
      ),
      true,
    )
    const parsedScatter = parseWorkbook(cardToArtifact(scatter).content)
    if ('problems' in parsedScatter) throw new Error(parsedScatter.problems.join('; '))
    expect(parsedScatter.book.sheets[0]?.charts).toBeUndefined()

    const withUnitAndNote = parseReplyCard(
      'chart',
      [
        'title: API Latency',
        'kind: line',
        'unit: ms',
        'note: Measured in us-east-1',
        '| Day | P50 | P95 (ms) |',
        '|---|---|---|',
        '| Mon | 18 | 42 |',
        '| Tue | 16 | 39 |',
      ].join('\n'),
      true,
    )
    const parsedUnitSheet = parseWorkbook(cardToArtifact(withUnitAndNote).content)
    if ('problems' in parsedUnitSheet) throw new Error(parsedUnitSheet.problems.join('; '))
    const unitSheet = parsedUnitSheet.book.sheets[0]!
    expect(unitSheet.cells.B1).toEqual({ v: 'P50 (ms)', s: 'head' })
    expect(unitSheet.cells.C1).toEqual({ v: 'P95 (ms)', s: 'head' })
    expect(unitSheet.cells.A5).toBe('Measured in us-east-1')
    expect(unitSheet.charts).toEqual([
      { type: 'line', data: 'A1:C3', at: 'E2', title: 'API Latency' },
    ])

    const wideUnitChart = cardToArtifact({
      type: 'chart',
      set: { title: 'Wide Latency', unit: 'ms', note: 'Measured in us-east-1' },
      outs: [],
      head: ['Route', ...Array.from({ length: SHEET_LIMITS.columns }, (_, i) => `S${i}`)],
      rows: [['/api', ...Array.from({ length: SHEET_LIMITS.columns }, (_, i) => `${i + 1}`)]],
      raw: null,
      text: null,
      done: true,
    })
    expect(wideUnitChart.type).toBe('document')
    expect(wideUnitChart.content).toContain('| Route | S0 (ms) |')
    expect(wideUnitChart.content).toContain('Measured in us-east-1')
  })

  it('strips inline image syntax and falls back to document when an app card has invalid HTML', () => {
    const gallery = parseReplyCard(
      'facts',
      [
        'title: Preview',
        '| Item | Link |',
        '|---|---|',
        '| Shot | ![shot](https://example.com/a.png) |',
      ].join('\n'),
      true,
    )
    const doc = cardToArtifact(gallery)
    expect(doc.type).toBe('document')
    expect(markdownImages(doc.content)).toEqual([])
    expect(doc.content).toContain('[shot](https://example.com/a.png)')

    const badApp = parseReplyCard('app', 'title: Broken widget\n   ', true)
    const fallback = cardToArtifact(badApp)
    expect(fallback.type).toBe('document')
    expect(fallback.title).toBe('Broken widget')
    expect(fallback.content).toBe('# Broken widget\n')
  })

  it('preserves leading-zero identifiers, unsafe large integers, and numbered table rows', () => {
    const card = parseReplyCard(
      'table',
      [
        '| Label | Zip | NegativeId | Snowflake | Normal | Decimal |',
        '|---|---|---|---|---|---|',
        '| 1. Alpha | 02134 | -007 | 9007199254740993 | 42 | 0.5 |',
        '| 2. Beta | +12345 | 00 | -9007199254740993 | 0 | -0.5 |',
      ].join('\n'),
      true,
    )
    const built = cardToArtifact(card)
    expect(built.type).toBe('sheet')
    const parsed = parseWorkbook(built.content)
    if ('problems' in parsed) throw new Error(parsed.problems.join('; '))
    const { cells } = parsed.book.sheets[0]!
    expect(cells.A2).toBe('1. Alpha')
    expect(cells.A3).toBe('2. Beta')
    expect(cells.B2).toBe('02134')
    expect(cells.B3).toBe('+12345')
    expect(cells.C2).toBe('-007')
    expect(cells.C3).toBe('00')
    expect(cells.D2).toBe('9007199254740993')
    expect(cells.D3).toBe('-9007199254740993')
    expect(cells.E2).toBe(42)
    expect(cells.E3).toBe(0)
    expect(cells.F2).toBe(0.5)
    expect(cells.F3).toBe(-0.5)
  })

  it('falls back to complete document artifact when a table exceeds sheet limits and keeps code image syntax intact', () => {
    const wideHead = Array.from({ length: SHEET_LIMITS.columns + 1 }, (_, i) => `C${i}`)
    const wideRow = Array.from({ length: SHEET_LIMITS.columns + 1 }, (_, i) => `v${i}`)
    const wideCard = {
      type: 'table',
      set: { title: 'Wide export' },
      outs: [],
      head: wideHead,
      rows: [wideRow],
      raw: null,
      text: null,
      done: true,
    }
    const wideDoc = cardToArtifact(wideCard)
    expect(wideDoc.type).toBe('document')
    expect(wideDoc.content).toContain(`v${SHEET_LIMITS.columns}`)

    const codeCard = parseReplyCard(
      'code',
      'lang: md\n\n![logo](https://example.com/logo.png)',
      true,
    )
    const codeDoc = cardToArtifact(codeCard)
    expect(codeDoc.type).toBe('document')
    expect(codeDoc.content).toContain('![logo](https://example.com/logo.png)')
    expect(markdownImages(codeDoc.content)).toEqual([])

    const inlineCodeCard = parseReplyCard(
      'facts',
      [
        '| Key | Value |',
        '|---|---|',
        '| Syntax | `![logo](a.png)` vs ![shot](https://example.com/b.png) |',
      ].join('\n'),
      true,
    )
    const inlineDoc = cardToArtifact(inlineCodeCard)
    expect(inlineDoc.content).toContain('`![logo](a.png)`')
    expect(inlineDoc.content).toContain('[shot](https://example.com/b.png)')
    expect(markdownImages(inlineDoc.content)).toEqual([])
  })

  it('rewrites Markdown images via the GFM syntax tree without touching quoted fences or indented code', () => {
    const validDiagram = 'kettu://artifact/art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'
    const md = [
      '# Heading ![title-img](https://example.com/title.png)',
      '',
      'Inline ![shot](https://example.com/a.png), empty ![](https://example.com/b.png),',
      'badge [![build](https://example.com/badge.svg)](https://example.com/ci),',
      'nested ![![inner](https://example.com/in.png)](https://example.com/out.png),',
      'double !![bang](https://example.com/bang.png),',
      'ref ![diagram][ref-img], invalid ![bad](kettu://diagram/flow),',
      `and inline diagram ![Flow](${validDiagram}) here.`,
      '',
      `![Standalone Flow](${validDiagram})`,
      '',
      '> ```md',
      '> ![quoted-fence](https://example.com/quoted.png)',
      '> ```',
      '',
      '    ![indented-code](https://example.com/indented.png)',
      '',
      '[ref-img]: https://example.com/ref.png',
    ].join('\n')

    const converted = markdownImagesToLinks(md)
    expect(converted).toContain('# Heading [title-img](https://example.com/title.png)')
    expect(converted).toContain('[shot](https://example.com/a.png)')
    expect(converted).toContain('[https://example.com/b.png](https://example.com/b.png)')
    expect(converted).toContain('[build](https://example.com/ci)')
    expect(converted).toContain('[inner](https://example.com/out.png)')
    expect(converted).toContain('[bang](https://example.com/bang.png)')
    expect(converted).toContain('[diagram][ref-img]')
    expect(converted).toContain('[bad](kettu://diagram/flow)')
    expect(converted).toContain(`and inline diagram [Flow](${validDiagram}) here.`)
    expect(converted).toContain(`![Standalone Flow](${validDiagram})`)
    expect(converted).toContain('> ![quoted-fence](https://example.com/quoted.png)')
    expect(converted).toContain('    ![indented-code](https://example.com/indented.png)')
    expect(markdownImages(converted)).toEqual([{ target: validDiagram, line: 10 }])
    expect(
      markdownDiagramRefs(converted).every((entry) => entry.ref !== null && entry.standalone),
    ).toBe(true)

    const titledCard = parseReplyCard(
      'points',
      'title: ![icon](https://example.com/icon.png) Notes\n- !![a](https://example.com/a.png)',
      true,
    )
    const doc = cardToArtifact(titledCard)
    expect(doc.type).toBe('document')
    expect(markdownImages(doc.content)).toEqual([])
    expect(markdownDiagramRefs(doc.content)).toEqual([])
  })

  it('keeps empty headers blank, preserves 15-digit percentages, avoids spread stack overflow, and clamps emoji titles safely', () => {
    const structured = cardToArtifact(
      {
        type: 'table',
        set: {},
        outs: [],
        head: ['', 'Rate', 'Raw'],
        rows: [
          ['-', '12.3456789012345%', '`\\d+`'],
          ['--', '0.125%', 'a\\|b'],
        ],
        raw: null,
        text: null,
        done: true,
      },
      '🚀'.repeat(210),
    )
    expect(structured.type).toBe('sheet')
    expect(structured.title.length).toBeLessThanOrEqual(ARTIFACT_TITLE_CHARS)
    expect(structured.title.isWellFormed()).toBe(true)
    const parsed = parseWorkbook(structured.content)
    if ('problems' in parsed) throw new Error(parsed.problems.join('; '))
    const { cells } = parsed.book.sheets[0]!
    expect(cells.A1).toBeUndefined()
    expect(cells.B1).toEqual({ v: 'Rate', s: 'head' })
    expect(cells.A2).toBe('-')
    expect(cells.B2).toEqual({ v: 0.123456789012345, s: 'percent' })
    expect(cells.C2).toBe('`\\d+`')
    expect(cells.C3).toBe('a\\|b')

    expect(replyTableMarkdown(['', 'Col'], [['`\\d+`', 'a\\|b']])).toBe(
      '|  | Col |\n|---|---|\n| `\\d+` | a\\\\\\|b |',
    )

    const tallCard = cardToArtifact({
      type: 'table',
      set: { title: 'Tall export' },
      outs: [],
      head: ['Row'],
      rows: Array.from({ length: 70_000 }, (_, i) => [`r${i}`]),
      raw: null,
      text: null,
      done: true,
    })
    expect(tallCard.type).toBe('document')
    expect(tallCard.content).toContain('| r69999 |')

    const wideEmptyHeadChart = cardToArtifact({
      type: 'chart',
      set: { title: 'Wide unnamed chart' },
      outs: [],
      head: Array.from({ length: SHEET_LIMITS.columns + 1 }, () => ''),
      rows: [
        Array.from({ length: SHEET_LIMITS.columns + 1 }, (_, i) => (i === 0 ? 'Row' : `${i}`)),
      ],
      raw: null,
      text: null,
      done: true,
    })
    expect(wideEmptyHeadChart.type).toBe('document')
    expect(wideEmptyHeadChart.content).toContain('|---|---|')
    expect(wideEmptyHeadChart.content).toContain(`| ${SHEET_LIMITS.columns} |`)

    const blankTable = cardToArtifact({
      type: 'table',
      set: { title: 'Empty grid' },
      outs: [],
      head: ['', '  '],
      rows: [['', '']],
      raw: null,
      text: null,
      done: true,
    })
    expect(blankTable.type).toBe('document')
  })
})
