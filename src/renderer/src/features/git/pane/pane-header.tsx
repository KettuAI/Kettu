import { use, useRef, useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  Cancel01Icon,
  Copy01Icon,
  FolderLinksIcon,
  GitBranchIcon,
  GitCommitIcon,
  LinkSquare02Icon,
  MoreHorizontalIcon,
  PlayIcon,
  RefreshIcon,
  UnfoldMoreIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { remoteHostOf, type GitStatus } from '@shared/git'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { sessionLinkProps, useLinkSessionId } from '@renderer/features/session/open-link'
import { Glyph } from '@renderer/features/shell/glyph'
import { PaneTitleContext } from '@renderer/features/shell/pane-title'
import { PaneContext } from '@renderer/features/shell/panel-button'
import { copyOrTell } from '@renderer/lib/clipboard'
import { hostPath } from '@renderer/lib/host-paths'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { openGitDialog, useGitStore } from '@renderer/stores/git'
import {
  executeAbortOperation,
  executeContinueOperation,
} from '@renderer/stores/git-commit-actions'
import type { MergedRepositoryItem } from '@renderer/stores/project-repos'
import { BranchSwitcherPopover } from '../switcher'
import { continueCommand } from '../next-step'
import { GitBar } from '../parts/bar'
import { GIT_MENU_CLASS } from '../parts/menu'
import { branchName, fetchedText, isLinkedWorktree, operationStatusText } from '../popover-keys'
import { runStep } from '../steps'
import { lastLine } from '../sync'
import { RepoSwitcher, type AddableWorktreeRepo } from './repo-switcher'
import { resumableKindOf } from './resumable'

export interface PaneRepoContext {
  projectPath: string
  activeRepoRoot: string
  items: readonly MergedRepositoryItem[]
  /** True for dropdown switcher; false for a static non-clickable label. */
  interactive: boolean
  /** Enables on-demand deep search and manual folder selection inside the switcher. */
  canDiscover?: boolean
  /** Project repositories not yet checked out into a running task-folder worktree. */
  addableRepos?: readonly AddableWorktreeRepo[]
  /** Adds a repository from `addableRepos` to the current session's task-folder worktree. */
  onAddRepo?: (repositoryPath: string) => Promise<void>
  /** Overrides default project rescan (used for task-folder worktree repository lists). */
  onRescan?: () => Promise<void>
}

/**
 * The pane's header, 80 px whatever state the branch is in: the repository, the branch and how it
 * stands to its remote over the views, with the controls of the view that shows at their end.
 */
export function PaneHeader({
  status,
  repo,
  sync,
  tabs,
  tools,
  more,
}: {
  status: GitStatus
  /** Retained for callers during the concurrent header rollout. */
  panel?: string
  /** Present for multi-repository projects or non-repo roots with a discovered sub-repository. */
  repo: PaneRepoContext | null
  /** The one button that moves the branch, or nothing when it is in sync. */
  sync: ReactNode
  tabs: ReactNode
  tools?: ReactNode
  /** Page-specific items placed at the top of the More menu. */
  more?: ReactNode
}) {
  const titled = use(PaneTitleContext)
  const views = (
    <div className="kg-head__views">
      {tabs}
      {tools && <span className="flex-1" />}
      {tools}
    </div>
  )
  const place = <BranchPlace status={status} repo={repo} />
  const sides = (
    <>
      <FetchFailed status={status} />
      {sync}
    </>
  )
  if (titled) {
    return (
      <GitBar dock="top" className="kg-head" data-titled="">
        <PaneContext tools={sides}>{place}</PaneContext>
        {views}
      </GitBar>
    )
  }
  return (
    <GitBar dock="top" className="kg-head">
      <div className="kg-head__top">
        {place}
        <span className="flex-1" />
        {sides}
        <MoreMenu status={status} more={more} />
      </div>
      {views}
    </GitBar>
  )
}

/** The repository and its branch, each of which a click changes, and an operation under way. */
export function BranchPlace({ status, repo }: { status: GitStatus; repo: PaneRepoContext | null }) {
  const { t } = useTranslation('git')
  const [switching, setSwitching] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const { head, operation } = status
  const linked = isLinkedWorktree(status)
  const icon =
    head.detached && !operation?.branch ? GitCommitIcon : linked ? FolderLinksIcon : GitBranchIcon

  return (
    <>
      <div className="kg-head__place app-region-no-drag" data-repo-crumb={repo ? '' : undefined}>
        {repo && (
          <RepoSwitcher
            projectPath={repo.projectPath}
            activeRepoRoot={repo.activeRepoRoot}
            items={repo.items}
            interactive={repo.interactive}
            canDiscover={repo.canDiscover}
            addableRepos={repo.addableRepos}
            onAddRepo={repo.onAddRepo}
            onRescan={repo.onRescan}
          />
        )}
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                ref={anchor}
                type="button"
                data-git-pane-branch={status.projectPath}
                aria-haspopup="dialog"
                aria-expanded={switching}
                onClick={() => setSwitching(true)}
                className="kg-head__pick"
              />
            }
          >
            <Glyph icon={icon} size={14} className="shrink-0" />
            <span className="min-w-0 truncate">{branchName(status)}</span>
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
      </div>
      {operation && (
        <span
          data-git-operation-status=""
          className="shrink-0 text-control whitespace-nowrap text-secondary tabular"
        >
          {operationStatusText(operation, t)}
        </span>
      )}
      <BranchSwitcherPopover
        status={status}
        open={switching}
        anchor={anchor}
        side="bottom"
        sideOffset={6}
        onOpenChange={setSwitching}
      />
    </>
  )
}

const fetchNow = (projectPath: string): void => {
  // The header says that it failed.
  void runStep(projectPath, { kind: 'fetch' }, { quietFailure: true })
}

/** Says that the last fetch failed, with git's reason in the tooltip; a click tries again. */
export function FetchFailed({ status }: { status: GitStatus }) {
  const { t } = useTranslation('git')
  const failed = useGitStore((s) => s.failed[status.projectPath] ?? null)
  if (failed?.kind !== 'fetch' || failed.busy) return null
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            onClick={() => fetchNow(status.projectPath)}
            className="shrink-0 rounded-sm text-control whitespace-nowrap text-danger outline-none hover:underline focus-ring"
          />
        }
      >
        {t('pane.fetchFailed')}
      </TooltipTrigger>
      <TooltipContent>
        {lastLine(failed.log) || t('pane.fetchFailed')}
        <br />
        {t('pane.changes.retry')}
      </TooltipContent>
    </Tooltip>
  )
}

/** What is needed now and then: page actions, fetching, copying and opening elsewhere. */
export function MoreMenu({
  status,
  more,
  hideFetch = false,
}: {
  status: GitStatus
  more?: ReactNode
  /** Omits the Fetch item when a dedicated Fetch button sits beside the menu (maximized bar). */
  hideFetch?: boolean
}) {
  const { t } = useTranslation('git')
  const now = useNow()
  const sessionId = useLinkSessionId()
  const { projectPath, remote, repo, operation, changes } = status
  const running = useGitStore((s) => s.running[projectPath]?.kind ?? null)
  const hasLog = useGitStore((s) => !!s.failed[projectPath])
  const remoteHost = remoteHostOf(remote)
  const fetching = running === 'fetch'
  const resumable = resumableKindOf(operation)
  const canContinue = resumable !== null && changes.conflicted === 0 && running === null
  const command = !resumable && changes.conflicted === 0 ? continueCommand(status) : null
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <Button
                  variant="quiet"
                  size="icon-sm"
                  aria-label={t('pane.more')}
                  aria-busy={fetching || undefined}
                  className="-ml-1 rounded-(--git-button-radius) text-tertiary"
                />
              }
            />
          }
        >
          {fetching ? (
            <Spinner className="size-3.75" />
          ) : (
            <Glyph icon={MoreHorizontalIcon} size={15} />
          )}
        </TooltipTrigger>
        <TooltipContent>{fetching ? t('status.running.fetch') : t('pane.more')}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className={cn(GIT_MENU_CLASS, 'w-60')}>
        {resumable && (
          <>
            <Tooltip>
              <TooltipTrigger render={<div />}>
                <DropdownMenuItem
                  data-operation-action="continue"
                  disabled={!canContinue}
                  onClick={() => void executeContinueOperation(status, resumable)}
                >
                  <Glyph icon={PlayIcon} />
                  {t('pane.operation.continue')}
                </DropdownMenuItem>
              </TooltipTrigger>
              <TooltipContent side="left">
                {changes.conflicted > 0
                  ? t('pane.operation.resolveFirst')
                  : running
                    ? t('sync.waiting')
                    : t('pane.operation.continueHint')}
              </TooltipContent>
            </Tooltip>
            <DropdownMenuItem
              variant="destructive"
              data-operation-action="abort"
              disabled={running !== null}
              onClick={() => void executeAbortOperation(status, resumable)}
            >
              <Glyph icon={Cancel01Icon} />
              {t('pane.operation.abort')}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        )}
        {more && (
          <>
            {more}
            <DropdownMenuSeparator />
          </>
        )}
        {!hideFetch && (
          <>
            <Tooltip>
              <TooltipTrigger render={<div />}>
                <DropdownMenuItem
                  disabled={!remote || running !== null}
                  onClick={() => fetchNow(projectPath)}
                >
                  <Glyph icon={RefreshIcon} />
                  {t('sync.fetch')}
                </DropdownMenuItem>
              </TooltipTrigger>
              <TooltipContent side="left">
                {!remote
                  ? t('reason.noRemote')
                  : running
                    ? t('sync.waiting')
                    : fetchedText(status, now, t)}
              </TooltipContent>
            </Tooltip>
            <DropdownMenuSeparator />
          </>
        )}
        {command && (
          <DropdownMenuItem onClick={() => void copyOrTell(command)}>
            <Glyph icon={Copy01Icon} />
            {t('next.action.copyCommand', { command })}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onClick={() => void copyOrTell(branchName(status))}>
          <Glyph icon={Copy01Icon} />
          {t('pane.copyBranch')}
        </DropdownMenuItem>
        {repo && isLinkedWorktree(status) && (
          <DropdownMenuItem onClick={() => void copyOrTell(hostPath(repo.root))}>
            <Glyph icon={FolderLinksIcon} />
            {t('pane.copyPath')}
          </DropdownMenuItem>
        )}
        {remoteHost && (
          <DropdownMenuItem render={<a {...sessionLinkProps(remoteHost.webUrl, sessionId)} />}>
            <Glyph icon={LinkSquare02Icon} />
            {t(
              remoteHost.provider === 'gitlab'
                ? 'pane.openRepositoryGitLab'
                : 'pane.openRepository',
            )}
          </DropdownMenuItem>
        )}
        {hasLog && (
          <DropdownMenuItem onClick={() => openGitDialog(projectPath, { kind: 'log' })}>
            <Glyph icon={Alert02Icon} />
            {t('failure.showLog')}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
