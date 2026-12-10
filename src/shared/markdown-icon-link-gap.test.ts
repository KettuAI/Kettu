import { describe, expect, it } from 'vitest'
import { isIconGapAdjacentChar, rehypeIconLinkGaps, type HastNode } from './markdown-icon-link-gap'

const text = (value: string): HastNode => ({ type: 'text', value })

const el = (
  tagName: string,
  children: HastNode[] = [],
  properties: Record<string, unknown> = {},
): HastNode => ({
  type: 'element',
  tagName,
  properties,
  children,
})

const link = (label: string | HastNode[], href = 'https://example.com'): HastNode =>
  el('a', typeof label === 'string' ? [text(label)] : label, { href })

const root = (...children: HastNode[]): HastNode => ({ type: 'root', children })

function run(tree: HastNode): HastNode {
  rehypeIconLinkGaps()(tree)
  return tree
}

function gapState(node: HastNode): { start: boolean; end: boolean } {
  return {
    start: node.properties?.dataIconGapStart === '',
    end: node.properties?.dataIconGapEnd === '',
  }
}

describe('isIconGapAdjacentChar', () => {
  it('matches CJK letters, ideographic numbers, and ASCII alphanumerics', () => {
    for (const ch of ['的', '补', '中', '〇', '々', '𠀀', 'あ', 'ア', '한', 'A', 'z', '0', '9']) {
      expect(isIconGapAdjacentChar(ch), JSON.stringify(ch)).toBe(true)
    }
  })

  it('excludes whitespace, punctuation, paired brackets/quotes, symbols, and emoji', () => {
    for (const ch of [
      '',
      ' ',
      '\t',
      '\n',
      '\r',
      '\u00a0',
      '\u3000',
      '\u2009',
      '\u200b',
      '（',
      '）',
      '「',
      '」',
      '『',
      '』',
      '《',
      '》',
      '〈',
      '〉',
      '【',
      '】',
      '〔',
      '〕',
      '“',
      '”',
      '‘',
      '’',
      '(',
      ')',
      '[',
      ']',
      '{',
      '}',
      '<',
      '>',
      '"',
      "'",
      '`',
      '，',
      '。',
      '、',
      '：',
      '；',
      '？',
      '！',
      '—',
      '…',
      '·',
      '～',
      ',',
      '.',
      ':',
      ';',
      '?',
      '!',
      '/',
      '\\',
      '-',
      '_',
      '|',
      '+',
      '=',
      '@',
      '#',
      '$',
      '%',
      '&',
      '*',
      '~',
      '^',
      '⺀',
      'ー',
      '・',
      '👉',
      '🎉',
    ]) {
      expect(isIconGapAdjacentChar(ch), JSON.stringify(ch)).toBe(false)
    }
  })
})

describe('rehypeIconLinkGaps (#4083)', () => {
  it('marks only links directly adjacent to CJK characters in mixed prose', () => {
    const issueRef = link('#3558', 'https://github.com/KettuAI/Kettu/issues/3558')
    const commentLink = link('后续细节反馈评论', 'https://github.com/KettuAI/Kettu/issues/3558#c1')
    const readmeLink = link('README.md', '#local:README.md')
    const tree = root(
      el('p', [
        text('已将 '),
        issueRef,
        text(' 的'),
        commentLink,
        text('补记到 '),
        readmeLink,
        text(' 中'),
      ]),
    )

    run(tree)

    expect(gapState(issueRef)).toEqual({ start: false, end: false })
    expect(gapState(commentLink)).toEqual({ start: true, end: true })
    expect(gapState(readmeLink)).toEqual({ start: false, end: false })
  })

  it('handles start-only, end-only, block-start, block-end, and standalone links', () => {
    const atStart = link('说明文档')
    const atEnd = link('说明文档')
    const alone = link('说明文档')
    const both = link('说明文档')

    run(
      root(
        el('p', [atStart, text('后接汉字')]),
        el('p', [text('前接汉字'), atEnd]),
        el('p', [alone]),
        el('p', [text('见'), both, text('中')]),
      ),
    )

    expect(gapState(atStart)).toEqual({ start: false, end: true })
    expect(gapState(atEnd)).toEqual({ start: true, end: false })
    expect(gapState(alone)).toEqual({ start: false, end: false })
    expect(gapState(both)).toEqual({ start: true, end: true })
  })

  it('marks links glued to ASCII alphanumerics, Kana, Hangul, and astral CJK characters', () => {
    const alnum = link('更新日志')
    const kana = link('ガイド')
    const hangul = link('문서')
    const astral = link('扩展字')
    const spacedEn = link('docs')

    run(
      root(
        el('p', [text('v2'), alnum, text('beta')]),
        el('p', [text('の'), kana, text('ア')]),
        el('p', [text('이'), hangul, text('를')]),
        el('p', [text('𠀀'), astral, text('𠀁')]),
        el('p', [text('See '), spacedEn, text(' here')]),
      ),
    )

    expect(gapState(alnum)).toEqual({ start: true, end: true })
    expect(gapState(kana)).toEqual({ start: true, end: true })
    expect(gapState(hangul)).toEqual({ start: true, end: true })
    expect(gapState(astral)).toEqual({ start: true, end: true })
    expect(gapState(spacedEn)).toEqual({ start: false, end: false })
  })

  it('never marks links adjacent to whitespace, Chinese/English punctuation, or paired brackets/quotes', () => {
    const pairs: Array<[string, string]> = [
      [' ', ' '],
      ['\t', '\n'],
      ['\u3000', '\u00a0'],
      ['（', '）'],
      ['「', '」'],
      ['『', '』'],
      ['《', '》'],
      ['“', '”'],
      ['【', '】'],
      ['(', ')'],
      ['[', ']'],
      ['{', '}'],
      ['"', '"'],
      ["'", "'"],
      ['，', '。'],
      ['、', '：'],
      ['：', '；'],
      ['/', '？'],
      ['-', '!'],
      [',', '.'],
    ]

    for (const [before, after] of pairs) {
      const a = link('链接')
      run(root(el('p', [text(`前${before}`), a, text(`${after}后`)])))
      expect(gapState(a), `${JSON.stringify(before)}..${JSON.stringify(after)}`).toEqual({
        start: false,
        end: false,
      })
    }
  })

  it('inspects adjacent inline formatting siblings and links nested inside inline formatting', () => {
    const betweenFormatted = link('链接')
    const betweenPunctFormatted = link('链接')
    const betweenSpacedFormatted = link('链接')
    const betweenCode = link('链接')
    const afterCallCode = link('链接')
    const insideStrong = link('文档')
    const insideStrongParen = link('文档')
    const insideEm = link('链接')

    run(
      root(
        el('p', [el('strong', [text('重要')]), betweenFormatted, el('em', [text('说明')])]),
        el('p', [el('strong', [text('重要：')]), betweenPunctFormatted, el('em', [text('。')])]),
        el('p', [el('strong', [text('重要 ')]), betweenSpacedFormatted, el('em', [text(' 说明')])]),
        el('p', [el('code', [text('foo')]), betweenCode, el('code', [text('bar')])]),
        el('p', [el('code', [text('foo()')]), afterCallCode]),
        el('p', [text('查看'), el('strong', [insideStrong]), text('即可')]),
        el('p', [text('（'), el('strong', [insideStrongParen]), text('）')]),
        el('p', [el('em', [text('前缀'), insideEm]), text('后缀')]),
      ),
    )

    expect(gapState(betweenFormatted)).toEqual({ start: true, end: true })
    expect(gapState(betweenPunctFormatted)).toEqual({ start: false, end: false })
    expect(gapState(betweenSpacedFormatted)).toEqual({ start: false, end: false })
    expect(gapState(betweenCode)).toEqual({ start: true, end: true })
    expect(gapState(afterCallCode)).toEqual({ start: false, end: false })
    expect(gapState(insideStrong)).toEqual({ start: true, end: true })
    expect(gapState(insideStrongParen)).toEqual({ start: false, end: false })
    expect(gapState(insideEm)).toEqual({ start: true, end: true })
  })

  it('avoids double gaps between consecutive adjacent links while still separating icons', () => {
    const first = link('文档一', 'https://a.example')
    const second = link('文档二', 'https://b.example')
    const punctFirst = link('(注)', 'https://a.example')
    const afterPunctFirst = link('说明', 'https://b.example')
    const imgFirst = link([text('图'), el('img', [], { src: 'x.png' })], 'https://a.example')
    const afterImgFirst = link('说明', 'https://b.example')
    const leftLink = link('文档一', 'https://a.example')
    const rightLink = link('文档二', 'https://b.example')

    run(
      root(
        el('p', [first, second]),
        el('p', [punctFirst, afterPunctFirst]),
        el('p', [imgFirst, afterImgFirst]),
        el('p', [leftLink, text('和'), rightLink]),
      ),
    )

    expect(gapState(first)).toEqual({ start: false, end: false })
    expect(gapState(second)).toEqual({ start: true, end: false })
    expect(gapState(punctFirst)).toEqual({ start: false, end: false })
    expect(gapState(afterPunctFirst)).toEqual({ start: false, end: false })
    expect(gapState(afterImgFirst)).toEqual({ start: false, end: false })
    expect(gapState(leftLink)).toEqual({ start: false, end: true })
    expect(gapState(rightLink)).toEqual({ start: true, end: false })
  })

  it('stops adjacency at hard inline/block boundaries such as br, img, input, and nested lists', () => {
    const afterBr = link('新行链接')
    const beforeBr = link('行尾链接')
    const afterImg = link('图后链接')
    const afterCheckbox = link('任务链接')
    const beforeNestedUl = link('父项链接')
    const insideNestedLi = link('子项链接')

    run(
      root(
        el('p', [text('前文'), el('br'), afterBr]),
        el('p', [beforeBr, el('br'), text('后文')]),
        el('p', [text('前文'), el('img', [], { src: 'a.png' }), afterImg]),
        el('li', [el('input', [], { type: 'checkbox' }), afterCheckbox, text('详情')]),
        el('li', [
          text('前缀'),
          beforeNestedUl,
          el('ul', [el('li', [insideNestedLi, text('后缀')])]),
        ]),
      ),
    )

    expect(gapState(afterBr)).toEqual({ start: false, end: false })
    expect(gapState(beforeBr)).toEqual({ start: false, end: false })
    expect(gapState(afterImg)).toEqual({ start: false, end: false })
    expect(gapState(afterCheckbox)).toEqual({ start: false, end: true })
    expect(gapState(beforeNestedUl)).toEqual({ start: true, end: false })
    expect(gapState(insideNestedLi)).toEqual({ start: false, end: true })
  })

  it('handles all prose block containers and ignores skipped subtrees and root-level anchors', () => {
    const blocks = [
      'p',
      'li',
      'td',
      'th',
      'blockquote',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'dd',
      'dt',
      'figcaption',
      'summary',
      'div',
    ]
    for (const tag of blocks) {
      const a = link('链接')
      run(root(el(tag, [text('前'), a, text('后')])))
      expect(gapState(a), tag).toEqual({ start: true, end: true })
    }

    const quotedP = link('引用链接')
    const inPre = link('代码链接')
    const inSvg = link('矢量链接')
    const atRoot = link('顶层链接')

    run(
      root(
        el('blockquote', [el('p', [text('见'), quotedP, text('中')])]),
        el('pre', [el('code', [text('前'), inPre, text('后')])]),
        el('svg', [el('p', [text('前'), inSvg, text('后')])]),
        text('前'),
        atRoot,
        text('后'),
      ),
    )

    expect(gapState(quotedP)).toEqual({ start: true, end: true })
    expect(gapState(inPre)).toEqual({ start: false, end: false })
    expect(gapState(inSvg)).toEqual({ start: false, end: false })
    expect(gapState(atRoot)).toEqual({ start: false, end: false })
  })

  it('ignores empty text nodes and empty spans while respecting whitespace-only spans', () => {
    const afterEmpty = link('链接')
    const afterWhitespaceSpan = link('链接')

    run(
      root(
        el('p', [text('前'), text(''), el('span', []), afterEmpty, el('span', []), text('后')]),
        el('p', [
          text('前'),
          el('span', [text(' ')]),
          afterWhitespaceSpan,
          el('span', [text(' ')]),
        ]),
      ),
    )

    expect(gapState(afterEmpty)).toEqual({ start: true, end: true })
    expect(gapState(afterWhitespaceSpan)).toEqual({ start: false, end: false })
  })

  it('does not mutate text nodes, child arrays, or unrelated anchor properties', () => {
    const before = text('前文')
    const after = text('后文')
    const a = el('a', [text('说明文档')], { href: 'https://example.com', title: 'docs' })
    const p = el('p', [before, a, after])

    run(root(p))

    expect(before.value).toBe('前文')
    expect(after.value).toBe('后文')
    expect(p.children).toEqual([before, a, after])
    expect(a.children).toEqual([text('说明文档')])
    expect(a.properties).toEqual({
      href: 'https://example.com',
      title: 'docs',
      dataIconGapStart: '',
      dataIconGapEnd: '',
    })
  })
})
