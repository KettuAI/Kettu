import { describe, expect, it } from 'vitest'
import { documentSections } from './artifact-changes'
import {
  MIN_TOC_HEADINGS,
  allocateUniqueHeadingId,
  buildMarkdownTocTree,
  extractMarkdownHeadings,
  findActiveHeadingId,
  hasMarkdownToc,
  slugifyMarkdownHeading,
  stripInlineMarkdown,
} from './markdown-toc'

describe('extractMarkdownHeadings', () => {
  it('extracts H1-H6 ATX headings in document order with accurate levels, lines, and offsets', () => {
    const md = [
      '# Title One',
      'Some intro text.',
      '## Section Two',
      '### Subsection Three',
      '#### Detail Four',
      '##### Note Five',
      '###### Footnote Six',
    ].join('\n')

    const headings = extractMarkdownHeadings(md)
    expect(headings).toEqual([
      { id: 'title-one', level: 1, text: 'Title One', line: 1, from: 0, index: 0 },
      {
        id: 'section-two',
        level: 2,
        text: 'Section Two',
        line: 3,
        from: md.indexOf('## Section Two'),
        index: 1,
      },
      {
        id: 'subsection-three',
        level: 3,
        text: 'Subsection Three',
        line: 4,
        from: md.indexOf('### Subsection Three'),
        index: 2,
      },
      {
        id: 'detail-four',
        level: 4,
        text: 'Detail Four',
        line: 5,
        from: md.indexOf('#### Detail Four'),
        index: 3,
      },
      {
        id: 'note-five',
        level: 5,
        text: 'Note Five',
        line: 6,
        from: md.indexOf('##### Note Five'),
        index: 4,
      },
      {
        id: 'footnote-six',
        level: 6,
        text: 'Footnote Six',
        line: 7,
        from: md.indexOf('###### Footnote Six'),
        index: 5,
      },
    ])
  })

  it('ignores # comments inside backtick and tilde fenced code blocks', () => {
    const md = [
      '# Overview',
      '',
      '```bash',
      '# shell comment',
      '## another shell comment',
      'echo "hello"',
      '```',
      '',
      '~~~python',
      '# python comment',
      '### section comment in python',
      '~~~',
      '',
      '## Real Next Section',
    ].join('\n')

    const headings = extractMarkdownHeadings(md)
    expect(headings.map((h) => ({ level: h.level, text: h.text, id: h.id }))).toEqual([
      { level: 1, text: 'Overview', id: 'overview' },
      { level: 2, text: 'Real Next Section', id: 'real-next-section' },
    ])
  })

  it('ignores nested, mismatched, indented-in-list, and unclosed fenced code blocks', () => {
    const md = [
      '# Start',
      '',
      '````markdown',
      '```',
      '# Heading inside nested fence',
      '```',
      '````',
      '',
      '```md',
      '~~~',
      '# Still inside backtick fence',
      '```',
      '',
      '~~~md',
      '```',
      '# Still inside tilde fence',
      '~~~',
      '',
      '- List item',
      '',
      '  ```sh',
      '  # Comment inside list code block',
      '  ```',
      '',
      '## Middle',
      '',
      '```python',
      '# Comment inside unclosed code fence',
      '## Never closed before EOF',
    ].join('\n')

    const headings = extractMarkdownHeadings(md)
    expect(headings.map((h) => h.text)).toEqual(['Start', 'Middle'])
  })

  it('ignores indented code blocks, blockquotes, HTML comments, 7+ hashes, and #NoSpace lines', () => {
    const md = [
      '   ## Allowed 3-space indent',
      '',
      '    # Indented 4 spaces is code',
      '',
      '> # Heading inside blockquote',
      '',
      '<!--',
      '# Commented out heading',
      '-->',
      '',
      '####### Seven hashes is paragraph',
      '#NoSpaceAfterHash',
      '##   ',
      '### ###',
      '### Valid Heading',
    ].join('\n')

    const headings = extractMarkdownHeadings(md)
    expect(headings.map((h) => ({ level: h.level, text: h.text }))).toEqual([
      { level: 2, text: 'Allowed 3-space indent' },
      { level: 3, text: 'Valid Heading' },
    ])
  })

  it('does not treat backtick info strings containing backticks as code fences', () => {
    const md = ['```foo`bar', '# Real Heading', '## Second Heading'].join('\n')
    expect(extractMarkdownHeadings(md).map((h) => h.text)).toEqual([
      'Real Heading',
      'Second Heading',
    ])
  })

  it('extracts single-line and multi-line Setext headings while ignoring horizontal rules', () => {
    const md = [
      'Main Title',
      '==========',
      '',
      '---',
      '',
      'First line',
      'Second line',
      '-----------',
    ].join('\n')

    const headings = extractMarkdownHeadings(md)
    expect(headings.map((h) => ({ level: h.level, text: h.text, id: h.id }))).toEqual([
      { level: 1, text: 'Main Title', id: 'main-title' },
      { level: 2, text: 'First line Second line', id: 'first-line-second-line' },
    ])
  })

  it('handles ATX closing hashes, C#, escaped hashes, and CRLF line endings', () => {
    const md = [
      '## Closing Hashes ##',
      '## C#',
      '## Escaped Hash \\#',
      '## Trailing Spaces ###   ',
    ].join('\r\n')

    const headings = extractMarkdownHeadings(md)
    expect(headings.map((h) => ({ text: h.text, line: h.line }))).toEqual([
      { text: 'Closing Hashes', line: 1 },
      { text: 'C#', line: 2 },
      { text: 'Escaped Hash #', line: 3 },
      { text: 'Trailing Spaces', line: 4 },
    ])
  })

  it('strips inline Markdown formatting while preserving inline code content and snake_case', () => {
    const md = [
      '# **Bold** and *italic* and _underlined_ with `snake_case *not italic*`',
      '## [`api_handler`](https://example.com) & ~~deprecated~~ <span>tag</span>',
      '### ![Logo](logo.png) Getting Started <https://kettu.ai>',
    ].join('\n')

    const headings = extractMarkdownHeadings(md)
    expect(headings.map((h) => h.text)).toEqual([
      'Bold and italic and underlined with snake_case *not italic*',
      'api_handler & deprecated tag',
      'Logo Getting Started https://kettu.ai',
    ])
  })

  it('disambiguates duplicate heading anchors without colliding with explicit numbered headings', () => {
    const md = [
      '## Setup',
      '## Setup 1',
      '## Setup',
      '## Setup',
      '## Setup 1',
      '## 快速开始',
      '## 快速开始',
      '## ???',
      '## !!!',
    ].join('\n')

    const headings = extractMarkdownHeadings(md)
    const ids = headings.map((h) => h.id)
    expect(ids).toEqual([
      'setup',
      'setup-1',
      'setup-2',
      'setup-3',
      'setup-1-1',
      '快速开始',
      '快速开始-1',
      'section',
      'section-1',
    ])
    expect(new Set(ids).size).toBe(ids.length)
  })
})

describe('stripInlineMarkdown & slug helpers', () => {
  it('preserves multi-backtick code spans and escapes cleanly', () => {
    expect(stripInlineMarkdown('Use `` `backticks` `` and \\*literal\\*')).toBe(
      'Use `backticks` and *literal*',
    )
    expect(stripInlineMarkdown('my_var_name and _em_')).toBe('my_var_name and em')
  })

  it('generates Unicode-safe slugs and collision-free unique ids', () => {
    expect(slugifyMarkdownHeading('API 参考：配置项')).toBe('api-参考配置项')
    expect(slugifyMarkdownHeading('   ???   ')).toBe('section')

    const used = new Set<string>()
    const counts = new Map<string, number>()
    expect(allocateUniqueHeadingId('intro', used, counts)).toBe('intro')
    expect(allocateUniqueHeadingId('intro', used, counts)).toBe('intro-1')
    expect(allocateUniqueHeadingId('intro', used, counts)).toBe('intro-2')
  })

  it('reports hasMarkdownToc only when real headings reach MIN_TOC_HEADINGS', () => {
    expect(MIN_TOC_HEADINGS).toBe(2)
    expect(hasMarkdownToc('')).toBe(false)
    expect(hasMarkdownToc('# Only One Heading\n```sh\n# fake 1\n## fake 2\n```')).toBe(false)
    expect(hasMarkdownToc('# First\n## Second')).toBe(true)
  })
})

describe('buildMarkdownTocTree', () => {
  it('builds a nested H1-H6 tree and handles skipped heading levels gracefully', () => {
    const headings = extractMarkdownHeadings(
      [
        '# Root A',
        '#### Deep Skipped',
        '## Child A1',
        '### Grandchild A1a',
        '## Child A2',
        '# Root B',
        '## Child B1',
      ].join('\n'),
    )

    const tree = buildMarkdownTocTree(headings)
    expect(tree.map((n) => n.item.text)).toEqual(['Root A', 'Root B'])
    expect(tree[0]!.children.map((n) => n.item.text)).toEqual([
      'Deep Skipped',
      'Child A1',
      'Child A2',
    ])
    expect(tree[0]!.children[1]!.children.map((n) => n.item.text)).toEqual(['Grandchild A1a'])
    expect(tree[1]!.children.map((n) => n.item.text)).toEqual(['Child B1'])
  })

  it('returns an empty tree for empty input and handles documents starting at H2', () => {
    expect(buildMarkdownTocTree([])).toEqual([])
    const headings = extractMarkdownHeadings('## Alpha\n### Alpha Sub\n## Beta')
    const tree = buildMarkdownTocTree(headings)
    expect(tree.map((n) => n.item.text)).toEqual(['Alpha', 'Beta'])
    expect(tree[0]!.children.map((n) => n.item.text)).toEqual(['Alpha Sub'])
  })
})

describe('findActiveHeadingId', () => {
  const positions = [
    { id: 'intro', top: 40 },
    { id: 'setup', top: 320 },
    { id: 'usage', top: 760 },
    { id: 'faq', top: 1080 },
  ]

  it('returns null when no headings exist', () => {
    expect(
      findActiveHeadingId([], { scrollTop: 0, viewportHeight: 500, scrollHeight: 1200 }),
    ).toBeNull()
  })

  it('selects the first heading at scroll top and tracks sections while scrolling', () => {
    expect(
      findActiveHeadingId(positions, { scrollTop: 0, viewportHeight: 500, scrollHeight: 1400 }),
    ).toBe('intro')
    expect(
      findActiveHeadingId(positions, { scrollTop: 300, viewportHeight: 500, scrollHeight: 1400 }),
    ).toBe('setup')
    expect(
      findActiveHeadingId(positions, { scrollTop: 740, viewportHeight: 500, scrollHeight: 1400 }),
    ).toBe('usage')
  })

  it('highlights trailing sections when scrolled to the bottom of the document', () => {
    expect(
      findActiveHeadingId(positions, { scrollTop: 900, viewportHeight: 500, scrollHeight: 1400 }),
    ).toBe('faq')
  })

  it('honors a picked heading near its landing scrollTop and releases when scrolled away', () => {
    expect(
      findActiveHeadingId(positions, {
        scrollTop: 898,
        viewportHeight: 500,
        scrollHeight: 1400,
        picked: { id: 'usage', targetTop: 900 },
      }),
    ).toBe('usage')

    expect(
      findActiveHeadingId(positions, {
        scrollTop: 300,
        viewportHeight: 500,
        scrollHeight: 1400,
        picked: { id: 'usage', targetTop: 900 },
      }),
    ).toBe('setup')
  })
})

describe('documentSections integration with markdown-toc helpers', () => {
  it('ignores fenced code comments, cleans inline markdown, and avoids duplicate slug collisions', () => {
    const md = [
      '# **Overview**',
      '',
      '```sh',
      '# shell comment ignored',
      '```',
      '',
      '## Setup',
      'Body A',
      '',
      '## Setup 1',
      'Body B',
      '',
      '## Setup',
      'Body C',
      '',
      '##   ',
      'Body D',
    ].join('\n')

    const sections = documentSections(md)
    expect(sections.map((s) => ({ heading: s.heading, slug: s.slug, level: s.level }))).toEqual([
      { heading: 'Overview', slug: 'overview', level: 1 },
      { heading: 'Setup', slug: 'setup', level: 2 },
      { heading: 'Setup 1', slug: 'setup-1', level: 2 },
      { heading: 'Setup', slug: 'setup-2', level: 2 },
    ])
  })
})
