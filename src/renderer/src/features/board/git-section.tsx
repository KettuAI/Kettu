import { useRef, useState } from 'react'
import {
  Alert02Icon,
  CloudUploadIcon,
  Download04Icon,
  GitBranchIcon,
  GitCommitIcon,
  GitCompareIcon,
  GitPullRequestIcon,
  Upload04Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import type { GitStatus, PullRequest } from '@shared/git'
import { emitAppEvent } from '@renderer/app/events'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@renderer/components/ui/hover-card'
import { BranchPopover } from '@renderer/features/git/branch-popover'
import { BranchSwitcher } from '@renderer/features/git/branch-switcher'
import { openGitPane, type OpenGitPane } from '@renderer/features/git/pane/open-pane'
import {
  branchName,
  followPointer,
  isLinkedWorktree,
  popoverKeys,
} from '@renderer/features/git/popover-keys'
import { pushNow, runStep } from '@renderer/features/git/steps'
import { planSync, type SyncReason } from '@renderer/features/git/sync'
import { LinkSessionContext } from '@renderer/features/session/open-link'
import { WORKTREE_ICON } from '@renderer/features/session/worktree/worktree-icon'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { hostOfPath } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import { useBoardStore } from '@renderer/stores/board'
import { ghStateOf, openGitDialog, refreshGitProject, useGitStore } from '@renderer/stores/git'

/**
 * Compact Git status and quick-action block rendered inside the Board's `git` section:
 * shows active branch, worktree membership, ahead/behind & dirty counts, a left-anchored
 * BranchPopover hover card (restoring the tray branch card when the floating board hides the
 * composer tray), and one-click actions for pull, push/publish, PR, and workspace diffs.
 */
export function BoardGitSectionContent({
  sessionId,
  summary,
  status,
  branchPr,
}: {
  sessionId: string
  summary?: SessionSummary
  status: GitStatus
  branchPr: PullRequest | null
}) {
  const { t } = useTranslation('board')
  const { t: tg } = useTranslation('git')
  const [hoverOpen, setHoverOpen] = useState(false)
  const [switchOpen, setSwitchOpen] = useState(false)
  const branchTriggerRef = useRef<HTMLButtonElement>(null)
  const anyDragging = useBoardStore((s) => s.desktopDrag !== null || s.mobileDrag !== null)
  const repoKey = status.projectPath
  const hostId = hostOfPath(repoKey)
  const gh = useGitStore((s) => ghStateOf(s, hostId))
  const running = useGitStore((s) => s.running[repoKey] ?? null)
  const checkingPush = useGitStore((s) => !!s.checkingPush?.[repoKey])
  const failed = useGitStore((s) => s.failed[repoKey] ?? null)

  const sync = planSync(status, gh)
  const inWorktree = isLinkedWorktree(status) || !!summary?.worktree
  const currentBranch = branchName(status)
  const { staged, unstaged, untracked, conflicted, insertions, deletions } = status.changes
  const dirtyCount = staged + unstaged + untracked + conflicted
  const ahead = status.upstream?.ahead ?? status.base?.ahead ?? 0
  const behind = status.upstream?.behind ?? status.base?.behind ?? 0
  const busy = running !== null || checkingPush

  const pulling = running?.kind === 'pull'
  const pushing =
    running?.kind === 'push' ||
    running?.kind === 'publishBranch' ||
    running?.kind === 'publishRepo' ||
    checkingPush

  const markTone =
    conflicted > 0 || status.operation || failed
      ? 'warn'
      : sync.push.next || sync.pull.next
        ? 'info'
        : ahead === 0 && behind === 0 && dirtyCount === 0
          ? 'success'
          : 'info'

  const statusParts: string[] = []
  if (status.operation) {
    const opKey = status.operation.kind === 'cherry-pick' ? 'cherryPick' : status.operation.kind
    statusParts.push(tg(`status.operation.${opKey}`))
  }
  if (conflicted > 0) statusParts.push(t('git.conflicts', { count: conflicted }))
  else if (dirtyCount > 0) statusParts.push(t('git.dirty', { count: dirtyCount }))
  else if (!status.operation) statusParts.push(t('git.clean'))

  const unpublished = !status.upstream && !status.head.detached && !!status.head.oid
  if (unpublished) {
    statusParts.push(t('git.unpublished'))
  } else {
    if (ahead > 0) statusParts.push(t('git.ahead', { count: ahead }))
    if (behind > 0) statusParts.push(t('git.behind', { count: behind }))
  }

  const pushLabel = pushing
    ? t('git.pushing')
    : sync.push.kind === 'publishBranch'
      ? t('git.publishBranch')
      : sync.push.kind === 'publishRepo'
        ? t('git.publishRepo')
        : ahead > 0
          ? `${t('git.push')} ${t('git.ahead', { count: ahead })}`
          : t('git.push')

  const pullLabel = pulling
    ? t('git.pulling')
    : behind > 0
      ? `${t('git.pull')} ${t('git.behind', { count: behind })}`
      : t('git.pull')

  const prEnabled =
    !!branchPr || (!status.head.detached && !!status.head.oid && !!status.remote && !busy)
  const diffLabel = dirtyCount > 0 ? t('git.diffCount', { count: dirtyCount }) : t('git.diff')

  const opName = status.operation
    ? tg(
        `status.operation.${status.operation.kind === 'cherry-pick' ? 'cherryPick' : status.operation.kind}`,
      )
    : tg('status.operation.merge')

  const reasonText = (reason: SyncReason | null): string | undefined => {
    if (!reason) return undefined
    if (reason === 'operation') return tg('reason.operation', { operation: opName })
    if (reason === 'diverged' || reason === 'otherName') {
      return tg(`reason.${reason}`, { upstream: status.upstream?.name ?? '' })
    }
    return tg(`reason.${reason}`)
  }

  const openPane = (request: Omit<OpenGitPane, 'panel'>): void => {
    setHoverOpen(false)
    openGitPane(repoKey, { ...request, panel: sessionId, repoRoot: status.repo?.root })
  }

  const handOff = (text: string): void => {
    setHoverOpen(false)
    emitAppEvent({ kind: 'insert-into-composer', sessionId, text })
  }

  const onHoverOpenChange = (next: boolean): void => {
    if (anyDragging || switchOpen) {
      setHoverOpen(false)
      return
    }
    setHoverOpen(next)
    if (next) refreshGitProject(repoKey)
  }

  return (
    <div className="kb-git-wrap">
      <div className="kb-git-info">
        <HoverCard open={!anyDragging && !switchOpen && hoverOpen} onOpenChange={onHoverOpenChange}>
          <HoverCardTrigger
            delay={240}
            closeDelay={220}
            render={
              <button
                ref={branchTriggerRef}
                type="button"
                className="kb-git-trigger"
                aria-label={currentBranch}
                onClick={(event) => {
                  if (event.altKey) {
                    setHoverOpen(false)
                    setSwitchOpen(true)
                    return
                  }
                  onHoverOpenChange(!hoverOpen)
                }}
              />
            }
          >
            <span className={cn('kb-mark', `kb-mark--${markTone}`)}>
              <PaneIcon
                icon={
                  inWorktree ? WORKTREE_ICON : status.head.detached ? GitCommitIcon : GitBranchIcon
                }
                size={13}
              />
            </span>
            <div className="kb-git-meta">
              <div className="kb-git-head">
                <span className="kb-git-branch" title={currentBranch}>
                  {currentBranch}
                </span>
                {unpublished && (
                  <span
                    className="kb-git-unpub"
                    title={tg('status.notPublished')}
                    aria-label={tg('status.notPublished')}
                  >
                    <PaneIcon icon={CloudUploadIcon} size={13} />
                  </span>
                )}
                <span className="kb-git-tree" data-worktree={inWorktree ? 'true' : undefined}>
                  {t(inWorktree ? 'git.worktree' : 'git.mainWorktree')}
                </span>
              </div>
              <div className="kb-git-sub">
                <span className={cn(conflicted > 0 && 'kb-git-sub--warn')}>
                  {statusParts.join(' · ')}
                </span>
                {(insertions > 0 || deletions > 0) && (
                  <span className="kb-git-diffstat">
                    {insertions > 0 && <span className="kb-proj__diff-add">+{insertions}</span>}
                    {deletions > 0 && <span className="kb-proj__diff-del">-{deletions}</span>}
                  </span>
                )}
              </div>
            </div>
          </HoverCardTrigger>
          <HoverCardContent
            side="left"
            align="start"
            sideOffset={10}
            onKeyDown={(event) => popoverKeys(event, currentBranch)}
            onPointerMove={followPointer}
            className="kettu-pop kettu-branch-pop flex max-h-[min(47rem,var(--available-height))] w-99 flex-col overflow-hidden"
          >
            <LinkSessionContext value={sessionId}>
              <BranchPopover
                status={status}
                pr={branchPr}
                onClose={() => setHoverOpen(false)}
                onSwitch={() => {
                  setHoverOpen(false)
                  setSwitchOpen(true)
                }}
                onHandOff={handOff}
                onOpenPane={openPane}
              />
            </LinkSessionContext>
          </HoverCardContent>
        </HoverCard>
      </div>

      <BranchSwitcher
        status={status}
        open={switchOpen}
        anchor={branchTriggerRef}
        onOpenChange={setSwitchOpen}
      />

      {failed && (
        <button
          type="button"
          className="kb-git-error"
          onClick={() => openGitDialog(repoKey, { kind: 'log' })}
        >
          <PaneIcon icon={Alert02Icon} size={12} />
          <span className="kb-git-error__text">{failed.log}</span>
          <span className="kb-git-error__link">{t('git.viewLog')}</span>
        </button>
      )}

      <div className="kb-git-acts">
        <button
          type="button"
          className="kb-git-btn"
          data-highlight={sync.pull.next ? 'true' : undefined}
          disabled={!sync.pull.enabled || busy}
          title={reasonText(sync.pull.reason) ?? pullLabel}
          onClick={() => void runStep(repoKey, { kind: 'pull' })}
        >
          <PaneIcon
            icon={Download04Icon}
            size={12}
            className={pulling ? 'kb-icon-spin' : undefined}
          />
          <span>{pullLabel}</span>
        </button>

        <button
          type="button"
          className="kb-git-btn"
          data-highlight={sync.push.next ? 'true' : undefined}
          disabled={!sync.push.enabled || busy}
          title={reasonText(sync.push.reason) ?? pushLabel}
          onClick={() => void pushNow(repoKey)}
        >
          <PaneIcon
            icon={
              sync.push.kind === 'publishBranch' || sync.push.kind === 'publishRepo'
                ? CloudUploadIcon
                : Upload04Icon
            }
            size={12}
            className={pushing ? 'kb-icon-spin' : undefined}
          />
          <span>{pushLabel}</span>
        </button>

        <button
          type="button"
          className="kb-git-btn"
          disabled={!prEnabled}
          onClick={() =>
            openGitPane(repoKey, {
              tab: 'pr',
              panel: sessionId,
              repoRoot: status.repo?.root,
            })
          }
        >
          <PaneIcon icon={GitPullRequestIcon} size={12} />
          <span>{branchPr ? t('git.openPr', { number: branchPr.number }) : t('git.createPr')}</span>
        </button>

        <button
          type="button"
          className="kb-git-btn"
          onClick={() =>
            openGitPane(repoKey, {
              tab: 'changes',
              panel: sessionId,
              repoRoot: status.repo?.root,
            })
          }
        >
          <PaneIcon icon={GitCompareIcon} size={12} />
          <span>{diffLabel}</span>
        </button>
      </div>
    </div>
  )
}
