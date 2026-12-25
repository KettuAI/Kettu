import { useMemo } from 'react'
import { parseDiffFromFile, type FileDiffMetadata } from '@pierre/diffs'
import { customCodeLanguageFromFilePath } from '@shared/code-language'
import type { ChangedFile } from '@shared/git'
import { parseUnifiedFileDiff } from '@renderer/features/session/markdown/structured-diff'
import type { InlineDiffView } from './inline-diff-model'

/**
 * Parses a prepared preview into the diff that `FilesDiff` draws, so the preview under a changed
 * file and the one beside a commit look the same. Null when the preview has no diff to show.
 */
export function useInlineFileDiff(
  file: ChangedFile,
  view: InlineDiffView,
  newTextMissing: boolean,
): FileDiffMetadata | null {
  return useMemo(() => {
    if (view.kind !== 'diff') return null
    if (view.patch) return parseUnifiedFileDiff(file.path, view.patch, file.oldPath)
    const lang = customCodeLanguageFromFilePath(file.path)
    const side = (contents: string) => ({ name: file.path, contents, ...(lang ? { lang } : {}) })
    if (file.status === 'deleted' || newTextMissing) {
      return parseDiffFromFile(side(view.oldText ?? ''), null)
    }
    return parseDiffFromFile(view.oldText === null ? null : side(view.oldText), side(view.newText))
  }, [file.oldPath, file.path, file.status, newTextMissing, view])
}
