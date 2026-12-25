import { useCallback, useMemo, useState } from 'react'
import { ArrowLeft01Icon, LinkSquare02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { isMergeRequest, type ChangedFile, type GitStatus, type PullRequest } from '@shared/git'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { openSessionLink, useLinkSessionId } from '@renderer/features/session/open-link'
import { isMod } from '@renderer/lib/platform'
import { diffId } from '@renderer/stores/files'
import { sameRepoPath } from '@renderer/stores/project-repos'
import { shownPanel, useViewStore } from '@renderer/stores/view'
import { openChangeDiff } from '../open-change-diff'
import { GitButton, GitIconButton } from '../parts/button'
import { GitFileTree } from '../parts/file-tree'
import { usePullRequestFiles } from './pr-data'

/**
 * The changed files of a pull/merge request, using the shared Changes folder tree without
 * checkboxes. Single click opens a preview diff (merge-base to head) with cross-file F7 stepping.
 */
export function PrFilesView({
  status,
  panelProjectPath,
  pr,
  onBack,
}: {
  status: GitStatus
  panelProjectPath: string
  pr: PullRequest
  onBack: () => void
}) {
  const { t } = useTranslation(['git', 'common'])
  const sessionId = useLinkSessionId()
  const { data, loading, error } = usePullRequestFiles(status.projectPath, pr, true)
  const mr = isMergeRequest(pr)
  const files = data?.files ?? null
  const baseRef = data?.baseOid ?? null
  const headRef = data?.headOid ?? pr.headOid ?? null
  const canOpenLocalDiff = baseRef !== null && headRef !== null
  const count = files ? files.length : pr.changedFiles
  const repoPath = !sameRepoPath(status.projectPath, panelProjectPath)
    ? status.projectPath
    : undefined

  const shown = useViewStore((s) => {
    const activePanel = shownPanel(s)
    return activePanel !== null ? (s.sideDoc[activePanel] ?? null) : null
  })
  const diffPrefix = useMemo(
    () =>
      `diff:${diffId({
        path: '',
        ref: headRef,
        ...(baseRef ? { baseRef } : {}),
        ...(repoPath ? { repoPath } : {}),
      })}`,
    [headRef, baseRef, repoPath],
  )
  const shownPath = shown && shown.startsWith(diffPrefix) ? shown.slice(diffPrefix.length) : null
  const [picked, setPicked] = useState<{ key: string; shown: string | null } | null>(null)
  const pickedKey = picked && picked.shown === shownPath ? picked.key : null

  const filesUrl = useMemo(() => {
    const clean = pr.url.replace(/\/+$/, '')
    return mr ? `${clean}/diffs` : `${clean}/files`
  }, [pr.url, mr])

  const openFile = useCallback(
    (file: ChangedFile, options: { preview: boolean }): void => {
      if (canOpenLocalDiff) {
        openChangeDiff(status, file, headRef, {
          preview: options.preview,
          fromPanel: true,
          baseRef,
          prUrl: pr.url,
          prBase: pr.base,
          prHead: pr.head,
          panelProjectPath,
        })
        return
      }
      openSessionLink(filesUrl, sessionId)
    },
    [
      canOpenLocalDiff,
      status,
      headRef,
      baseRef,
      pr.url,
      pr.base,
      pr.head,
      panelProjectPath,
      filesUrl,
      sessionId,
    ],
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-9 shrink-0 items-center gap-1 border-b border-(--git-line) px-2">
        <GitIconButton
          icon={ArrowLeft01Icon}
          label={t('common:actions.back')}
          inRow
          onClick={onBack}
        />
        <span className="min-w-0 flex-1 truncate text-control font-medium text-primary">
          {t('pane.pr.changedFiles')}
        </span>
        {count > 0 && (
          <span className="shrink-0 pr-1.5 text-small text-tertiary tabular">{count}</span>
        )}
      </header>
      <div className="flex min-h-0 flex-1 flex-col">
        {loading ? (
          <div className="flex flex-col gap-2 px-3.5 py-3" aria-busy="true">
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-4 w-4/5" />
          </div>
        ) : error !== null || files === null ? (
          <div className="kg-pr-empty">
            <b className="kg-pr-empty__title">{t('pane.pr.filesLoadFailed')}</b>
            <GitButton
              primary
              icon={LinkSquare02Icon}
              label={t(mr ? 'pr.openOnGitLab' : 'pr.openOnGitHub')}
              onClick={(event) => openSessionLink(filesUrl, sessionId, { other: isMod(event) })}
            />
          </div>
        ) : files.length === 0 ? (
          <div className="kg-pr-empty">
            <b className="kg-pr-empty__title">{t('pane.pr.noChangedFiles')}</b>
          </div>
        ) : (
          <GitFileTree
            files={files}
            mode="tree"
            selectedKey={pickedKey}
            selectedFilePath={shownPath}
            onSelectKey={(key) => setPicked({ key, shown: shownPath })}
            onOpenFile={openFile}
            resetKey={`${status.projectPath}\0${pr.url}\0${headRef ?? ''}`}
            aria-label={t('pane.pr.changedFiles')}
          />
        )}
      </div>
    </div>
  )
}
