import { describe, expect, it } from 'vitest'
import { parsePatchFiles } from '@pierre/diffs'
import {
  COMPACT_DIFF_MAX_RATIO,
  COMPACT_DIFF_THRESHOLD,
  DIFF_DEFAULT_CONTEXT_LINES,
  DIFF_MAX_LINES,
  DIFF_MAX_MYERS_D,
  applyReverseHunks,
  compactDiffItem,
  diffHunkStats,
  diffLinesMyers,
  expandDiffForLegacy,
  hunkLinesToText,
  hunkTextToLines,
  hunksOfDiff,
  structuredDiffToPatch,
} from './diff-hunks'
import { isToolContent, type DiffContent, type DiffHunk } from './thread'

/** 构造具有唯一内容的大文件行数组，便于验证行号、体积缩减与精准匹配。 */
function makeNumberedLines(count: number, prefix = 'export const line'): string[] {
  const lines: string[] = []
  for (let i = 1; i <= count; i++) {
    lines.push(`${prefix}_${String(i).padStart(5, '0')} = ${i} // unique-payload-${i}`)
  }
  return lines
}

/** 构造包含多段完全一致重复函数体的大文件，用于验证自适应唯一上下文扩展。 */
function makeRepeatedBlockFile(blockCount: number, bodyLines = 40): string[] {
  const lines: string[] = ['// file-header-sentinel']
  for (let b = 0; b < blockCount; b++) {
    lines.push(`// block-marker-start`)
    for (let j = 0; j < bodyLines; j++) {
      lines.push(`  const value_${j} = computeSharedStep(${j}) // repeated-body-line-padding`)
    }
    lines.push(`// block-marker-end`)
  }
  lines.push('// file-footer-sentinel')
  return lines
}

/** 使用 @pierre/diffs 严格模式解析 patch 并返回唯一文件 diff 元数据。 */
function parseStrictSinglePatch(patch: string) {
  const patches = parsePatchFiles(patch, undefined, true)
  expect(patches).toHaveLength(1)
  const files = patches[0]!.files
  expect(files).toHaveLength(1)
  return files[0]!
}

describe('diff-hunks line encoding round-trip', () => {
  it('maintains strict bijection between hunkLinesToText and hunkTextToLines', () => {
    const nonEndCases: string[][] = [[], [''], ['', ''], ['a'], ['a', 'b', 'c'], ['a', '', 'b']]
    for (const lines of nonEndCases) {
      const encoded = hunkLinesToText(lines, false)
      expect(hunkTextToLines(encoded, false)).toEqual(lines)
      if (lines.length > 0) expect(encoded.endsWith('\n')).toBe(true)
      else expect(encoded).toBe('')
    }

    const endCases: string[][] = [
      [''],
      ['a'],
      ['a', ''],
      ['a', 'b'],
      ['a', 'b', ''],
      ['a', '', ''],
      ['', ''],
    ]
    for (const lines of endCases) {
      const encoded = hunkLinesToText(lines, true)
      expect(hunkTextToLines(encoded, true)).toEqual(lines)
    }
  })
})

describe('diffLinesMyers', () => {
  it('handles empty, identical, and bounded-budget cases cleanly', () => {
    expect(diffLinesMyers([], [])).toEqual([])
    expect(diffLinesMyers(['a', 'b'], ['a', 'b'])).toEqual([
      { type: 'equal', line: 'a' },
      { type: 'equal', line: 'b' },
    ])
    expect(diffLinesMyers([], ['x'])).toEqual([{ type: 'insert', line: 'x' }])
    expect(diffLinesMyers(['x'], [])).toEqual([{ type: 'delete', line: 'x' }])

    // 剥离公共前后缀后即使超过 DIFF_MAX_LINES 行也能秒级完成局部差分
    const bigOld = makeNumberedLines(DIFF_MAX_LINES + 500)
    const bigNew = [...bigOld]
    bigNew[10_000] = 'modified-middle-line'
    const ops = diffLinesMyers(bigOld, bigNew)
    expect(ops).not.toBeNull()
    expect(ops!.filter((op) => op.type !== 'equal')).toEqual([
      { type: 'delete', line: bigOld[10_000] },
      { type: 'insert', line: 'modified-middle-line' },
    ])

    // 超出 maxLines / maxD 预算安全返回 null；maxD = 0 时完全相等仍正常返回
    expect(diffLinesMyers(['a', 'b', 'c'], ['x', 'y', 'z'], { maxLines: 4 })).toBeNull()
    expect(diffLinesMyers(['a', 'b', 'c'], ['x', 'y', 'z'], { maxD: 2 })).toBeNull()
    expect(diffLinesMyers(['a'], ['b'], { maxD: 0 })).toBeNull()
    expect(diffLinesMyers(['a'], ['a'], { maxD: 0 })).toEqual([{ type: 'equal', line: 'a' }])
  })

  it('exports documented default constants', () => {
    expect(COMPACT_DIFF_THRESHOLD).toBe(16 * 1024)
    expect(COMPACT_DIFF_MAX_RATIO).toBe(0.5)
    expect(DIFF_MAX_LINES).toBe(20_000)
    expect(DIFF_MAX_MYERS_D).toBe(1_500)
    expect(DIFF_DEFAULT_CONTEXT_LINES).toBe(3)
  })
})

describe('compactDiffItem guards and normalization', () => {
  it('passes through small edits, creates, deletes, no-ops, and already-structured diffs unchanged', () => {
    const small: DiffContent = {
      type: 'diff',
      path: 'small.ts',
      oldText: 'a\nb\nc\n',
      newText: 'a\nB\nc\n',
    }
    expect(compactDiffItem(small)).toBe(small)

    // 恰好等于 threshold（<= threshold）保持原样
    const half = COMPACT_DIFF_THRESHOLD / 2
    const exactOld = 'x'.repeat(half - 1) + '\n'
    const exactNew = 'y' + 'x'.repeat(half - 2) + '\n'
    const exactBoundary: DiffContent = {
      type: 'diff',
      path: 'boundary.ts',
      oldText: exactOld,
      newText: exactNew,
    }
    expect(exactOld.length + exactNew.length).toBe(COMPACT_DIFF_THRESHOLD)
    expect(compactDiffItem(exactBoundary)).toBe(exactBoundary)

    // 新建文件（oldText: null）
    const bigBody = makeNumberedLines(1000).join('\n') + '\n'
    const created: DiffContent = { type: 'diff', path: 'new.ts', oldText: null, newText: bigBody }
    expect(compactDiffItem(created)).toBe(created)

    // 删除文件（toolKind: 'delete' 与 newText: ''）
    const deleted: DiffContent = { type: 'diff', path: 'del.ts', oldText: bigBody, newText: '' }
    expect(compactDiffItem(deleted)).toBe(deleted)
    const deletedWithText: DiffContent = {
      type: 'diff',
      path: 'del2.ts',
      oldText: bigBody,
      newText: 'residual\n',
    }
    expect(compactDiffItem(deletedWithText, { toolKind: 'delete' })).toBe(deletedWithText)

    // 无变更
    const noop: DiffContent = { type: 'diff', path: 'same.ts', oldText: bigBody, newText: bigBody }
    expect(compactDiffItem(noop)).toBe(noop)

    // 已结构化（单 Hunk 内联 / 多 Hunk 数组）
    const alreadySingle: DiffContent = {
      type: 'diff',
      path: 'single.ts',
      oldText: 'a\n',
      newText: 'b\n',
      oldStart: 10,
      newStart: 10,
    }
    expect(compactDiffItem(alreadySingle)).toBe(alreadySingle)

    const alreadyMulti: DiffContent = {
      type: 'diff',
      path: 'multi.ts',
      oldText: '',
      newText: '',
      hunks: [
        { oldStart: 1, newStart: 1, oldText: 'a\n', newText: 'A\n' },
        { oldStart: 20, newStart: 20, oldText: 'b\n', newText: 'B\n' },
      ],
    }
    expect(compactDiffItem(alreadyMulti)).toBe(alreadyMulti)
  })

  it('compacts a single edit in a 5000-line file into an inline single-hunk diff (>95% reduction)', () => {
    const oldLines = makeNumberedLines(5000)
    const newLines = [...oldLines]
    // 修改第 2500 行（0-based index 2499）
    newLines[2499] = 'export const line_02500 = 99999 // updated-line'

    const oldText = `${oldLines.join('\n')}\n`
    const newText = `${newLines.join('\n')}\n`
    expect(oldText.length + newText.length).toBeGreaterThan(200_000)

    const input: DiffContent = { type: 'diff', path: 'src/large.ts', oldText, newText }
    const compacted = compactDiffItem(input)

    expect(isToolContent(compacted)).toBe(true)
    expect(compacted.hunks).toBeUndefined()
    // 第 2500 行前 3 行上下文 -> 从第 2497 行开始
    expect(compacted.oldStart).toBe(2497)
    expect(compacted.newStart).toBe(2497)
    expect(compacted.atStart).toBeUndefined()
    expect(compacted.atEnd).toBeUndefined()
    expect(compacted.oldLineCount).toBe(5000)
    expect(compacted.newLineCount).toBe(5000)

    const compactedSize = (compacted.oldText?.length ?? 0) + compacted.newText.length
    expect(compactedSize).toBeLessThan((oldText.length + newText.length) * 0.05)

    // 反向还原字节级精确等于 oldText
    const hunks = hunksOfDiff(compacted)
    expect(hunks).toHaveLength(1)
    expect(applyReverseHunks(newText, hunks!)).toEqual({ ok: true, text: oldText })
  })

  it('compacts disjoint edits in a large file into multi-hunk form with drifted line numbers', () => {
    const oldLines = makeNumberedLines(2000)
    const newLines = [...oldLines]
    // 第 1 处（第 100 行）：1 行变 3 行（+2 行偏移）
    newLines.splice(99, 1, 'added_a = 1', 'added_b = 2', 'added_c = 3')
    // 第 2 处（原第 900 行 -> 新第 902 行）：删除 2 行（累计 0 偏移）
    newLines.splice(899 + 2, 2)
    // 第 3 处（原第 1800 行 -> 新第 1800 行）：修改 1 行
    newLines[1799] = 'export const line_01800 = 0 // changed'

    const oldText = `${oldLines.join('\n')}\n`
    const newText = `${newLines.join('\n')}\n`

    const compacted = compactDiffItem({ type: 'diff', path: 'src/multi.ts', oldText, newText })

    expect(isToolContent(compacted)).toBe(true)
    expect(compacted.oldText).toBe('')
    expect(compacted.newText).toBe('')
    expect(compacted.oldStart).toBeUndefined()
    expect(compacted.newStart).toBeUndefined()
    expect(compacted.oldLineCount).toBe(2000)
    expect(compacted.newLineCount).toBe(2000)
    expect(compacted.hunks).toHaveLength(3)

    expect(compacted.hunks![0]).toMatchObject({ oldStart: 97, newStart: 97 })
    expect(compacted.hunks![1]).toMatchObject({ oldStart: 897, newStart: 899 })
    expect(compacted.hunks![2]).toMatchObject({ oldStart: 1797, newStart: 1797 })

    expect(applyReverseHunks(newText, compacted.hunks!)).toEqual({ ok: true, text: oldText })
  })

  it('preserves EOF newline semantics across noEOFCR, adding/removing trailing newline, start/end edits', () => {
    const base = makeNumberedLines(1000)

    const scenarios: {
      name: string
      oldText: string
      newText: string
      expectAtStart?: boolean
      expectAtEnd?: boolean
      expectNoEOFCRDel: boolean
      expectNoEOFCRAdd: boolean
    }[] = [
      {
        name: '无尾换行文件修改末行',
        oldText: base.join('\n'),
        newText: [...base.slice(0, -1), 'edited-last-line-no-nl'].join('\n'),
        expectAtEnd: true,
        expectNoEOFCRDel: true,
        expectNoEOFCRAdd: true,
      },
      {
        name: '无尾换行文件修改倒数第2行',
        oldText: base.join('\n'),
        newText: [...base.slice(0, -2), 'edited-second-last', base[base.length - 1]!].join('\n'),
        expectAtEnd: true,
        expectNoEOFCRDel: true,
        expectNoEOFCRAdd: true,
      },
      {
        name: '无尾换行改为有尾换行',
        oldText: base.join('\n'),
        newText: `${base.join('\n')}\n`,
        expectAtEnd: true,
        expectNoEOFCRDel: true,
        expectNoEOFCRAdd: false,
      },
      {
        name: '有尾换行改为无尾换行',
        oldText: `${base.join('\n')}\n`,
        newText: base.join('\n'),
        expectAtEnd: true,
        expectNoEOFCRDel: false,
        expectNoEOFCRAdd: true,
      },
      {
        name: '首行修改且文件无尾换行（非末尾 hunk 不得误标 noEOFCR）',
        oldText: base.join('\n'),
        newText: ['edited-first-line', ...base.slice(1)].join('\n'),
        expectAtStart: true,
        expectAtEnd: undefined,
        expectNoEOFCRDel: false,
        expectNoEOFCRAdd: false,
      },
      {
        name: '无尾换行文件末尾追加新行（仍无尾换行）',
        oldText: base.join('\n'),
        newText: [...base, 'brand-new-tail-no-nl'].join('\n'),
        expectAtEnd: true,
        expectNoEOFCRDel: true,
        expectNoEOFCRAdd: true,
      },
      {
        name: '有尾换行文件修改末行（仍保持尾换行）',
        oldText: `${base.join('\n')}\n`,
        newText: `${[...base.slice(0, -1), 'edited-last-with-nl'].join('\n')}\n`,
        expectAtEnd: true,
        expectNoEOFCRDel: false,
        expectNoEOFCRAdd: false,
      },
    ]

    for (const sc of scenarios) {
      const compacted = compactDiffItem({
        type: 'diff',
        path: 'src/eof.ts',
        oldText: sc.oldText,
        newText: sc.newText,
      })
      expect(isToolContent(compacted), sc.name).toBe(true)
      const hunks = hunksOfDiff(compacted)
      expect(hunks, sc.name).not.toBeNull()
      expect(hunks!, sc.name).toHaveLength(1)
      expect(compacted.atStart, sc.name).toBe(sc.expectAtStart)
      expect(compacted.atEnd, sc.name).toBe(sc.expectAtEnd)

      // 反向还原必须与原文件字节级 100% 一致
      expect(applyReverseHunks(sc.newText, hunks!), sc.name).toEqual({
        ok: true,
        text: sc.oldText,
      })

      // 生成 patch 并使用 @pierre/diffs 严格模式验证 noEOFCR 标志
      const patch = structuredDiffToPatch(compacted)
      expect(patch, sc.name).not.toBeNull()
      const parsed = parseStrictSinglePatch(patch!)
      expect(parsed.type, sc.name).toBe('change')
      expect(parsed.isPartial, sc.name).toBe(true)
      expect(parsed.hunks, sc.name).toHaveLength(1)
      expect(parsed.hunks[0]!.noEOFCRDeletions, sc.name).toBe(sc.expectNoEOFCRDel)
      expect(parsed.hunks[0]!.noEOFCRAdditions, sc.name).toBe(sc.expectNoEOFCRAdd)
    }
  })

  it('adaptively expands context for repeated blocks until globally unique and targets only the 6th copy', () => {
    // 构造 10 个包含不同头部标识、但内部 40 行函数体完全重复的大块
    const oldLines: string[] = []
    for (let block = 1; block <= 10; block++) {
      oldLines.push(`export function handler_${block}() {`)
      for (let j = 1; j <= 40; j++) {
        oldLines.push(`  const step_${j} = runStep(${j}) // identical-body-across-all-blocks`)
      }
      oldLines.push(`  return step_40`)
      oldLines.push(`}`)
    }
    const newLines = [...oldLines]
    // 修改第 6 个块正中间（第 20 行）：注意若仅把新块改成唯一文本，回滚时已天然唯一；
    // 为真实考验唯一性扩展，让第 6 块原本独有一行，本次编辑把它改得与其余 9 块完全一致！
    const blockStride = 43
    const targetIdx = 5 * blockStride + 20 // 第 6 块中间行
    oldLines[targetIdx] = '  const step_20 = runSpecialStep(20) // only-in-block-6-before-edit'
    // 编辑后 newLines[targetIdx] 与其他 9 块的 step_20 完全相同！
    const oldText = `${oldLines.join('\n')}\n`
    const newText = `${newLines.join('\n')}\n`
    expect(oldText.length + newText.length).toBeGreaterThan(COMPACT_DIFF_THRESHOLD)

    const compacted = compactDiffItem({ type: 'diff', path: 'src/repeated.ts', oldText, newText })
    expect(isToolContent(compacted)).toBe(true)
    const hunks = hunksOfDiff(compacted)
    expect(hunks).not.toBeNull()
    expect(hunks!).toHaveLength(1)

    // 上下文必须已自动扩展至包含 `export function handler_6()` 从而在 newLines 中全局唯一
    expect(hunks![0]!.newText).toContain('export function handler_6()')

    // 反向还原必须只恢复第 6 块，其他 9 块纹丝不动
    const reversed = applyReverseHunks(newText, hunks!)
    expect(reversed).toEqual({ ok: true, text: oldText })
  })

  it('merges adjacent repeated-block hunks automatically when adaptive expansion overlaps', () => {
    // 第 6 块内有两处相距 10 行的修改（初始超过 2*3=6 行分成 2 个 hunk），
    // 但在 newLines 中均与其余 9 块重复，扩展上下文后会重叠并合并为 1 个唯一单 Hunk 内联。
    const oldLines: string[] = []
    for (let block = 1; block <= 10; block++) {
      oldLines.push(`export function worker_${block}() {`)
      for (let j = 1; j <= 40; j++) {
        oldLines.push(`  const item_${j} = processItem(${j}) // repeated-worker-body-line`)
      }
      oldLines.push(`  return item_40`)
      oldLines.push(`}`)
    }
    const newLines = [...oldLines]
    const blockStride = 43
    oldLines[5 * blockStride + 12] = '  const item_12 = processCustomA(12)'
    oldLines[5 * blockStride + 22] = '  const item_22 = processCustomB(22)'
    const oldText = `${oldLines.join('\n')}\n`
    const newText = `${newLines.join('\n')}\n`

    const compacted = compactDiffItem({ type: 'diff', path: 'src/merged.ts', oldText, newText })
    expect(isToolContent(compacted)).toBe(true)
    expect(compacted.hunks).toBeUndefined()
    expect(compacted.oldStart).toBeDefined()
    expect(compacted.newText).toContain('export function worker_6()')

    const hunks = hunksOfDiff(compacted)!
    expect(hunks).toHaveLength(1)
    expect(applyReverseHunks(newText, hunks)).toEqual({ ok: true, text: oldText })
  })

  it('safely falls back to the full diff when extreme repetition prevents < 50% compaction', () => {
    // 10 个完全一模一样的块，修改第 5 块中间使新文件全篇几乎完全重复，扩展上下文将突破 50% 门禁
    const oldLines = makeRepeatedBlockFile(10, 40)
    const newLines = [...oldLines]
    const targetIdx = 1 + 4 * 42 + 20
    oldLines[targetIdx] = '  const unique_before = 1'
    const oldText = `${oldLines.join('\n')}\n`
    const newText = `${newLines.join('\n')}\n`

    const input: DiffContent = { type: 'diff', path: 'src/all-same.ts', oldText, newText }
    const result = compactDiffItem(input)

    // 无法满足 < 50% 压缩门禁时必须安全原样回退
    expect(result).toBe(input)
  })
})

describe('applyReverseHunks multi-edit chain and conflict detection', () => {
  it('reverses 3 consecutive edits to the same file (S0 -> S1 -> S2 -> S3) back to S0 exactly', () => {
    const s0Lines = makeNumberedLines(1500)
    // S0 -> S1：修改第 500 行和第 1200 行（多 Hunk）
    const s1Lines = [...s0Lines]
    s1Lines[499] = 'const edit1_a = true'
    s1Lines[1199] = 'const edit1_b = true'

    // S1 -> S2：在同一区域（第 500 行附近）继续修改并插入 2 行（单 Hunk，与 S1 重叠区域）
    const s2Lines = [...s1Lines]
    s2Lines.splice(
      499,
      1,
      'const edit2_a1 = true',
      'const edit2_a2 = true',
      'const edit2_a3 = true',
    )

    // S2 -> S3：同时修改首行与尾行（含首尾边界锚定，多 Hunk）
    const s3Lines = [...s2Lines]
    s3Lines[0] = '// edit3-first-line'
    s3Lines[s3Lines.length - 1] = '// edit3-last-line'

    const s0 = `${s0Lines.join('\n')}\n`
    const s1 = `${s1Lines.join('\n')}\n`
    const s2 = `${s2Lines.join('\n')}\n`
    const s3 = `${s3Lines.join('\n')}\n`

    const d1 = compactDiffItem({ type: 'diff', path: 'src/chain.ts', oldText: s0, newText: s1 })
    const d2 = compactDiffItem({ type: 'diff', path: 'src/chain.ts', oldText: s1, newText: s2 })
    const d3 = compactDiffItem({ type: 'diff', path: 'src/chain.ts', oldText: s2, newText: s3 })

    expect(hunksOfDiff(d1)?.length).toBe(2)
    expect(hunksOfDiff(d2)?.length).toBe(1)
    expect(hunksOfDiff(d3)?.length).toBe(2)

    // 逆序回滚 S3 -> S2 -> S1 -> S0
    const r2 = applyReverseHunks(s3, hunksOfDiff(d3)!)
    expect(r2).toEqual({ ok: true, text: s2 })

    const r1 = applyReverseHunks(r2.ok ? r2.text : '', hunksOfDiff(d2)!)
    expect(r1).toEqual({ ok: true, text: s1 })

    const r0 = applyReverseHunks(r1.ok ? r1.text : '', hunksOfDiff(d1)!)
    expect(r0).toEqual({ ok: true, text: s0 })
  })

  it('detects external modifications, ambiguous duplicates, and boundary shifts safely', () => {
    const oldLines = makeNumberedLines(1000)
    const newLines = [...oldLines]
    newLines[500] = 'const changed = "turn-edit"'
    const oldText = `${oldLines.join('\n')}\n`
    const newText = `${newLines.join('\n')}\n`

    const compacted = compactDiffItem({ type: 'diff', path: 'src/a.ts', oldText, newText })
    const hunks = hunksOfDiff(compacted)!

    // 1. 外部修改了无关远处行 -> 仍可安全撤销并保留外部修改
    const externalUnrelated = [...newLines]
    externalUnrelated[10] = '// user-manual-comment'
    const okWithExternal = applyReverseHunks(`${externalUnrelated.join('\n')}\n`, hunks)
    expect(okWithExternal.ok).toBe(true)
    if (okWithExternal.ok) {
      const expected = [...oldLines]
      expected[10] = '// user-manual-comment'
      expect(okWithExternal.text).toBe(`${expected.join('\n')}\n`)
    }

    // 2. 外部修改了目标变更行 -> content_mismatch
    const externalConflict = [...newLines]
    externalConflict[500] = 'const changed = "user-override"'
    expect(applyReverseHunks(`${externalConflict.join('\n')}\n`, hunks)).toEqual({
      ok: false,
      reason: 'content_mismatch',
    })

    // 3. 外部复制了相同 hunk 片段导致多处匹配 -> ambiguous_match
    const duplicated = [...newLines, ...newLines.slice(495, 510)]
    expect(applyReverseHunks(`${duplicated.join('\n')}\n`, hunks)).toEqual({
      ok: false,
      reason: 'ambiguous_match',
    })

    // 4. atStart: true 严格锚定首行：若首行前被外部插行 -> content_mismatch
    const startEdited = ['// edited-first-line', ...oldLines.slice(1)]
    const startCompacted = compactDiffItem({
      type: 'diff',
      path: 'src/start.ts',
      oldText,
      newText: `${startEdited.join('\n')}\n`,
    })
    expect(startCompacted.atStart).toBe(true)
    expect(
      applyReverseHunks(
        `// inserted-above\n${startEdited.join('\n')}\n`,
        hunksOfDiff(startCompacted)!,
      ),
    ).toEqual({ ok: false, reason: 'content_mismatch' })

    // 5. atEnd: true 严格锚定尾行：若末尾后被外部追加空行和新行，绝不能把尾换行哨兵误匹配成中间空行
    const endEdited = [...oldLines.slice(0, -1), '// edited-last-line']
    const endCompacted = compactDiffItem({
      type: 'diff',
      path: 'src/end.ts',
      oldText,
      newText: `${endEdited.join('\n')}\n`,
    })
    expect(endCompacted.atEnd).toBe(true)
    expect(
      applyReverseHunks(
        `${endEdited.join('\n')}\n\n// appended-after-blank-line\n`,
        hunksOfDiff(endCompacted)!,
      ),
    ).toEqual({ ok: false, reason: 'content_mismatch' })

    // 6. 乱序/重叠的多 hunk 输入 -> content_mismatch
    const outOfOrderHunks: DiffHunk[] = [
      { oldStart: 50, newStart: 50, oldText: 'y\n', newText: `${oldLines[50]}\n` },
      { oldStart: 10, newStart: 10, oldText: 'x\n', newText: `${oldLines[10]}\n` },
    ]
    expect(applyReverseHunks(oldText, outOfOrderHunks)).toEqual({
      ok: false,
      reason: 'content_mismatch',
    })
  })
})

describe('structuredDiffToPatch (@pierre/diffs compatibility)', () => {
  it('returns null for unstructured diffs and produces strict @pierre/diffs patches for structured diffs', () => {
    expect(
      structuredDiffToPatch({ type: 'diff', path: 'a.ts', oldText: 'a\n', newText: 'b\n' }),
    ).toBeNull()

    const oldLines = makeNumberedLines(1500)
    const newLines = [...oldLines]
    newLines.splice(199, 1, 'inserted-1', 'inserted-2')
    newLines.splice(999 + 1, 2) // 原第 1000..1001 行删除

    const oldText = `${oldLines.join('\n')}\n`
    const newText = `${newLines.join('\n')}\n`
    const compacted = compactDiffItem({
      type: 'diff',
      path: 'src/feature/view.tsx',
      oldText,
      newText,
    })

    const patch = structuredDiffToPatch(compacted)
    expect(patch).not.toBeNull()
    expect(patch).toContain('diff --git a/src/feature/view.tsx b/src/feature/view.tsx')
    expect(patch).toContain('--- a/src/feature/view.tsx')
    expect(patch).toContain('+++ b/src/feature/view.tsx')

    const parsed = parseStrictSinglePatch(patch!)
    expect(parsed.name).toBe('src/feature/view.tsx')
    expect(parsed.prevName).toBeUndefined()
    expect(parsed.type).toBe('change')
    expect(parsed.isPartial).toBe(true)
    expect(parsed.hunks).toHaveLength(2)

    // 第 1 个 hunk：原 197 起 7 行（3 上下文 + 1 删除 + 3 上下文），新 197 起 8 行（3 + 2 新增 + 3）
    expect(parsed.hunks[0]).toMatchObject({
      deletionStart: 197,
      deletionCount: 7,
      deletionLines: 1,
      additionStart: 197,
      additionCount: 8,
      additionLines: 2,
      noEOFCRDeletions: false,
      noEOFCRAdditions: false,
    })

    // 第 2 个 hunk：原 997 起 8 行（3 上下文 + 2 删除 + 3 上下文），新 998 起 6 行（3 + 0 + 3）
    expect(parsed.hunks[1]).toMatchObject({
      deletionStart: 997,
      deletionCount: 8,
      deletionLines: 2,
      additionStart: 998,
      additionCount: 6,
      additionLines: 0,
      noEOFCRDeletions: false,
      noEOFCRAdditions: false,
    })
  })

  it('handles spaces, tricky paths, quotes, backslashes, CJK, and pseudo-patch code lines without rename misdetection', () => {
    const paths = [
      '/Users/dev/my project/a b/file "v1".ts',
      'C:\\Users\\dev\\my app\\index.ts',
      '文档/示例 a b/测试.md',
      'tab\tname.ts',
      '',
    ]

    for (const filePath of paths) {
      const structured: DiffContent = {
        type: 'diff',
        path: filePath,
        // 代码行特意包含伪造的 patch / commit 边界文本，确保不会截断或污染解析
        oldText: 'diff --git a/fake b/fake\n@@ -1,1 +1,1 @@\nFrom deadbeef 2026\n',
        newText: 'diff --git a/fake b/fake\n--- a/fake\n+++ b/fake\nFrom deadbeef 2026\n',
        oldStart: 15,
        newStart: 15,
      }
      const patch = structuredDiffToPatch(structured)
      expect(patch, filePath).not.toBeNull()
      const parsed = parseStrictSinglePatch(patch!)
      expect(parsed.type, filePath).toBe('change')
      expect(parsed.prevName, filePath).toBeUndefined()
      expect(parsed.name, filePath).toBe(filePath === '' ? 'file' : filePath)
      expect(parsed.isPartial, filePath).toBe(true)
      expect(parsed.hunks, filePath).toHaveLength(1)
      expect(parsed.hunks[0]!.deletionStart, filePath).toBe(15)
      expect(parsed.hunks[0]!.additionStart, filePath).toBe(15)
      expect(parsed.hunks[0]!.deletionLines, filePath).toBe(1)
      expect(parsed.hunks[0]!.additionLines, filePath).toBe(2)
    }

    // 支持 options.fileName 覆写展示路径
    const overridden = structuredDiffToPatch(
      {
        type: 'diff',
        path: '/abs/path/to/file.ts',
        oldText: 'a\nb\n',
        newText: 'a\nB\n',
        oldStart: 1,
        newStart: 1,
      },
      { fileName: 'rel/file.ts' },
    )
    expect(parseStrictSinglePatch(overridden!).name).toBe('rel/file.ts')
  })
})

describe('diffHunkStats and expandDiffForLegacy', () => {
  it('computes exact additions and deletions matching @pierre/diffs parsePatchFiles', () => {
    expect(
      diffHunkStats({ type: 'diff', path: 'plain.ts', oldText: 'a\n', newText: 'b\n' }),
    ).toBeNull()

    const oldLines = makeNumberedLines(1200)
    const newLines = [...oldLines]
    // 第 1 处：删 1 增 4
    newLines.splice(100, 1, 'n1', 'n2', 'n3', 'n4')
    // 第 2 处：删 3 增 0
    newLines.splice(700 + 3, 3)
    // 第 3 处：末行改 1
    newLines[newLines.length - 1] = 'tail-changed'

    const compacted = compactDiffItem({
      type: 'diff',
      path: 'src/stats.ts',
      oldText: oldLines.join('\n'),
      newText: newLines.join('\n'),
    })

    const stats = diffHunkStats(compacted)
    expect(stats).toEqual({ additions: 5, deletions: 5 })

    // 与 @pierre/diffs 解析结果逐项核对
    const parsed = parseStrictSinglePatch(structuredDiffToPatch(compacted)!)
    const pierreAdditions = parsed.hunks.reduce((sum, h) => sum + h.additionLines, 0)
    const pierreDeletions = parsed.hunks.reduce((sum, h) => sum + h.deletionLines, 0)
    expect(stats).toEqual({ additions: pierreAdditions, deletions: pierreDeletions })
  })

  it('expands multi-hunk diffs and strips extended fields cleanly for legacy clients', () => {
    // 普通 diff（无扩展字段）原样透传
    const plain: DiffContent = { type: 'diff', path: 'p.ts', oldText: null, newText: 'created\n' }
    const plainOut = expandDiffForLegacy(plain)
    expect(plainOut).toHaveLength(1)
    expect(plainOut[0]).toBe(plain)

    // 单 Hunk 内联：零展开，仅剥离扩展字段
    const single: DiffContent = {
      type: 'diff',
      path: 's.ts',
      oldText: 'a\nb\n',
      newText: 'a\nB\n',
      oldStart: 20,
      newStart: 20,
      atStart: false,
      oldLineCount: 100,
      newLineCount: 100,
    }
    const singleOut = expandDiffForLegacy(single)
    expect(singleOut).toEqual([
      { type: 'diff', path: 's.ts', oldText: 'a\nb\n', newText: 'a\nB\n' },
    ])
    expect(Object.keys(singleOut[0]!).sort()).toEqual(['newText', 'oldText', 'path', 'type'])

    // 多 Hunk：展开为多个纯 diff 项，绝无 null/undefined newText 或旧扩展字段
    const multi: DiffContent = {
      type: 'diff',
      path: 'm.ts',
      oldText: '',
      newText: '',
      oldLineCount: 500,
      newLineCount: 501,
      hunks: [
        { oldStart: 5, newStart: 5, oldText: 'old1\n', newText: 'new1\n', atStart: false },
        { oldStart: 400, newStart: 400, oldText: 'old2', newText: 'new2\n', atEnd: true },
      ],
    }
    const multiOut = expandDiffForLegacy(multi)
    expect(multiOut).toEqual([
      { type: 'diff', path: 'm.ts', oldText: 'old1\n', newText: 'new1\n' },
      { type: 'diff', path: 'm.ts', oldText: 'old2', newText: 'new2\n' },
    ])
    for (const item of multiOut) {
      expect(typeof item.oldText).toBe('string')
      expect(typeof item.newText).toBe('string')
      expect(Object.keys(item).sort()).toEqual(['newText', 'oldText', 'path', 'type'])
    }
  })
})
