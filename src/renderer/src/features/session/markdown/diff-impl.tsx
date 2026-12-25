import { memo, useMemo, useState } from 'react'
import { FileDiff, MultiFileDiff, WorkerPoolContext } from '@pierre/diffs/react'
import { customCodeLanguageFromFilePath } from '@shared/code-language'
import { useDark } from '@renderer/hooks/use-dark'
import { cn } from '@renderer/lib/utils'
import { useDiffStyle, type DiffStyle } from '@renderer/stores/diff-style'
import { useCodeThemes } from './code-themes'
import { useDiffLabels } from './diff-labels'
import { useDiffsPool } from './diff-pool'
import type { DiffProps } from './index'
import { parseStructuredFileDiff, parseUnifiedFileDiff } from './structured-diff'
import { useWideEnough } from './use-wide-enough'

// Side by side needs room for two columns of code, so a diff narrower than this, as in a thread
// column of the default width, stays unified whatever was chosen.
const SPLIT_MIN_WIDTH = 960

function DiffImpl({
  path,
  oldPath,
  oldText,
  newText,
  patch,
  oldStart,
  newStart,
  atStart,
  atEnd,
  hunks,
  oldLineCount,
  newLineCount,
  overflow = 'wrap',
  layout = 'auto',
  className,
}: DiffProps) {
  const dark = useDark()
  const theme = useCodeThemes()
  const chosen = useDiffStyle((s) => s.style)
  const [box, setBox] = useState<HTMLDivElement | null>(null)
  const wideEnough = useWideEnough(box, SPLIT_MIN_WIDTH, layout !== 'unified' && chosen === 'split')
  const diffStyle: DiffStyle = wideEnough ? 'split' : 'unified'
  // Render unified patches and structured diffs via <FileDiff> to preserve faithful line numbers.
  const structuredFileDiff = useMemo(() => {
    if (patch) {
      return parseUnifiedFileDiff(path, patch, oldPath)
    }
    return parseStructuredFileDiff({
      path,
      oldText,
      newText,
      oldStart,
      newStart,
      atStart,
      atEnd,
      hunks,
      oldLineCount,
      newLineCount,
    })
  }, [
    path,
    oldPath,
    patch,
    oldText,
    newText,
    oldStart,
    newStart,
    atStart,
    atEnd,
    hunks,
    oldLineCount,
    newLineCount,
  ])
  const files = useMemo(() => {
    const lang = customCodeLanguageFromFilePath(path)
    return {
      oldFile:
        oldText === null ? null : { name: path, contents: oldText, ...(lang ? { lang } : {}) },
      newFile: { name: path, contents: newText, ...(lang ? { lang } : {}) },
    }
  }, [path, oldText, newText])
  const translate = useDiffLabels()
  const options = useMemo(
    () => ({
      theme,
      themeType: dark ? ('dark' as const) : ('light' as const),
      diffStyle,
      overflow,
      diffIndicators: 'bars' as const,
      hunkSeparators: 'line-info-basic' as const,
      lineDiffType: 'word' as const,
      disableFileHeader: true,
      preferredHighlighter: 'shiki-js' as const,
      onPostRender: translate,
    }),
    [dark, theme, diffStyle, overflow, translate],
  )
  const { pool, generation } = useDiffsPool()
  return (
    <WorkerPoolContext.Provider value={pool}>
      <div ref={setBox} data-kettu-slot="diff-view">
        {structuredFileDiff ? (
          <FileDiff
            key={generation}
            fileDiff={structuredFileDiff}
            options={options}
            className={cn('diff', className)}
          />
        ) : (
          <MultiFileDiff
            key={generation}
            {...(files.oldFile
              ? { oldFile: files.oldFile, newFile: files.newFile }
              : { oldFile: null, newFile: files.newFile })}
            options={options}
            className={cn('diff', className)}
          />
        )}
      </div>
    </WorkerPoolContext.Provider>
  )
}

export default memo(DiffImpl)
