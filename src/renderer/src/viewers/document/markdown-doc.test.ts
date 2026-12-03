import { describe, expect, it } from 'vitest'
import type { JSONContent } from '@tiptap/core'
import type { Node as PMNode } from '@tiptap/pm/model'
import { align, blocksOf, DocumentCodec, mergeBlocks } from './markdown-doc'

const codec = new DocumentCodec()

/** The document as the editor holds it, and what a write keeps. */
function open(text: string) {
  const read = codec.read(text)
  const doc = codec.schema.nodeFromJSON(read.content)
  return { read, doc, base: codec.base(read, doc) }
}

/** The editor's document with its top-level nodes changed by `edit`. */
function edited(doc: PMNode, edit: (nodes: JSONContent[]) => JSONContent[]): PMNode {
  const json = doc.toJSON() as JSONContent
  return codec.schema.nodeFromJSON({ ...json, content: edit(json.content ?? []) })
}

const para = (text: string): JSONContent => ({
  type: 'paragraph',
  content: [{ type: 'text', text }],
})

// Documents as agents write them, with every construct the viewer shows.
const CORPUS: Record<string, string> = {
  report: [
    '# Session sidebar rows: redesign plan',
    '',
    'Rows in the session sidebar carry too much at once. A title, up to three badges, the',
    "agent's mark and a time all compete for 240 pixels, so the title is cut after a few words.",
    '',
    '## What changes',
    '',
    '* The title gets the full width of the row.',
    '* Badges share one slot at the end of the row; the most urgent one wins.',
    '    * Nested, indented by four.',
    '* The time moves to the right edge.',
    '',
    '## Row anatomy',
    '',
    'Each part of a row, what it does today and after this change.',
    '',
    '|Part|Today|After|Owner|',
    '|:---|:---:|---:|---|',
    '|**Title**|One line, cut at the first badge|Wraps to two lines|Rows|',
    '|Badges|Pull request, worktree and unread|One slot|Rows|',
    '',
    '### Rollout',
    '',
    'Ship behind the `sidebar.rowsV2` flag to the team first, then to everyone on 0.1.46.',
    '',
    '1) Build the new row behind the flag.',
    '2) Turn it on for the team.',
    '3) Turn it on for everyone.',
    '',
    '> [!NOTE]',
    '> Pinned rows keep their place even when the session is archived elsewhere.',
    '',
    '> [!WARNING] Drag',
    '> The two-line title must not change the height while dragging.',
    '>',
    '> Second paragraph of the warning.',
    '',
    '## Open questions',
    '',
    '- [x] Does a pinned row keep its unread dot?',
    '- [ ] Should hovering a row in a collapsed project expand it?',
    '',
  ].join('\n'),
  rich: [
    'How a row is laid out',
    '=====================',
    '',
    'The row is a fixed-height grid, so the title never moves the badge.[^1] The height comes',
    'from the padding and the lines the title takes: $h = 2p + n \\cdot \\ell$, with $n \\le 2$.',
    'It costs $5 and $10 to print, which is not maths.',
    '',
    '$$',
    'h_{row} = 2p + n \\cdot \\ell',
    '$$',
    '',
    '```tsx',
    'export function SessionRow({ session }: Props) {',
    '  return <Row title={session.title} />',
    '}',
    '```',
    '',
    '```mermaid',
    'flowchart LR',
    '  A[Session state] --> B{Needs you?}',
    '```',
    '',
    '![Which badge wins the slot](images/slot.png "Which badge wins the slot")',
    '',
    '---',
    '',
    'Read the [guide][guide] or <https://example.com/raw>, and __strong__ or _em_ words.  ',
    'A hard break above, and ~~struck~~ words.',
    '',
    '<details><summary>Raw HTML</summary>Kept as written.</details>',
    '',
    '<!-- a comment the agent left -->',
    '',
    '[^1]: The grid is two columns: the title takes what is left.',
    '',
    '[guide]: https://example.com/guide "The guide"',
  ].join('\n'),
  cjk: [
    '# 会话侧边栏',
    '',
    '每一行同时放了**标题**、徽章和时间，标题往往只剩几个字。',
    '',
    '| 部分 | 现在 |',
    '| --- | --- |',
    '| 标题 | 一行 |',
    '',
    '1. 第一步',
    '   - 子项',
    '2. 第二步',
    '',
    '    indented code',
    '    stays code',
    '',
  ].join('\n'),
  crlf: '# Title\r\n\r\nLine one\r\n\r\n- a\r\n- b\r\n',
  bare: 'No heading, no trailing newline',
}

describe('DocumentCodec', () => {
  it.each(Object.entries(CORPUS))(
    'writes %s back byte for byte when nothing changed',
    (_, text) => {
      const { doc, base } = open(text)
      expect(codec.write(doc, base).text).toBe(text)
    },
  )

  it.each(Object.entries(CORPUS))('writes each block of %s the same way twice', (_, text) => {
    const { doc } = open(text)
    doc.forEach((node) => {
      if (node.type.name === 'rawBlock') return
      const once = codec.canonical(node.toJSON() as JSONContent)
      const again = open(once).doc.firstChild!
      expect(again.type.name).toBe(node.type.name)
      expect(codec.canonical(again.toJSON() as JSONContent)).toBe(once)
    })
  })

  it('reads every construct as its own node', () => {
    const report = open(CORPUS.report!).doc
    const rich = open(CORPUS.rich!).doc
    const types = (doc: PMNode) => {
      const out: string[] = []
      doc.forEach((node) => out.push(node.type.name))
      return out
    }
    expect(types(report)).toEqual([
      'heading',
      'paragraph',
      'heading',
      'bulletList',
      'heading',
      'paragraph',
      'table',
      'heading',
      'paragraph',
      'orderedList',
      'callout',
      'callout',
      'heading',
      'taskList',
    ])
    expect(types(rich)).toEqual([
      'heading',
      'paragraph',
      'blockMath',
      'codeBlock',
      'codeBlock',
      'image',
      'horizontalRule',
      'paragraph',
      'rawBlock',
      'rawBlock',
      'footnoteDefinition',
      'rawBlock',
    ])
    const paragraph = rich.child(1).toJSON() as JSONContent
    const inline = (paragraph.content ?? []).map((n) => n.type)
    expect(inline).toContain('footnoteReference')
    expect(inline.filter((t) => t === 'inlineMath')).toHaveLength(2)
    expect(JSON.stringify(paragraph)).toContain('It costs $5 and $10 to print')
    expect(rich.child(5).attrs).toMatchObject({
      src: 'images/slot.png',
      title: 'Which badge wins the slot',
    })
    expect(report.child(10).attrs).toMatchObject({ kind: 'note' })
    expect(report.child(11).attrs).toMatchObject({ kind: 'warning', title: 'Drag' })
  })

  it('keeps the alignment of table columns when a table is written', () => {
    const { doc } = open(CORPUS.report!)
    const table = codec.canonical(doc.child(6).toJSON() as JSONContent)
    expect(table.split('\n')[1]).toMatch(/^\|\s*:-+\s*\|\s*:-+:\s*\|\s*-+:\s*\|\s*-+\s*\|$/)
  })

  it('changes only the block that was typed in', () => {
    const text = CORPUS.report!
    const { doc, base } = open(text)
    const after = edited(doc, (nodes) =>
      nodes.map((node, i) => (i === 1 ? para('Rows carry too much.') : node)),
    )
    const written = codec.write(after, base)
    const blocks = blocksOf(text)
    const now = blocksOf(written.text)
    expect(now).toHaveLength(blocks.length)
    now.forEach((block, i) => expect(block).toBe(i === 1 ? 'Rows carry too much.' : blocks[i]))
    expect(written.text.replace('Rows carry too much.', blocks[1]!)).toBe(text)
  })

  it('places every node of what it wrote', () => {
    const { doc, base } = open(CORPUS.report!)
    const after = edited(doc, (nodes) => [
      nodes[0]!,
      para('A new first paragraph.'),
      ...nodes.slice(1),
    ])
    const written = codec.write(after, base)
    const starts = blocksOf(written.text)
    after.forEach((_node, _offset, i) => {
      expect(written.text.slice(written.offsets[i])).toMatch(
        new RegExp(`^${starts[i]!.slice(0, 8).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
      )
    })
    // What it wrote is what the next write keeps.
    const again = codec.write(after, written.base)
    expect(again.text).toBe(written.text)
  })

  it('keeps raw blocks and link definitions while their neighbours change', () => {
    const text = CORPUS.rich!
    const { doc, base } = open(text)
    const after = edited(doc, (nodes) =>
      nodes.map((node, i) => (i === 7 ? para('Changed.') : node)),
    )
    const written = codec.write(after, base).text
    expect(written).toContain('<details><summary>Raw HTML</summary>Kept as written.</details>')
    expect(written).toContain('<!-- a comment the agent left -->')
    expect(written).toContain('[guide]: https://example.com/guide "The guide"')
    expect(written).toContain('\n\nChanged.\n\n')
  })

  it('writes a reference link it rewrote as the link it was', () => {
    const { doc } = open(CORPUS.rich!)
    const line = codec.canonical(doc.child(7).toJSON() as JSONContent)
    expect(line).toContain('](https://example.com/guide "The guide")')
  })

  it('drops empty paragraphs and writes new nodes between kept ones', () => {
    const { doc, base } = open('# A\n\nOne\n\nTwo\n')
    const after = edited(doc, (nodes) => [
      nodes[0]!,
      { type: 'paragraph' },
      nodes[1]!,
      { type: 'callout', attrs: { kind: 'tip', title: '' }, content: [para('Try it.')] },
      nodes[2]!,
    ])
    expect(codec.write(after, base).text).toBe('# A\n\nOne\n\n> [!TIP]\n> Try it.\n\nTwo\n')
  })

  it('writes footnotes, maths and task lists that read back the same', () => {
    const { doc, base } = open('Start\n')
    const after = edited(doc, () => [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Area ' },
          { type: 'inlineMath', attrs: { latex: 'a^2' } },
          { type: 'footnoteReference', attrs: { label: 'n' } },
        ],
      },
      { type: 'blockMath', attrs: { latex: 'E = mc^2' } },
      {
        type: 'footnoteDefinition',
        attrs: { label: 'n' },
        content: [{ type: 'text', text: 'A note.' }],
      },
      {
        type: 'taskList',
        content: [{ type: 'taskItem', attrs: { checked: true }, content: [para('Done')] }],
      },
    ])
    const text = codec.write(after, base).text
    expect(text).toBe('Area $a^2$[^n]\n\n$$\nE = mc^2\n$$\n\n[^n]: A note.\n\n- [x] Done\n')
    expect(open(text).doc.toJSON()).toEqual(after.toJSON())
  })
})

describe('align', () => {
  it('keeps the shared blocks in order', () => {
    expect(align(['a', 'b', 'c', 'd'], ['a', 'x', 'c', 'd'])).toEqual([0, -1, 2, 3])
    expect(align(['a', 'b', 'a'], ['a', 'a'])).toEqual([0, 2])
    expect(align([], ['a'])).toEqual([-1])
  })
})

describe('mergeBlocks', () => {
  const base = ['# T', 'one', 'two', 'three']

  it('takes what each side changed apart', () => {
    const mine = ['# T', 'one!', 'two', 'three']
    const theirs = ['# T', 'one', 'two', 'three?', 'four']
    expect(mergeBlocks(base, mine, theirs)).toEqual({
      blocks: ['# T', 'one!', 'two', 'three?', 'four'],
      clashes: [],
    })
  })

  it("keeps the user's words where both changed one block", () => {
    const mine = ['# T', 'one', 'two (mine)', 'three']
    const theirs = ['# T', 'one', 'two (theirs)', 'three']
    expect(mergeBlocks(base, mine, theirs)).toEqual({
      blocks: ['# T', 'one', 'two (mine)', 'three'],
      clashes: [2],
    })
  })

  it('takes blocks added at the same place by both, the other side first', () => {
    const mine = ['# T', 'one', 'mine', 'two', 'three']
    const theirs = ['# T', 'theirs', 'one', 'two', 'three']
    expect(mergeBlocks(base, mine, theirs).blocks).toEqual([
      '# T',
      'theirs',
      'one',
      'mine',
      'two',
      'three',
    ])
  })
})
