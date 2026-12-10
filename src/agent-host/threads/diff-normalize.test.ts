import { describe, expect, it } from 'vitest'
import {
  applyReverseHunks,
  downgradeEntriesDiffs,
  downgradeEntryDiffs,
  downgradePatchBatchDiffs,
  expandToolContentForLegacy,
  hunksOfDiff,
  structuredDiffToPatch,
} from '@shared/diff-hunks'
import {
  isToolContent,
  type DiffContent,
  type Patch,
  type SessionView,
  type ThreadState,
  type ToolContent,
  type ToolEntry,
} from '@shared/thread'
import { reverseFileOps } from '../turn-undo'
import { compactToolContent, compactToolDiffPatch, compactToolEntryDiffs } from './diff-normalize'

function makeLargeFile(lineCount: number, prefix = 'const line_'): string {
  const lines = Array.from({ length: lineCount }, (_, i) => `${prefix}${i + 1} = ${i + 1};`)
  return `${lines.join('\n')}\n`
}

function editLine(text: string, lineNumber: number, replacement: string): string {
  const lines = text.split('\n')
  lines[lineNumber - 1] = replacement
  return lines.join('\n')
}

function makeTool(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    kind: 'tool',
    id: 't:1',
    title: 'Edit file',
    toolKind: 'edit',
    status: 'completed',
    content: [],
    locations: [],
    permission: null,
    permissionResult: null,
    ...overrides,
  }
}

const dummySession = { id: 's1' } as SessionView

describe('write-path diff normalization', () => {
  it('compacts large single-hunk and multi-hunk edit diffs losslessly with accurate line numbers', () => {
    const before = makeLargeFile(700)
    const singleAfter = editLine(before, 320, 'const line_320 = 99999;')
    const multiAfter = editLine(
      editLine(before, 80, 'const line_80 = -1;'),
      620,
      'const line_620 = -2;',
    )

    const entry = makeTool({
      content: [
        { type: 'diff', path: '/repo/single.ts', oldText: before, newText: singleAfter },
        { type: 'diff', path: '/repo/multi.ts', oldText: before, newText: multiAfter },
      ],
    })
    const normalized = compactToolEntryDiffs(entry)
    expect(normalized).not.toBe(entry)

    const single = normalized.content[0] as DiffContent
    const multi = normalized.content[1] as DiffContent
    expect(isToolContent(single)).toBe(true)
    expect(isToolContent(multi)).toBe(true)

    // Single-hunk inline form keeps compact oldText/newText with real 1-based line numbers.
    expect(single.hunks).toBeUndefined()
    expect(single.oldStart).toBeGreaterThan(310)
    expect(single.newStart).toBe(single.oldStart)
    expect(single.oldLineCount).toBe(700)
    expect(single.newLineCount).toBe(700)
    expect(single.oldText!.length + single.newText.length).toBeLessThan(1024)
    expect(structuredDiffToPatch(single)).toContain(`@@ -${single.oldStart},`)

    // Multi-hunk array form keeps empty outer strings and strictly ascending hunks.
    expect(multi.oldText).toBe('')
    expect(multi.newText).toBe('')
    expect(multi.hunks).toHaveLength(2)
    expect(multi.hunks![0]!.oldStart).toBeGreaterThan(70)
    expect(multi.hunks![1]!.oldStart).toBeGreaterThan(610)

    // Both compacted diffs restore exact original content byte-for-byte via turn-undo.
    const revSingle = reverseFileOps({ exists: true, text: singleAfter }, [
      {
        kind: 'edit',
        oldText: single.oldText!,
        newText: single.newText,
        hunks: hunksOfDiff(single)!,
      },
    ])
    expect(revSingle).toEqual({ ok: true, action: 'revert', afterExists: true, afterText: before })

    const revMulti = reverseFileOps({ exists: true, text: multiAfter }, [
      { kind: 'edit', oldText: multi.oldText!, newText: multi.newText, hunks: hunksOfDiff(multi)! },
    ])
    expect(revMulti).toEqual({ ok: true, action: 'revert', afterExists: true, afterText: before })
  })

  it('skips delete tools, file creations, file clearings, small edits, and already-structured diffs', () => {
    const before = makeLargeFile(700)
    const smallAfter = 'a\nb\n'

    // toolKind === 'delete' must never compact, even when both sides are large.
    const deleteContent: ToolContent[] = [
      { type: 'diff', path: '/repo/del.ts', oldText: before, newText: editLine(before, 10, 'x') },
    ]
    expect(compactToolContent(deleteContent, 'delete')).toBe(deleteContent)

    // File creation (oldText: null), clearing (newText: ''), and small edits remain untouched.
    const untouched: ToolContent[] = [
      { type: 'diff', path: '/repo/new.ts', oldText: null, newText: before },
      { type: 'diff', path: '/repo/empty.ts', oldText: before, newText: '' },
      { type: 'diff', path: '/repo/small.ts', oldText: 'a\n', newText: smallAfter },
      {
        type: 'diff',
        path: '/repo/already.ts',
        oldText: 'x\n',
        newText: 'y\n',
        oldStart: 12,
        newStart: 12,
      },
    ]
    expect(compactToolContent(untouched, 'edit')).toBe(untouched)
  })

  it('normalizes entry.add and entry.update patches while respecting existing entry toolKind', () => {
    const before = makeLargeFile(700)
    const after = editLine(before, 450, 'const line_450 = 42;')
    const thread: ThreadState = { session: dummySession, order: [], byId: {} }
    thread.byId['t:edit'] = makeTool({ id: 't:edit', toolKind: 'edit', status: 'in_progress' })
    thread.byId['t:del'] = makeTool({ id: 't:del', toolKind: 'delete', status: 'in_progress' })
    thread.order.push('t:edit', 't:del')

    // entry.update on an edit tool compacts the large whole-file diff.
    const editPatch: Patch = {
      op: 'entry.update',
      id: 't:edit',
      changes: {
        status: 'completed',
        content: [{ type: 'diff', path: '/repo/a.ts', oldText: before, newText: after }],
      },
    }
    const nextEdit = compactToolDiffPatch(thread, editPatch)
    expect(nextEdit).not.toBe(editPatch)
    if (nextEdit.op !== 'entry.update') throw new Error('expected entry.update')
    const diff = (nextEdit.changes as Partial<ToolEntry>).content![0] as DiffContent
    expect(diff.oldStart).toBeGreaterThan(440)
    expect(applyReverseHunks(after, hunksOfDiff(diff)!)).toEqual({ ok: true, text: before })

    // entry.update inheriting existing toolKind: 'delete' skips compaction.
    const deletePatch: Patch = {
      op: 'entry.update',
      id: 't:del',
      changes: {
        status: 'completed',
        content: [{ type: 'diff', path: '/repo/b.ts', oldText: before, newText: after }],
      },
    }
    expect(compactToolDiffPatch(thread, deletePatch)).toBe(deletePatch)

    // entry.add for a tool compacts immediately, and re-running is an O(1) identity no-op.
    const addPatch: Patch = {
      op: 'entry.add',
      entry: makeTool({
        id: 't:added',
        content: [{ type: 'diff', path: '/repo/c.ts', oldText: before, newText: after }],
      }),
    }
    const nextAdd = compactToolDiffPatch(thread, addPatch)
    expect(nextAdd).not.toBe(addPatch)
    expect(compactToolDiffPatch(thread, nextAdd)).toBe(nextAdd)
  })
})

describe('legacy structured-diff expansion helpers', () => {
  it('returns original references when no structured diff fields exist and expands when present', () => {
    const plainContent: ToolContent[] = [
      { type: 'markdown', markdown: 'ok' },
      { type: 'diff', path: '/repo/a.ts', oldText: 'a\n', newText: 'b\n' },
    ]
    expect(expandToolContentForLegacy(plainContent)).toBe(plainContent)

    const plainTool = makeTool({ content: plainContent })
    expect(downgradeEntryDiffs(plainTool)).toBe(plainTool)
    const plainList = [plainTool]
    expect(downgradeEntriesDiffs(plainList)).toBe(plainList)

    const plainBatch = {
      sessionId: 's1',
      seq: 1,
      patches: [{ op: 'entry.add', entry: plainTool }] as Patch[],
    }
    expect(downgradePatchBatchDiffs(plainBatch)).toBe(plainBatch)

    const structuredTool = makeTool({
      content: [
        {
          type: 'diff',
          path: '/repo/one.ts',
          oldText: 'old\n',
          newText: 'new\n',
          oldStart: 10,
          newStart: 10,
          oldLineCount: 50,
          newLineCount: 50,
        },
        {
          type: 'diff',
          path: '/repo/two.ts',
          oldText: '',
          newText: '',
          hunks: [
            { oldStart: 5, newStart: 5, oldText: 'a\n', newText: 'A\n' },
            { oldStart: 30, newStart: 30, oldText: 'b\n', newText: 'B\n', atEnd: true },
          ],
        },
      ],
    })
    const downgraded = downgradeEntryDiffs(structuredTool)
    expect(downgraded.content).toEqual([
      { type: 'diff', path: '/repo/one.ts', oldText: 'old\n', newText: 'new\n' },
      { type: 'diff', path: '/repo/two.ts', oldText: 'a\n', newText: 'A\n' },
      { type: 'diff', path: '/repo/two.ts', oldText: 'b\n', newText: 'B\n' },
    ])
  })
})
