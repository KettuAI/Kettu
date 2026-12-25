import { describe, expect, it } from 'vitest'
import { buildSplitLayout, type SplitDiffInput, type SplitDiffInputHunk } from './split-diff'
import {
  applySplitSelectionSpans,
  extractSplitSelectionText,
  foldInSplitSelection,
  lineAtSplitY,
  normalizeSplitSelection,
  selectAllSplitSide,
  splitSelectionRangeForLine,
  wordBoundsAt,
  type SplitTextSelection,
} from './split-diff-selection'

function makeFullDiff(blocks: ({ same: string[] } | { old: string[]; next: string[] })[]): {
  oldLines: string[]
  newLines: string[]
  hunks: SplitDiffInputHunk[]
  isPartial: boolean
} {
  const oldLines: string[] = []
  const newLines: string[] = []
  const hunks: SplitDiffInputHunk[] = []

  for (const block of blocks) {
    if ('same' in block) {
      for (const line of block.same) {
        oldLines.push(line)
        newLines.push(line)
      }
    } else {
      const delIdx = oldLines.length
      const addIdx = newLines.length
      for (const line of block.old) oldLines.push(line)
      for (const line of block.next) newLines.push(line)
      hunks.push({
        collapsedBefore: 0,
        deletionStart: block.old.length === 0 ? delIdx : delIdx + 1,
        deletionCount: block.old.length,
        deletionLineIndex: delIdx,
        additionStart: block.next.length === 0 ? addIdx : addIdx + 1,
        additionCount: block.next.length,
        additionLineIndex: addIdx,
        hunkContent: [
          {
            type: 'change',
            deletions: block.old.length,
            deletionLineIndex: delIdx,
            additions: block.next.length,
            additionLineIndex: addIdx,
          },
        ],
      })
    }
  }
  return { oldLines, newLines, hunks, isPartial: false }
}

const linesOf = (prefix: string, count: number, eol = '\n'): string[] =>
  Array.from({ length: count }, (_, i) => `${prefix}_${i + 1}${eol}`)

describe('extractSplitSelectionText', () => {
  it('includes folded unchanged lines and never includes fold bar labels', () => {
    const input = makeFullDiff([
      { same: linesOf('top', 2) },
      { old: ['old_first\n'], next: ['new_first\n'] },
      { same: linesOf('mid', 24) },
      { old: ['old_last\n'], next: ['new_last\n'] },
      { same: linesOf('bot', 2) },
    ])
    const layout = buildSplitLayout(input, new Set())
    const folds = layout.segments.filter((seg) => seg.kind === 'fold')
    expect(folds).toHaveLength(1)
    expect(folds[0]!.count).toBe(16)

    // Selection spans from the first change across the entire 16-line folded stretch into the second change.
    const sel: SplitTextSelection = {
      side: 'right',
      anchor: { line: 3, col: 4 },
      focus: { line: 28, col: 3 },
    }
    expect(foldInSplitSelection(sel, 'right', folds[0]!)).toBe(true)
    expect(foldInSplitSelection(sel, 'left', folds[0]!)).toBe(false)

    const extracted = extractSplitSelectionText(input.newLines, sel, { layout, isPartial: false })
    const expected = ['first', ...Array.from({ length: 24 }, (_, i) => `mid_${i + 1}`), 'new'].join(
      '\n',
    )
    expect(extracted).toBe(expected)
    expect(extracted).not.toContain('unmodified')
    expect(extracted).not.toContain('未改动')
  })

  it('normalizes bottom-to-top drags identically to top-to-bottom drags', () => {
    const lines = ['alpha beta\n', 'gamma delta\n', 'epsilon zeta\n', 'eta theta\n']
    const down: SplitTextSelection = {
      side: 'left',
      anchor: { line: 1, col: 6 },
      focus: { line: 4, col: 3 },
    }
    const up: SplitTextSelection = {
      side: 'left',
      anchor: { line: 4, col: 3 },
      focus: { line: 1, col: 6 },
    }
    expect(normalizeSplitSelection(up)).toEqual(normalizeSplitSelection(down))
    expect(extractSplitSelectionText(lines, up)).toBe('beta\ngamma delta\nepsilon zeta\neta')
    expect(extractSplitSelectionText(lines, down)).toBe('beta\ngamma delta\nepsilon zeta\neta')
  })

  it('extracts partial single-line selections in either direction', () => {
    const lines = ['export function assertRefundable(order: Order) {\n']
    const forward: SplitTextSelection = {
      side: 'right',
      anchor: { line: 1, col: 16 },
      focus: { line: 1, col: 32 },
    }
    const backward: SplitTextSelection = {
      side: 'right',
      anchor: { line: 1, col: 32 },
      focus: { line: 1, col: 16 },
    }
    expect(extractSplitSelectionText(lines, forward)).toBe('assertRefundable')
    expect(extractSplitSelectionText(lines, backward)).toBe('assertRefundable')
    expect(
      extractSplitSelectionText(lines, {
        side: 'right',
        anchor: { line: 1, col: 5 },
        focus: { line: 1, col: 5 },
      }),
    ).toBeNull()
  })

  it('handles CRLF files cleanly without leaving stray CR characters', () => {
    const input = makeFullDiff([
      { same: linesOf('hdr', 2, '\r\n') },
      { old: ['old_line\r\n'], next: ['new_line\r\n'] },
      { same: linesOf('body', 20, '\r\n') },
      { old: ['tail_old\r\n'], next: ['tail_new'] },
    ])
    const layout = buildSplitLayout(input, new Set())

    // Partial selection across CRLF lines.
    const partial = extractSplitSelectionText(input.newLines, {
      side: 'right',
      anchor: { line: 3, col: 4 },
      focus: { line: 5, col: 4 },
    })
    expect(partial).toBe('line\nbody_1\nbody')
    expect(partial).not.toContain('\r')

    // Select-all on CRLF file matches exact line count and content with no stray CR.
    const all = selectAllSplitSide(input.newLines, 'right', { layout, isPartial: false })
    expect(all).toEqual({
      side: 'right',
      anchor: { line: 1, col: 0 },
      focus: { line: 24, col: 'tail_new'.length },
    })
    const copied = extractSplitSelectionText(input.newLines, all, { layout, isPartial: false })
    expect(copied).not.toBeNull()
    expect(copied).not.toContain('\r')
    expect(copied!.split('\n')).toHaveLength(24)
    expect(copied!.split('\n')[0]).toBe('hdr_1')
    expect(copied!.split('\n')[2]).toBe('new_line')
    expect(copied!.split('\n')[23]).toBe('tail_new')
  })

  it('copies all 5,000+ lines of a large virtualized file verbatim on select-all', () => {
    const blocks: ({ same: string[] } | { old: string[]; next: string[] })[] = []
    for (let i = 0; i < 100; i++) {
      blocks.push({ same: linesOf(`block${i}_s`, 50) })
      blocks.push({ old: [`block${i}_old\n`], next: [`block${i}_new_a\n`, `block${i}_new_b\n`] })
    }
    const input = makeFullDiff(blocks)
    expect(input.newLines).toHaveLength(5200)
    const layout = buildSplitLayout(input, new Set())

    const all = selectAllSplitSide(input.newLines, 'right', { layout, isPartial: false })
    const copied = extractSplitSelectionText(input.newLines, all, { layout, isPartial: false })
    expect(copied).not.toBeNull()
    const copiedLines = copied!.split('\n')
    expect(copiedLines).toHaveLength(5200)
    expect(copiedLines[0]).toBe('block0_s_1')
    expect(copiedLines[50]).toBe('block0_new_a')
    expect(copiedLines[51]).toBe('block0_new_b')
    expect(copiedLines[5199]).toBe('block99_new_b')
  })

  it('extracts sparse lines accurately for partial patches without fold placeholders', () => {
    const input: SplitDiffInput = {
      oldLines: ['ctx1\n', 'del1\n', 'ctx2\n'],
      newLines: ['ctx1\n', 'add1\n', 'add2\n', 'ctx2\n'],
      isPartial: true,
      hunks: [
        {
          collapsedBefore: 42,
          deletionStart: 43,
          deletionCount: 3,
          deletionLineIndex: 0,
          additionStart: 43,
          additionCount: 4,
          additionLineIndex: 0,
          hunkContent: [
            { type: 'context', lines: 1, deletionLineIndex: 0, additionLineIndex: 0 },
            {
              type: 'change',
              deletions: 1,
              deletionLineIndex: 1,
              additions: 2,
              additionLineIndex: 1,
            },
            { type: 'context', lines: 1, deletionLineIndex: 2, additionLineIndex: 3 },
          ],
        },
      ],
    }
    const layout = buildSplitLayout(input, new Set())
    const all = selectAllSplitSide(input.newLines, 'right', { layout, isPartial: true })
    expect(all).toEqual({
      side: 'right',
      anchor: { line: 43, col: 0 },
      focus: { line: 46, col: 4 },
    })
    expect(extractSplitSelectionText(input.newLines, all, { layout, isPartial: true })).toBe(
      'ctx1\nadd1\nadd2\nctx2',
    )
  })
})

describe('splitSelectionRangeForLine & applySplitSelectionSpans', () => {
  it('computes per-line highlight ranges and splits syntax spans cleanly', () => {
    const sel: SplitTextSelection = {
      side: 'right',
      anchor: { line: 2, col: 4 },
      focus: { line: 4, col: 3 },
    }
    expect(splitSelectionRangeForLine(sel, 'left', 2, 10)).toBeNull()
    expect(splitSelectionRangeForLine(sel, 'right', 1, 10)).toBeNull()
    expect(splitSelectionRangeForLine(sel, 'right', 2, 10)).toEqual({
      start: 4,
      end: 10,
      includesLineBreak: true,
    })
    expect(splitSelectionRangeForLine(sel, 'right', 3, 0)).toEqual({
      start: 0,
      end: 0,
      includesLineBreak: true,
    })
    expect(splitSelectionRangeForLine(sel, 'right', 4, 10)).toEqual({
      start: 0,
      end: 3,
      includesLineBreak: false,
    })

    const merged = applySplitSelectionSpans(
      [
        { text: 'const ', color: 'kw', word: false, find: null },
        { text: 'value', color: 'id', word: true, find: null },
      ],
      [3, 9],
    )
    expect(merged).toEqual([
      { text: 'con', color: 'kw', word: false, find: null, selected: false },
      { text: 'st ', color: 'kw', word: false, find: null, selected: true },
      { text: 'val', color: 'id', word: true, find: null, selected: true },
      { text: 'ue', color: 'id', word: true, find: null, selected: false },
    ])
  })
})

describe('lineAtSplitY & wordBoundsAt', () => {
  it('maps content Y over rows, folds, and edges to exact line numbers', () => {
    const input = makeFullDiff([
      { same: linesOf('top', 2) },
      { old: ['old_1\n'], next: ['new_1\n'] },
      { same: linesOf('mid', 20) },
      { old: ['old_2\n'], next: ['new_2\n'] },
    ])
    const layout = buildSplitLayout(input, new Set())
    const fold = layout.segments.find((s) => s.kind === 'fold')!

    expect(lineAtSplitY(layout, 'right', 0)).toEqual({ line: 1, lineIndex: 0, edge: 'before' })
    expect(lineAtSplitY(layout, 'right', layout.padTop + 25)).toEqual({
      line: 2,
      lineIndex: 1,
      edge: 'inside',
    })
    // Upper half of fold snaps to line before fold; lower half snaps to line after fold.
    expect(lineAtSplitY(layout, 'right', fold.yr + 2)?.edge).toBe('after')
    expect(lineAtSplitY(layout, 'right', fold.yr + fold.hr - 2)?.edge).toBe('before')
    // Past bottom snaps to final line.
    expect(lineAtSplitY(layout, 'right', layout.totalRight + 200)).toEqual({
      line: 24,
      lineIndex: 23,
      edge: 'after',
    })
  })

  it('finds word boundaries for double-click selection', () => {
    expect(wordBoundsAt('assertRefundable(order, amount)', 4)).toEqual([0, 16])
    expect(wordBoundsAt('assertRefundable(order, amount)', 16)).toEqual([16, 17])
    expect(wordBoundsAt('  const x = 1', 1)).toEqual([0, 2])
  })
})
