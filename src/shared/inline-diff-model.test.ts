import { parsePatchFiles } from '@pierre/diffs'
import { describe, expect, it } from 'vitest'
import type { ChangedFile, FileDiff } from './git'
import {
  INLINE_DIFF_MAX_LINES,
  INLINE_DIFF_MAX_LINE_CHARS,
  prepareDiffTabView,
  prepareInlineDiff,
  truncateUnifiedPatch,
} from './inline-diff-model'
import enFiles from './locales/en/files.json'
import enGit from './locales/en/git.json'
import zhFiles from './locales/zh-CN/files.json'
import zhGit from './locales/zh-CN/git.json'

function makeLines(count: number, width = 80): string[] {
  const pad = 'x'.repeat(Math.max(1, width - 16))
  return Array.from({ length: count }, (_, index) => `line_${index + 1}_${pad}`)
}

function makeFile(
  path = 'src/large.ts',
  status: ChangedFile['status'] = 'modified',
  oldPath: string | null = null,
): Pick<ChangedFile, 'path' | 'oldPath' | 'status'> {
  return { path, oldPath, status }
}

function makeDiff(overrides: Partial<FileDiff> = {}): FileDiff {
  return {
    path: 'src/large.ts',
    oldText: null,
    newText: null,
    binary: false,
    tooLarge: false,
    ...overrides,
  }
}

describe('prepareInlineDiff (#4067)', () => {
  it('renders accurate hunk and real line number for a 100 KB-1 MB file edited at line 500', () => {
    // 4,000 lines * ~80 chars = ~320 KB per side (combined ~640 KB, well inside 100 KB-1 MB).
    const lines = makeLines(4_000, 80)
    const oldText = `${lines.join('\n')}\n`
    expect(oldText.length).toBeGreaterThan(250_000)

    const updated = [...lines]
    updated[499] = 'const editedAtLine500 = true'
    const newText = `${updated.join('\n')}\n`

    const view = prepareInlineDiff(makeFile(), makeDiff({ oldText, newText }), null)
    expect(view.kind).toBe('diff')
    if (view.kind !== 'diff') throw new Error('expected diff')
    expect(view.partial).toBe(false)
    expect(view.truncated).toBe(false)
    expect(view.shownLines).toBe(8)
    expect(view.totalLines).toBe(8)
    expect(view.patch).toBeDefined()
    expect(view.patch).toContain('@@ -497,7 +497,7 @@')
    expect(view.patch).toContain('+const editedAtLine500 = true')

    const parsed = parsePatchFiles(view.patch!, { throwOnError: true })
    const fileDiff = parsed[0]?.files[0]
    expect(fileDiff?.hunks).toHaveLength(1)
    expect(fileDiff?.hunks[0]?.deletionStart).toBe(497)
    expect(fileDiff?.hunks[0]?.additionStart).toBe(497)
    expect(fileDiff?.hunks[0]?.additionLines).toBe(1)
    expect(fileDiff?.hunks[0]?.deletionLines).toBe(1)
  })

  it('renders multiple real hunks and preserves no-newline-at-EOF markers', () => {
    const lines = makeLines(3_000, 80)
    const oldText = `${lines.join('\n')}\n`
    const updated = [...lines]
    updated[499] = 'const firstEdit = 1'
    updated[2_499] = 'const secondEdit = 2'
    // Also drop trailing newline at EOF.
    const newText = updated.join('\n')

    const view = prepareInlineDiff(
      makeFile('src/with space/中文文件.ts'),
      makeDiff({ path: 'src/with space/中文文件.ts', oldText, newText }),
      null,
    )
    expect(view.kind).toBe('diff')
    if (view.kind !== 'diff') throw new Error('expected diff')
    expect(view.truncated).toBe(false)
    expect(view.patch).toContain('@@ -497,7 +497,7 @@')
    expect(view.patch).toContain('@@ -2497,7 +2497,7 @@')
    expect(view.patch).toContain('\\ No newline at end of file')

    const parsed = parsePatchFiles(view.patch!, { throwOnError: true })
    expect(parsed[0]?.files[0]?.hunks).toHaveLength(3)
  })

  it('truncates oversized multi-hunk and single-hunk diffs cleanly to <= 200 lines with valid patch headers', () => {
    const lines = makeLines(1_500, 40)
    const oldText = `${lines.join('\n')}\n`

    // Single hunk modifying 250 consecutive lines starting at line 600 (506 unified lines > 200).
    const singleHunkNew = [...lines]
    for (let i = 599; i < 849; i++) {
      singleHunkNew[i] = `rewritten_${i + 1}`
    }
    const singleView = prepareInlineDiff(
      makeFile(),
      makeDiff({ oldText, newText: `${singleHunkNew.join('\n')}\n` }),
      null,
    )
    expect(singleView.kind).toBe('diff')
    if (singleView.kind !== 'diff') throw new Error('expected diff')
    expect(singleView.partial).toBe(false)
    expect(singleView.truncated).toBe(true)
    expect(singleView.shownLines).toBe(INLINE_DIFF_MAX_LINES)
    expect(singleView.totalLines).toBeGreaterThan(INLINE_DIFF_MAX_LINES)
    const parsedSingle = parsePatchFiles(singleView.patch!, { throwOnError: true })
    expect(parsedSingle[0]?.files[0]?.hunks).toHaveLength(1)
    expect(parsedSingle[0]?.files[0]?.hunks[0]?.deletionStart).toBe(597)
    expect(parsedSingle[0]?.files[0]?.hunks[0]?.unifiedLineCount).toBe(INLINE_DIFF_MAX_LINES)

    // Multi-hunk diff with 40 separated single-line edits (320 unified lines > 200).
    const multiHunkNew = [...lines]
    for (let i = 0; i < 40; i++) {
      multiHunkNew[10 + i * 20] = `edited_hunk_${i}`
    }
    const multiView = prepareInlineDiff(
      makeFile(),
      makeDiff({ oldText, newText: `${multiHunkNew.join('\n')}\n` }),
      null,
    )
    expect(multiView.kind).toBe('diff')
    if (multiView.kind !== 'diff') throw new Error('expected diff')
    expect(multiView.truncated).toBe(true)
    expect(multiView.shownLines).toBeLessThanOrEqual(INLINE_DIFF_MAX_LINES)
    expect(multiView.totalLines).toBe(320)
    const parsedMulti = parsePatchFiles(multiView.patch!, { throwOnError: true })
    expect(parsedMulti[0]?.files[0]?.hunks.length).toBeGreaterThan(1)
  })

  it('classifies <=1 MB minified or giant-edit files with accurate reasons while keeping full Diff tab openable', () => {
    const minifiedOld = `${'a'.repeat(INLINE_DIFF_MAX_LINE_CHARS + 500)}\n`
    const minifiedNew = `b${minifiedOld.slice(1)}`
    expect(
      prepareInlineDiff(makeFile(), makeDiff({ oldText: minifiedOld, newText: minifiedNew }), null),
    ).toEqual({
      kind: 'too-large',
      reason: 'long-lines',
      canOpenFullDiff: true,
    })

    // Added / deleted minified files also report long-lines with canOpenFullDiff: true.
    expect(
      prepareInlineDiff(
        makeFile('bundle.min.js', 'added'),
        makeDiff({ path: 'bundle.min.js', oldText: null, newText: minifiedNew }),
        null,
      ),
    ).toEqual({
      kind: 'too-large',
      reason: 'long-lines',
      canOpenFullDiff: true,
    })

    // Massive rewrite exceeding Myers maxD (2,000 completely different lines).
    const bigOld = `${makeLines(2_000, 30).join('\n')}\n`
    const bigNew = `${Array.from({ length: 2_000 }, (_, i) => `completely_different_${i}`).join('\n')}\n`
    expect(
      prepareInlineDiff(makeFile(), makeDiff({ oldText: bigOld, newText: bigNew }), null),
    ).toEqual({
      kind: 'too-large',
      reason: 'diff-too-large',
      canOpenFullDiff: true,
    })
  })

  it('renders bounded hunks when tooLarge is true and a backend patch is present', () => {
    const patch = [
      'diff --git a/huge.log b/huge.log',
      'index 1111111..2222222 100644',
      '--- a/huge.log',
      '+++ b/huge.log',
      '@@ -14997,7 +14997,7 @@',
      ' ctx 1',
      ' ctx 2',
      ' ctx 3',
      '-old value',
      '+new value',
      ' ctx 4',
      ' ctx 5',
      ' ctx 6',
      '',
    ].join('\n')

    const view = prepareInlineDiff(
      makeFile('huge.log'),
      makeDiff({ path: 'huge.log', tooLarge: true, patch }),
      null,
    )
    expect(view).toEqual({
      kind: 'diff',
      oldText: null,
      newText: '',
      patch,
      partial: true,
      truncated: false,
      shownLines: 8,
      totalLines: 8,
    })
    const parsed = parsePatchFiles(view.kind === 'diff' ? view.patch! : '', { throwOnError: true })
    expect(parsed[0]?.files[0]?.hunks[0]?.additionStart).toBe(14_997)
  })

  it('truncates >200-line backend patches cleanly while preserving valid zero-count hunk headers', () => {
    const addedLines = Array.from({ length: 260 }, (_, i) => `+added line ${i + 1}`)
    const hugePatch = [
      'diff --git a/huge.ts b/huge.ts',
      '--- a/huge.ts',
      '+++ b/huge.ts',
      '@@ -500,0 +501,260 @@',
      ...addedLines,
      '',
    ].join('\n')

    const view = prepareInlineDiff(
      makeFile('huge.ts'),
      makeDiff({ path: 'huge.ts', tooLarge: true, patch: hugePatch }),
      null,
    )
    expect(view.kind).toBe('diff')
    if (view.kind !== 'diff') throw new Error('expected diff')
    expect(view.partial).toBe(true)
    expect(view.truncated).toBe(true)
    expect(view.shownLines).toBe(INLINE_DIFF_MAX_LINES)
    expect(view.totalLines).toBe(260)
    expect(view.patch).toContain(`@@ -500,0 +501,${INLINE_DIFF_MAX_LINES} @@`)

    const parsed = parsePatchFiles(view.patch!, { throwOnError: true })
    expect(parsed[0]?.files[0]?.hunks[0]?.additionStart).toBe(501)
    expect(parsed[0]?.files[0]?.hunks[0]?.additionCount).toBe(INLINE_DIFF_MAX_LINES)
  })

  it('disables dead-end Open full diff (canOpenFullDiff: false) when tooLarge has no usable patch', () => {
    expect(prepareInlineDiff(makeFile(), makeDiff({ tooLarge: true }), null)).toEqual({
      kind: 'too-large',
      reason: 'file-too-large',
      canOpenFullDiff: false,
    })
    expect(
      prepareInlineDiff(
        makeFile(),
        makeDiff({ tooLarge: true, tooLargeReason: 'diff-too-large' }),
        null,
      ),
    ).toEqual({
      kind: 'too-large',
      reason: 'diff-too-large',
      canOpenFullDiff: false,
    })
    expect(
      prepareInlineDiff(
        makeFile(),
        makeDiff({ tooLarge: true, tooLargeReason: 'long-lines' }),
        null,
      ),
    ).toEqual({
      kind: 'too-large',
      reason: 'long-lines',
      canOpenFullDiff: false,
    })

    // A backend patch that slips through with a >4,000-char line is still blocked safely.
    const longPatch = [
      'diff --git a/min.js b/min.js',
      '--- a/min.js',
      '+++ b/min.js',
      '@@ -1 +1 @@',
      `-${'a'.repeat(INLINE_DIFF_MAX_LINE_CHARS + 1)}`,
      `+${'b'.repeat(INLINE_DIFF_MAX_LINE_CHARS + 1)}`,
      '',
    ].join('\n')
    expect(
      prepareInlineDiff(makeFile('min.js'), makeDiff({ tooLarge: true, patch: longPatch }), null),
    ).toEqual({
      kind: 'too-large',
      reason: 'long-lines',
      canOpenFullDiff: false,
    })
  })

  it('handles omitted ,1 hunk counts in truncateUnifiedPatch', () => {
    const patch = [
      'diff --git a/one.txt b/one.txt',
      '--- a/one.txt',
      '+++ b/one.txt',
      '@@ -1 +1 @@',
      '-a',
      '+b',
      '',
    ].join('\n')
    const result = truncateUnifiedPatch(patch)
    expect(result).toEqual({
      kind: 'ok',
      patch,
      truncated: false,
      shownLines: 2,
      totalLines: 2,
    })
  })
})

describe('prepareInlineDiff large insertion truncation (#7093)', () => {
  it('omits trailing unchanged line instead of marking it deleted when truncating a 250-line insertion', () => {
    for (const trailingNewline of ['\n', '']) {
      const inserted = Array.from({ length: 250 }, (_, i) => `inserted line ${i + 1}`)
      const oldText = `start\nend${trailingNewline}`
      const newText = `start\n${inserted.join('\n')}\nend${trailingNewline}`

      const view = prepareInlineDiff(
        makeFile('notes.txt'),
        makeDiff({ path: 'notes.txt', oldText, newText }),
        null,
      )
      expect(view.kind).toBe('diff')
      if (view.kind !== 'diff') throw new Error('expected diff')
      expect(view.partial).toBe(false)
      expect(view.truncated).toBe(true)
      expect(view.shownLines).toBe(INLINE_DIFF_MAX_LINES)
      expect(view.totalLines).toBe(252)
      expect(view.patch).toBeDefined()
      expect(view.patch).not.toContain('\n-end')
      expect(view.patch).toContain('@@ -1,1 +1,200 @@')

      const parsed = parsePatchFiles(view.patch!, { throwOnError: true })
      const hunk = parsed[0]?.files[0]?.hunks[0]
      expect(hunk).toBeDefined()
      expect(hunk?.deletionLines).toBe(0)
      expect(hunk?.additionLines).toBe(199)
      expect(hunk?.unifiedLineCount).toBe(view.shownLines)
    }
  })

  it('preserves trailing unchanged line as context for small insertions (10 lines)', () => {
    for (const trailingNewline of ['\n', '']) {
      const inserted = Array.from({ length: 10 }, (_, i) => `inserted line ${i + 1}`)
      const oldText = `start\nend${trailingNewline}`
      const newText = `start\n${inserted.join('\n')}\nend${trailingNewline}`

      const view = prepareInlineDiff(
        makeFile('notes.txt'),
        makeDiff({ path: 'notes.txt', oldText, newText }),
        null,
      )
      expect(view.kind).toBe('diff')
      if (view.kind !== 'diff') throw new Error('expected diff')
      expect(view.truncated).toBe(false)
      expect(view.shownLines).toBe(12)
      expect(view.totalLines).toBe(12)
      expect(view.patch).toContain('\n end')
      expect(view.patch).not.toContain('\n-end')

      const parsed = parsePatchFiles(view.patch!, { throwOnError: true })
      const hunk = parsed[0]?.files[0]?.hunks[0]
      expect(hunk?.deletionLines).toBe(0)
      expect(hunk?.additionLines).toBe(10)
      expect(hunk?.unifiedLineCount).toBe(12)
    }
  })

  it('handles 250-line insertions at line 1 and 250-line deletions without inventing opposite edits', () => {
    const inserted = Array.from({ length: 250 }, (_, i) => `top line ${i + 1}`)
    const prepended = prepareInlineDiff(
      makeFile('top.txt'),
      makeDiff({ path: 'top.txt', oldText: 'end\n', newText: `${inserted.join('\n')}\nend\n` }),
      null,
    )
    expect(prepended.kind).toBe('diff')
    if (prepended.kind !== 'diff') throw new Error('expected diff')
    expect(prepended.truncated).toBe(true)
    expect(prepended.shownLines).toBe(INLINE_DIFF_MAX_LINES)
    expect(prepended.totalLines).toBe(251)
    expect(prepended.patch).toContain('@@ -0,0 +1,200 @@')
    expect(prepended.patch).not.toContain('\n-end')
    const parsedPrepended = parsePatchFiles(prepended.patch!, { throwOnError: true })
    expect(parsedPrepended[0]?.files[0]?.hunks[0]?.deletionLines).toBe(0)
    expect(parsedPrepended[0]?.files[0]?.hunks[0]?.additionLines).toBe(INLINE_DIFF_MAX_LINES)

    const deleted = prepareInlineDiff(
      makeFile('del.txt'),
      makeDiff({
        path: 'del.txt',
        oldText: `start\n${inserted.join('\n')}\nend\n`,
        newText: 'start\nend\n',
      }),
      null,
    )
    expect(deleted.kind).toBe('diff')
    if (deleted.kind !== 'diff') throw new Error('expected diff')
    expect(deleted.truncated).toBe(true)
    expect(deleted.shownLines).toBe(INLINE_DIFF_MAX_LINES)
    expect(deleted.totalLines).toBe(252)
    expect(deleted.patch).not.toContain('\n+end')
    const parsedDeleted = parsePatchFiles(deleted.patch!, { throwOnError: true })
    expect(parsedDeleted[0]?.files[0]?.hunks[0]?.additionLines).toBe(0)
    expect(parsedDeleted[0]?.files[0]?.hunks[0]?.deletionLines).toBe(199)
  })

  it('truncates pure insertions larger than Myers maxD (>1500 lines) cleanly without false deletions', () => {
    const inserted = Array.from({ length: 2_000 }, (_, i) => `bulk line ${i + 1}`)
    const view = prepareInlineDiff(
      makeFile('bulk.txt'),
      makeDiff({
        path: 'bulk.txt',
        oldText: 'start\nend\n',
        newText: `start\n${inserted.join('\n')}\nend\n`,
      }),
      null,
    )
    expect(view.kind).toBe('diff')
    if (view.kind !== 'diff') throw new Error('expected diff')
    expect(view.truncated).toBe(true)
    expect(view.shownLines).toBe(INLINE_DIFF_MAX_LINES)
    expect(view.totalLines).toBe(2_002)
    expect(view.patch).not.toContain('\n-end')
    const parsed = parsePatchFiles(view.patch!, { throwOnError: true })
    expect(parsed[0]?.files[0]?.hunks[0]?.deletionLines).toBe(0)
    expect(parsed[0]?.files[0]?.hunks[0]?.additionLines).toBe(199)
    expect(parsed[0]?.files[0]?.hunks[0]?.unifiedLineCount).toBe(INLINE_DIFF_MAX_LINES)
  })
})

describe('prepareDiffTabView (#4067)', () => {
  it('prefers bounded patch when tooLarge is true and patch has valid hunks', () => {
    const patch = [
      'diff --git a/huge.ts b/huge.ts',
      '--- a/huge.ts',
      '+++ b/huge.ts',
      '@@ -100,3 +100,3 @@',
      ' before',
      '-old',
      '+new',
      ' after',
      '',
    ].join('\n')

    expect(prepareDiffTabView(makeDiff({ tooLarge: true, patch }), null)).toEqual({
      kind: 'patch',
      patch,
    })
  })

  it('falls back to reason-specific too-large state when tooLarge has no usable patch', () => {
    expect(prepareDiffTabView(makeDiff({ tooLarge: true }), null)).toEqual({
      kind: 'too-large',
      reason: 'file-too-large',
    })
    expect(
      prepareDiffTabView(makeDiff({ tooLarge: true, tooLargeReason: 'diff-too-large' }), null),
    ).toEqual({
      kind: 'too-large',
      reason: 'diff-too-large',
    })
    expect(
      prepareDiffTabView(makeDiff({ tooLarge: true, tooLargeReason: 'long-lines' }), null),
    ).toEqual({
      kind: 'too-large',
      reason: 'long-lines',
    })
    expect(
      prepareDiffTabView(makeDiff({ tooLarge: true, patch: 'not a valid patch' }), null),
    ).toEqual({
      kind: 'too-large',
      reason: 'file-too-large',
    })
  })

  it('preserves full, same, binary, loading, and error states', () => {
    expect(prepareDiffTabView(null, null)).toEqual({ kind: 'loading' })
    expect(prepareDiffTabView(null, 'boom')).toEqual({ kind: 'error', error: 'boom' })
    expect(prepareDiffTabView(makeDiff({ binary: true }), null)).toEqual({ kind: 'binary' })
    expect(prepareDiffTabView(makeDiff({ oldText: 'same', newText: 'same' }), null)).toEqual({
      kind: 'same',
    })
    expect(prepareDiffTabView(makeDiff({ oldText: 'a\n', newText: 'b\n' }), null)).toEqual({
      kind: 'full',
      oldText: 'a\n',
      newText: 'b\n',
    })
  })
})

describe('large-file diff preview i18n parity (#4067)', () => {
  it('defines matching en and zh-CN copy for all inline and Diff tab large-file keys', () => {
    const gitKeys = [
      'openInTab',
      'openInFiles',
      'openFullDiff',
      'tooLarge',
      'tooLargeDiff',
      'tooLargeLongLines',
      'tooLargeLongLinesInline',
      'tooLargeFile',
      'partialPatch',
      'partialPatchTruncated',
    ] as const
    for (const key of gitKeys) {
      expect(enGit.pane.changes[key].length).toBeGreaterThan(0)
      expect(zhGit.pane.changes[key].length).toBeGreaterThan(0)
    }
    expect(enGit.pane.changes.partialPatchTruncated).toContain('{{shown}}')
    expect(enGit.pane.changes.partialPatchTruncated).toContain('{{total}}')
    expect(zhGit.pane.changes.partialPatchTruncated).toContain('{{shown}}')
    expect(zhGit.pane.changes.partialPatchTruncated).toContain('{{total}}')

    const filesKeys = [
      'tooLargeTitle',
      'tooLargeDescription',
      'tooLargeDiffTitle',
      'tooLargeDiffDescription',
      'tooLargeLongLinesTitle',
      'tooLargeLongLinesDescription',
      'partialPatchNotice',
      'openFile',
    ] as const
    for (const key of filesKeys) {
      expect(enFiles.diff[key].length).toBeGreaterThan(0)
      expect(zhFiles.diff[key].length).toBeGreaterThan(0)
    }
  })
})
