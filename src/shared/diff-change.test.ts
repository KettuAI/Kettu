import { describe, expect, it } from 'vitest'
import {
  applyChangesInLines,
  diffChangeIdentityKeys,
  extractDiffChangeRefs,
  hashDiffChange,
  isValidDiffChangeRef,
  mergeRestoredChangeSelection,
  reconcileExcludedChanges,
  revertChangeInLines,
  selectIncludedChanges,
  shiftExcludedKeysAfterRemoval,
  shiftExcludedKeysAfterRestore,
  splitLinesKeepEol,
  validateChangesAgainstLines,
} from './diff-change'
import type { SplitDiffInput } from './split-diff'

describe('splitLinesKeepEol', () => {
  it('keeps LF, CRLF, and missing final line ends intact', () => {
    expect(splitLinesKeepEol('')).toEqual([])
    expect(splitLinesKeepEol('\n')).toEqual(['\n'])
    expect(splitLinesKeepEol('a\nb\n')).toEqual(['a\n', 'b\n'])
    expect(splitLinesKeepEol('a\nb')).toEqual(['a\n', 'b'])
    expect(splitLinesKeepEol('a\r\nb\r\nc')).toEqual(['a\r\n', 'b\r\n', 'c'])
    expect(splitLinesKeepEol('a\rb')).toEqual(['a\rb'])
  })
})

describe('diff-change locators and splicing', () => {
  it('extracts, validates, reverts, and selectively applies changes across positions', () => {
    const oldLines = ['a\n', 'b\n', 'c\n', 'd\n', 'e\n', 'f\n']
    const newLines = ['A\n', 'b\n', 'c\n', 'D1\n', 'D2\n', 'e\n']
    const input: SplitDiffInput = {
      oldLines,
      newLines,
      isPartial: false,
      hunks: [
        {
          collapsedBefore: 0,
          deletionStart: 1,
          deletionCount: 6,
          deletionLineIndex: 0,
          additionStart: 1,
          additionCount: 6,
          additionLineIndex: 0,
          hunkContent: [
            {
              type: 'change',
              deletions: 1,
              deletionLineIndex: 0,
              additions: 1,
              additionLineIndex: 0,
            },
            { type: 'context', lines: 2, deletionLineIndex: 1, additionLineIndex: 1 },
            {
              type: 'change',
              deletions: 1,
              deletionLineIndex: 3,
              additions: 2,
              additionLineIndex: 3,
            },
            { type: 'context', lines: 1, deletionLineIndex: 4, additionLineIndex: 5 },
            {
              type: 'change',
              deletions: 1,
              deletionLineIndex: 5,
              additions: 0,
              additionLineIndex: 6,
            },
          ],
        },
      ],
    }

    const refs = extractDiffChangeRefs(input)
    expect(refs).toHaveLength(3)
    expect(validateChangesAgainstLines(oldLines, newLines, refs)).toBe(true)

    // Reverting each change individually restores only that change.
    expect(revertChangeInLines(oldLines, newLines, refs[0]!).join('')).toBe('a\nb\nc\nD1\nD2\ne\n')
    expect(revertChangeInLines(oldLines, newLines, refs[1]!).join('')).toBe('A\nb\nc\nd\ne\n')
    expect(revertChangeInLines(oldLines, newLines, refs[2]!).join('')).toBe(
      'A\nb\nc\nD1\nD2\ne\nf\n',
    )

    // Applying only a subset (for partial commit) builds the exact intermediate file.
    expect(applyChangesInLines(oldLines, newLines, [refs[1]!]).join('')).toBe(
      'a\nb\nc\nD1\nD2\ne\nf\n',
    )
    expect(applyChangesInLines(oldLines, newLines, refs).join('')).toBe(newLines.join(''))
  })

  it('clamps -1 indices produced for empty-file transitions', () => {
    const emptyToText: SplitDiffInput = {
      oldLines: [],
      newLines: ['hello\n'],
      isPartial: false,
      hunks: [
        {
          collapsedBefore: 0,
          deletionStart: 0,
          deletionCount: 0,
          deletionLineIndex: -1,
          additionStart: 1,
          additionCount: 1,
          additionLineIndex: 0,
          hunkContent: [
            {
              type: 'change',
              deletions: 0,
              deletionLineIndex: -1,
              additions: 1,
              additionLineIndex: 0,
            },
          ],
        },
      ],
    }
    const refs = extractDiffChangeRefs(emptyToText)
    expect(refs).toHaveLength(1)
    expect(refs[0]).toMatchObject({ oldStart: 0, oldCount: 0, newStart: 0, newCount: 1 })
    expect(validateChangesAgainstLines([], ['hello\n'], refs)).toBe(true)
    expect(revertChangeInLines([], ['hello\n'], refs[0]!)).toEqual([])
  })

  it('rejects tampered contentHash, out-of-bounds spans, overlapping spans, and no-op changes', () => {
    const oldLines = ['a\n', 'b\n']
    const newLines = ['A\n', 'b\n']
    const valid = {
      oldStart: 0,
      oldCount: 1,
      newStart: 0,
      newCount: 1,
      contentHash: hashDiffChange(['a\n'], ['A\n']),
    }
    expect(validateChangesAgainstLines(oldLines, newLines, [valid])).toBe(true)
    expect(
      validateChangesAgainstLines(oldLines, newLines, [{ ...valid, contentHash: '0'.repeat(64) }]),
    ).toBe(false)
    expect(validateChangesAgainstLines(oldLines, newLines, [{ ...valid, oldCount: 3 }])).toBe(false)
    expect(validateChangesAgainstLines(oldLines, newLines, [valid, valid])).toBe(false)

    const noop = {
      oldStart: 1,
      oldCount: 1,
      newStart: 1,
      newCount: 1,
      contentHash: hashDiffChange(['b\n'], ['b\n']),
    }
    expect(validateChangesAgainstLines(oldLines, newLines, [noop])).toBe(false)

    expect(isValidDiffChangeRef(valid)).toBe(true)
    expect(isValidDiffChangeRef({ ...valid, oldCount: 0, newCount: 0 })).toBe(false)
    expect(isValidDiffChangeRef({ ...valid, oldStart: -1 })).toBe(false)
    expect(isValidDiffChangeRef({ ...valid, contentHash: 'not-a-hash' })).toBe(false)
  })

  it('returns empty refs for partial patches and assigns deterministic occurrence keys', () => {
    const partial: SplitDiffInput = {
      oldLines: ['a\n'],
      newLines: ['b\n'],
      isPartial: true,
      hunks: [
        {
          collapsedBefore: 10,
          deletionStart: 11,
          deletionCount: 1,
          deletionLineIndex: 0,
          additionStart: 11,
          additionCount: 1,
          additionLineIndex: 0,
          hunkContent: [
            {
              type: 'change',
              deletions: 1,
              deletionLineIndex: 0,
              additions: 1,
              additionLineIndex: 0,
            },
          ],
        },
      ],
    }
    expect(extractDiffChangeRefs(partial)).toEqual([])

    const sameHash = hashDiffChange(['a\n'], ['b\n'])
    const otherHash = hashDiffChange(['c\n'], ['d\n'])
    expect(
      diffChangeIdentityKeys([
        { contentHash: sameHash },
        { contentHash: otherHash },
        { contentHash: sameHash },
      ]),
    ).toEqual([`${sameHash}:0`, `${otherHash}:0`, `${sameHash}:1`])
  })

  it('reconciles unticked change keys across file edits and selects included changes', () => {
    const hA = hashDiffChange(['a\n'], ['A\n'])
    const hB = hashDiffChange(['b\n'], ['B\n'])
    const hC = hashDiffChange(['c\n'], ['C\n'])
    const hNew = hashDiffChange(['d\n'], ['D\n'])

    // Unchanged unticked change keeps its unticked state when new changes arrive or others shift.
    expect(reconcileExcludedChanges([`${hNew}:0`, `${hB}:0`, `${hC}:0`], [`${hB}:0`])).toEqual({
      kind: 'partial',
      excludedKeys: [`${hB}:0`],
    })
    // Removing the only unticked change returns to all ticked.
    expect(reconcileExcludedChanges([`${hA}:0`, `${hC}:0`], [`${hB}:0`])).toEqual({ kind: 'all' })
    // Removing all ticked changes so only unticked remain marks the file as none ticked.
    expect(reconcileExcludedChanges([`${hB}:0`], [`${hB}:0`])).toEqual({ kind: 'none' })
    // Empty diff returns all (nothing left to exclude).
    expect(reconcileExcludedChanges([], [`${hB}:0`])).toEqual({ kind: 'all' })

    const changes = [
      { oldStart: 0, oldCount: 1, newStart: 0, newCount: 1, contentHash: hA },
      { oldStart: 2, oldCount: 1, newStart: 2, newCount: 1, contentHash: hB },
      { oldStart: 4, oldCount: 1, newStart: 4, newCount: 1, contentHash: hC },
    ]
    const keys = diffChangeIdentityKeys(changes)
    expect(selectIncludedChanges(changes, keys, [`${hA}:0`, `${hC}:0`])).toEqual([changes[1]])
    expect(selectIncludedChanges(changes, keys, [])).toEqual(changes)
  })

  it('shifts later identical excluded occurrences when an earlier identical change is reverted (#11394)', () => {
    const hSame = hashDiffChange(['enabled=false\n'], ['enabled=true\n'])
    const hGamma = hashDiffChange(['level=0\n'], ['level=1\n'])

    // [alpha(H:0, ticked), beta(H:1, unticked), gamma(G:0, ticked)] -> revert alpha(H:0).
    expect(shiftExcludedKeysAfterRemoval([`${hSame}:1`], `${hSame}:0`)).toEqual([`${hSame}:0`])
    expect(
      reconcileExcludedChanges([`${hSame}:0`, `${hGamma}:0`], [`${hSame}:1`], {
        removedKey: `${hSame}:0`,
      }),
    ).toEqual({
      kind: 'partial',
      excludedKeys: [`${hSame}:0`],
    })

    // Reverting an excluded occurrence drops only that occurrence and shifts later ones down.
    expect(shiftExcludedKeysAfterRemoval([`${hSame}:0`, `${hSame}:2`], `${hSame}:0`)).toEqual([
      `${hSame}:1`,
    ])
    expect(shiftExcludedKeysAfterRemoval([`${hSame}:0`, `${hSame}:2`], `${hSame}:2`)).toEqual([
      `${hSame}:0`,
    ])
    // Reverting the only ticked occurrence when only an identical unticked one survives -> none.
    expect(
      reconcileExcludedChanges([`${hSame}:0`], [`${hSame}:1`], {
        removedKey: `${hSame}:0`,
      }),
    ).toEqual({ kind: 'none' })
  })

  it('merges a restored change into current selection on undo without dropping intervening toggles (#11396)', () => {
    const hSame = hashDiffChange(['enabled=false\n'], ['enabled=true\n'])
    const hA = hashDiffChange(['enabled=false\n'], ['enabled=auto\n'])
    const hB = hashDiffChange(['enabled=false\n'], ['enabled=true\n'])
    const hG = hashDiffChange(['level=0\n'], ['level=1\n'])

    // Distinct edits: revert alpha (was ticked), untick gamma, then Undo -> [true, true, false].
    expect(
      mergeRestoredChangeSelection(
        [`${hA}:0`, `${hB}:0`, `${hG}:0`],
        [`${hG}:0`],
        `${hA}:0`,
        false,
      ),
    ).toEqual({
      kind: 'partial',
      excludedKeys: [`${hG}:0`],
    })

    // Identical alpha/beta: beta was unticked, alpha reverted, gamma unticked (wholly left out),
    // then Undo -> alpha returns ticked while beta and gamma stay unticked.
    expect(
      mergeRestoredChangeSelection(
        [`${hSame}:0`, `${hSame}:1`, `${hG}:0`],
        [],
        `${hSame}:0`,
        false,
        true,
      ),
    ).toEqual({
      kind: 'partial',
      excludedKeys: [`${hSame}:1`, `${hG}:0`],
    })

    // Identical alpha/beta: both ticked -> revert alpha -> untick beta (now H:0) -> Undo shifts
    // beta back to H:1 while alpha (H:0) stays ticked.
    expect(shiftExcludedKeysAfterRestore([`${hSame}:0`], `${hSame}:0`)).toEqual([`${hSame}:1`])
    expect(
      mergeRestoredChangeSelection(
        [`${hSame}:0`, `${hSame}:1`, `${hG}:0`],
        [`${hSame}:0`],
        `${hSame}:0`,
        false,
      ),
    ).toEqual({
      kind: 'partial',
      excludedKeys: [`${hSame}:1`],
    })

    // Restoring an originally unticked alpha while gamma was also unticked after revert keeps both.
    expect(
      mergeRestoredChangeSelection([`${hA}:0`, `${hB}:0`, `${hG}:0`], [`${hG}:0`], `${hA}:0`, true),
    ).toEqual({
      kind: 'partial',
      excludedKeys: [`${hA}:0`, `${hG}:0`],
    })

    // Single-change file restores its own pre-revert ticked/unticked state cleanly.
    expect(mergeRestoredChangeSelection([`${hA}:0`], [], `${hA}:0`, true, false)).toEqual({
      kind: 'none',
    })
    expect(mergeRestoredChangeSelection([`${hA}:0`], [], `${hA}:0`, false, true)).toEqual({
      kind: 'all',
    })
  })
})
