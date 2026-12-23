import { describe, expect, it } from 'vitest'
import {
  applyLineBreakEdits,
  dominantLineBreak,
  joinEditorLines,
  lineBreakOf,
  lineChange,
  preserveEditorLineBreaks,
  sameLineBreaks,
  splitEditorText,
  type LineBreak,
} from './editor-text'

describe('editor-text', () => {
  describe('lineBreakOf', () => {
    it('returns the first line break and defaults to LF when none exists', () => {
      expect(lineBreakOf('')).toBe('\n')
      expect(lineBreakOf('single line')).toBe('\n')
      expect(lineBreakOf('a\nb\r\nc')).toBe('\n')
      expect(lineBreakOf('a\r\nb\nc')).toBe('\r\n')
      expect(lineBreakOf('a\rb\nc')).toBe('\r')
    })
  })

  describe('dominantLineBreak', () => {
    it('picks the most frequent break and breaks ties by earliest occurrence', () => {
      expect(dominantLineBreak([])).toBe('\n')
      expect(dominantLineBreak(['\r\n', '\r\n', '\r\n'])).toBe('\r\n')
      expect(dominantLineBreak(['\n', '\n', '\n'])).toBe('\n')
      expect(dominantLineBreak(['\r', '\r'])).toBe('\r')
      expect(dominantLineBreak(['\r\n', '\n', '\r\n'])).toBe('\r\n')
      expect(dominantLineBreak(['\r\n', '\n', '\n'])).toBe('\n')
      expect(dominantLineBreak(['\r\n', '\n'])).toBe('\r\n')
      expect(dominantLineBreak(['\n', '\r\n'])).toBe('\n')
      expect(dominantLineBreak(['\r', '\n', '\r\n'])).toBe('\r')
      expect(dominantLineBreak(['\r\n', '\n', '\r', '\n', '\r'])).toBe('\n')
    })
  })

  describe('splitEditorText and joinEditorLines', () => {
    it('splits mixed CRLF and LF into physical lines and round-trips byte-identically', () => {
      const raw = 'one\r\ntwo\nthree\r\nfour'
      const parsed = splitEditorText(raw)
      expect(parsed).toEqual({
        lines: ['one', 'two', 'three', 'four'],
        breaks: ['\r\n', '\n', '\r\n'],
        defaultBreak: '\r\n',
      })
      expect(joinEditorLines(parsed.lines, parsed.breaks, parsed.defaultBreak)).toBe(raw)
    })

    it('splits mixed LF and CRLF without leaving stray CR characters in line text', () => {
      const raw = 'one\ntwo\r\nthree\nfour'
      const parsed = splitEditorText(raw)
      expect(parsed).toEqual({
        lines: ['one', 'two', 'three', 'four'],
        breaks: ['\n', '\r\n', '\n'],
        defaultBreak: '\n',
      })
      expect(joinEditorLines(parsed.lines, parsed.breaks, parsed.defaultBreak)).toBe(raw)
    })

    it('preserves uniform CRLF, LF, CR, and mixed CRLF+CR+LF files', () => {
      for (const raw of [
        '',
        'solo',
        'one\r\ntwo\r\nthree\r\nfour',
        'one\ntwo\nthree\nfour',
        'one\rtwo\rthree',
        'one\r\ntwo\rthree\nfour',
        'one\r\n',
        'one\n',
        'one\r',
        '\n\r\n\r\n\r',
        '\r\r\n',
        'alpha\r\n\u4f60\u597d\n\u{1f680}\r\nomega',
      ]) {
        const parsed = splitEditorText(raw)
        expect(parsed.breaks.length).toBe(parsed.lines.length - 1)
        expect(joinEditorLines(parsed.lines, parsed.breaks, parsed.defaultBreak)).toBe(raw)
      }
    })

    it('uses fallback break when lines exceed tracked breaks', () => {
      expect(joinEditorLines([], [])).toBe('')
      expect(joinEditorLines(['only'], [])).toBe('only')
      expect(joinEditorLines(['a', 'b', 'c'], ['\n'], '\r\n')).toBe('a\nb\r\nc')
    })
  })

  describe('breaks next to each other (#9817)', () => {
    const kinds: LineBreak[] = ['\r', '\n', '\r\n']

    it('keeps every line of each pair, whatever the inserted kind', () => {
      for (const first of kinds) {
        for (const second of kinds) {
          for (const fallback of kinds) {
            for (const lines of [
              ['a', '', 'b'],
              ['', '', ''],
            ]) {
              const saved = joinEditorLines(lines, [first, second], fallback)
              expect(splitEditorText(saved).lines).toEqual(lines)
            }
          }
          expect(joinEditorLines(['a', 'x', 'b'], [first, second])).toBe(`a${first}x${second}b`)
        }
      }
    })

    it('keeps every line of longer runs', () => {
      const runs = kinds.flatMap((a) =>
        kinds.flatMap((b) => kinds.flatMap((c) => kinds.map((d) => [a, b, c, d]))),
      )
      for (const run of runs) {
        for (const fallback of kinds) {
          const lines = ['', '', '', '', 'end']
          expect(splitEditorText(joinEditorLines(lines, run, fallback)).lines).toEqual(lines)
        }
      }
    })

    it('writes the inserted one of the two differently', () => {
      expect(joinEditorLines(['a', '', 'b'], ['\r', '\n'], '\n')).toBe('a\r\r\nb')
      expect(joinEditorLines(['a', '', 'b'], ['\r', '\n'], '\r')).toBe('a\r\n\nb')
    })

    it('keeps an empty line put into a draft', () => {
      const saved = preserveEditorLineBreaks('one\rtwo\nthree\nfour', 'one\n\ntwo\nthree\nfour')
      expect(splitEditorText(saved).lines).toEqual(['one', '', 'two', 'three', 'four'])
    })
  })

  describe('sameLineBreaks', () => {
    it('compares break arrays by reference and element values', () => {
      const a: LineBreak[] = ['\r\n', '\n', '\r\n']
      expect(sameLineBreaks(a, a)).toBe(true)
      expect(sameLineBreaks(a, ['\r\n', '\n', '\r\n'])).toBe(true)
      expect(sameLineBreaks(a, ['\r\n', '\r\n', '\r\n'])).toBe(false)
      expect(sameLineBreaks(a, ['\r\n', '\n'])).toBe(false)
    })
  })

  describe('applyLineBreakEdits', () => {
    it('returns the exact same reference when edits touch no line breaks', () => {
      const original: readonly LineBreak[] = ['\r\n', '\n', '\r\n']
      expect(applyLineBreakEdits(original, '\r\n', [])).toBe(original)
      expect(
        applyLineBreakEdits(original, '\r\n', [{ startLine: 3, endLine: 3, insertedBreaks: 0 }]),
      ).toBe(original)
    })

    it('inserts defaultBreak inside a line without altering surrounding breaks', () => {
      const original: readonly LineBreak[] = ['\r\n', '\n', '\r\n']
      expect(
        applyLineBreakEdits(original, '\r\n', [{ startLine: 2, endLine: 2, insertedBreaks: 1 }]),
      ).toEqual(['\r\n', '\r\n', '\n', '\r\n'])
    })

    it('keeps a line trailing break intact when keepTrailingBreak is set', () => {
      const original: readonly LineBreak[] = ['\r\n', '\n', '\r\n']
      expect(
        applyLineBreakEdits(original, '\r\n', [
          { startLine: 2, endLine: 2, insertedBreaks: 1, keepTrailingBreak: true },
        ]),
      ).toEqual(['\r\n', '\n', '\r\n', '\r\n'])
    })

    it('drops the deleted empty line break when dropNextBreak is set', () => {
      const afterEnter: readonly LineBreak[] = ['\r\n', '\n', '\r\n', '\r\n']
      expect(
        applyLineBreakEdits(afterEnter, '\r\n', [
          { startLine: 2, endLine: 3, insertedBreaks: 0, dropNextBreak: true },
        ]),
      ).toEqual(['\r\n', '\n', '\r\n'])
    })

    it('handles deleting a break and simultaneous multi-cursor edits', () => {
      const original: readonly LineBreak[] = ['\r\n', '\n', '\r\n']
      expect(
        applyLineBreakEdits(original, '\r\n', [{ startLine: 2, endLine: 3, insertedBreaks: 0 }]),
      ).toEqual(['\r\n', '\r\n'])
      expect(
        applyLineBreakEdits(original, '\r\n', [
          { startLine: 1, endLine: 1, insertedBreaks: 1, keepTrailingBreak: true },
          { startLine: 2, endLine: 2, insertedBreaks: 1, keepTrailingBreak: true },
        ]),
      ).toEqual(['\r\n', '\r\n', '\n', '\r\n', '\r\n'])
    })
  })

  describe('lineChange', () => {
    it('computes minimal change ranges for disk reloads', () => {
      expect(lineChange(['a', 'b'], ['a', 'b'])).toBeNull()
      expect(lineChange(['a', 'b', 'c'], ['a', 'B', 'c'])).toEqual({
        from: 2,
        to: 3,
        insert: ['B'],
      })
      expect(lineChange(['a', 'b'], ['a', 'b', 'c'])).toEqual({
        from: 3,
        to: 3,
        insert: ['', 'c'],
      })
      expect(lineChange(['a', 'b'], ['x', 'a', 'b'])).toEqual({
        from: 0,
        to: 0,
        insert: ['x', ''],
      })
      expect(lineChange(['a', 'b', 'c'], ['a', 'c'])).toEqual({
        from: 1,
        to: 3,
        insert: [],
      })
      expect(lineChange(['a', 'b'], ['b'])).toEqual({
        from: 0,
        to: 2,
        insert: [],
      })
    })
  })

  describe('preserveEditorLineBreaks', () => {
    it('preserves CRLF, CR, and LF endings for textarea-normalized edits', () => {
      const crlf = 'L1\r\nL2\r\nL3\r\n'
      const savedCrlf = preserveEditorLineBreaks(crlf, 'L1\nX2\nL3\n')
      expect(savedCrlf).toBe('L1\r\nX2\r\nL3\r\n')
      expect(Buffer.byteLength(savedCrlf, 'utf8')).toBe(12)

      const cr = 'L1\rL2\rL3\r'
      expect(preserveEditorLineBreaks(cr, 'L1\nX2\nL3\n')).toBe('L1\rX2\rL3\r')

      const lf = 'L1\nL2\nL3\n'
      expect(preserveEditorLineBreaks(lf, 'L1\nX2\nL3\n')).toBe('L1\nX2\nL3\n')
    })

    it('uses dominant break for inserted lines and preserves untouched mixed breaks', () => {
      expect(preserveEditorLineBreaks('L1\r\nL2\r\n', 'L1\nL2\nL3\n')).toBe('L1\r\nL2\r\nL3\r\n')
      expect(preserveEditorLineBreaks('L1\r\nL2\r\nL3\r\n', 'L1\nL2')).toBe('L1\r\nL2')
      expect(preserveEditorLineBreaks('L1\r\nL2\nL3\r\n', 'L1\nX2\nL3\n')).toBe('L1\r\nX2\nL3\r\n')
      expect(preserveEditorLineBreaks('L1\r\nL2\nL3\r\n', '0\nL1\nL2\nL3\n')).toBe(
        '0\r\nL1\r\nL2\nL3\r\n',
      )
      expect(preserveEditorLineBreaks('\uFEFFL1\r\nL2\r\n', '\uFEFFL1\nX2\n')).toBe(
        '\uFEFFL1\r\nX2\r\n',
      )
      expect(preserveEditorLineBreaks('single', 'single\nsecond')).toBe('single\nsecond')
      expect(preserveEditorLineBreaks('L1\r\nL2\r\n', '')).toBe('')
    })
  })
})
