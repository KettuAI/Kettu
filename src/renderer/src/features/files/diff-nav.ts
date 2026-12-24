// Parsing the changes the Files pane's diff draws.

import { useMemo } from 'react'
import { parseDiffFromFile, type FileDiffMetadata } from '@pierre/diffs'
import { customCodeLanguageFromFilePath } from '@shared/code-language'
import type { DiffTabView } from '@shared/inline-diff-model'
import { parseUnifiedFileDiff } from '@renderer/features/session/markdown/structured-diff'

export interface ParsedDiffTab {
  fileDiff: FileDiffMetadata
  partialPatch: boolean
}

/**
 * Parses a classified Diff tab view into `@pierre/diffs` metadata, preferring bounded patches
 * when the backend supplied one for a > 1 MB file.
 */
export function useParsedDiffTab(
  path: string,
  oldPath: string | null,
  tabView: DiffTabView,
): ParsedDiffTab | null {
  return useMemo(() => {
    if (tabView.kind === 'patch') {
      const fileDiff = parseUnifiedFileDiff(path, tabView.patch, oldPath)
      return fileDiff ? { fileDiff, partialPatch: true } : null
    }
    if (tabView.kind === 'full') {
      const { oldText, newText } = tabView
      // An empty file, added or deleted, has no lines to draw.
      if (!oldText && !newText) return null
      const lang = customCodeLanguageFromFilePath(path)
      return {
        fileDiff: parseDiffFromFile(
          oldText === null ? null : { name: path, contents: oldText, ...(lang ? { lang } : {}) },
          newText === null ? null : { name: path, contents: newText, ...(lang ? { lang } : {}) },
        ),
        partialPatch: false,
      }
    }
    return null
  }, [path, oldPath, tabView])
}

const NOT_BLANK = /\S/

/** Whether two texts are the same but for their blanks and line breaks. */
export function onlyWhitespaceDiffers(before: string, after: string): boolean {
  let i = 0
  let j = 0
  for (;;) {
    while (i < before.length && !NOT_BLANK.test(before[i]!)) i++
    while (j < after.length && !NOT_BLANK.test(after[j]!)) j++
    if (i === before.length || j === after.length) return i === before.length && j === after.length
    if (before[i++] !== after[j++]) return false
  }
}
