// Accessibility outline generation in the browser CDP layer: preserves plain-text body content
// while deduplicating text already spoken by named elements and keeping output compact and bounded.

import { describe, expect, it } from 'vitest'
import { MAX_SNAPSHOT_LINES, MAX_TEXT_LENGTH, buildOutline, outlineText, type AXNode } from './cdp'

function node(id: string, role: string, extra: Partial<AXNode> = {}): AXNode {
  return { nodeId: id, role: { value: role }, ...extra }
}

describe('buildOutline', () => {
  it('preserves plain-text paragraphs, divs, inline formatting, and list items', () => {
    const outline = buildOutline([
      node('1', 'RootWebArea', {
        name: { value: 'Plain text' },
        childIds: ['2', '3', '4', '5', '6'],
      }),
      node('2', 'heading', {
        name: { value: 'Heading' },
        properties: [{ name: 'level', value: { value: 1 } }],
        childIds: ['2a'],
        parentId: '1',
      }),
      node('2a', 'StaticText', { name: { value: 'Heading' }, childIds: ['2b'], parentId: '2' }),
      node('2b', 'InlineTextBox', { name: { value: 'Heading' }, parentId: '2a' }),

      node('3', 'paragraph', { childIds: ['3a'], parentId: '1' }),
      node('3a', 'StaticText', {
        name: { value: 'A paragraph of plain English text with no other elements.' },
        childIds: ['3b'],
        parentId: '3',
      }),
      node('3b', 'InlineTextBox', {
        name: { value: 'A paragraph of plain English text with no other elements.' },
        parentId: '3a',
      }),

      node('4', 'generic', { childIds: ['4a'], parentId: '1' }),
      node('4a', 'StaticText', {
        name: { value: 'A div of plain English text.' },
        parentId: '4',
      }),

      node('5', 'paragraph', { childIds: ['5a', '5b', '5c', '5d', '5e'], parentId: '1' }),
      node('5a', 'StaticText', { name: { value: 'Mixed ' }, parentId: '5' }),
      node('5b', 'strong', { childIds: ['5b1'], parentId: '5' }),
      node('5b1', 'StaticText', { name: { value: 'bold' }, parentId: '5b' }),
      node('5c', 'StaticText', { name: { value: ' and ' }, parentId: '5' }),
      node('5d', 'emphasis', { childIds: ['5d1'], parentId: '5' }),
      node('5d1', 'StaticText', { name: { value: 'italic' }, parentId: '5d' }),
      node('5e', 'StaticText', { name: { value: ' text in a paragraph.' }, parentId: '5' }),

      node('6', 'list', { childIds: ['6a', '6b'], parentId: '1' }),
      node('6a', 'listitem', {
        properties: [{ name: 'level', value: { value: 1 } }],
        childIds: ['6a1', '6a2'],
        parentId: '6',
      }),
      node('6a1', 'listMarker', { name: { value: '• ' }, childIds: ['6a1t'], parentId: '6a' }),
      node('6a1t', 'StaticText', { name: { value: '• ' }, parentId: '6a1' }),
      node('6a2', 'StaticText', { name: { value: 'First item' }, parentId: '6a' }),
      node('6b', 'listitem', {
        properties: [{ name: 'level', value: { value: 1 } }],
        childIds: ['6b1', '6b2', '6b3'],
        parentId: '6',
      }),
      node('6b1', 'listMarker', { name: { value: '• ' }, parentId: '6b' }),
      node('6b2', 'StaticText', { name: { value: 'Second item ' }, parentId: '6b' }),
      node('6b3', 'link', {
        name: { value: 'link' },
        backendDOMNodeId: 101,
        childIds: ['6b3t'],
        parentId: '6b',
      }),
      node('6b3t', 'StaticText', { name: { value: 'link' }, parentId: '6b3' }),
    ])

    expect(outline.lines).toEqual([
      '- heading "Heading" [level=1]',
      '- paragraph "A paragraph of plain English text with no other elements."',
      '- text "A div of plain English text."',
      '- paragraph',
      '  - text "Mixed"',
      '  - strong "bold"',
      '  - text "and"',
      '  - emphasis "italic"',
      '  - text "text in a paragraph."',
      '- list:',
      '  - listitem [level=1]',
      '    - listmarker "•"',
      '    - text "First item"',
      '  - listitem [level=1]',
      '    - listmarker "•"',
      '    - text "Second item"',
      '    - link "link" [ref=e1]',
    ])
    expect([...outline.refs.entries()]).toEqual([['e1', 101]])
  })

  it('preserves mixed inline links inside paragraphs with surrounding text and refs', () => {
    const outline = buildOutline([
      node('1', 'RootWebArea', { childIds: ['2'] }),
      node('2', 'paragraph', { childIds: ['3', '4', '5'], parentId: '1' }),
      node('3', 'StaticText', { name: { value: 'Read ' }, parentId: '2' }),
      node('4', 'link', {
        name: { value: 'the docs' },
        backendDOMNodeId: 12,
        childIds: ['4a'],
        parentId: '2',
      }),
      node('4a', 'StaticText', { name: { value: 'the docs' }, parentId: '4' }),
      node('5', 'StaticText', { name: { value: ' before deploying.' }, parentId: '2' }),
    ])

    expect(outline.lines).toEqual([
      '- paragraph',
      '  - text "Read"',
      '  - link "the docs" [ref=e1]',
      '  - text "before deploying."',
    ])
    expect(outline.refs.get('e1')).toBe(12)
  })

  it('preserves text in nested divs, spans, pre/code blocks, and markerless list items', () => {
    const outline = buildOutline([
      node('1', 'RootWebArea', { childIds: ['2', '3', '4', '5', '6'] }),
      // Deeply nested div > span > StaticText collapses to a single text line.
      node('2', 'generic', { childIds: ['2a'], parentId: '1' }),
      node('2a', 'generic', { childIds: ['2b'], parentId: '2' }),
      node('2b', 'StaticText', { name: { value: 'Nested span text' }, parentId: '2a' }),

      // Separate sibling spans stay distinct instead of gluing words together.
      node('3', 'generic', { childIds: ['3a', '3b'], parentId: '1' }),
      node('3a', 'generic', { childIds: ['3a1'], parentId: '3' }),
      node('3a1', 'StaticText', { name: { value: 'Status' }, parentId: '3a' }),
      node('3b', 'generic', { childIds: ['3b1'], parentId: '3' }),
      node('3b1', 'StaticText', { name: { value: 'Healthy' }, parentId: '3b' }),

      // <pre> with multi-line StaticText normalizes to a single line.
      node('4', 'generic', { childIds: ['4t'], parentId: '1' }),
      node('4t', 'StaticText', { name: { value: 'line 1\n  line 2\n' }, parentId: '4' }),

      // <pre><code> with LineBreak nodes coalesces cleanly without empty linebreak rows.
      node('5', 'generic', { childIds: ['5a'], parentId: '1' }),
      node('5a', 'code', { childIds: ['5b', '5c', '5d'], parentId: '5' }),
      node('5b', 'StaticText', { name: { value: 'const a = 1' }, parentId: '5a' }),
      node('5c', 'LineBreak', { name: { value: '\n' }, childIds: ['5c1'], parentId: '5a' }),
      node('5c1', 'InlineTextBox', { name: { value: '\n' }, parentId: '5c' }),
      node('5d', 'StaticText', { name: { value: 'const b = 2' }, parentId: '5a' }),

      // Markerless list item inlines its single text child.
      node('6', 'list', { childIds: ['6a'], parentId: '1' }),
      node('6a', 'listitem', { childIds: ['6a1'], parentId: '6' }),
      node('6a1', 'StaticText', { name: { value: 'Only item' }, parentId: '6a' }),
    ])

    expect(outline.lines).toEqual([
      '- text "Nested span text"',
      '- generic',
      '  - text "Status"',
      '  - text "Healthy"',
      '- text "line 1 line 2"',
      '- code "const a = 1 const b = 2"',
      '- list:',
      '  - listitem "Only item"',
    ])
  })

  it('does not duplicate text already carried by headings, buttons, links, or cells', () => {
    const outline = buildOutline([
      node('1', 'RootWebArea', { childIds: ['2', '3', '4', '5', '6'] }),
      // Heading with nested formatting: no duplicate text and no empty emphasis child.
      node('2', 'heading', {
        name: { value: 'Hello world' },
        properties: [{ name: 'level', value: { value: 1 } }],
        childIds: ['2a', '2b'],
        parentId: '1',
      }),
      node('2a', 'StaticText', { name: { value: 'Hello ' }, parentId: '2' }),
      node('2b', 'emphasis', { childIds: ['2b1'], parentId: '2' }),
      node('2b1', 'StaticText', { name: { value: 'world' }, parentId: '2b' }),

      // Heading containing an interactive link keeps the link ref without duplicating text.
      node('3', 'heading', {
        name: { value: 'Read the docs now' },
        properties: [{ name: 'level', value: { value: 2 } }],
        childIds: ['3a', '3b', '3c'],
        parentId: '1',
      }),
      node('3a', 'StaticText', { name: { value: 'Read ' }, parentId: '3' }),
      node('3b', 'link', {
        name: { value: 'the docs' },
        backendDOMNodeId: 21,
        childIds: ['3b1'],
        parentId: '3',
      }),
      node('3b1', 'StaticText', { name: { value: 'the docs' }, parentId: '3b' }),
      node('3c', 'StaticText', { name: { value: ' now' }, parentId: '3' }),

      // Button with nested span and strong: no duplicate text or empty wrappers.
      node('4', 'button', {
        name: { value: 'Save changes' },
        backendDOMNodeId: 22,
        childIds: ['4a', '4b', '4c'],
        parentId: '1',
      }),
      node('4a', 'generic', { childIds: ['4a1'], parentId: '4' }),
      node('4a1', 'StaticText', { name: { value: 'Save' }, parentId: '4a' }),
      node('4b', 'StaticText', { name: { value: ' ' }, parentId: '4' }),
      node('4c', 'strong', { childIds: ['4c1'], parentId: '4' }),
      node('4c1', 'StaticText', { name: { value: 'changes' }, parentId: '4c' }),

      // Textbox with UA shadow text mirroring its value does not repeat the value.
      node('5', 'textbox', {
        name: { value: 'Email' },
        value: { value: 'a@example.com' },
        backendDOMNodeId: 23,
        childIds: ['5a'],
        parentId: '1',
      }),
      node('5a', 'generic', { childIds: ['5a1'], parentId: '5' }),
      node('5a1', 'StaticText', { name: { value: 'a@example.com' }, parentId: '5a' }),

      // Table with named header, unnamed cell, named cell, and aria-labeled cell.
      node('6', 'table', { childIds: ['6a', '6b'], parentId: '1' }),
      node('6a', 'row', { childIds: ['6a1'], parentId: '6' }),
      node('6a1', 'columnheader', {
        name: { value: 'Name' },
        childIds: ['6a1t'],
        parentId: '6a',
      }),
      node('6a1t', 'StaticText', { name: { value: 'Name' }, parentId: '6a1' }),
      node('6b', 'row', { childIds: ['6b1', '6b2', '6b3'], parentId: '6' }),
      node('6b1', 'cell', { childIds: ['6b1t'], parentId: '6b' }),
      node('6b1t', 'StaticText', { name: { value: 'Alice' }, parentId: '6b1' }),
      node('6b2', 'cell', { name: { value: 'Engineer' }, childIds: ['6b2t'], parentId: '6b' }),
      node('6b2t', 'StaticText', { name: { value: 'Engineer' }, parentId: '6b2' }),
      node('6b3', 'cell', { name: { value: 'Status' }, childIds: ['6b3t'], parentId: '6b' }),
      node('6b3t', 'StaticText', { name: { value: 'Active' }, parentId: '6b3' }),
    ])

    expect(outline.lines).toEqual([
      '- heading "Hello world" [level=1]',
      '- heading "Read the docs now" [level=2]',
      '  - link "the docs" [ref=e1]',
      '- button "Save changes" [ref=e2]',
      '- textbox "Email" [value="a@example.com"] [ref=e3]',
      '- table:',
      '  - row:',
      '    - columnheader "Name"',
      '  - row:',
      '    - cell "Alice"',
      '    - cell "Engineer"',
      '    - cell "Status"',
      '      - text "Active"',
    ])
  })

  it('preserves body text inside named landmarks and dialogs', () => {
    const outline = buildOutline([
      node('1', 'RootWebArea', { childIds: ['2', '3'] }),
      node('2', 'region', { name: { value: 'Introduction' }, childIds: ['2a'], parentId: '1' }),
      node('2a', 'paragraph', { childIds: ['2a1'], parentId: '2' }),
      node('2a1', 'StaticText', { name: { value: 'Introduction' }, parentId: '2a' }),
      node('3', 'dialog', { name: { value: 'Confirm' }, childIds: ['3a', '3b'], parentId: '1' }),
      node('3a', 'paragraph', { childIds: ['3a1'], parentId: '3' }),
      node('3a1', 'StaticText', { name: { value: 'Delete this item?' }, parentId: '3a' }),
      node('3b', 'button', {
        name: { value: 'Delete' },
        backendDOMNodeId: 30,
        childIds: ['3b1'],
        parentId: '3',
      }),
      node('3b1', 'StaticText', { name: { value: 'Delete' }, parentId: '3b' }),
    ])

    expect(outline.lines).toEqual([
      '- region "Introduction":',
      '  - paragraph "Introduction"',
      '- dialog "Confirm":',
      '  - paragraph "Delete this item?"',
      '  - button "Delete" [ref=e1]',
    ])
  })

  it('normalizes whitespace, skips whitespace-only nodes, and escapes quotes', () => {
    const outline = buildOutline([
      node('1', 'RootWebArea', { childIds: ['2', '3', '4', '5'] }),
      // Whitespace-only paragraph and div are dropped.
      node('2', 'paragraph', { childIds: ['2a'], parentId: '1' }),
      node('2a', 'StaticText', { name: { value: '  \n\t\u00a0 ' }, parentId: '2' }),
      node('3', 'generic', { childIds: ['3a'], parentId: '1' }),
      node('3a', 'StaticText', { name: { value: '\r\n   ' }, parentId: '3' }),
      // Adjacent text nodes separated by a whitespace node keep a single space.
      node('4', 'paragraph', { childIds: ['4a', '4b', '4c'], parentId: '1' }),
      node('4a', 'StaticText', { name: { value: '  Say "hi" ' }, parentId: '4' }),
      node('4b', 'StaticText', { name: { value: '   ' }, parentId: '4' }),
      node('4c', 'StaticText', { name: { value: 'to\n\tC:\\Users  ' }, parentId: '4' }),
      // Ignored wrapper around text still passes the text through.
      node('5', 'generic', { ignored: true, childIds: ['5a'], parentId: '1' }),
      node('5a', 'StaticText', { name: { value: 'Visible through ignored' }, parentId: '5' }),
    ])

    expect(outline.lines).toEqual([
      '- paragraph "Say \\"hi\\" to C:\\\\Users"',
      '- text "Visible through ignored"',
    ])
  })

  it('truncates oversized text nodes cleanly and enforces the line cap', () => {
    const longText = 'a'.repeat(MAX_TEXT_LENGTH + 50)
    const emojiText = '😀'.repeat(MAX_TEXT_LENGTH + 5)
    const outline = buildOutline([
      node('1', 'RootWebArea', { childIds: ['2', '3'] }),
      node('2', 'paragraph', { childIds: ['2a'], parentId: '1' }),
      node('2a', 'StaticText', { name: { value: longText }, parentId: '2' }),
      node('3', 'paragraph', { childIds: ['3a'], parentId: '1' }),
      node('3a', 'StaticText', { name: { value: emojiText }, parentId: '3' }),
    ])

    expect(outline.lines[0]).toBe(`- paragraph "${'a'.repeat(MAX_TEXT_LENGTH - 1)}…"`)
    // Truncation respects Unicode code points and never leaves a broken surrogate.
    expect(outline.lines[1]).toBe(`- paragraph "${'😀'.repeat(MAX_TEXT_LENGTH - 1)}…"`)

    const many = Array.from({ length: MAX_SNAPSHOT_LINES + 10 }, (_, i) =>
      node(`p${i}`, 'paragraph', { childIds: [`t${i}`], parentId: '1' }),
    )
    const texts = Array.from({ length: MAX_SNAPSHOT_LINES + 10 }, (_, i) =>
      node(`t${i}`, 'StaticText', { name: { value: `Line ${i}` }, parentId: `p${i}` }),
    )
    const capped = buildOutline([
      node('1', 'RootWebArea', { childIds: many.map((n) => n.nodeId) }),
      ...many,
      ...texts,
    ])
    expect(capped.lines).toHaveLength(MAX_SNAPSHOT_LINES)
    expect(capped.more).toBe(10)
    expect(outlineText({ url: 'http://localhost/', title: 'Long' }, capped)).toMatch(
      /\n… 10 more lines$/,
    )
  })
})
