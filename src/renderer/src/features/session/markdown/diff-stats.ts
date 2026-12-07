import { parseDiffFromFile } from '@pierre/diffs'
import { diffHunkStats } from '@shared/diff-hunks'
import type { DiffContent } from '@shared/thread'

export interface DiffStats {
  insertions: number
  deletions: number
}

/** 结构化 Diff 统计输入：支持完整的 `DiffContent` 或精简的 Diff 字段子集。 */
export type DiffStatsInput = Pick<
  DiffContent,
  | 'path'
  | 'oldText'
  | 'newText'
  | 'oldStart'
  | 'newStart'
  | 'atStart'
  | 'atEnd'
  | 'hunks'
  | 'oldLineCount'
  | 'newLineCount'
>

/** 构造规范的 `DiffContent` 对象供共享纯函数消费。 */
function asDiffContent(input: DiffStatsInput): DiffContent {
  return {
    type: 'diff',
    path: input.path,
    oldText: input.oldText,
    newText: input.newText,
    ...(input.oldStart !== undefined ? { oldStart: input.oldStart } : {}),
    ...(input.newStart !== undefined ? { newStart: input.newStart } : {}),
    ...(input.atStart !== undefined ? { atStart: input.atStart } : {}),
    ...(input.atEnd !== undefined ? { atEnd: input.atEnd } : {}),
    ...(input.hunks !== undefined ? { hunks: input.hunks } : {}),
    ...(input.oldLineCount !== undefined ? { oldLineCount: input.oldLineCount } : {}),
    ...(input.newLineCount !== undefined ? { newLineCount: input.newLineCount } : {}),
  }
}

/**
 * 对结构化 Diff（单 Hunk 内联或多 Hunk 数组）执行 O(H) 微秒级精确增删统计；
 * 非结构化普通 Diff 返回 `null`。
 */
export function structuredDiffStats(input: DiffStatsInput): DiffStats | null {
  const counted = diffHunkStats(asDiffContent(input))
  if (!counted) return null
  return { insertions: counted.additions, deletions: counted.deletions }
}

/** Line counts of a change, from the same diff algorithm the diff view draws. */
export function diffStats(diff: DiffStatsInput): DiffStats
export function diffStats(path: string, oldText: string | null, newText: string): DiffStats
export function diffStats(
  pathOrDiff: string | DiffStatsInput,
  oldText?: string | null,
  newText?: string,
): DiffStats {
  if (typeof pathOrDiff !== 'string') {
    const structured = structuredDiffStats(pathOrDiff)
    if (structured) return structured
    return diffStats(pathOrDiff.path, pathOrDiff.oldText, pathOrDiff.newText)
  }
  const resolvedOldText = oldText ?? null
  const resolvedNewText = newText ?? ''
  const diff = parseDiffFromFile(
    resolvedOldText === null ? null : { name: pathOrDiff, contents: resolvedOldText },
    {
      name: pathOrDiff,
      contents: resolvedNewText,
    },
  )
  let insertions = 0
  let deletions = 0
  for (const hunk of diff.hunks) {
    insertions += hunk.additionLines
    deletions += hunk.deletionLines
  }
  return { insertions, deletions }
}
