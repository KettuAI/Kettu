// 将协议层结构化 Diff 转换为 @pierre/diffs <FileDiff> 可直接渲染的 FileDiffMetadata。

import { parsePatchFiles, type FileDiffMetadata } from '@pierre/diffs'
import { customCodeLanguageFromFilePath } from '@shared/code-language'
import { hunksOfDiff, structuredDiffToPatch } from '@shared/diff-hunks'
import type { DiffContent } from '@shared/thread'

/** 传给结构化 Diff 解析器的最小输入字段集合（与 DiffProps / DiffContent 兼容）。 */
export type StructuredDiffInput = Pick<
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

/**
 * Parses a git unified patch string into `@pierre/diffs` `FileDiffMetadata` while preserving
 * `isPartial: true`, faithful line numbers, exact file path, and syntax-highlighting language.
 * Returns `null` when the patch has no hunks or fails strict parsing.
 */
export function parseUnifiedFileDiff(
  path: string,
  patch: string,
  oldPath?: string | null,
): FileDiffMetadata | null {
  try {
    const patches = parsePatchFiles(patch, { throwOnError: true })
    const fileDiff = patches[0]?.files[0]
    if (!fileDiff || fileDiff.hunks.length === 0) return null
    // Override parsed paths so spaces, quotes, or non-ASCII characters never distort display or language detection.
    fileDiff.name = path
    if (oldPath && oldPath !== path) {
      fileDiff.prevName = oldPath
    } else if (fileDiff.prevName !== undefined) {
      delete fileDiff.prevName
    }
    const lang = customCodeLanguageFromFilePath(path)
    if (lang) fileDiff.lang = lang
    return fileDiff
  } catch {
    return null
  }
}

/**
 * 若输入为结构化 Diff（单 Hunk 内联或多 Hunk 数组），将其转为标准 git unified patch 并用
 * `@pierre/diffs` 的 `parsePatchFiles(patch, { throwOnError: true })` 解析为 `FileDiffMetadata`：
 * - 自动保留 `isPartial: true`、真实行号与静态未改动行分隔条；
 * - 强制覆盖 `fileDiff.name = input.path`（并清理非重命名场景的 `prevName`），防止含空格或中文路径转义失真；
 * - 非结构化普通 Diff 或解析异常时返回 `null`，由调用方安全回退到 `<MultiFileDiff>`。
 */
export function parseStructuredFileDiff(input: StructuredDiffInput): FileDiffMetadata | null {
  const diff: DiffContent = {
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

  // 非结构化普通 Diff 或新建文件（oldText === null）直接交回 <MultiFileDiff>。
  if (hunksOfDiff(diff) === null) return null

  const patch = structuredDiffToPatch(diff)
  if (!patch) return null

  return parseUnifiedFileDiff(input.path, patch)
}
