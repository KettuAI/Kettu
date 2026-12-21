import { createRequire } from 'node:module'
import remarkMath from 'remark-math'
import { defaultRemarkPlugins } from 'streamdown'
import { describe, expect, it } from 'vitest'
import { replyMath, restoreTableMathPipes } from '../renderer/src/features/session/markdown/maths'
import { preprocessMarkdown } from '../renderer/src/features/session/markdown/preprocess'
import {
  renderTex,
  validateDisplayTex,
} from '../renderer/src/features/session/markdown/tex-validate'
import {
  countTableRowCells,
  isTableDelimiterRow,
  maskTableMathPipes,
  maskTableMathPipesIncremental,
  splitClosedHtmlBeforeTable,
  TABLE_MATH_PIPE_MASK,
} from './markdown-table-math'

interface MdastNode {
  type: string
  value?: string
  children?: MdastNode[]
  data?: {
    hChildren?: Array<{ type?: string; value?: string }>
  }
}

interface UnifiedProcessor {
  use(plugin: unknown, ...args: unknown[]): UnifiedProcessor
  parse(input: string): MdastNode
  runSync(tree: MdastNode): MdastNode
}

const requireFromStreamdown = createRequire(import.meta.resolve('streamdown'))
const { unified } = requireFromStreamdown('unified') as { unified(): UnifiedProcessor }
const remarkParse = requireFromStreamdown('remark-parse') as { default?: unknown } | unknown
const remarkParsePlugin =
  typeof remarkParse === 'function' ? remarkParse : (remarkParse as { default: unknown }).default

const gfmEntry = defaultRemarkPlugins.gfm
const gfmPlugin = Array.isArray(gfmEntry) ? gfmEntry[0] : gfmEntry

function parseSessionMarkdown(markdown: string): MdastNode {
  const preprocessed = preprocessMarkdown(markdown, false, undefined, false, validateDisplayTex)
  const processor = unified()
    .use(remarkParsePlugin)
    .use(gfmPlugin, { singleTilde: false })
    .use(remarkMath, { singleDollarTextMath: false })
    .use(replyMath)
    .use(restoreTableMathPipes)
  const tree = processor.parse(preprocessed.output)
  return processor.runSync(tree)
}

function collectMdastInlineMath(
  node: MdastNode,
  out: Array<{ value: string; hValue: string | undefined }> = [],
): Array<{ value: string; hValue: string | undefined }> {
  if (node.type === 'inlineMath') {
    out.push({
      value: node.value ?? '',
      hValue: node.data?.hChildren?.[0]?.value,
    })
  }
  for (const child of node.children ?? []) collectMdastInlineMath(child, out)
  return out
}

function mdastText(node: MdastNode): string {
  if (typeof node.value === 'string') return node.value
  return (node.children ?? []).map(mdastText).join('')
}

function containsMaskInMdast(node: MdastNode): boolean {
  if (typeof node.value === 'string' && node.value.includes(TABLE_MATH_PIPE_MASK)) return true
  if (
    node.data?.hChildren?.some(
      (c) => typeof c.value === 'string' && c.value.includes(TABLE_MATH_PIPE_MASK),
    )
  ) {
    return true
  }
  return (node.children ?? []).some(containsMaskInMdast)
}

const ISSUE_6470_REPRODUCER_TABLE = [
  '| \u5bf9\u6bd4 | \u6b63\u4ea4\u53d8\u6362 | \u9149\u53d8\u6362 |',
  '|---|---|---|',
  '| \u6240\u5728\u7a7a\u95f4 | \u6b27\u6c0f\u7a7a\u95f4\uff08\u5b9e\u6570\uff09 | \u9149\u7a7a\u95f4\uff08\u590d\u6570\uff09 |',
  '| \u5b9a\u4e49 | $(T\\alpha,T\\beta)=(\\alpha,\\beta)$ | $(T\\alpha,T\\beta)=(\\alpha,\\beta)$ |',
  '| \u77e9\u9635\u6761\u4ef6\uff08\u6807\u51c6\u6b63\u4ea4\u57fa\u4e0b\uff09 | $A^TA=I$ | $A^HA=I$ |',
  '| \u9006\u77e9\u9635 | $A^{-1}=A^T$ | $A^{-1}=A^H$ |',
  '| \u884c\u5217\u5f0f | $\\det A=\\pm1$ | $|\\det A|=1$ |',
  '| \u7279\u5f81\u503c | $|\\lambda|=1$ | $|\\lambda|=1$ |',
].join('\n')

const ISSUE_6470_WIDE_TABLE = [
  '| \u8fb9\u754c\u529f\u80fd\u7ec4 | Zone ID | Fluent \u8fb9\u754c\u540d\u79f0 | \u90bb\u63a5\u533a | \u7f51\u683c\u9762\u6570 | \u9762\u79ef / $\\mathrm{m^2}$ | \u8fde\u7eed\u76f8\u70ed/\u52a8\u8fb9\u754c | \u84b8\u53d1/\u6c14\u76f8\u6e90\u89d2\u8272 | DPM \u8fb9\u754c\u884c\u4e3a | \u5f52\u6863\u7edf\u8ba1\u951a\u70b9 |',
  '| :--- | :---: | :--- | :---: | :---: | :---: | :--- | :--- | :--- | :--- |',
  '| **\u8fd0\u52a8\u5e26\u94a2** | `2` | `strip-wall:002` | `air 76` | 98,092\uff08\u4e0a 48,778 / \u4e0b 49,314\uff09 | 26.9676\uff08\u4e0a 13.4723 / \u4e0b 13.4953\uff09 | \u6052\u6e29 $760\\ \\mathrm{K}$\uff1b\u52a8\u58c1 $-V_s\\hat{\\mathbf{e}}_s$ | \u65e0\u84b8\u53d1 | \u7194\u70b9 + TN \u9ecf\u9644/\u53cd\u5f39 | `strip-2`\uff08\u6309 $n$ \u7b26\u53f7\u62c6\u4e0a\u4e0b\u8868\u9762\uff09 |',
  '| **\u7089\u9f3b\u58c1\u4e2d/\u4e0b\u6bb5** | `81`, `82` | `snout-middle-wall`, `snout-down-wall` | `air 76` | 84,372 / 18,204 | 28.9843 / 4.1617 | \u7edd\u70ed\uff08$q = 0$\uff09 | \u65e0\u84b8\u53d1 | \u7194\u70b9 + TN \u9ecf\u9644/\u53cd\u5f39 | \u5408\u5e76\u69fd `snout-81+82`\uff08\u6309\u9ad8\u7a0b $z$ \u7edf\u8ba1\uff09 |',
  '| **\u7089\u9f3b\u8fd1\u6db2\u9762\u4fa7\u58c1** | `83` | `snout-wall` | `air 76` | 43,554 | 3.1724 | \u7edd\u70ed\uff08$q = 0$\uff09 | \u65e0\u84b8\u53d1 | \u7194\u70b9 + TN \u9ecf\u9644/\u53cd\u5f39 | `snout-83` \u72ec\u7acb\u7edf\u8ba1\u69fd |',
].join('\n')

describe('issue #6470 reproducers (inline math pipes in GFM tables, tags, and HTML-captioned tables)', () => {
  it('parses the exact #6470 orthogonal/unitary comparison table with $|\\det A|=1$ and $|\\lambda|=1$ in session Markdown', () => {
    const tree = parseSessionMarkdown(ISSUE_6470_REPRODUCER_TABLE)
    expect(containsMaskInMdast(tree)).toBe(false)
    expect(tree.children).toHaveLength(1)
    const table = tree.children![0]!
    expect(table.type).toBe('table')
    const rows = table.children ?? []
    expect(rows).toHaveLength(7)
    for (const row of rows) {
      expect(row.children).toHaveLength(3)
    }

    const detRow = rows[5]!
    const detMath2 = collectMdastInlineMath(detRow.children![1]!)
    const detMath3 = collectMdastInlineMath(detRow.children![2]!)
    expect(detMath2).toEqual([{ value: '\\det A=\\pm1', hValue: '\\det A=\\pm1' }])
    expect(detMath3).toEqual([{ value: '|\\det A|=1', hValue: '|\\det A|=1' }])

    const eigRow = rows[6]!
    const eigMath2 = collectMdastInlineMath(eigRow.children![1]!)
    const eigMath3 = collectMdastInlineMath(eigRow.children![2]!)
    expect(eigMath2).toEqual([{ value: '|\\lambda|=1', hValue: '|\\lambda|=1' }])
    expect(eigMath3).toEqual([{ value: '|\\lambda|=1', hValue: '|\\lambda|=1' }])

    for (const m of collectMdastInlineMath(table)) {
      expect(renderTex(m.value, false).ok).toBe(true)
    }
  })

  it('renders the #6470 \\tag{2-2} display equation cleanly in KaTeX with a .tag label', () => {
    const tex =
      '\\hat{\\mathbf{e}}_x = (1,\\ 0,\\ 0), \\qquad \\hat{\\mathbf{e}}_s = (0,\\ -0.551905,\\ 0.833907), \\qquad \\hat{\\mathbf{e}}_n = (0,\\ 0.833907,\\ 0.551905) \\tag{2-2}'
    const rendered = renderTex(tex, true)
    expect(rendered.ok).toBe(true)
    if (rendered.ok) {
      expect(rendered.html).toContain('class="tag"')
      expect(rendered.html).toContain('2-2')
    }
  })

  it('parses the #6470 wide 10-column table even when immediately preceded by a closed HTML caption without a blank line', () => {
    const captioned = `<p align="center">\u8868 2-1 \u5168\u8ba1\u7b97\u57df\u7f51\u683c\u5206\u533a\u603b\u8868</p>\n${ISSUE_6470_WIDE_TABLE}`

    const tree = parseSessionMarkdown(captioned)
    expect(tree.children?.map((c) => c.type)).toEqual(['html', 'table'])
    const table = tree.children![1]!
    expect(table.children).toHaveLength(4)
    for (const row of table.children ?? []) {
      expect(row.children).toHaveLength(10)
    }
    const maths = collectMdastInlineMath(table).map((m) => m.value)
    expect(maths).toEqual([
      '\\mathrm{m^2}',
      '760\\ \\mathrm{K}',
      '-V_s\\hat{\\mathbf{e}}_s',
      'n',
      'q = 0',
      'z',
      'q = 0',
    ])
  })
})

describe('inline math with pipes across delimiters, layouts, and LaTeX constructs', () => {
  it('supports $...$, $$...$$, \\(...\\), \\[...\\], norms \\|, \\left|\\right|, array{c|c}, and \\\\|', () => {
    const md = [
      '| Case | Formula |',
      '| --- | --- |',
      '| double bar | $||x||=1$ |',
      '| left-right | $\\left| \\frac{a}{b} \\right| = 1$ |',
      '| conditional | $P(A|B) = \\frac{P(A \\cap B)}{P(B)}$ |',
      '| set builder | $\\{x | x > 0\\}$ |',
      '| array divider | $\\begin{array}{c|c} a & b \\end{array}$ |',
      '| newline before pipe | $\\begin{matrix} a \\\\|b| \\end{matrix}$ |',
      '| norm preserved | $\\|x\\|_2 + |y| = 1$ |',
      '| escaped dollar inside | $\\$5 + |x| = 1$ |',
      '| double dollar inline | $$|\\det A|=1$$ |',
      '| backslash paren | \\(|\\lambda|=1\\) |',
      '| backslash bracket | \\[|\\det A|=1\\] |',
      '| multiple in one cell | $|x| < 1$ and $|y| < 1$ |',
    ].join('\n')

    const tree = parseSessionMarkdown(md)
    expect(containsMaskInMdast(tree)).toBe(false)
    const table = tree.children![0]!
    expect(table.type).toBe('table')
    const rows = table.children ?? []
    expect(rows).toHaveLength(13)
    for (const row of rows) {
      expect(row.children).toHaveLength(2)
    }

    const expectedFormulas = [
      ['||x||=1'],
      ['\\left| \\frac{a}{b} \\right| = 1'],
      ['P(A|B) = \\frac{P(A \\cap B)}{P(B)}'],
      ['\\{x | x > 0\\}'],
      ['\\begin{array}{c|c} a & b \\end{array}'],
      ['\\begin{matrix} a \\\\|b| \\end{matrix}'],
      ['\\|x\\|_2 + |y| = 1'],
      ['\\$5 + |x| = 1'],
      ['|\\det A|=1'],
      ['|\\lambda|=1'],
      ['|\\det A|=1'],
      ['|x| < 1', '|y| < 1'],
    ]

    expectedFormulas.forEach((expected, idx) => {
      const cell = rows[idx + 1]!.children![1]!
      const found = collectMdastInlineMath(cell).map((m) => m.value)
      expect(found).toEqual(expected)
      for (const tex of found) {
        expect(renderTex(tex, false).ok).toBe(true)
      }
    })
  })

  it('supports math pipes in table header rows, outer-pipe-less tables, blockquoted tables, and sparse rows', () => {
    const headerPipe = ['| $|x|$ | $y$ |', '|---|---|', '| $|\\lambda|=1$ | 2 |'].join('\n')
    const headerTree = parseSessionMarkdown(headerPipe)
    expect(headerTree.children?.[0]?.type).toBe('table')
    expect(headerTree.children?.[0]?.children?.[0]?.children).toHaveLength(2)
    expect(
      collectMdastInlineMath(headerTree.children![0]!.children![0]!.children![0]!)[0]?.value,
    ).toBe('|x|')

    const noOuterPipes = [
      'Formula | Meaning',
      '--- | ---',
      '$|\\det A|=1$ | Unitary',
      '$2 | 6$ | 2 divides 6',
    ].join('\n')
    const noOuterTree = parseSessionMarkdown(noOuterPipes)
    expect(noOuterTree.children?.[0]?.type).toBe('table')
    expect(noOuterTree.children?.[0]?.children).toHaveLength(3)
    expect(
      collectMdastInlineMath(noOuterTree.children![0]!.children![1]!.children![0]!)[0]?.value,
    ).toBe('|\\det A|=1')
    expect(
      collectMdastInlineMath(noOuterTree.children![0]!.children![2]!.children![0]!)[0]?.value,
    ).toBe('2 | 6')

    const quoted = ['> | A | B |', '> |---|---|', '> | $|\\lambda|=1$ | $|\\det A|=1$ |'].join('\n')
    const quotedTree = parseSessionMarkdown(quoted)
    expect(quotedTree.children?.[0]?.type).toBe('blockquote')
    const quotedTable = quotedTree.children?.[0]?.children?.[0]
    expect(quotedTable?.type).toBe('table')
    expect(collectMdastInlineMath(quotedTable!).map((m) => m.value)).toEqual([
      '|\\lambda|=1',
      '|\\det A|=1',
    ])

    const sparse = ['| A | B | C | D |', '|---|---|---|---|', '| Row | $|\\lambda|=1$ |'].join('\n')
    const sparseTree = parseSessionMarkdown(sparse)
    expect(sparseTree.children?.[0]?.type).toBe('table')
    const sparseRow = sparseTree.children![0]!.children![1]!
    expect(collectMdastInlineMath(sparseRow.children![1]!)[0]?.value).toBe('|\\lambda|=1')
  })
})

describe('negative cases: standard tables, code spans/fences, currency $, and escaped \\| stay intact', () => {
  it('preserves currency literals across cells without merging columns', () => {
    const md = [
      '| Col 1 | Col 2 | Col 3 |',
      '|---|---|---|',
      '| $5 | $10 | $20 |',
      '| $5 | $x$ | $y$ |',
      '| $5|$x$ | ok |',
      '| $5 | 100$ | $|x|=1$ |',
      '| \\$5 | $|\\lambda|=1$ | ok |',
    ].join('\n')

    const tree = parseSessionMarkdown(md)
    expect(containsMaskInMdast(tree)).toBe(false)
    const rows = tree.children![0]!.children!
    expect(rows).toHaveLength(6)

    // Row 1: $5 | $10 | $20 -> plain currency text, no math.
    expect(collectMdastInlineMath(rows[1]!)).toEqual([])
    expect(rows[1]!.children!.map(mdastText)).toEqual(['$5', '$10', '$20'])

    // Row 2: $5 | $x$ | $y$ -> currency in col 1, math in cols 2-3.
    expect(mdastText(rows[2]!.children![0]!)).toBe('$5')
    expect(collectMdastInlineMath(rows[2]!.children![1]!).map((m) => m.value)).toEqual(['x'])
    expect(collectMdastInlineMath(rows[2]!.children![2]!).map((m) => m.value)).toEqual(['y'])

    // Row 3: $5|$x$ | ok -> no space after pipe must not steal $x$'s opening $.
    expect(mdastText(rows[3]!.children![0]!)).toBe('$5')
    expect(collectMdastInlineMath(rows[3]!.children![1]!).map((m) => m.value)).toEqual(['x'])
    expect(mdastText(rows[3]!.children![2]!)).toBe('ok')

    // Row 4: $5 | 100$ | $|x|=1$ -> currency pair untouched, real math pipe masked.
    expect(mdastText(rows[4]!.children![0]!)).toBe('$5')
    expect(mdastText(rows[4]!.children![1]!)).toBe('100$')
    expect(collectMdastInlineMath(rows[4]!.children![2]!).map((m) => m.value)).toEqual(['|x|=1'])

    // Row 5: \$5 | $|\lambda|=1$ | ok -> escaped dollar does not open math.
    expect(mdastText(rows[5]!.children![0]!)).toBe('$5')
    expect(collectMdastInlineMath(rows[5]!.children![1]!).map((m) => m.value)).toEqual([
      '|\\lambda|=1',
    ])

    // 2-column US/EU currency table stays 2 separate cells.
    const twoColCurrency = ['| US | EU |', '|---|---|', '| $5 | 100$ |'].join('\n')
    const twoColTree = parseSessionMarkdown(twoColCurrency)
    expect(collectMdastInlineMath(twoColTree)).toEqual([])
    expect(twoColTree.children![0]!.children![1]!.children!.map(mdastText)).toEqual(['$5', '100$'])
  })

  it('preserves escaped \\| outside math, inline code spans, fenced/indented code blocks, and prose outside tables', () => {
    const escapedAndCode = [
      '| Case | Value |',
      '|---|---|',
      '| escaped pipe | a \\| b |',
      '| code with dollar | `cost $5` |',
      '| code then math | `price $5` and $|x|=1$ |',
      '| escaped pipe in code | `a\\|b` |',
    ].join('\n')

    const tree = parseSessionMarkdown(escapedAndCode)
    const rows = tree.children![0]!.children!
    expect(mdastText(rows[1]!.children![1]!)).toBe('a | b')
    expect(collectMdastInlineMath(rows[2]!)).toEqual([])
    expect(collectMdastInlineMath(rows[3]!.children![1]!).map((m) => m.value)).toEqual(['|x|=1'])
    expect(mdastText(rows[4]!.children![1]!)).toBe('a|b')

    // Protected regions stay byte-for-byte untouched by maskTableMathPipes.
    const protectedSamples = [
      ['```markdown', '| a | b |', '|---|---|', '| $|x|=1$ | 2 |', '```'].join('\n'),
      ['~~~md', '| a | b |', '|---|---|', '| $|x|=1$ | 2 |', '~~~'].join('\n'),
      ['    | a | b |', '    |---|---|', '    | $|x|=1$ | 2 |'].join('\n'),
      ['$$', '| a | b |', '|---|---|', '| $|x|=1$ | 2 |', '$$'].join('\n'),
      ['<!--', '| a | b |', '|---|---|', '| $|x|=1$ | 2 |', '-->'].join('\n'),
      ['<pre>', '| a | b |', '|---|---|', '| $|x|=1$ | 2 |', '</pre>'].join('\n'),
      'Plain text $|x|=1$ | $|y|=1$ outside any table.',
      '| a | b |\n|---|---|\n| plain | cell |',
    ]
    for (const sample of protectedSamples) {
      expect(maskTableMathPipes(sample)).toBe(sample)
    }

    // Unclosed HTML wrapper is not falsely split before a table.
    const openDiv = ['<div align="center">', '| a | b |', '|---|---|', '| 1 | 2 |', '</div>'].join(
      '\n',
    )
    expect(splitClosedHtmlBeforeTable(openDiv)).toBeNull()

    // Input already containing the noncharacter mask fails closed without corrupting it.
    const withLiteralMask = `| a | b |\n|---|---|\n| ${TABLE_MATH_PIPE_MASK} $|x|=1$ | 2 |`
    expect(maskTableMathPipes(withLiteralMask)).toBe(withLiteralMask)
  })

  it('validates delimiter row and cell counting helpers', () => {
    expect(isTableDelimiterRow('|---|---|---|')).toBe(3)
    expect(isTableDelimiterRow('| :--- | :---: | ---: |')).toBe(3)
    expect(isTableDelimiterRow('--- | ---')).toBe(2)
    expect(isTableDelimiterRow('---')).toBeNull()
    expect(isTableDelimiterRow('    |---|---|')).toBeNull()
    expect(countTableRowCells('| a | b | c |')).toBe(3)
    expect(countTableRowCells('| a \\| b | c |')).toBe(2)
    expect(countTableRowCells('| a \\\\| c |')).toBe(2)
    expect(countTableRowCells('|')).toBe(0)
  })
})

describe('streaming incremental equivalence for maskTableMathPipesIncremental', () => {
  it('matches one-shot maskTableMathPipes when fed character-by-character and in chunks', () => {
    const doc = [
      'Intro paragraph.',
      '',
      ISSUE_6470_REPRODUCER_TABLE,
      '',
      '<center>\u8868 1 \u6807\u9898</center>',
      '| $|x|$ | $y$ |',
      '|---|---|',
      '| $|\\lambda|=1$ | 2 |',
      '',
      'Outro.',
    ].join('\n')

    const expected = maskTableMathPipes(doc)

    // Character-by-character streaming.
    let state = maskTableMathPipesIncremental('', true)
    for (let i = 1; i <= doc.length; i++) {
      state = maskTableMathPipesIncremental(doc.slice(0, i), true, state, true)
    }
    const finalChar = maskTableMathPipesIncremental(doc, false, state, true)
    expect(finalChar.output).toBe(expected)

    // Chunked streaming through preprocessMarkdown.
    let pre = preprocessMarkdown('', true, undefined, false, validateDisplayTex)
    for (let i = 7; i < doc.length; i += 7) {
      pre = preprocessMarkdown(doc.slice(0, i), true, pre, true, validateDisplayTex)
    }
    const finalPre = preprocessMarkdown(doc, false, pre, true, validateDisplayTex)
    const oneShotPre = preprocessMarkdown(doc, false, undefined, false, validateDisplayTex)
    expect(finalPre.output).toBe(oneShotPre.output)
  })

  it('handles untrusted mid-text rewrites without serving stale settled prefixes', () => {
    const base = `Intro\n\n${ISSUE_6470_REPRODUCER_TABLE}\n\nTail\n`
    const s1 = maskTableMathPipesIncremental(base, true)
    const rewritten = base.replace('Intro', 'UPDATED') + 'more\n'
    const s2 = maskTableMathPipesIncremental(rewritten, false, s1, false)
    expect(s2.output).toBe(maskTableMathPipes(rewritten))
    expect(s2.output).toContain('UPDATED')
    expect(s2.output).not.toContain('Intro')
  })
})
