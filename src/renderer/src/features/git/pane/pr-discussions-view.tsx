import { useCallback, useMemo, useState } from 'react'
import {
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  LinkSquare02Icon,
  RefreshIcon,
  SparklesIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { isMergeRequest, type ChangedFile, type GitStatus, type PullRequest } from '@shared/git'
import type { PullRequestDiscussionThread } from '@shared/git-discussions'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { openSessionLink, useLinkSessionId } from '@renderer/features/session/open-link'
import { Glyph } from '@renderer/features/shell/glyph'
import { isMod } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { handOffAllDiscussionsText, handOffDiscussionText } from '../hand-off'
import { openChangeDiff } from '../open-change-diff'
import { GitBar } from '../parts/bar'
import { GitButton, GitIconButton } from '../parts/button'
import { usePullRequestFiles } from './pr-data'
import { PrDiscussionThread } from './pr-discussion-thread'
import {
  loadPullRequestDiscussions,
  normalizeDiscussionPath,
  usePullRequestDiscussions,
} from './pr-discussions-data'

/**
 * Full PR/MR review discussions sub-view: unresolved discussions first, resolved discussions folded
 * at the end, and a bottom dock button to hand every unresolved discussion to the agent at once.
 */
export function PrDiscussionsView({
  status,
  panelProjectPath,
  pr,
  onBack,
  onSelectFile,
  onHandOff,
}: {
  status: GitStatus
  panelProjectPath: string
  pr: PullRequest
  onBack?: () => void
  /** When set (e.g. maximized PR split), switches the detail column in place instead of opening a side tab. */
  onSelectFile?: (file: ChangedFile) => void
  onHandOff: (text: string) => void
}) {
  const { t } = useTranslation(['git', 'common'])
  const sessionId = useLinkSessionId()
  const discussions = usePullRequestDiscussions(status.projectPath, pr, true)
  const filesState = usePullRequestFiles(status.projectPath, pr, true)
  const [resolvedOpen, setResolvedOpen] = useState(false)

  const mr = isMergeRequest(pr)
  const threads = discussions.data?.threads ?? null
  const unresolved = useMemo(
    () => (threads ? threads.filter((thread) => !thread.resolved) : []),
    [threads],
  )
  const resolved = useMemo(
    () => (threads ? threads.filter((thread) => thread.resolved) : []),
    [threads],
  )

  const handleRefresh = useCallback(() => {
    void loadPullRequestDiscussions(status.projectPath, pr.url, {
      force: true,
      headOid: pr.headOid ?? null,
    })
  }, [status.projectPath, pr.url, pr.headOid])

  const handleOpenLocation = useCallback(
    (thread: PullRequestDiscussionThread): void => {
      const baseRef = filesState.data?.baseOid ?? null
      const headRef = filesState.data?.headOid ?? pr.headOid ?? null
      if (thread.path && baseRef && headRef) {
        const wanted = normalizeDiscussionPath(thread.path)
        const matched = filesState.data?.files.find(
          (f) =>
            normalizeDiscussionPath(f.path) === wanted ||
            (f.oldPath !== null && normalizeDiscussionPath(f.oldPath) === wanted),
        )
        const file: ChangedFile = matched ?? {
          path: thread.path,
          oldPath: null,
          status: 'modified',
          insertions: null,
          deletions: null,
        }
        if (onSelectFile) {
          onSelectFile(file)
          return
        }
        openChangeDiff(status, file, headRef, {
          preview: true,
          fromPanel: true,
          baseRef,
          prUrl: pr.url,
          prBase: pr.base,
          prHead: pr.head,
          panelProjectPath,
        })
        return
      }
      const fallbackUrl = thread.comments[0]?.url ?? pr.url
      openSessionLink(fallbackUrl, sessionId)
    },
    [
      filesState.data,
      onSelectFile,
      pr.headOid,
      pr.url,
      pr.base,
      pr.head,
      status,
      panelProjectPath,
      sessionId,
    ],
  )

  const handleHandOffOne = useCallback(
    (thread: PullRequestDiscussionThread): void => {
      const text = handOffDiscussionText(pr, thread, t)
      if (text) onHandOff(text)
    },
    [pr, t, onHandOff],
  )

  const handleHandOffAll = useCallback((): void => {
    const text = handOffAllDiscussionsText(pr, unresolved, t)
    if (text) onHandOff(text)
  }, [pr, unresolved, t, onHandOff])

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header
        className={cn(
          'flex h-9 shrink-0 items-center gap-1 border-b border-(--git-line)',
          onBack ? 'px-2' : 'pr-2 pl-3',
        )}
      >
        {onBack && (
          <GitIconButton
            icon={ArrowLeft01Icon}
            label={t('common:actions.back')}
            inRow
            onClick={onBack}
          />
        )}
        <span className="min-w-0 flex-1 truncate text-control font-medium text-primary">
          {t('pane.pr.unresolvedDiscussions')}
        </span>
        {unresolved.length > 0 && (
          <span className="shrink-0 text-small text-tertiary tabular">{unresolved.length}</span>
        )}
        <GitIconButton
          icon={RefreshIcon}
          label={t('pane.pr.discussions.refresh')}
          inRow
          busy={discussions.loading}
          onClick={handleRefresh}
        />
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {discussions.loading && threads === null ? (
          <div className="flex flex-col gap-2.5 px-3.5 py-3" aria-busy="true">
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-4 w-1/2" />
          </div>
        ) : discussions.error !== null && threads === null ? (
          <div className="kg-pr-empty">
            <b className="kg-pr-empty__title">{t('pane.pr.discussions.loadFailed')}</b>
            <div className="flex items-center gap-2">
              <GitButton primary label={t('pane.changes.retry')} onClick={handleRefresh} />
              <GitButton
                icon={LinkSquare02Icon}
                label={t(mr ? 'pr.openOnGitLab' : 'pr.openOnGitHub')}
                onClick={(event) => openSessionLink(pr.url, sessionId, { other: isMod(event) })}
              />
            </div>
          </div>
        ) : threads === null || (unresolved.length === 0 && resolved.length === 0) ? (
          <div className="kg-pr-empty">
            <b className="kg-pr-empty__title">{t('pane.pr.discussions.empty')}</b>
          </div>
        ) : (
          <div className="kg-disc-list">
            {unresolved.map((thread) => (
              <PrDiscussionThread
                key={thread.id}
                projectPath={status.projectPath}
                prUrl={pr.url}
                thread={thread}
                showLocation
                onOpenLocation={handleOpenLocation}
                onHandOff={handleHandOffOne}
              />
            ))}

            {unresolved.length === 0 && (
              <div className="kg-disc-none">{t('pane.pr.discussions.allResolved')}</div>
            )}

            {discussions.data?.truncated && (
              <div className="kg-disc-truncated">{t('pane.pr.discussions.truncated')}</div>
            )}

            {resolved.length > 0 && (
              <section className="kg-disc-resolved-sec">
                <button
                  type="button"
                  className="kg-disc-resolved-toggle"
                  aria-expanded={resolvedOpen}
                  onClick={() => setResolvedOpen((open) => !open)}
                >
                  <Glyph
                    icon={resolvedOpen ? ArrowDown01Icon : ArrowRight01Icon}
                    size={12}
                    className="shrink-0 text-placeholder"
                  />
                  <span className="min-w-0 flex-1 truncate text-start">
                    {t('pane.pr.discussions.resolvedSection')}
                  </span>
                  <span className="shrink-0 text-caption text-tertiary tabular">
                    {resolved.length}
                  </span>
                </button>
                {resolvedOpen &&
                  resolved.map((thread) => (
                    <PrDiscussionThread
                      key={thread.id}
                      projectPath={status.projectPath}
                      prUrl={pr.url}
                      thread={thread}
                      showLocation
                      onOpenLocation={handleOpenLocation}
                      onHandOff={handleHandOffOne}
                    />
                  ))}
              </section>
            )}
          </div>
        )}
      </div>

      {unresolved.length > 0 && (
        <GitBar dock="bottom" className="kg-pr-dock">
          <span className="flex-1" />
          <GitButton
            primary
            icon={SparklesIcon}
            label={t('pane.pr.discussions.handAllToAgent')}
            onClick={handleHandOffAll}
          />
        </GitBar>
      )}
    </div>
  )
}
