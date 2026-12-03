import { Text } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import {
  clipPassageText,
  fileNoteMessage,
  fileQuote,
  formatFileReviewsPrompt,
  formatPassageLines,
  linesPassage,
  selectedPassage,
  spanLines,
} from './file-quote'

const doc = Text.of(['one', '  two', 'three', '', 'five'])
const at = (line: number, column = 0) => doc.line(line).from + column

describe('selectedPassage', () => {
  it('takes the text and lines of a selection inside the file', () => {
    expect(selectedPassage(doc, at(2, 2), at(3, 3))).toEqual({ lines: [2, 3], text: 'two\nthr' })
  })

  it('leaves out the line a selection of whole lines ends at the start of', () => {
    expect(selectedPassage(doc, at(2), at(4))).toEqual({ lines: [2, 3], text: '  two\nthree' })
  })

  it('starts on the next line when a selection starts at the end of one', () => {
    expect(selectedPassage(doc, at(1, 3), at(2, 5))).toEqual({ lines: [2, 2], text: '  two' })
  })

  it('is null for nothing but white space, and for the whole file', () => {
    expect(selectedPassage(doc, at(3, 5), at(5))).toBeNull()
    expect(selectedPassage(doc, at(2), at(2))).toBeNull()
    expect(selectedPassage(doc, 0, doc.length)).toBeNull()
  })

  it('drops a carriage return the file keeps at the end of a line', () => {
    const mixed = Text.of(['a\r', 'b', 'c'])
    expect(selectedPassage(mixed, 0, 4)).toEqual({ lines: [1, 2], text: 'a\nb' })
  })
})

describe('linesPassage', () => {
  it('extracts inclusive whole lines in ascending order and clamps bounds', () => {
    expect(linesPassage(doc, 3, 2)).toEqual({ lines: [2, 3], text: '  two\nthree' })
    expect(linesPassage(doc, 0, 99)).toEqual({
      lines: [1, 5],
      text: 'one\n  two\nthree\n\nfive',
    })
  })
})

describe('fileQuote', () => {
  it('names the file and its lines, then fences the code in its language', () => {
    expect(fileQuote('src/a.ts', { lines: [12, 13], text: 'const a = 1\n  b()' })).toBe(
      '`src/a.ts#L12-13`\n```ts startLine=12\nconst a = 1\n  b()\n```',
    )
    expect(fileQuote('Makefile', { lines: [4, 4], text: 'all:' })).toBe(
      '`Makefile#L4`\n```text startLine=4\nall:\n```',
    )
  })

  it('fences code holding backticks with a longer fence', () => {
    expect(fileQuote('a.md', { lines: [1, 3], text: '```js\nx\n```' })).toBe(
      '`a.md#L1-3`\n````md startLine=1\n```js\nx\n```\n````',
    )
  })

  it('quotes a passage of rendered Markdown as a reply passage is quoted', () => {
    expect(fileQuote('docs/a.md', { lines: null, text: 'First\nsecond' })).toBe(
      '`docs/a.md`\n> First\n> second',
    )
  })

  it('summarizes a long passage with file lines, symbol list and head/tail excerpt', () => {
    const text = [
      'export function alpha() {',
      ...Array.from({ length: 200 }, (_, i) => `  const item${i} = ${i}`),
      '}',
      'export class BetaService {}',
    ].join('\n')
    const quote = fileQuote('src/service.ts', { lines: [10, 212], text })
    expect(quote).toContain('`src/service.ts#L10-212`')
    expect(quote).toContain('Summary (')
    expect(quote).toContain('symbols: alpha, BetaService')
    expect(quote).toContain('lines omitted (read src/service.ts#L10-212)')
    expect(quote.length).toBeLessThan(1500)
  })

  it('formats multi-file review batches in order', () => {
    const prompt = formatFileReviewsPrompt([
      { path: 'src/a.ts', startLine: 2, endLine: 2, text: 'const x = 1', comment: 'Rename x' },
      { path: 'src/b.ts', startLine: 5, endLine: 6, text: 'a()\nb()', comment: 'Guard error' },
    ])
    expect(prompt).toBe(
      '`src/a.ts#L2`\n```ts startLine=2\nconst x = 1\n```\n\nRename x\n\n`src/b.ts#L5-6`\n```ts startLine=5\na()\nb()\n```\n\nGuard error',
    )
  })
})

describe('formatPassageLines, clipPassageText, and fileNoteMessage', () => {
  it('formats single-line, multi-line, and prose line badges cleanly', () => {
    expect(formatPassageLines(null)).toBeNull()
    expect(formatPassageLines([12, 12])).toBe('L12')
    expect(formatPassageLines([12, 18])).toBe('L12\u2013L18')
  })

  it('clips oversized excerpts at line boundaries consistently with fileQuote', () => {
    const short = 'const x = 1\nconst y = 2'
    expect(clipPassageText(short)).toBe(short)

    const long = Array.from({ length: 400 }, (_, i) => `line ${i}`).join('\n')
    const clipped = clipPassageText(long)
    expect(clipped.length).toBeLessThan(2050)
    expect(clipped.endsWith('\n…')).toBe(true)
  })

  it('reuses fileQuote to attach only the selected excerpt together with the note', () => {
    const passage = selectedPassage(doc, at(2), at(4))!
    const message = fileNoteMessage('src/example.ts', passage, '  Please simplify this branch.  ')
    expect(message).toBe(
      '`src/example.ts#L2-3`\n```ts startLine=2\n  two\nthree\n```\n\nPlease simplify this branch.',
    )
    expect(message).not.toContain('one')
    expect(message).not.toContain('five')
  })

  it('formats single-line and rendered Markdown notes without duplicating blank lines', () => {
    expect(fileNoteMessage('Makefile', { lines: [4, 4], text: 'all:' }, 'Add test target')).toBe(
      '`Makefile#L4`\n```text startLine=4\nall:\n```\n\nAdd test target',
    )
    expect(fileNoteMessage('README.md', { lines: null, text: 'Old intro' }, 'Clarify setup')).toBe(
      '`README.md`\n> Old intro\n\nClarify setup',
    )
    expect(fileNoteMessage('Makefile', { lines: [4, 4], text: 'all:' }, '   ')).toBe(
      fileQuote('Makefile', { lines: [4, 4], text: 'all:' }),
    )
  })
})

describe('spanLines', () => {
  const text = '# Title\n\nFirst para\ngoes on.\n\n- one\n- two\n'
  it('gives the lines a block covers', () => {
    const from = text.indexOf('First')
    expect(spanLines(text, from, text.indexOf('\n\n- one'))).toEqual([3, 4])
    expect(spanLines(text, 0, 7)).toEqual([1, 1])
  })
  it('counts no line for a trailing line break', () => {
    expect(spanLines(text, text.indexOf('- one'), text.length)).toEqual([6, 7])
  })
  it('keeps a span inside the text', () => {
    expect(spanLines(text, -4, 999)).toEqual([1, 7])
    expect(spanLines('', 0, 0)).toEqual([1, 1])
  })
})

describe('fileQuote of rendered Markdown', () => {
  it('quotes prose under its line range', () => {
    expect(fileQuote('docs/a.md', { lines: [3, 4], text: 'First para', prose: true })).toBe(
      '`docs/a.md#L3-4`\n> First para',
    )
    expect(
      fileNoteMessage('docs/a.md', { lines: [6, 6], text: 'one', prose: true }, 'Reword'),
    ).toBe('`docs/a.md#L6`\n> one\n\nReword')
  })
})
