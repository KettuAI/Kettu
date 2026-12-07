import { describe, expect, it } from 'vitest'
import { compactDiffItem } from '@shared/diff-hunks'
import type { DiffContent } from '@shared/thread'
import { cachedStats, diffsSettled } from '@renderer/features/session/entries/use-diff-stats'
import { diffStats, structuredDiffStats } from '@renderer/features/session/markdown/diff-stats'
import { parseStructuredFileDiff } from '@renderer/features/session/markdown/structured-diff'

function makeNumberedFile(lineCount: number, trailingNewline = true): string {
  const lines = Array.from(
    { length: lineCount },
    (_, i) => `export const item_${String(i + 1).padStart(4, '0')} = ${i + 1}`,
  )
  return trailingNewline ? `${lines.join('\n')}\n` : lines.join('\n')
}

describe('parseStructuredFileDiff', () => {
  it('returns null for plain unstructured diffs and newly created files', () => {
    expect(
      parseStructuredFileDiff({
        path: 'src/plain.ts',
        oldText: 'const a = 1\n',
        newText: 'const a = 2\n',
      }),
    ).toBeNull()
    expect(
      parseStructuredFileDiff({
        path: 'src/created.ts',
        oldText: null,
        newText: 'export const created = true\n',
      }),
    ).toBeNull()
  })

  it('parses single-hunk inline structured diffs into partial FileDiffMetadata with true line numbers', () => {
    const oldText = makeNumberedFile(200)
    const newText = oldText.replace(
      'export const item_0080 = 80',
      'export const item_0080 = 800\nexport const extra = 1',
    )
    const compacted = compactDiffItem(
      { type: 'diff', path: 'src/single.ts', oldText, newText },
      { threshold: 128, maxRatio: 0.9 },
    )
    expect(compacted.oldStart).toBeDefined()

    const parsed = parseStructuredFileDiff(compacted)
    expect(parsed).not.toBeNull()
    expect(parsed!.isPartial).toBe(true)
    expect(parsed!.name).toBe('src/single.ts')
    expect(parsed!.prevName).toBeUndefined()
    expect(parsed!.hunks).toHaveLength(1)
    expect(parsed!.hunks[0]!.deletionStart).toBe(compacted.oldStart)
    expect(parsed!.hunks[0]!.additionStart).toBe(compacted.newStart)
    expect(parsed!.hunks[0]!.collapsedBefore).toBe(compacted.oldStart! - 1)
    expect(parsed!.hunks[0]!.additionLines).toBe(2)
    expect(parsed!.hunks[0]!.deletionLines).toBe(1)
  })

  it('parses multi-hunk structured diffs and forces exact fileDiff.name for CJK/space/quote paths', () => {
    const rawPath = 'src/中文 目录/my "quoted" file.ts'
    const oldText = makeNumberedFile(240)
    const newText = oldText
      .replace('export const item_0020 = 20', 'export const item_0020 = 200')
      .replace('export const item_0180 = 180\n', '')
    const compacted = compactDiffItem(
      { type: 'diff', path: rawPath, oldText, newText },
      { threshold: 128, maxRatio: 0.9 },
    )
    expect(compacted.hunks?.length).toBe(2)

    const parsed = parseStructuredFileDiff(compacted)
    expect(parsed).not.toBeNull()
    expect(parsed!.isPartial).toBe(true)
    expect(parsed!.name).toBe(rawPath)
    expect(parsed!.prevName).toBeUndefined()
    expect(parsed!.hunks).toHaveLength(2)
    expect(parsed!.hunks[1]!.collapsedBefore).toBeGreaterThan(100)
  })

  it('handles trailing newline toggling and malformed partial inputs safely', () => {
    const oldText = makeNumberedFile(120, true)
    const newText = oldText.slice(0, -1)
    const compacted = compactDiffItem(
      { type: 'diff', path: 'src/eof.ts', oldText, newText },
      { threshold: 128, maxRatio: 0.9 },
    )
    expect(compacted.atEnd).toBe(true)

    const parsed = parseStructuredFileDiff(compacted)
    expect(parsed).not.toBeNull()
    expect(parsed!.isPartial).toBe(true)
    expect(parsed!.hunks[0]!.noEOFCRAdditions).toBe(true)
    expect(parsed!.hunks[0]!.noEOFCRDeletions).toBe(false)

    // 退化空 hunks 数组安全返回 null（回退 <MultiFileDiff>），绝不抛错。
    expect(
      parseStructuredFileDiff({
        path: 'src/empty-hunks.ts',
        oldText: '',
        newText: '',
        hunks: [],
      }),
    ).toBeNull()
  })
})

describe('diffStats and structured fast path', () => {
  it('matches full-file parseDiffFromFile counts via O(H) structuredDiffStats', () => {
    const oldText = makeNumberedFile(300)
    const newText = oldText
      .replace(
        'export const item_0015 = 15',
        'export const item_0015 = 150\nexport const addedA = 1',
      )
      .replace('export const item_0150 = 150\nexport const item_0151 = 151\n', '')
      .replace('export const item_0280 = 280', 'export const item_0280 = 2800')

    const fullStats = diffStats('src/big.ts', oldText, newText)
    const compacted = compactDiffItem(
      { type: 'diff', path: 'src/big.ts', oldText, newText },
      { threshold: 128, maxRatio: 0.9 },
    )
    expect(compacted.hunks?.length).toBe(3)
    expect(structuredDiffStats(compacted)).toEqual(fullStats)
    expect(diffStats(compacted)).toEqual(fullStats)
  })

  it('settles structured diffs synchronously in use-diff-stats and invalidates cache on field mutation', () => {
    const plainDiff: DiffContent = {
      type: 'diff',
      path: 'src/plain.ts',
      oldText: 'a\n',
      newText: 'b\n',
    }
    // 普通未结构化 Diff 在未进 Worker 前保持未结算状态。
    expect(diffsSettled([plainDiff])).toBe(false)
    expect(cachedStats([plainDiff])).toBeNull()

    // 多 Hunk 结构化 Diff 同步结算并精确统计，完全不进 Worker。
    const structuredMulti: DiffContent = {
      type: 'diff',
      path: 'src/structured.ts',
      oldText: '',
      newText: '',
      hunks: [
        { oldStart: 10, newStart: 10, oldText: 'c1\nold1\nc2\n', newText: 'c1\nnew1\nc2\n' },
        { oldStart: 90, newStart: 90, oldText: 'c3\nc4\n', newText: 'c3\nins1\nins2\nc4\n' },
      ],
    }
    expect(diffsSettled([structuredMulti])).toBe(true)
    expect(cachedStats([structuredMulti])).toEqual({ insertions: 3, deletions: 1 })

    // 原地修改 hunk 字段后，缓存必须精准失效并重新计算。
    structuredMulti.hunks![1]!.newText = 'c3\nins1\nins2\nins3\nc4\n'
    expect(cachedStats([structuredMulti])).toEqual({ insertions: 4, deletions: 1 })

    // 原地追加新 hunk 后，缓存同样失效并反映最新统计。
    structuredMulti.hunks!.push({
      oldStart: 150,
      newStart: 153,
      oldText: 'c5\ndel1\ndel2\nc6\n',
      newText: 'c5\nc6\n',
    })
    expect(cachedStats([structuredMulti])).toEqual({ insertions: 4, deletions: 3 })

    // 单 Hunk 内联结构化 Diff 的外层字段原地变动时也必须失效重算。
    const inlineStructured: DiffContent = {
      type: 'diff',
      path: 'src/inline.ts',
      oldStart: 20,
      newStart: 20,
      oldText: 'c1\noldA\nc2\n',
      newText: 'c1\nnewA\nc2\n',
    }
    expect(cachedStats([inlineStructured])).toEqual({ insertions: 1, deletions: 1 })
    inlineStructured.newText = 'c1\nnewA\nnewB\nnewC\nc2\n'
    expect(cachedStats([inlineStructured])).toEqual({ insertions: 3, deletions: 1 })
  })
})
