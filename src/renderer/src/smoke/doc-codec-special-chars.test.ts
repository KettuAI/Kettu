import type { JSONContent } from '@tiptap/core'
import { describe, expect, it } from 'vitest'
import { DocumentCodec } from '@renderer/viewers/document/markdown-doc'

const codec = new DocumentCodec()

function blockTypes(md: string): string[] {
  return (codec.read(md).content.content ?? []).map((node) => node.type ?? '')
}

function editFirstParagraph(md: string, suffix: string): string {
  const read = codec.read(md)
  const doc = codec.schema.nodeFromJSON(read.content)
  const base = codec.base(read, doc)
  const json = doc.toJSON() as JSONContent
  const first = json.content?.[0]
  if (first?.type === 'paragraph') {
    first.content = [...(first.content ?? []), { type: 'text', text: suffix }]
  }
  const updated = codec.schema.nodeFromJSON(json)
  return codec.write(updated, base).text
}

describe('DocumentCodec special-character round-trip and clean serialization (#8999)', () => {
  it('keeps every block of the #8999 reproduction document editable and byte-for-byte lossless when untouched', () => {
    const md = [
      '# Special character editability reproduction',
      '',
      'S01 bare ampersand: A & B and R&D test.',
      '',
      'S02 HTML entities: &amp; and &nbsp; test.',
      '',
      'S03 bare less-than: ratio <0.004% and p<3e-6 test.',
      '',
      'S04 bare greater-than: duration >158 days test.',
      '',
      'S05 escaped angle brackets: \\>158 and \\<0.004% test.',
      '',
      'S15 plain brackets: interval [0.1, 0.2] and empty [ ] test.',
      '',
      'Control inline code: `A & B`, `>158`, `<0.004%`, `[0.1, 0.2]`.',
      '',
      '- First normal list item should stay editable',
      '- Second item with [0.1, 0.2], A & B, <0.004%, >158, \\>158, and &amp; &nbsp;',
      '',
    ].join('\n')

    const read = codec.read(md)
    expect(read.content.content?.map((n) => n.type)).toEqual([
      'heading',
      'paragraph',
      'paragraph',
      'paragraph',
      'paragraph',
      'paragraph',
      'paragraph',
      'paragraph',
      'bulletList',
    ])

    const doc = codec.schema.nodeFromJSON(read.content)
    const base = codec.base(read, doc)
    expect(codec.write(doc, base).text).toBe(md)
  })

  it('covers all six character classes in paragraphs and serializes edits cleanly back to Markdown', () => {
    const cases: Array<{ name: string; input: string; expectedEdited: string }> = [
      {
        name: 'bare ampersand',
        input: 'Compare A & B with R&D and AT&T',
        expectedEdited: 'Compare A & B with R&D and AT&T (ok)',
      },
      {
        name: 'HTML entities (&amp;, &nbsp;, &lt;, &gt;, &quot;, numeric, named)',
        input: 'Entities &amp; &nbsp; &lt;0.05 &gt;1 &quot;q&quot; &#60; &#x3E; &copy; &mdash;',
        expectedEdited: 'Entities & &nbsp; <0.05 >1 "q" < > &copy; &mdash; (ok)',
      },
      {
        name: 'bare less-than',
        input: 'Ratio <0.004% with p<3e-6 and a < b',
        expectedEdited: 'Ratio <0.004% with p<3e-6 and a < b (ok)',
      },
      {
        name: 'bare greater-than',
        input: 'Period >158 days and x > y',
        expectedEdited: 'Period >158 days and x > y (ok)',
      },
      {
        name: 'escaped angle brackets',
        input: 'Escaped \\>158 and \\<0.004% values',
        expectedEdited: 'Escaped >158 and <0.004% values (ok)',
      },
      {
        name: 'square brackets and [ ]',
        input: 'CI [0.1, 0.2] and empty [ ] brackets',
        expectedEdited: 'CI [0.1, 0.2] and empty [ ] brackets (ok)',
      },
    ]

    for (const { name, input, expectedEdited } of cases) {
      expect(blockTypes(input), name).toEqual(['paragraph'])
      const edited = editFirstParagraph(input, ' (ok)')
      expect(edited, name).toBe(expectedEdited)
      // Re-reading the edited Markdown stays editable and preserves exact prose text.
      const reread = codec.read(edited)
      expect(
        reread.content.content?.map((n) => n.type),
        `${name} reread`,
      ).toEqual(['paragraph'])
      const origDoc = codec.schema.nodeFromJSON(codec.read(input).content)
      const rereadDoc = codec.schema.nodeFromJSON(reread.content)
      expect(rereadDoc.textContent, `${name} text`).toBe(`${origDoc.textContent} (ok)`)
    }
  })

  it('escapes only syntax-significant positions without corrupting task lists, blockquotes, or links', () => {
    // Line-start `>` stays a paragraph rather than turning into a blockquote.
    const lineStartGt = '\\>158 days total'
    expect(blockTypes(lineStartGt)).toEqual(['paragraph'])
    expect(editFirstParagraph(lineStartGt, '!')).toBe('\\>158 days total!')
    expect(blockTypes(editFirstParagraph(lineStartGt, '!'))).toEqual(['paragraph'])

    // Escaped literal HTML tag stays literal prose rather than becoming raw HTML.
    const escapedTag = 'Type std::vector\\<int> and a\\<b and c>d'
    expect(blockTypes(escapedTag)).toEqual(['paragraph'])
    expect(editFirstParagraph(escapedTag, '.')).toBe('Type std::vector\\<int> and a\\<b and c>d.')
    expect(blockTypes(editFirstParagraph(escapedTag, '.'))).toEqual(['paragraph'])

    // Literal escaped entities stay literal text across round-trips.
    const escapedEntity = 'Write \\&amp; or &amp;amp; for literal ampersand entity'
    expect(blockTypes(escapedEntity)).toEqual(['paragraph'])
    const editedEntity = editFirstParagraph(escapedEntity, '.')
    expect(editedEntity).toBe('Write \\&amp; or \\&amp; for literal ampersand entity.')
    expect(codec.schema.nodeFromJSON(codec.read(editedEntity).content).textContent).toBe(
      'Write &amp; or &amp; for literal ampersand entity.',
    )

    // Literal link-like text escapes only `[` (never `\]`), avoiding both links and `\[...\]` math.
    const literalLink = 'Not a link \\[label](./guide) or \\[foo][bar]'
    expect(blockTypes(literalLink)).toEqual(['paragraph'])
    const editedLiteralLink = editFirstParagraph(literalLink, '.')
    expect(editedLiteralLink).toBe('Not a link \\[label](./guide) or \\[foo][bar].')
    expect(blockTypes(editedLiteralLink)).toEqual(['paragraph'])
    expect(codec.schema.nodeFromJSON(codec.read(editedLiteralLink).content).textContent).toBe(
      'Not a link [label](./guide) or [foo][bar].',
    )

    // Real links with balanced or unbalanced brackets round-trip cleanly without `\]`.
    const linksMd = [
      'Balanced [[0.1, 0.2]](https://example.com) and A & B.',
      '',
      'Unbalanced [a&#93; b](https://example.com) and [a&#91; b](https://example.com).',
    ].join('\n')
    expect(blockTypes(linksMd)).toEqual(['paragraph', 'paragraph'])
    const editedLinks = editFirstParagraph('Balanced [[0.1, 0.2]](https://example.com)', ' ok')
    expect(editedLinks).toBe('Balanced [[0.1, 0.2]](https://example.com) ok')
    const editedUnbalanced = editFirstParagraph('Unbalanced [a&#93; b](https://example.com)', ' ok')
    expect(editedUnbalanced).not.toContain('\\]')
    expect(blockTypes(editedUnbalanced)).toEqual(['paragraph'])
  })

  it('preserves task lists, bullet lists with escaped checkboxes, headings, blockquotes, and tables', () => {
    const taskMd = [
      '- [ ] Check A & B <0.004% >158 \\>5 [0.1, 0.2] &amp; &nbsp;',
      '- [x] Verified p<3e-6 and [ ] literal',
    ].join('\n')
    const taskRead = codec.read(taskMd)
    expect(taskRead.content.content?.map((n) => n.type)).toEqual(['taskList'])
    const taskNode = taskRead.content.content![0]!
    expect(codec.canonical(taskNode)).toBe(
      [
        '- [ ] Check A & B <0.004% >158 >5 [0.1, 0.2] & &nbsp;',
        '- [x] Verified p<3e-6 and [ ] literal',
      ].join('\n'),
    )
    expect(blockTypes(codec.canonical(taskNode))).toEqual(['taskList'])

    // Bullet item starting with literal `[ ]` keeps `\[` so it never turns into a task list.
    const bulletEscapedCheckbox = ['- \\[ ] not a task', '- \\[x] also not a task'].join('\n')
    const bulletRead = codec.read(bulletEscapedCheckbox)
    expect(bulletRead.content.content?.map((n) => n.type)).toEqual(['bulletList'])
    const bulletCanon = codec.canonical(bulletRead.content.content![0]!)
    expect(bulletCanon).toBe('- \\[ ] not a task\n- \\[x] also not a task')
    expect(blockTypes(bulletCanon)).toEqual(['bulletList'])

    // Ordered list, heading, blockquote, callout, footnote, and table with all six classes.
    const mixedBlocks = [
      '## A & B <0.004% >158 [0.1, 0.2]',
      '',
      '1. First item with A & B and [0.1, 0.2]',
      '2. \\[ ] literal bracket prefix and \\>158',
      '',
      '> Quote with A & B, <0.004%, >158, [0.1, 0.2], &amp; &nbsp;',
      '',
      '> \\>158 literal angle at quote start',
      '',
      '> \\[!NOTE] literal bracket marker',
      '',
      '> [!NOTE]',
      '> Callout with A & B and [0.1, 0.2]',
      '',
      '| Metric | Range |',
      '| --- | --- |',
      '| A & B | <0.004% to >158 [0.1, 0.2] &amp; &nbsp; \\>5 |',
      '',
      'Ref[^1] with [0.1, 0.2].',
      '',
      '[^1]: Footnote A & B <0.004% >158 [0.1, 0.2]',
    ].join('\n')

    expect(blockTypes(mixedBlocks)).toEqual([
      'heading',
      'orderedList',
      'blockquote',
      'blockquote',
      'blockquote',
      'callout',
      'table',
      'paragraph',
      'footnoteDefinition',
    ])
  })

  it('still keeps genuine raw HTML blocks and inline raw HTML untouched as rawBlock and preserves LaTeX math', () => {
    const rawHtmlAndMath = [
      '<div class="note">Raw block</div>',
      '',
      'Inline <span>styled</span> HTML stays raw.',
      '',
      'Comment <!-- keep me --> stays raw.',
      '',
      'Inline math $a < b$ and block math stay math:',
      '',
      '\\[x^2 + y^2 = z^2\\]',
    ].join('\n')

    const read = codec.read(rawHtmlAndMath)
    expect(read.content.content?.map((n) => n.type)).toEqual([
      'rawBlock',
      'rawBlock',
      'rawBlock',
      'paragraph',
      'blockMath',
    ])
    const doc = codec.schema.nodeFromJSON(read.content)
    const base = codec.base(read, doc)
    expect(codec.write(doc, base).text).toBe(rawHtmlAndMath)
  })
})
