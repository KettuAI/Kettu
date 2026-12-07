import { describe, expect, it } from 'vitest'
import type { ToolEntry } from '@shared/thread'
import { permissionDiffCounts } from './attention'

function makeEditTool(content: ToolEntry['content']): ToolEntry {
  return {
    kind: 'tool',
    id: 'tool-perm-1',
    title: 'Edit file',
    toolKind: 'edit',
    status: 'pending',
    content,
    locations: [],
    permission: null,
    permissionResult: null,
  }
}

describe('permissionDiffCounts', () => {
  it('returns empty object when tool is undefined or has no diffs', () => {
    expect(permissionDiffCounts(undefined)).toEqual({})
    expect(permissionDiffCounts(makeEditTool([{ type: 'markdown', markdown: 'hello' }]))).toEqual(
      {},
    )
  })

  it('preserves line-delta behavior for plain unstructured diffs and created files', () => {
    const plain = makeEditTool([
      { type: 'diff', path: '/p/a.ts', oldText: 'a\nb', newText: 'a\nb\nc\nd' },
      { type: 'diff', path: '/p/new.ts', oldText: null, newText: 'x\ny\nz' },
    ])
    expect(permissionDiffCounts(plain)).toEqual({ diffAdded: 5, diffRemoved: 0 })
  })

  it('accurately counts additions and deletions for multi-hunk structured diffs with empty outer texts', () => {
    const multiHunk = makeEditTool([
      {
        type: 'diff',
        path: '/p/multi.ts',
        oldText: '',
        newText: '',
        hunks: [
          {
            oldStart: 10,
            newStart: 10,
            oldText: 'ctx1\noldA\noldB\nctx2\n',
            newText: 'ctx1\nnewA\nctx2\n',
          },
          {
            oldStart: 80,
            newStart: 79,
            oldText: 'ctx3\nctx4\n',
            newText: 'ctx3\nins1\nins2\nins3\nctx4\n',
          },
        ],
      },
    ])
    // hunk1: +1 / -2；hunk2: +3 / -0；合计 +4 / -2。
    expect(permissionDiffCounts(multiHunk)).toEqual({ diffAdded: 4, diffRemoved: 2 })
  })

  it('accurately counts same-line-count replacements in single-hunk inline structured diffs', () => {
    const singleHunk = makeEditTool([
      {
        type: 'diff',
        path: '/p/inline.ts',
        oldStart: 25,
        newStart: 25,
        oldText: 'ctx1\nbeforeLine\nctx2\n',
        newText: 'ctx1\nafterLine\nctx2\n',
      },
    ])
    expect(permissionDiffCounts(singleHunk)).toEqual({ diffAdded: 1, diffRemoved: 1 })
  })
})
