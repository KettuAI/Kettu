import { useMemo } from 'react'
import { ArrowLeft01Icon, LinkSquare02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { isMergeRequest, type ChangedFile, type GitStatus, type PullRequest } from '@shared/git'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { openSessionLink, useLinkSessionId } from '@renderer/features/session/open-link'
import { isMod } from '@renderer/lib/platform'
import { sameRepoPath } from '@renderer/stores/project-repos'
import { openChangeDiff } from '../open-change-diff'
import { GitButton, GitIconButton } from '../parts/button'
import { LineCounts } from '../parts/counts'
import { GitFileLabel, GitRowEnd, GitRowMain } from '../parts/list'
import { gitRowsGlide, moveInGitList } from '../parts/list-rows'
import { useIsShownDiff } from '../shown-diff'
import { usePullRequestFiles } from './pr-data'

/**
 * The changed files of a pull/merge request, opened from the PR list row. Clicking a file opens
 * its two-ref diff (merge-base to head) with cross-file F7 stepping.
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

  const filesUrl = useMemo(() => {
    const clean = pr.url.replace(/\/+$/, '')
    return mr ? `${clean}/diffs` : `${clean}/files`
  }, [pr.url, mr])

  const openFile = (file: ChangedFile): void => {
    if (canOpenLocalDiff) {
      openChangeDiff(status, file, headRef, {
        preview: true,
        fromPanel: true,
        baseRef,
        prUrl: pr.url,
        panelProjectPath,
      })
      return
    }
    openSessionLink(filesUrl, sessionId)
  }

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
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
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
          <div className="px-1.5 py-1">
            <div ref={gitRowsGlide} className="kg-list" onKeyDown={moveInGitList}>
              {files.map((file) => (
                <PrFileRow
                  key={`${file.oldPath ?? ''}:${file.path}`}
                  file={file}
                  refOid={headRef}
                  baseRef={baseRef}
                  repoPath={repoPath}
                  onOpen={() => openFile(file)}
                />
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function PrFileRow({
  file,
  refOid,
  baseRef,
  repoPath,
  onOpen,
}: {
  file: ChangedFile
  refOid: string | null
  baseRef: string | null
  repoPath: string | undefined
  onOpen: () => void
}) {
  const { t } = useTranslation('git')
  const shown = useIsShownDiff({
    path: file.path,
    ref: refOid,
    baseRef,
    ...(repoPath && { repoPath }),
  })
  return (
    <div className="kg-row" data-selected={shown ? '' : undefined}>
      <GitRowMain
        onClick={onOpen}
        title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
        aria-label={t('timeline.openDiff', { name: file.path })}
      >
        <GitFileLabel path={file.path} status={file.status} />
      </GitRowMain>
      <GitRowEnd counts={<LineCounts insertions={file.insertions} deletions={file.deletions} />} />
    </div>
  )
}
