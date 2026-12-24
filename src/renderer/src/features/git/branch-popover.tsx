import { useMemo, useState, type MouseEvent } from 'react'
import {
  ArrowExpand01Icon,
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  Copy01Icon,
  Delete02Icon,
  File01Icon,
  FolderLinksIcon,
  FolderOpenIcon,
  GitBranchIcon,
  GitCommitIcon,
  GitCompareIcon,
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
  RefreshIcon,
  UnfoldMoreIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  changedFileCount,
  isMergeRequest,
  MERGE_METHODS,
  pullRequestNumberPrefix,
  type ChangedFile,
  type GitStatus,
  type MergeMethod,
  type PullRequest,
} from '@shared/git'
import { resolveCommitListSummary } from '@shared/git-counts'
import {
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
} from '@renderer/components/ui/dropdown-menu'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { FileTypeIcon } from '@renderer/features/files/file-type-icon'
import {
  copyFilePathText,
  hostFilePath,
  isLocalProject,
  showFileInManager,
} from '@renderer/features/files/operations'
import { openSessionLink, useLinkSessionId } from '@renderer/features/session/open-link'
import { Glyph } from '@renderer/features/shell/glyph'
import { copyOrTell } from '@renderer/lib/clipboard'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { fileManagerName } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { openFile } from '@renderer/stores/files'
import { ghStateOf, openGitDialog, useGitStore } from '@renderer/stores/git'
import {
  executeAbortOperation,
  executeContinueOperation,
} from '@renderer/stores/git-commit-actions'
import { handOffText } from './hand-off'
import { mergeMethodNote, mergeMethodText, savedMergeMethod, saveMergeMethod } from './merge-method'
import {
  asksMergeOptions,
  compareUrl,
  continueCommand,
  nextStepOf,
  type NextStep,
} from './next-step'
import { openChangeDiff } from './open-change-diff'
import type { OpenGitPane } from './pane/open-pane'
import { GitButton, GitIconButton } from './parts/button'
import { GitContextMenu } from './parts/context-menu'
import { pointAnchor, type PointAnchor } from './parts/context-menu-anchor'
import { LineCounts } from './parts/counts'
import { GitFileLabel, GitRowMain } from './parts/list'
import { gitRowsGlide } from './parts/list-rows'
import { branchName, fetchedText, isLinkedWorktree, popoverKeys } from './popover-keys'
import {
  groupByTopFolder,
  POPOVER_COMMITS_SHOWN,
  POPOVER_FILES_SHOWN,
  popoverChangeCount,
  popoverPrSummary,
  shouldGroupByTopFolder,
} from './popover-model'
import { PopoverCommitRail, PopoverLoadingRows, PopoverSplitButton } from './popover-sections'
import { ErrorRow } from './rows'
import { pushFromPopover, pushNow, runStep } from './steps'
import { lastLine, planSync, projectRelative, PUSHING, pushTargetOf, stepOf } from './sync'
import { useChanges, useIncoming } from './use-git-data'
import { useMergeState, type MergeState } from './use-merge-state'

export { CopyButton } from './copy-button'

/**
 * The branch popover: 360 px wide, one section per thing there is to do, with each action in its
 * section title. Which button is the light-blue primary one comes from `nextStepOf`.
 */
export function BranchPopover({
  status,
  pr,
  onClose,
  onSwitch,
  onCreateBranch,
  onHandOff,
  onOpenPane,
}: {
  status: GitStatus
  pr: PullRequest | null
  onClose: () => void
  /** Single entry point for the branch switcher. */
  onSwitch: () => void
  /** Opens the branch switcher directly on the New branch step (e.g. from detached HEAD). */
  onCreateBranch?: () => void
  /** Puts a sentence in the session's composer, and closes the popover. */
  onHandOff: (text: string) => void
  /** Opens the Git pane in the session's side panel. */
  onOpenPane: (request: Omit<OpenGitPane, 'panel'>) => void
}) {
  const { t } = useTranslation('git')
  const hostId = hostOfPath(status.projectPath)
  const gh = useGitStore((s) => ghStateOf(s, hostId))
  const dirty = changedFileCount(status.changes)
  const conflicted = status.changes.conflicted
  const behind = status.upstream?.behind ?? 0
  const { local, unpushedCount } = resolveCommitListSummary(status)
  const ahead = status.upstream ? status.upstream.ahead : unpushedCount
  const diverged = ahead > 0 && behind > 0

  const changes = useChanges(status.projectPath, dirty > 0)
  const incoming = useIncoming(status.projectPath, conflicted === 0 && behind > 0)
  const merge = useMergeState(status.projectPath, pr, pr !== null && asksMergeOptions(pr))
  const step = nextStepOf(status, pr, gh, merge.blocker)

  const openPaneTab = (tab: OpenGitPane['tab'], commit?: OpenGitPane['commit']): void => {
    onClose()
    onOpenPane(commit ? { tab, commit } : { tab })
  }

  const sendHandOff = (action: 'handOffConflicts' | 'handOffRebase' | 'handOffFix'): void => {
    const text = handOffText(action, status, pr, changes.data, t)
    if (text) onHandOff(text)
  }

  const showChanges = conflicted === 0 && dirty > 0
  const showPull = conflicted === 0 && behind > 0
  const showPush =
    conflicted === 0 && (unpushedCount > 0 || (step.kind === 'publishRepo' && dirty === 0))
  const showPr = conflicted === 0 && (pr !== null || step.kind === 'createPr')
  const showContinue = conflicted === 0 && step.kind === 'continue'
  const showDetached = conflicted === 0 && status.head.detached && !status.operation
  const showBlocked = conflicted === 0 && step.kind === 'blocked' && !showPush && !showPull
  const hasAnySection =
    conflicted > 0 ||
    showChanges ||
    showPull ||
    showPush ||
    showPr ||
    showContinue ||
    showDetached ||
    showBlocked

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={(event) => popoverKeys(event, branchName(status))}
    >
      <Header
        status={status}
        onSwitch={onSwitch}
        onExpand={() =>
          openPaneTab(showPr && !showChanges && !showPush && !showPull ? 'pr' : 'changes')
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {conflicted > 0 ? (
          <ConflictsSection
            status={status}
            files={changes}
            onClose={onClose}
            onResolve={() => sendHandOff('handOffConflicts')}
            onViewAll={() => openPaneTab('changes')}
          />
        ) : (
          <>
            {showChanges && (
              <ChangesSection
                status={status}
                gh={gh}
                pr={pr}
                files={changes}
                primary={step.kind === 'commit'}
                onClose={onClose}
                onOpenPane={openPaneTab}
              />
            )}
            {showPull && (
              <ToPullSection
                status={status}
                behind={behind}
                diverged={diverged}
                primary={step.kind === 'pull' || step.kind === 'diverged'}
                incoming={incoming}
                onRebase={() => sendHandOff('handOffRebase')}
                onOpenCommits={() => openPaneTab('history')}
              />
            )}
            {showPush && (
              <NotPushedSection
                status={status}
                gh={gh}
                pr={pr}
                local={local}
                unpushedCount={unpushedCount}
                diverged={diverged}
                step={step}
                onClose={onClose}
                onOpenPane={openPaneTab}
              />
            )}
            {showPr && (
              <PrSection
                status={status}
                pr={pr}
                gh={gh}
                step={step}
                merge={merge}
                onClose={onClose}
                onFix={() => sendHandOff('handOffFix')}
                onOpenPr={() => openPaneTab('pr')}
              />
            )}
            {showContinue && <ContinueSection status={status} />}
            {showDetached && (
              <DetachedSection
                primary={step.kind === 'noBranch'}
                onSwitch={onCreateBranch ?? onSwitch}
              />
            )}
            {showBlocked && <BlockedSection status={status} step={step} />}
            {!hasAnySection && (
              <section className="kg-pop__sec">
                <div className="kg-pop__sh">
                  <span className="text-tertiary">{t('pane.changes.emptyTitle')}</span>
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </div>
  )
}

function Header({
  status,
  onSwitch,
  onExpand,
}: {
  status: GitStatus
  onSwitch: () => void
  onExpand: () => void
}) {
  const { t } = useTranslation('git')
  const now = useNow()
  const running = useGitStore((s) => s.running[status.projectPath]?.kind ?? null)
  const failed = useGitStore((s) => s.failed[status.projectPath] ?? null)
  const { head, operation, remote } = status
  const detached = head.detached && !operation?.branch
  const linked = isLinkedWorktree(status)
  const icon = detached ? GitCommitIcon : linked ? FolderLinksIcon : GitBranchIcon
  const fetching = running === 'fetch'
  const fetchFailed = failed?.kind === 'fetch' && !failed.busy

  const retryFetch = (): void => {
    void runStep(status.projectPath, { kind: 'fetch' }, { quietFailure: true })
  }

  return (
    <div className="kg-pop__head">
      <Tooltip>
        <TooltipTrigger
          render={<button type="button" className="kg-pop__branch" onClick={onSwitch} />}
        >
          <Glyph icon={icon} size={15} className="shrink-0" />
          <span className={cn('min-w-0 truncate', detached && 'font-mono text-code-sm')}>
            {branchName(status)}
          </span>
          <Glyph icon={UnfoldMoreIcon} size={12} className="shrink-0 text-tertiary" />
        </TooltipTrigger>
        <TooltipContent>
          {t('popover.switchBranch')}
          {linked && status.repo && (
            <>
              <br />
              <span className="font-mono text-code-sm">{hostPath(status.repo.root)}</span>
            </>
          )}
        </TooltipContent>
      </Tooltip>
      <span className="flex-1" />
      {operation && (
        <span className="mr-1 shrink-0 text-small whitespace-nowrap text-tertiary tabular">
          {t(`next.operation.${operation.kind}`)}
          {operation.step && ` ${operation.step[0]} / ${operation.step[1]}`}
        </span>
      )}
      {fetchFailed && (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                onClick={retryFetch}
                className="mr-0.5 shrink-0 rounded-sm text-small whitespace-nowrap text-danger outline-none hover:underline focus-ring"
              />
            }
          >
            {t('pane.fetchFailed')}
          </TooltipTrigger>
          <TooltipContent>{lastLine(failed.log) || t('pane.fetchFailed')}</TooltipContent>
        </Tooltip>
      )}
      {remote !== null && (
        <GitIconButton
          inRow
          icon={RefreshIcon}
          label={
            fetching
              ? t('status.running.fetch')
              : fetchFailed
                ? `${t('pane.fetchFailed')} · ${t('pane.changes.retry')}`
                : `${t('sync.fetch')} · ${fetchedText(status, now, t)}`
          }
          busy={fetching}
          disabled={running !== null && !fetching}
          reason={running && !fetching ? t('sync.waiting') : null}
          onClick={retryFetch}
        />
      )}
      <GitIconButton
        inRow
        icon={ArrowExpand01Icon}
        label={t('popover.openInPane')}
        onClick={onExpand}
      />
    </div>
  )
}

function ConflictsSection({
  status,
  files: loaded,
  onClose,
  onResolve,
  onViewAll,
}: {
  status: GitStatus
  files: ReturnType<typeof useChanges>
  onClose: () => void
  onResolve: () => void
  onViewAll: () => void
}) {
  const { t } = useTranslation('git')
  const count = status.changes.conflicted
  const conflicted = useMemo(
    () => (loaded.data ?? []).filter((file) => file.status === 'conflicted'),
    [loaded.data],
  )
  const shown = conflicted.slice(0, POPOVER_FILES_SHOWN)
  const more = Math.max(0, count - shown.length)
  return (
    <section className="kg-pop__sec">
      <div className="kg-pop__sh">
        <b className="font-semibold text-primary">{t('pane.changes.conflicts')}</b>
        <span className="text-tertiary tabular">{count}</span>
        <span className="flex-1" />
        <GitButton primary inRow label={t('popover.resolveConflicts')} onClick={onResolve} />
      </div>
      <div className="kg-pop__body">
        {loaded.data ? (
          <div ref={gitRowsGlide} className="kg-list">
            {loaded.error !== null && <ErrorRow message={loaded.error} />}
            {shown.map((file) => (
              <PopoverFileRow
                key={file.path}
                status={status}
                file={file}
                showCounts={false}
                onOpened={onClose}
              />
            ))}
            {more > 0 && (
              <div className="kg-row">
                <GitRowMain data-git-row="" tabIndex={-1} onClick={onViewAll}>
                  <span aria-hidden className="size-4 shrink-0" />
                  <span className="min-w-0 flex-1 truncate text-small text-tertiary">
                    {t('popover.more', { count: more })}
                  </span>
                </GitRowMain>
              </div>
            )}
          </div>
        ) : loaded.error ? (
          <ErrorRow message={loaded.error} />
        ) : (
          <PopoverLoadingRows
            count={Math.min(count, POPOVER_FILES_SHOWN) + (count > POPOVER_FILES_SHOWN ? 1 : 0)}
          />
        )}
      </div>
    </section>
  )
}

function ChangesSection({
  status,
  gh,
  pr,
  files: loaded,
  primary,
  onClose,
  onOpenPane,
}: {
  status: GitStatus
  gh: ReturnType<typeof ghStateOf>
  pr: PullRequest | null
  files: ReturnType<typeof useChanges>
  primary: boolean
  onClose: () => void
  onOpenPane: (tab: OpenGitPane['tab'], commit?: OpenGitPane['commit']) => void
}) {
  const { t } = useTranslation('git')
  const { data, error } = loaded
  const { count, overLimit, label } = popoverChangeCount(status, data)
  const plan = planSync(status, gh)
  const pushable = pushTargetOf(status) !== null && plan.push.reason !== 'diverged'
  const prOffer =
    pushable &&
    !pr &&
    !!status.remote?.github &&
    gh === 'ready' &&
    status.defaultBranch !== null &&
    status.head.branch !== status.defaultBranch

  const grouped = useMemo(
    () => (data && shouldGroupByTopFolder(status, data, overLimit) ? groupByTopFolder(data) : null),
    [data, status, overLimit],
  )

  const openCommit = (mode: 'commit' | 'push' | 'pullRequest'): void => {
    onOpenPane('changes', {
      only: null,
      andPush: mode !== 'commit',
      ...(mode === 'pullRequest' ? { andPr: true } : {}),
    })
  }

  const skeletonCount =
    overLimit || (status.head.oid === null && count > POPOVER_FILES_SHOWN)
      ? 5
      : Math.min(count, POPOVER_FILES_SHOWN) + (count > POPOVER_FILES_SHOWN ? 1 : 0)

  return (
    <section className="kg-pop__sec">
      <div className="kg-pop__sh">
        <b className="font-semibold text-primary">{t('popover.changes')}</b>
        <span className="text-tertiary tabular">{label}</span>
        <span className="flex-1" />
        <PopoverSplitButton
          primary={primary}
          label={t('popover.commit')}
          menuLabel={t('pane.box.moreWays')}
          onClick={() => openCommit('commit')}
        >
          <DropdownMenuItem onClick={() => openCommit('commit')}>
            {t('popover.commit')}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={!pushable} onClick={() => openCommit('push')}>
            {t('dialog.commit.commitAndPush')}
          </DropdownMenuItem>
          {prOffer && (
            <DropdownMenuItem onClick={() => openCommit('pullRequest')}>
              {t('popover.commitAndCreatePr')}
            </DropdownMenuItem>
          )}
        </PopoverSplitButton>
      </div>
      <div className="kg-pop__body">
        {data ? (
          <div ref={gitRowsGlide} className="kg-list">
            {error !== null && <ErrorRow message={error} />}
            {grouped ? (
              <>
                {grouped.slice(0, POPOVER_FILES_SHOWN).map((group) => (
                  <div key={group.isRoot ? '\0root' : group.name} className="kg-row">
                    <GitRowMain data-git-row="" tabIndex={-1} onClick={() => onOpenPane('changes')}>
                      <FileTypeIcon
                        path={group.isRoot ? 'root' : group.name}
                        folder
                        className="size-4 shrink-0"
                      />
                      <span className="min-w-0 flex-1 truncate text-ui text-primary">
                        {group.isRoot ? t('popover.rootFolder') : group.name}
                      </span>
                      <span className="shrink-0 text-small text-placeholder tabular">
                        {group.count}
                      </span>
                    </GitRowMain>
                  </div>
                ))}
                {grouped.length > POPOVER_FILES_SHOWN && (
                  <div className="kg-row">
                    <GitRowMain data-git-row="" tabIndex={-1} onClick={() => onOpenPane('changes')}>
                      <span aria-hidden className="size-4 shrink-0" />
                      <span className="min-w-0 flex-1 truncate text-small text-tertiary">
                        {t('popover.more', { count: grouped.length - POPOVER_FILES_SHOWN })}
                      </span>
                    </GitRowMain>
                  </div>
                )}
              </>
            ) : (
              <>
                {data.slice(0, POPOVER_FILES_SHOWN).map((file) => (
                  <PopoverFileRow
                    key={`${file.status}\0${file.path}`}
                    status={status}
                    file={file}
                    showCounts
                    onOpened={onClose}
                  />
                ))}
                {count > POPOVER_FILES_SHOWN && (
                  <div className="kg-row">
                    <GitRowMain data-git-row="" tabIndex={-1} onClick={() => onOpenPane('changes')}>
                      <span aria-hidden className="size-4 shrink-0" />
                      <span className="min-w-0 flex-1 truncate text-small text-tertiary">
                        {t('popover.more', { count: count - POPOVER_FILES_SHOWN })}
                      </span>
                    </GitRowMain>
                  </div>
                )}
              </>
            )}
          </div>
        ) : error ? (
          <ErrorRow message={error} />
        ) : (
          <PopoverLoadingRows count={skeletonCount} />
        )}
      </div>
    </section>
  )
}

function PopoverFileRow({
  status,
  file,
  showCounts,
  onOpened,
}: {
  status: GitStatus
  file: ChangedFile
  showCounts: boolean
  onOpened: () => void
}) {
  const { t } = useTranslation(['git', 'files'])
  const [menuAnchor, setMenuAnchor] = useState<PointAnchor | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const name = file.path.slice(file.path.lastIndexOf('/') + 1)
  const repoRoot = status.repo?.root ?? status.projectPath
  const projectFile =
    file.status === 'deleted' ? null : projectRelative(repoRoot, status.projectPath, file.path)
  const fullHostPath = hostFilePath(repoRoot, file.path)
  const localRevealable = isLocalProject(repoRoot) && file.status !== 'deleted'
  const discardBlocked = !!status.operation || status.changes.conflicted > 0

  const handleContextMenu = (event: MouseEvent<HTMLElement>): void => {
    event.preventDefault()
    event.stopPropagation()
    setMenuAnchor(pointAnchor(event.clientX, event.clientY))
    setMenuOpen(true)
  }

  return (
    <div className="kg-row" onContextMenu={handleContextMenu}>
      <GitRowMain
        data-git-row=""
        data-kettu-slot="git-change-row"
        tabIndex={-1}
        title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
        aria-label={t('timeline.openDiff', { name })}
        onClick={() => {
          openChangeDiff(status, file, null, { preview: true })
          onOpened()
        }}
        onDoubleClick={() => openChangeDiff(status, file, null)}
      >
        <GitFileLabel path={file.path} status={file.status} />
        {showCounts && (
          <LineCounts insertions={file.insertions} deletions={file.deletions} columns />
        )}
      </GitRowMain>
      {menuAnchor && (
        <GitContextMenu
          open={menuOpen}
          anchor={menuAnchor}
          onOpenChange={setMenuOpen}
          onClosed={() => setMenuAnchor(null)}
        >
          <DropdownMenuItem
            onClick={() => {
              openChangeDiff(status, file, null, { preview: false })
              onOpened()
            }}
          >
            <Glyph icon={GitCompareIcon} size={14} />
            <span className="min-w-0 flex-1 truncate">{t('pane.changes.openDiff')}</span>
            <DropdownMenuShortcut>↩</DropdownMenuShortcut>
          </DropdownMenuItem>
          {projectFile !== null && (
            <DropdownMenuItem
              onClick={() => {
                openFile(status.projectPath, projectFile, null, { fromPanel: true })
                onOpened()
              }}
            >
              <Glyph icon={File01Icon} size={14} />
              <span className="min-w-0 flex-1 truncate">{t('pane.changes.openInFiles')}</span>
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => copyFilePathText(fullHostPath)}>
            <Glyph icon={Copy01Icon} size={14} />
            <span className="min-w-0 flex-1 truncate">{t('files:tree.copyPath')}</span>
          </DropdownMenuItem>
          {localRevealable && (
            <DropdownMenuItem
              onClick={() =>
                showFileInManager(fullHostPath, {
                  projectPath: repoRoot,
                  relativePath: file.path,
                })
              }
            >
              <Glyph icon={FolderOpenIcon} size={14} />
              <span className="min-w-0 flex-1 truncate">
                {t('files:preview.showIn', { name: fileManagerName() })}
              </span>
            </DropdownMenuItem>
          )}
          {file.status !== 'conflicted' && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                disabled={discardBlocked}
                onClick={() => {
                  onOpened()
                  openGitDialog(status.projectPath, {
                    kind: 'discard',
                    entries: [{ path: file.path, status: file.status }],
                  })
                }}
              >
                <Glyph icon={Delete02Icon} size={14} />
                <span className="min-w-0 flex-1 truncate">
                  {t('pane.changes.discardFileEllipsis')}
                </span>
              </DropdownMenuItem>
            </>
          )}
        </GitContextMenu>
      )}
    </div>
  )
}

function ToPullSection({
  status,
  behind,
  diverged,
  primary,
  incoming,
  onRebase,
  onOpenCommits,
}: {
  status: GitStatus
  behind: number
  diverged: boolean
  primary: boolean
  incoming: ReturnType<typeof useIncoming>
  onRebase: () => void
  onOpenCommits: () => void
}) {
  const { t } = useTranslation('git')
  const running = useGitStore((s) => s.running[status.projectPath]?.kind ?? null)
  const plan = planSync(status, null)
  const words = {
    upstream: status.upstream?.name ?? '',
    operation: t(`sync.step.${stepOf(status)}`),
  }
  const skeletonCount =
    Math.min(behind, POPOVER_COMMITS_SHOWN) + (behind > POPOVER_COMMITS_SHOWN ? 1 : 0)

  return (
    <section className="kg-pop__sec">
      <div className="kg-pop__sh">
        <b className="font-semibold text-primary">{t('popover.toPull')}</b>
        <span className="text-tertiary tabular">{behind}</span>
        <span className="flex-1" />
        {diverged ? (
          <GitButton
            inRow
            primary={primary}
            label={t('next.action.handOffRebase')}
            onClick={onRebase}
          />
        ) : (
          <GitButton
            inRow
            primary={primary}
            label={t('sync.pull')}
            busy={running === 'pull'}
            disabled={!plan.pull.enabled || running !== null}
            reason={plan.pull.reason ? t(`reason.${plan.pull.reason}`, words) : t('sync.waiting')}
            onClick={() => void runStep(status.projectPath, { kind: 'pull' })}
          />
        )}
      </div>
      <div className="kg-pop__body">
        {incoming.data ? (
          <>
            {incoming.error !== null && <ErrorRow message={incoming.error} />}
            <PopoverCommitRail
              commits={incoming.data}
              totalCount={Math.max(behind, incoming.data.length)}
              kind="remote"
              remote={status.remote}
              onOpenCommits={onOpenCommits}
            />
          </>
        ) : incoming.error ? (
          <ErrorRow message={incoming.error} />
        ) : (
          <PopoverLoadingRows count={skeletonCount} circle />
        )}
      </div>
    </section>
  )
}

function NotPushedSection({
  status,
  gh,
  pr,
  local,
  unpushedCount,
  diverged,
  step,
  onClose,
  onOpenPane,
}: {
  status: GitStatus
  gh: ReturnType<typeof ghStateOf>
  pr: PullRequest | null
  local: ReturnType<typeof resolveCommitListSummary>['local']
  unpushedCount: number
  diverged: boolean
  step: NextStep
  onClose: () => void
  onOpenPane: (tab: OpenGitPane['tab']) => void
}) {
  const { t } = useTranslation('git')
  const running = useGitStore((s) => s.running[status.projectPath]?.kind ?? null)
  const checkingPush = useGitStore((s) => !!s.checkingPush[status.projectPath])
  const plan = planSync(status, gh)
  const pushing = (running !== null && PUSHING.has(running)) || checkingPush
  const primary =
    step.kind === 'push' || step.kind === 'publishBranch' || step.kind === 'publishRepo'
  const canCreatePr =
    primary &&
    !diverged &&
    !pr &&
    !!status.remote?.github &&
    gh === 'ready' &&
    status.defaultBranch !== null &&
    status.head.branch !== status.defaultBranch &&
    (plan.push.kind === 'push' || plan.push.kind === 'publishBranch')

  const pushLabel =
    plan.push.kind === 'publishRepo'
      ? t('sync.publishRepo')
      : plan.push.kind === 'publishBranch'
        ? t('next.action.publishBranch')
        : t('sync.push')

  const pushKind =
    plan.push.kind === 'publishRepo' || plan.push.kind === 'publishBranch' ? plan.push.kind : 'push'

  const reasonWords = {
    upstream: status.upstream?.name ?? status.remote?.name ?? '',
    operation: t(`sync.step.${stepOf(status)}`),
  }
  const disabled = !plan.push.enabled || (running !== null && !pushing)
  const reason = plan.push.reason ? t(`reason.${plan.push.reason}`, reasonWords) : t('sync.waiting')

  const runPushAndPr = (): void => {
    onClose()
    if (pushKind === 'publishBranch') {
      onOpenPane('pr')
      return
    }
    void pushNow(status.projectPath).then((pushed) => {
      if (pushed) onOpenPane('pr')
    })
  }

  return (
    <section className="kg-pop__sec">
      <div className="kg-pop__sh">
        <b className="font-semibold text-primary">{t('popover.notPushed')}</b>
        {unpushedCount > 0 && <span className="text-tertiary tabular">{unpushedCount}</span>}
        <span className="flex-1" />
        {!diverged &&
          (canCreatePr ? (
            <PopoverSplitButton
              primary={primary}
              label={pushLabel}
              menuLabel={t('popover.morePushWays')}
              busy={pushing}
              disabled={disabled}
              reason={reason}
              onClick={() => pushFromPopover(status, pushKind, onClose)}
            >
              <DropdownMenuItem onClick={() => pushFromPopover(status, pushKind, onClose)}>
                {pushLabel}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={runPushAndPr}>
                {t('popover.pushAndCreatePr')}
              </DropdownMenuItem>
            </PopoverSplitButton>
          ) : (
            <GitButton
              inRow
              primary={primary}
              label={pushLabel}
              busy={pushing}
              disabled={disabled}
              reason={reason}
              onClick={() => pushFromPopover(status, pushKind, onClose)}
            />
          ))}
      </div>
      {local.length > 0 && (
        <div className="kg-pop__body">
          <PopoverCommitRail
            commits={local}
            totalCount={Math.max(unpushedCount, local.length)}
            kind="local"
            remote={status.remote}
            onOpenCommits={() => onOpenPane('history')}
          />
        </div>
      )}
    </section>
  )
}

function PrSection({
  status,
  pr,
  gh,
  step,
  merge,
  onClose,
  onFix,
  onOpenPr,
}: {
  status: GitStatus
  pr: PullRequest | null
  gh: ReturnType<typeof ghStateOf>
  step: NextStep
  merge: MergeState
  onClose: () => void
  onFix: () => void
  onOpenPr: () => void
}) {
  const { t } = useTranslation('git')
  const sessionId = useLinkSessionId()
  const running = useGitStore((s) => s.running[status.projectPath]?.kind ?? null)
  const [chosen, setChosen] = useState<MergeMethod | null>(null)

  if (!pr) {
    const compare = compareUrl(status)
    const mr = !status.remote?.github && !!status.remote?.gitlab
    return (
      <section className="kg-pop__sec">
        <div className="kg-pop__sh">
          <Glyph icon={GitPullRequestIcon} size={16} className="shrink-0 text-tertiary" />
          <span className="min-w-0 truncate text-primary">
            {t(mr ? 'pane.mr.none' : 'popover.noPr')}
          </span>
          <span className="flex-1" />
          {gh === 'ready' ? (
            <GitButton
              inRow
              primary={step.kind === 'createPr'}
              label={t('result.createPr')}
              onClick={onOpenPr}
            />
          ) : (
            compare && (
              <GitButton
                inRow
                primary={step.kind === 'createPr'}
                label={t('pr.openOnGitHub')}
                onClick={() => {
                  onClose()
                  openSessionLink(compare, sessionId)
                }}
              />
            )
          )}
        </div>
      </section>
    )
  }

  const prefix = pullRequestNumberPrefix(pr)
  const number = `${prefix}${pr.number}`
  const summary = popoverPrSummary(pr, merge.blocker)
  const methods = merge.options?.methods ?? []
  const preferred = [chosen, savedMergeMethod(pr), merge.options?.defaultMethod ?? null]
  const method = preferred.find((one) => one !== null && methods.includes(one)) ?? null
  const canMergeHere =
    summary.kind === 'ready' &&
    (merge.loading ||
      merge.running ||
      (merge.options !== null && merge.blocker === null && method !== null))

  const askMerge = (): void => {
    if (!merge.options || !method || !merge.options.headOid) return
    onClose()
    openGitDialog(status.projectPath, {
      kind: 'merge',
      pr,
      request: {
        url: merge.options.url,
        headOid: merge.options.headOid,
        base: merge.options.base,
        method,
      },
    })
  }

  const label = (() => {
    switch (summary.kind) {
      case 'failing':
        return summary.failingCheck
          ? t('popover.pr.checkFailed', { number, check: summary.failingCheck })
          : t('popover.pr.checksFailed', { number })
      case 'ready':
        return t('popover.pr.ready', { number })
      case 'merged':
        return t('popover.pr.merged', { number })
      case 'closed':
        return t('popover.pr.closed', { number })
      case 'pending':
        return t('popover.pr.checksPending', { number })
      case 'draft':
        return t('popover.pr.draft', { number })
      case 'conflicts':
        return t('popover.pr.conflicts', { number })
      case 'changes':
        return t('popover.pr.changesRequested', { number })
      case 'review':
        return t('popover.pr.reviewRequired', { number })
      case 'queue':
        return t('popover.pr.queue', { number })
      case 'queued':
        return t('popover.pr.queued', { number })
      case 'open':
        return t('popover.pr.open', { number })
    }
  })()

  const icon = (() => {
    switch (summary.kind) {
      case 'failing':
      case 'conflicts':
        return <Glyph icon={CancelCircleIcon} size={16} className="shrink-0 text-danger" />
      case 'ready':
        return <Glyph icon={CheckmarkCircle02Icon} size={16} className="shrink-0 text-success" />
      case 'merged':
        return <Glyph icon={GitMergeIcon} size={16} className="shrink-0 text-merged" />
      case 'closed':
        return <Glyph icon={GitPullRequestClosedIcon} size={16} className="shrink-0 text-danger" />
      case 'pending':
        return <Spinner aria-hidden className="size-4 shrink-0 text-warning" />
      case 'draft':
        return <Glyph icon={GitPullRequestDraftIcon} size={16} className="shrink-0 text-tertiary" />
      case 'changes':
        return <Glyph icon={GitPullRequestIcon} size={16} className="shrink-0 text-danger" />
      default:
        return (
          <Glyph
            icon={GitPullRequestIcon}
            size={16}
            className={cn('shrink-0', summary.kind === 'open' ? 'text-success' : 'text-tertiary')}
          />
        )
    }
  })()

  const showSwitchDefault =
    summary.kind === 'merged' &&
    status.defaultBranch !== null &&
    status.head.branch !== status.defaultBranch

  const mergeBusy = merge.loading || merge.running
  const mergeLabel = method ? mergeMethodText(pr, method) : t('merge.action')

  return (
    <section className="kg-pop__sec">
      <div className="kg-pop__sh">
        <button
          type="button"
          data-git-row=""
          tabIndex={-1}
          onClick={onOpenPr}
          className="group flex min-w-0 flex-1 items-center gap-1.5 rounded-sm text-left outline-none"
        >
          <span className="-ml-px inline-flex shrink-0">{icon}</span>
          <span className="min-w-0 truncate text-primary group-hover:underline group-focus-visible:underline">
            {label}
          </span>
        </button>
        {summary.kind === 'failing' && (
          <GitButton
            inRow
            primary={step.kind === 'fixChecks'}
            label={t('popover.fixChecks')}
            onClick={onFix}
          />
        )}
        {canMergeHere &&
          (methods.length > 1 && method ? (
            <PopoverSplitButton
              primary={step.kind === 'merge'}
              label={mergeLabel}
              menuLabel={t('merge.way', { method: mergeLabel })}
              busy={mergeBusy}
              menuWidth="w-64"
              onClick={askMerge}
            >
              <DropdownMenuRadioGroup
                aria-label={t('merge.choose')}
                value={method}
                onValueChange={(value: MergeMethod) => {
                  setChosen(value)
                  saveMergeMethod(pr, value)
                }}
              >
                {MERGE_METHODS.filter((one) => methods.includes(one)).map((one) => (
                  <DropdownMenuRadioItem key={one} value={one} closeOnClick>
                    <span className="flex min-w-0 flex-col">
                      <span>{mergeMethodText(pr, one)}</span>
                      <span className="text-small text-tertiary">{mergeMethodNote(pr, one)}</span>
                    </span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </PopoverSplitButton>
          ) : (
            <GitButton
              inRow
              primary={step.kind === 'merge'}
              label={mergeLabel}
              busy={mergeBusy}
              onClick={askMerge}
            />
          ))}
        {showSwitchDefault && (
          <GitButton
            inRow
            primary={step.kind === 'merged'}
            label={t('next.action.switchTo', { base: status.defaultBranch! })}
            busy={running === 'switch'}
            disabled={running !== null && running !== 'switch'}
            reason={t('sync.waiting')}
            onClick={() => {
              onClose()
              void runStep(status.projectPath, {
                kind: 'switch',
                branch: status.defaultBranch!,
                create: false,
              })
            }}
          />
        )}
        {summary.kind === 'closed' && (
          <GitButton
            inRow
            primary={false}
            label={t(isMergeRequest(pr) ? 'pr.openOnGitLab' : 'pr.openOnGitHub')}
            onClick={() => {
              onClose()
              openSessionLink(pr.url, sessionId)
            }}
          />
        )}
      </div>
    </section>
  )
}

function ContinueSection({ status }: { status: GitStatus }) {
  const { t } = useTranslation('git')
  const [copied, setCopied] = useState(false)
  const running = useGitStore((s) => s.running[status.projectPath]?.kind ?? null)
  const command = continueCommand(status)
  if (!command || !status.operation) return null
  const op = status.operation.kind
  if (op === 'cherry-pick' || op === 'revert') {
    return (
      <section className="kg-pop__sec">
        <div className="kg-pop__sh">
          <span className="min-w-0 flex-1 truncate text-primary">
            {t('next.continue.title', { operation: t(`next.operation.${op}`) })}
          </span>
          <GitButton
            inRow
            label={t('pane.operation.abort')}
            busy={running === 'abortOperation'}
            disabled={running !== null && running !== 'abortOperation'}
            reason={t('sync.waiting')}
            onClick={() => void executeAbortOperation(status, op)}
          />
          <GitButton
            inRow
            primary
            label={t('pane.operation.continue')}
            busy={running === 'continueOperation'}
            disabled={running !== null && running !== 'continueOperation'}
            reason={t('sync.waiting')}
            onClick={() => void executeContinueOperation(status, op)}
          />
        </div>
      </section>
    )
  }
  return (
    <section className="kg-pop__sec">
      <div className="kg-pop__sh">
        <span className="min-w-0 flex-1 truncate text-primary">
          {t('next.continue.title', { operation: t(`next.operation.${op}`) })}
        </span>
        <GitButton
          inRow
          primary
          label={copied ? t('timeline.copied') : t('pane.copyContinue')}
          tip={t('pane.continueHint', { command })}
          onClick={() =>
            void copyOrTell(command, () => {
              setCopied(true)
              setTimeout(() => setCopied(false), 1500)
            })
          }
        />
      </div>
    </section>
  )
}

function DetachedSection({ primary, onSwitch }: { primary: boolean; onSwitch: () => void }) {
  const { t } = useTranslation('git')
  return (
    <section className="kg-pop__sec">
      <div className="kg-pop__sh">
        <span className="min-w-0 flex-1 truncate text-primary">{t('reason.noBranch')}</span>
        <GitButton inRow primary={primary} label={t('popover.newBranch')} onClick={onSwitch} />
      </div>
    </section>
  )
}

const BLOCKED_REASON = {
  unknownRemote: 'reason.unknownRemote',
  localUpstream: 'reason.localUpstream',
  otherName: 'reason.otherName',
} as const

function BlockedSection({ status, step }: { status: GitStatus; step: NextStep }) {
  const { t } = useTranslation('git')
  const key =
    step.variant && step.variant in BLOCKED_REASON
      ? BLOCKED_REASON[step.variant as keyof typeof BLOCKED_REASON]
      : null
  const reason = key ? t(key, { upstream: status.upstream?.name ?? '' }) : t('next.blocked.title')
  return (
    <section className="kg-pop__sec">
      <div className="kg-pop__sh">
        <span className="min-w-0 flex-1 truncate text-tertiary" title={reason}>
          {reason}
        </span>
      </div>
    </section>
  )
}
