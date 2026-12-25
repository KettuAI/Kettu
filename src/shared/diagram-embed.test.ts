import { describe, expect, it } from 'vitest'
import { blockTag } from './artifact-document-anchors'
import { deckDiagramRefs, parseDeck } from './artifact-slides'
import {
  DIAGRAM_STARTERS,
  diagramFallbackCopy,
  diagramRefKey,
  diagramRefUrl,
  formatDiagramMarkdown,
  markdownDiagramRefs,
  matchStandaloneDiagramLine,
  parseDiagramRef,
  rewriteMarkdownDiagramRefs,
  starterDiagram,
  uniqueMarkdownDiagramRefs,
} from './diagram-embed'
import { isPlaced } from './diagram/format'

const ID_A = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'
const ID_B = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D4'

describe('diagram reference parsing and formatting', () => {
  it('parses valid artifact and page URLs and preserves round-trip keys', () => {
    expect(parseDiagramRef(`kettu://artifact/${ID_A}`)).toEqual({ id: ID_A })
    expect(parseDiagramRef(`kettu://artifact/${ID_A}/page/refund-flow`)).toEqual({
      id: ID_A,
      page: 'refund-flow',
    })
    expect(parseDiagramRef(`kettu://artifact/${ID_A}/page/step_1`)).toEqual({
      id: ID_A,
      page: 'step_1',
    })
    expect(diagramRefUrl({ id: ID_A })).toBe(`kettu://artifact/${ID_A}`)
    expect(diagramRefUrl({ id: ID_A, page: 'refund-flow' })).toBe(
      `kettu://artifact/${ID_A}/page/refund-flow`,
    )
    expect(diagramRefKey({ id: ID_A })).toBe(ID_A)
    expect(diagramRefKey({ id: ID_A, page: 'refund' })).toBe(`${ID_A}/refund`)
  })

  it.each([
    '',
    'https://example.com/a.png',
    'kettu://artifact/not-an-id',
    `kettu://artifact/${ID_A}?foo=1`,
    `kettu://artifact/${ID_A}#hash`,
    `kettu://artifact/${ID_A}/`,
    `kettu://artifact/${ID_A}/page/`,
    `kettu://artifact/${ID_A}/page/a/b`,
    `kettu://artifact/${ID_A}/other/x`,
    `kettu://artifact/${ID_A}/page/%E0%A4%A`,
  ])('rejects malformed target %s', (bad) => {
    expect(parseDiagramRef(bad)).toBeNull()
  })

  it('finds standalone references, ignores code fences and inline code, and rewrites cleanly', () => {
    const md = [
      '# Architecture',
      '',
      `![Payment flow](kettu://artifact/${ID_A})`,
      '',
      '```mermaid',
      'flowchart LR',
      '  A --> B',
      '```',
      '',
      '```markdown',
      `![Ignored](kettu://artifact/${ID_B})`,
      '```',
      '',
      `Inline \`![Also ignored](kettu://artifact/${ID_B})\` stays literal.`,
      '',
      `![Service map](kettu://artifact/${ID_A}/page/services)`,
      '',
      `![Duplicate](kettu://artifact/${ID_A})`,
    ].join('\n')

    const found = markdownDiagramRefs(md)
    expect(found).toHaveLength(3)
    expect(found.every((entry) => entry.standalone)).toBe(true)
    expect(uniqueMarkdownDiagramRefs(md)).toEqual([{ id: ID_A }, { id: ID_A, page: 'services' }])

    const rewritten = rewriteMarkdownDiagramRefs(md, (entry) =>
      entry.ref?.page ? '![Services](images/s.png)' : '![Flow](images/f.png)',
    )
    expect(rewritten).toContain('![Flow](images/f.png)')
    expect(rewritten).toContain('![Services](images/s.png)')
    expect(rewritten).toContain('```mermaid\nflowchart LR\n  A --> B\n```')
    expect(rewritten).toContain(`![Ignored](kettu://artifact/${ID_B})`)
    expect(rewritten).toContain(`\`![Also ignored](kettu://artifact/${ID_B})\``)
  })

  it('finds end-of-document reference-style links and mixed-case Kettu:// schemes and rewrites cleanly', () => {
    const md = [
      '# Architecture',
      '',
      '![Payment flow][pay]',
      '',
      '![Collapsed][]',
      '',
      '![Shortcut]',
      '',
      `![Mixed case](Kettu://artifact/${ID_B})`,
      '',
      'See [kept link][shared] and ![Shared diagram][shared].',
      '',
      `[pay]: kettu://artifact/${ID_A}/page/flow`,
      `[collapsed]: kettu://artifact/${ID_A}`,
      `[shortcut]: Kettu://artifact/${ID_B}`,
      `[shared]: kettu://artifact/${ID_A}`,
    ].join('\n')

    const found = markdownDiagramRefs(md)
    expect(found).toHaveLength(5)
    expect(found[0]).toMatchObject({
      alt: 'Payment flow',
      target: `kettu://artifact/${ID_A}/page/flow`,
      ref: { id: ID_A, page: 'flow' },
      standalone: true,
    })
    expect(found[1]).toMatchObject({
      alt: 'Collapsed',
      target: `kettu://artifact/${ID_A}`,
      ref: { id: ID_A },
      standalone: true,
    })
    expect(found[2]).toMatchObject({
      alt: 'Shortcut',
      target: `Kettu://artifact/${ID_B}`,
      ref: null,
      standalone: true,
    })
    expect(found[3]).toMatchObject({
      alt: 'Mixed case',
      target: `Kettu://artifact/${ID_B}`,
      ref: null,
      standalone: true,
    })
    expect(found[4]).toMatchObject({
      alt: 'Shared diagram',
      target: `kettu://artifact/${ID_A}`,
      ref: { id: ID_A },
      standalone: false,
    })
    expect(uniqueMarkdownDiagramRefs(md)).toEqual([{ id: ID_A, page: 'flow' }, { id: ID_A }])

    const rewritten = rewriteMarkdownDiagramRefs(md, (entry) =>
      entry.ref ? `![${entry.alt}](images/baked.png)` : `*(${entry.alt})*`,
    )
    expect(rewritten).toContain('![Payment flow](images/baked.png)')
    expect(rewritten).toContain('![Collapsed](images/baked.png)')
    expect(rewritten).toContain('*(Shortcut)*')
    expect(rewritten).toContain('*(Mixed case)*')
    expect(rewritten).not.toContain('[pay]:')
    expect(rewritten).not.toContain('[collapsed]:')
    expect(rewritten).not.toContain('[shortcut]:')
    expect(rewritten).not.toContain('Kettu://')
    // A definition still referenced by a non-image Markdown link stays intact.
    expect(rewritten).toContain(`[shared]: kettu://artifact/${ID_A}`)
  })

  it('matches standalone diagram lines and escapes alt text on format', () => {
    const line = formatDiagramMarkdown({ id: ID_A, page: 'p1' }, 'Flow [v2]\nnext')
    expect(line).toBe(`![Flow v2 next](kettu://artifact/${ID_A}/page/p1)`)
    expect(matchStandaloneDiagramLine(line)).toEqual({
      alt: 'Flow v2 next',
      ref: { id: ID_A, page: 'p1' },
      target: `kettu://artifact/${ID_A}/page/p1`,
    })
    expect(matchStandaloneDiagramLine(`Text ![A](kettu://artifact/${ID_A})`)).toBeNull()
    expect(blockTag('Paragraph', line)).toBe('figure')
    expect(blockTag('Paragraph', 'Regular paragraph')).toBe('p')
  })

  it('builds placed starter diagrams for every built-in starter kind in en and zh-CN', () => {
    for (const kind of DIAGRAM_STARTERS) {
      const enDiagram = starterDiagram(kind, 'Refund flow', 'en')
      expect(enDiagram.title).toBe('Refund flow')
      expect(enDiagram.pages).toHaveLength(1)
      expect(enDiagram.pages[0]!.nodes.every(isPlaced)).toBe(true)

      const zhDiagram = starterDiagram(kind, '退款流程', 'zh-CN')
      expect(zhDiagram.title).toBe('退款流程')
      expect(zhDiagram.pages).toHaveLength(1)
      expect(zhDiagram.pages[0]!.nodes.every(isPlaced)).toBe(true)
    }

    const zhFlow = starterDiagram('flow', '退款流程', 'zh-CN').pages[0]!
    expect(zhFlow.nodes.map((n) => n.text)).toEqual(['开始', '处理', '准备好了吗？', '完成'])
    expect(zhFlow.edges.map((e) => e.text).filter(Boolean)).toEqual(['是', '否'])

    const zhLane = starterDiagram('lane', '退款泳道', 'zh-CN').pages[0]!
    expect(zhLane.nodes.map((n) => n.text)).toEqual([
      '发起方',
      '处理方',
      '发起请求',
      '处理任务',
      '返回结果',
    ])

    const zhArch = starterDiagram('arch', '系统架构', 'zh-CN').pages[0]!
    expect(zhArch.nodes.map((n) => n.text)).toEqual(['客户端', '接口', '数据库'])

    expect(diagramFallbackCopy('zh-CN')).toEqual({
      diagram: '图',
      unavailable: '图暂不可用',
      tooMany: '这一页里的图太多了',
    })
    expect(diagramFallbackCopy('en')).toEqual({
      diagram: 'Diagram',
      unavailable: 'Diagram unavailable',
      tooMany: 'Too many diagrams here',
    })
  })
})

describe('slide deck diagram references', () => {
  it('accepts diagram layout, bullets with diagram, and free diagram elements', () => {
    const parsed = parseDeck(
      JSON.stringify({
        theme: 'light',
        slides: [
          { layout: 'diagram', title: 'Flow', diagram: ID_A, page: 'refund' },
          { layout: 'bullets', title: 'Notes', bullets: ['One'], diagram: ID_B },
          {
            layout: 'blank',
            elements: [
              { type: 'diagram', x: 80, y: 80, w: 600, h: 360, diagram: ID_A, alt: 'Overview' },
            ],
          },
        ],
      }),
    )
    expect('deck' in parsed).toBe(true)
    if (!('deck' in parsed)) return
    expect(deckDiagramRefs(parsed.deck)).toEqual([
      { id: ID_A, page: 'refund' },
      { id: ID_B },
      { id: ID_A },
    ])
  })

  it('rejects bullets carrying both image and diagram, and invalid diagram ids', () => {
    const both = parseDeck(
      JSON.stringify({
        slides: [
          {
            layout: 'bullets',
            title: 'Conflict',
            bullets: ['One'],
            image: 'a.png',
            diagram: ID_A,
          },
        ],
      }),
    )
    expect('problems' in both).toBe(true)

    const badId = parseDeck(
      JSON.stringify({
        slides: [{ layout: 'diagram', diagram: 'not-an-artifact-id' }],
      }),
    )
    expect('problems' in badId).toBe(true)
  })
})
