import { memo, useCallback, useMemo, useState } from 'react'
import { parseDiffFromFile } from '@pierre/diffs'
import { useTranslation } from 'react-i18next'
import { customCodeLanguageFromFilePath } from '@shared/code-language'
import type { BranchGraphCommit, ChangedFile, GitStatus } from '@shared/git'
import { Button } from '@renderer/components/ui/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { FilesDiff } from '@renderer/features/files/files-diff'
import { parseUnifiedFileDiff } from '@renderer/features/session/markdown/structured-diff'
import { cn } from '@renderer/lib/utils'
import { openChangeDiff } from '../open-change-diff'
import { prepareInlineDiff } from '../pane/inline-diff-model'
import { ErrorRow } from '../rows'
import { useCommit, useCommitFileDiff } from '../use-git-data'
import { HistoryCommitDetails } from './history-commit-details'

const KEPT = { fromPanel: true }

export interface HistoryDetailsPanelProps {
  projectPath: string
  panelProjectPath?: string
  status: GitStatus
  commit: BranchGraphCommit | null
  /** `'side'` stacks details above preview; `'bottom'` places them side-by-side when wide enough. */
  layout: 'side' | 'bottom'
  /** Available width in logical px when `layout === 'bottom'`. */
  containerWidth?: number
  className?: string
}

/**
 * Right (or bottom when narrow) details column for maximized History: reuses `HistoryCommitDetails`
 * in `'panel'` variant above an embedded read-only unified diff preview of the selected file.
 */
export const HistoryDetailsPanel = memo(function HistoryDetailsPanel({
  projectPath,
  panelProjectPath,
  status,
  commit,
  layout,
  containerWidth = 0,
  className,
}: HistoryDetailsPanelProps) {
  const { t } = useTranslation('git')
  const details = useCommit(projectPath, commit?.oid ?? '', commit !== null)
  const [picked, setPicked] = useState<{ oid: string; path: string } | null>(null)

  const files = details.data?.files ?? null
  const selectedFile = useMemo<ChangedFile | null>(() => {
    if (!commit || !files || files.length === 0) return null
    if (picked?.oid === commit.oid) {
      const match = files.find((file) => file.path === picked.path)
      if (match) return match
    }
    return files[0] ?? null
  }, [commit, files, picked])

  const handleSelectFile = useCallback(
    (file: ChangedFile) => {
      if (!commit) return
      setPicked({ oid: commit.oid, path: file.path })
    },
    [commit],
  )

  const handleOpenFullDiff = useCallback(() => {
    if (!commit || !selectedFile || !status.repo) return
    openChangeDiff(status, selectedFile, commit.oid, {
      ...KEPT,
      preview: false,
      ...(panelProjectPath ? { panelProjectPath } : {}),
    })
  }, [commit, panelProjectPath, selectedFile, status])

  if (!commit) {
    return (
      <div
        data-git-col="details"
        tabIndex={-1}
        className={cn(
          'kg-det grid place-items-center px-6 py-8 text-center outline-none',
          className,
        )}
      >
        <span className="text-small text-tertiary">{t('pane.maximized.selectCommit')}</span>
      </div>
    )
  }

  const horizontalBottom = layout === 'bottom' && containerWidth >= 540

  return (
    <div
      data-git-col="details"
      data-details-layout={horizontalBottom ? 'horizontal' : 'vertical'}
      className={cn(
        'kg-det flex min-h-0 min-w-0 outline-none',
        horizontalBottom ? 'flex-row' : 'flex-col',
        className,
      )}
    >
      <div
        className={cn(
          'kg-det__meta min-h-0 overflow-y-auto overscroll-contain',
          horizontalBottom
            ? 'w-[44%] min-w-52 shrink-0 border-r border-(--git-line)'
            : 'max-h-[48%] shrink-0 border-b border-(--git-line)',
        )}
      >
        <HistoryCommitDetails
          key={commit.oid}
          projectPath={projectPath}
          panelProjectPath={panelProjectPath}
          status={status}
          commit={commit}
          variant="panel"
          selectedFilePath={selectedFile?.path ?? null}
          onSelectFile={handleSelectFile}
        />
      </div>

      <div className="kg-det__preview flex min-h-0 min-w-0 flex-1 flex-col">
        {selectedFile ? (
          <CommitFilePreview
            key={`${commit.oid}\0${selectedFile.path}`}
            projectPath={projectPath}
            oid={commit.oid}
            file={selectedFile}
            onOpenTab={handleOpenFullDiff}
          />
        ) : details.data ? (
          <div className="grid flex-1 place-items-center px-4 py-6 text-center">
            <span className="text-small text-tertiary">{t('pane.history.noChangedFiles')}</span>
          </div>
        ) : details.error ? null : (
          <div className="flex flex-col gap-1.5 px-3.5 py-3" aria-busy="true">
            <Skeleton className="h-3 w-3/4" />
            <Skeleton className="h-3 w-1/2" />
            <Skeleton className="h-3 w-4/5" />
          </div>
        )}
      </div>
    </div>
  )
})

function CommitFilePreview({
  projectPath,
  oid,
  file,
  onOpenTab,
}: {
  projectPath: string
  oid: string
  file: ChangedFile
  onOpenTab: () => void
}) {
  const { t } = useTranslation('git')
  const { data, error, retry } = useCommitFileDiff(projectPath, oid, file, true)
  const view = useMemo(() => prepareInlineDiff(file, data, error), [file, data, error])
  const fileDiff = useMemo(() => {
    if (view.kind !== 'diff') return null
    if (view.patch) {
      return parseUnifiedFileDiff(file.path, view.patch, file.oldPath)
    }
    const lang = customCodeLanguageFromFilePath(file.path)
    const isDeleted = file.status === 'deleted' || data?.newText === null
    if (isDeleted) {
      return parseDiffFromFile(
        { name: file.path, contents: view.oldText ?? '', ...(lang ? { lang } : {}) },
        null,
      )
    }
    if (view.oldText === null) {
      return parseDiffFromFile(null, {
        name: file.path,
        contents: view.newText,
        ...(lang ? { lang } : {}),
      })
    }
    return parseDiffFromFile(
      { name: file.path, contents: view.oldText, ...(lang ? { lang } : {}) },
      { name: file.path, contents: view.newText, ...(lang ? { lang } : {}) },
    )
  }, [data?.newText, file.oldPath, file.path, file.status, view])

  if (view.kind === 'loading') {
    return (
      <div className="flex flex-col gap-1.5 px-3.5 py-3" aria-busy="true">
        <Skeleton className="h-3 w-3/4" />
        <Skeleton className="h-3 w-1/2" />
        <Skeleton className="h-3 w-2/3" />
      </div>
    )
  }

  if (view.kind === 'error') {
    return (
      <div className="flex flex-col gap-2 px-3.5 py-3">
        <ErrorRow message={view.error} />
        <div className="flex items-center gap-1.5">
          <Button variant="outline" size="xs" onClick={retry}>
            {t('pane.changes.retry')}
          </Button>
          <Button variant="quiet" size="xs" onClick={onOpenTab}>
            {t('pane.changes.openFullDiff')}
          </Button>
        </div>
      </div>
    )
  }

  if (view.kind !== 'diff' || !fileDiff) {
    const message =
      view.kind === 'binary'
        ? t('pane.changes.binary')
        : view.kind === 'too-large'
          ? view.reason === 'diff-too-large'
            ? view.canOpenFullDiff
              ? t('pane.changes.tooLarge')
              : t('pane.changes.tooLargeDiff')
            : view.reason === 'long-lines'
              ? view.canOpenFullDiff
                ? t('pane.changes.tooLargeLongLinesInline')
                : t('pane.changes.tooLargeLongLines')
              : t('pane.changes.tooLargeFile')
          : view.kind === 'renamed-only'
            ? t('pane.changes.renamedOnly', { oldPath: view.oldPath })
            : view.kind === 'empty-added'
              ? t('pane.changes.emptyAdded')
              : view.kind === 'empty-deleted'
                ? t('pane.changes.emptyDeleted')
                : t('pane.changes.same')
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-6 text-center">
        <p className="text-small text-tertiary [overflow-wrap:anywhere]">{message}</p>
        <Button variant="quiet" size="xs" onClick={onOpenTab}>
          {t('pane.changes.openFullDiff')}
        </Button>
      </div>
    )
  }

  return (
    <div
      data-history-diff-preview={file.path}
      tabIndex={-1}
      className="min-h-0 flex-1 overflow-auto overscroll-contain outline-none"
    >
      <FilesDiff
        fileDiff={fileDiff}
        diffStyle="unified"
        selectable={false}
        twoNumbers={false}
        className="kg-det__diff"
      />
      {(view.partial || view.truncated) && (
        <div className="flex items-center justify-between gap-2 border-t border-(--git-line) bg-(--git-bar) px-3 py-1.5 text-small text-tertiary">
          <span className="min-w-0 truncate">
            {view.partial
              ? view.truncated && view.totalLines !== null
                ? t('pane.changes.partialPatchTruncated', {
                    shown: view.shownLines,
                    total: view.totalLines,
                  })
                : t('pane.changes.partialPatch')
              : view.totalLines !== null
                ? t('pane.changes.truncated', {
                    shown: view.shownLines,
                    total: view.totalLines,
                  })
                : t('pane.changes.truncatedGeneric')}
          </span>
          <Button variant="quiet" size="xs" onClick={onOpenTab} className="shrink-0">
            {t('pane.changes.openFullDiff')}
          </Button>
        </div>
      )}
    </div>
  )
}
