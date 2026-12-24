import { useRef, useState } from 'react'
import type { IconSvgElement } from '@hugeicons/react'
import {
  Alert02Icon,
  ArrowRight01Icon,
  CheckmarkCircle02Icon,
  CloudUploadIcon,
  Download04Icon,
  GitBranchIcon,
  GitCommitIcon,
  GitCompareIcon,
  GitPullRequestIcon,
  RefreshIcon,
  Upload04Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import {
  changedFileCount,
  evaluateBoardPrAction,
  type GitStatus,
  type PullRequest,
} from '@shared/git'
import { emitAppEvent } from '@renderer/app/events'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@renderer/components/ui/hover-card'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { currentComposerTarget } from '@renderer/features/files/mention-lines'
import { BranchPopover } from '@renderer/features/git/branch-popover'
import { BranchSwitcherPopover } from '@renderer/features/git/switcher'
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
import type { BoardGitRepoItem } from '@renderer/stores/board-git'
import {
  ghStateOf,
  openGitDialog,
  refreshGitProject,
  selectProjectRepository,
  useGitStore,
} from '@renderer/stores/git'
import { isNewSessionPanel } from '@renderer/stores/view'

function GitTransferIcon({ icon, busy }: { icon: IconSvgElement; busy: boolean }) {
  return busy ? (
    <Spinner aria-hidden className="size-3 shrink-0" />
  ) : (
    <PaneIcon icon={icon} size={12} />
  )
}

/**
 * Compact Git status and quick-action block rendered inside the Board's `git` section:
 * shows active branch, worktree membership, ahead/behind & dirty counts, a left-anchored
 * BranchPopover hover card, and one-click actions for pull, push/publish, PR, and workspace diffs.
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
  const { conflicted, insertions, deletions } = status.changes
  const dirtyCount = changedFileCount(status.changes)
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

  const prAction = evaluateBoardPrAction(status, branchPr, busy)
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

  const prLabel = branchPr ? t('git.openPr', { number: branchPr.number }) : t('git.createPr')
  const prTooltip = (() => {
    switch (prAction.kind) {
      case 'open-existing':
        return prLabel
      case 'open-create':
        return prAction.unpublished ? t('git.createPrUnpublishedHint') : t('git.createPr')
      case 'default-branch-guide':
        return t('git.createPrDefaultBranchGuideHint', { branch: prAction.defaultBranch })
      case 'disabled':
        switch (prAction.reason) {
          case 'busy':
            return tg('sync.waiting')
          case 'noBranch':
            return tg('reason.noBranch')
          case 'noRemote':
            return tg('reason.noRemote')
          case 'operation':
            return tg('reason.operation', { operation: opName })
          case 'defaultBranchClean':
            return t('git.createPrDefaultBranchCleanHint', {
              branch: status.defaultBranch ?? currentBranch,
            })
          case 'defaultBranch':
            return t('git.createPrDefaultBranchHint')
        }
    }
  })()

  const openPane = (request: Omit<OpenGitPane, 'panel'>): void => {
    setHoverOpen(false)
    openGitPane(repoKey, { ...request, panel: sessionId, repoRoot: status.repo?.root })
  }

  const handOff = (text: string): void => {
    setHoverOpen(false)
    if (isNewSessionPanel(sessionId)) {
      const target = currentComposerTarget(sessionId)
      emitAppEvent({
        kind: 'insert-into-composer',
        sessionId: null,
        paneId: target?.paneId ?? null,
        text,
      })
      return
    }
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
            className="kettu-pop kettu-branch-pop flex max-h-[min(47rem*var(--ui-scale),var(--available-height))] w-99 flex-col overflow-hidden"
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

      <BranchSwitcherPopover
        status={status}
        open={switchOpen}
        anchor={branchTriggerRef}
        side="left"
        sideOffset={10}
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
          aria-busy={pulling || undefined}
          title={reasonText(sync.pull.reason) ?? pullLabel}
          onClick={() => void runStep(repoKey, { kind: 'pull' })}
        >
          <GitTransferIcon icon={Download04Icon} busy={pulling} />
          <span>{pullLabel}</span>
        </button>

        <button
          type="button"
          className="kb-git-btn"
          data-highlight={sync.push.next ? 'true' : undefined}
          disabled={!sync.push.enabled || busy}
          aria-busy={pushing || undefined}
          title={reasonText(sync.push.reason) ?? pushLabel}
          onClick={() => void pushNow(repoKey)}
        >
          <GitTransferIcon
            icon={
              sync.push.kind === 'publishBranch' || sync.push.kind === 'publishRepo'
                ? CloudUploadIcon
                : Upload04Icon
            }
            busy={pushing}
          />
          <span>{pushLabel}</span>
        </button>

        {prAction.enabled ? (
          <button
            type="button"
            className="kb-git-btn"
            title={prTooltip}
            onClick={() =>
              openGitPane(repoKey, {
                tab: 'pr',
                panel: sessionId,
                repoRoot: status.repo?.root,
              })
            }
          >
            <PaneIcon icon={GitPullRequestIcon} size={12} />
            <span>{prLabel}</span>
          </button>
        ) : (
          <Tooltip>
            <TooltipTrigger render={<span className="kb-git-btn-wrap" />}>
              <button type="button" className="kb-git-btn" disabled title={prTooltip}>
                <PaneIcon icon={GitPullRequestIcon} size={12} />
                <span>{prLabel}</span>
              </button>
            </TooltipTrigger>
            <TooltipContent>{prTooltip}</TooltipContent>
          </Tooltip>
        )}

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

/**
 * 多仓库项目在对话看板中使用的紧凑仓库列表：
 * - 有变更仓库在分区主体直接并列展示仓库名、分支与改动/同步数；
 * - 无改动仓库复用同组件放进底部折叠区，默认收起、展开后同样支持一键进入对应仓库详情。
 */
export function BoardGitMultiRepoList({
  repos,
  variant,
  summaryKey,
  isTaskWorktree,
  sessionId,
}: {
  repos: readonly BoardGitRepoItem[]
  variant: 'changed' | 'clean'
  summaryKey: string
  isTaskWorktree: boolean
  sessionId: string
}) {
  const { t } = useTranslation('board')
  const { t: tg } = useTranslation('git')

  const openRepo = (repo: BoardGitRepoItem): void => {
    if (repo.failed) return
    if (isTaskWorktree) {
      selectProjectRepository(summaryKey, repo.root)
      openGitPane(repo.root, { tab: 'changes', panel: sessionId, repoRoot: repo.root })
      return
    }
    openGitPane(summaryKey, { tab: 'changes', panel: sessionId, repoRoot: repo.root })
  }

  return (
    <div className="kb-git-multi" data-variant={variant}>
      {repos.map((repo) => {
        const runningKind = repo.running?.kind ?? null
        const isWarn =
          repo.conflicted > 0 || repo.operation !== null || repo.failed || !!repo.failedOperation
        const markTone = isWarn ? 'warn' : variant === 'clean' && !runningKind ? 'success' : 'info'
        const branchText = repo.branch
          ? repo.branch
          : repo.detached
            ? 'HEAD'
            : repo.unborn
              ? tg('popover.unborn')
              : '…'
        const operationLabel = repo.operation
          ? tg(
              `status.operation.${repo.operation.kind === 'cherry-pick' ? 'cherryPick' : repo.operation.kind}`,
            )
          : null
        const runningLabel =
          runningKind === 'fetch'
            ? t('git.fetching')
            : runningKind === 'pull'
              ? t('git.pulling')
              : runningKind === 'push' ||
                  runningKind === 'publishBranch' ||
                  runningKind === 'publishRepo'
                ? t('git.pushing')
                : runningKind
                  ? tg(`status.running.${runningKind}`)
                  : null

        return (
          <div key={repo.root} className="kb-git-repo-item">
            <button
              type="button"
              className="kb-git-repo-row"
              data-variant={variant}
              data-selected={repo.isSelected ? 'true' : undefined}
              aria-current={repo.isSelected || undefined}
              data-failed={repo.failed ? 'true' : undefined}
              disabled={repo.failed}
              aria-label={t('git.openRepoHint', { name: repo.name })}
              title={
                repo.location.text
                  ? `${repo.name} (${repo.location.text}) · ${branchText}`
                  : `${repo.name} · ${branchText}`
              }
              onClick={() => openRepo(repo)}
            >
              <span className={cn('kb-mark kb-git-repo-row__mark', `kb-mark--${markTone}`)}>
                <PaneIcon
                  icon={
                    runningKind
                      ? RefreshIcon
                      : isWarn
                        ? Alert02Icon
                        : isTaskWorktree
                          ? WORKTREE_ICON
                          : repo.detached
                            ? GitCommitIcon
                            : GitBranchIcon
                  }
                  size={12}
                  spin={runningKind ? 'animate-spin' : undefined}
                />
              </span>
              <span className="kb-git-repo-row__main">
                <span className="kb-git-repo-row__top">
                  <span className="kb-git-repo-row__name">{repo.name}</span>
                  {repo.isSessionRepo && (
                    <span className="kb-git-repo-row__tag">{t('git.sessionRepoTag')}</span>
                  )}
                  <span className="kb-git-repo-row__stats">
                    {repo.conflicted > 0 ? (
                      <span className="kb-git-repo-pill kb-git-repo-pill--warn">
                        {t('git.conflicts', { count: repo.conflicted })}
                      </span>
                    ) : repo.changed > 0 ? (
                      <span className="kb-git-repo-pill">
                        {t('git.rollupChanges', { count: repo.changed })}
                      </span>
                    ) : null}
                    {repo.ahead > 0 && (
                      <span className="kb-git-repo-sync">
                        {t('git.ahead', { count: repo.ahead })}
                      </span>
                    )}
                    {repo.behind > 0 && (
                      <span className="kb-git-repo-sync kb-git-repo-sync--behind">
                        {t('git.behind', { count: repo.behind })}
                      </span>
                    )}
                    {!repo.failed && (
                      <PaneIcon
                        icon={ArrowRight01Icon}
                        size={11}
                        className="kb-git-repo-row__chev"
                      />
                    )}
                  </span>
                </span>
                <span className="kb-git-repo-row__sub">
                  <span className="kb-git-repo-row__branch" title={branchText}>
                    {branchText}
                  </span>
                  {repo.unpublished && (
                    <span
                      className="kb-git-unpub"
                      title={tg('status.notPublished')}
                      aria-label={tg('status.notPublished')}
                    >
                      <PaneIcon icon={CloudUploadIcon} size={11} />
                    </span>
                  )}
                  {operationLabel && (
                    <span className="kb-git-repo-row__note kb-git-repo-row__note--warn">
                      {operationLabel}
                    </span>
                  )}
                  {runningLabel && <span className="kb-git-repo-row__note">{runningLabel}</span>}
                  {repo.failed && (
                    <span className="kb-git-repo-row__note kb-git-repo-row__note--danger">
                      {t('git.repoUnreadable')}
                    </span>
                  )}
                </span>
              </span>
            </button>

            {repo.failedOperation && (
              <button
                type="button"
                className="kb-git-error kb-git-repo-error"
                onClick={() => openGitDialog(repo.root, { kind: 'log' })}
              >
                <PaneIcon icon={Alert02Icon} size={12} />
                <span className="kb-git-error__text">
                  {repo.failedOperation.log || t('git.repoFetchFailed')}
                </span>
                <span className="kb-git-error__link">{t('git.viewLog')}</span>
              </button>
            )}
          </div>
        )
      })}
    </div>
  )
}

/** 当多仓库项目下全部仓库均无改动时展示的紧凑状态行（其下方紧接默认折叠的无改动仓库列表）。 */
export function BoardGitAllCleanRow({ count, loading }: { count: number; loading: boolean }) {
  const { t } = useTranslation('board')
  return (
    <div className="kb-git-all-clean">
      <span
        className={cn(
          'kb-mark kb-git-repo-row__mark',
          loading ? 'kb-mark--info' : 'kb-mark--success',
        )}
      >
        <PaneIcon
          icon={loading ? RefreshIcon : CheckmarkCircle02Icon}
          size={12}
          spin={loading ? 'animate-spin' : undefined}
        />
      </span>
      <span className="kb-git-all-clean__text">
        {loading ? t('git.loadingRepos') : t('git.allReposClean', { count })}
      </span>
    </div>
  )
}
