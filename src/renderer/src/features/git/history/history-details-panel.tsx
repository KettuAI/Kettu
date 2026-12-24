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
import {
  HistoryMultiCommitDetails,
  type AggregatedCommitFile,
} from './history-multi-commit-details'

const KEPT = { fromPanel: true }

export interface HistoryDetailsPanelProps {
  projectPath: string
  panelProjectPath?: string
  status: GitStatus
  commit: BranchGraphCommit | null
  /** All selected commits in topological order (newest first); > 1 switches to multi-commit details. */
  selectedCommits?: readonly BranchGraphCommit[]
  /** `'side'` stacks details above preview; `'bottom'` places them side-by-side when wide enough. */
  layout: 'side' | 'bottom'
  /** Available width in logical px when `layout === 'bottom'`. */
  containerWidth?: number
  className?: string
}

/**
 * Right (or bottom when narrow) details column for maximized History: shows single-commit
 * `HistoryCommitDetails` or multi-commit `HistoryMultiCommitDetails` above an embedded read-only
 * unified diff preview of the selected file.
 */
export const HistoryDetailsPanel = memo(function HistoryDetailsPanel({
  projectPath,
  panelProjectPath,
  status,
  commit,
  selectedCommits,
  layout,
  containerWidth = 0,
  className,
}: HistoryDetailsPanelProps) {
  const { t } = useTranslation('git')
  const isMulti = (selectedCommits?.length ?? 0) > 1
  const multiKey = useMemo(
    () => (isMulti ? selectedCommits!.map((item) => item.oid).join(',') : ''),
    [isMulti, selectedCommits],
  )
  const details = useCommit(projectPath, commit?.oid ?? '', !isMulti && commit !== null)
  const [picked, setPicked] = useState<{ scopeKey: string; path: string } | null>(null)
  const [multiFilesState, setMultiFilesState] = useState<{
    scopeKey: string
    files: readonly AggregatedCommitFile[] | null
  }>({ scopeKey: '', files: null })

  const activeScopeKey = isMulti ? `multi:${multiKey}` : `single:${commit?.oid ?? ''}`
  const singleFiles = details.data?.files ?? null
  const multiFiles = multiFilesState.scopeKey === activeScopeKey ? multiFilesState.files : null

  const selectedSingleFile = useMemo<ChangedFile | null>(() => {
    if (isMulti || !commit || !singleFiles || singleFiles.length === 0) return null
    if (picked?.scopeKey === activeScopeKey) {
      const match = singleFiles.find((file) => file.path === picked.path)
      if (match) return match
    }
    return singleFiles[0] ?? null
  }, [activeScopeKey, commit, isMulti, picked, singleFiles])

  const selectedMultiFile = useMemo<AggregatedCommitFile | null>(() => {
    if (!isMulti || !multiFiles || multiFiles.length === 0) return null
    if (picked?.scopeKey === activeScopeKey) {
      const match = multiFiles.find((file) => file.path === picked.path)
      if (match) return match
    }
    return multiFiles[0] ?? null
  }, [activeScopeKey, isMulti, multiFiles, picked])

  const handleSelectSingleFile = useCallback(
    (file: ChangedFile) => {
      setPicked({ scopeKey: activeScopeKey, path: file.path })
    },
    [activeScopeKey],
  )

  const handleSelectMultiFile = useCallback(
    (file: AggregatedCommitFile) => {
      setPicked({ scopeKey: activeScopeKey, path: file.path })
    },
    [activeScopeKey],
  )

  const handleMultiFilesLoaded = useCallback(
    (files: readonly AggregatedCommitFile[] | null) => {
      setMultiFilesState({ scopeKey: activeScopeKey, files })
    },
    [activeScopeKey],
  )

  const previewTarget = useMemo(() => {
    if (isMulti) {
      return selectedMultiFile
        ? {
            file: selectedMultiFile,
            oid: selectedMultiFile.refOid,
            baseRef: selectedMultiFile.baseRef,
          }
        : null
    }
    return commit && selectedSingleFile
      ? {
          file: selectedSingleFile,
          oid: commit.oid,
          baseRef: null as string | null,
        }
      : null
  }, [commit, isMulti, selectedMultiFile, selectedSingleFile])

  const handleOpenFullDiff = useCallback(() => {
    if (!previewTarget || !status.repo) return
    openChangeDiff(status, previewTarget.file, previewTarget.oid, {
      ...KEPT,
      preview: false,
      ...(previewTarget.baseRef ? { baseRef: previewTarget.baseRef } : {}),
      ...(panelProjectPath ? { panelProjectPath } : {}),
    })
  }, [panelProjectPath, previewTarget, status])

  if (!isMulti && !commit) {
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
  const hasLoadedEmpty = isMulti
    ? multiFiles !== null && multiFiles.length === 0
    : details.data !== null && details.data.files.length === 0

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
        {isMulti ? (
          <HistoryMultiCommitDetails
            key={multiKey}
            projectPath={projectPath}
            panelProjectPath={panelProjectPath}
            status={status}
            commits={selectedCommits!}
            variant="panel"
            selectedFilePath={selectedMultiFile?.path ?? null}
            onSelectFile={handleSelectMultiFile}
            onFilesLoaded={handleMultiFilesLoaded}
          />
        ) : (
          <HistoryCommitDetails
            key={commit!.oid}
            projectPath={projectPath}
            panelProjectPath={panelProjectPath}
            status={status}
            commit={commit!}
            variant="panel"
            selectedFilePath={selectedSingleFile?.path ?? null}
            onSelectFile={handleSelectSingleFile}
          />
        )}
      </div>

      <div className="kg-det__preview flex min-h-0 min-w-0 flex-1 flex-col">
        {previewTarget ? (
          <CommitFilePreview
            key={`${previewTarget.baseRef ?? ''}\0${previewTarget.oid}\0${previewTarget.file.path}`}
            projectPath={projectPath}
            oid={previewTarget.oid}
            baseRef={previewTarget.baseRef}
            file={previewTarget.file}
            onOpenTab={handleOpenFullDiff}
          />
        ) : hasLoadedEmpty ? (
          <div className="grid flex-1 place-items-center px-4 py-6 text-center">
            <span className="text-small text-tertiary">
              {t(isMulti ? 'pane.history.multi.noChangedFiles' : 'pane.history.noChangedFiles')}
            </span>
          </div>
        ) : !isMulti && details.error ? null : (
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
  baseRef,
  file,
  onOpenTab,
}: {
  projectPath: string
  oid: string
  baseRef: string | null
  file: ChangedFile
  onOpenTab: () => void
}) {
  const { t } = useTranslation('git')
  const { data, error, retry } = useCommitFileDiff(projectPath, oid, file, true, baseRef)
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
