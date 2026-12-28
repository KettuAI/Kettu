import { lazySoon } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { useRef, useState, type KeyboardEvent } from 'react'
import type { Popover as PopoverPrimitive } from '@base-ui/react/popover'
import type { TFunction } from 'i18next'
import {
  Alert02Icon,
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  FolderLinksIcon,
  GitBranchIcon,
  GitCommitIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { pullRequestNumberPrefix, type GitStatus, type PullRequest } from '@shared/git'
import { resolveCommitListSummary } from '@shared/git-counts'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { formatShortcut } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { Glyph } from '@renderer/features/shell/glyph'
import { LinkSessionContext } from '@renderer/features/session/open-link'
import { emitAppEvent } from '@renderer/app/events'
import {
  gitToolsOf,
  openGitDialog,
  refreshGitProject,
  useGitStore,
  type GitOperationKind,
} from '@renderer/stores/git'
import { findProjectForRepoPath } from '@renderer/stores/project-repos'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useDialogReturn } from './dialog-focus'
import { openGitPane, type OpenGitPane } from './pane/open-pane'
import { LineCounts } from './parts/counts'
import { branchName, isLinkedWorktree, popoverKeys } from './popover-keys'
import { PUSHING } from './sync'

const BranchPopover = lazySoon(() =>
  import('./branch-popover').then((module) => ({ default: module.BranchPopover })),
)
const BranchSwitcherPopover = lazySoon(() =>
  import('./switcher').then((module) => ({ default: module.BranchSwitcherPopover })),
)

/**
 * The project's branch and its state on the composer's tray; it opens the branch's popover (sync,
 * changes, commits and the pull request), and Option-click opens the branch switcher. Outside a
 * repository, it offers initializing Git in the project's folder.
 */
/** The branch where nothing can be handed to an agent: shown, without the popover. */
export function BranchTrayTag({ projectPath }: { projectPath: string }) {
  const { t } = useTranslation('git')
  const status = useGitStore((s) => s.status[projectPath])
  const pr = useGitStore((s) => s.currentPr[projectPath] ?? null)
  if (!status?.repo) return null
  return (
    <span
      className="ui-as-tray-link kettu-branch"
      data-static=""
      role="img"
      aria-label={branchLabel(status, t)}
    >
      <BranchSummary status={status} pr={pr} />
    </span>
  )
}

export function BranchTrayLink({
  projectPath,
  sessionId,
}: {
  projectPath: string
  /** The session whose composer a hand-off to the agent writes in. */
  sessionId: string
}) {
  const { t } = useTranslation('git')
  const status = useGitStore((s) => s.status[projectPath])
  const pr = useGitStore((s) => s.currentPr[projectPath] ?? null)
  const running = useGitStore((s) => s.running[projectPath]?.kind ?? null)
  const gitFound = useGitStore((s) => gitToolsOf(s, hostOfPath(projectPath))?.git.found ?? true)
  const scratch = useSessionsStore((s) => s.byId[sessionId]?.scratch ?? false)
  const projectOwner = useSessionsStore((s) => s.byId[sessionId]?.projectOwner)
  const hasSubRepos = useProjectsStore((s) => {
    const project = findProjectForRepoPath(s.projects, projectPath, projectOwner)
    return !!project?.repositories?.some((repo) => repo.git && !repo.missing)
  })
  const [open, setOpen] = useState<'branch' | 'switch' | 'create' | null>(null)
  const switcherOpen = open === 'switch' || open === 'create'
  const [switcherMounted, setSwitcherMounted] = useState(false)
  if (switcherOpen && !switcherMounted) setSwitcherMounted(true)
  const popup = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  useDialogReturn(projectPath, trigger)
  // After a hand-off the focus belongs to the composer, not to the chip the popover opened from.
  const handedOff = useRef(false)

  if (!status) return null

  if (!status.repo) {
    if (scratch || status.stale || !gitFound || hasSubRepos) return null
    const initializing = running === 'init'
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              ref={trigger}
              type="button"
              disabled={initializing}
              aria-busy={initializing || undefined}
              className="ui-as-tray-link kettu-branch kettu-branch--init"
              aria-label={t('status.initGit')}
              onClick={() => openGitDialog(projectPath, { kind: 'init' })}
            />
          }
        >
          {initializing ? (
            <Spinner aria-hidden className="size-3.5 shrink-0" />
          ) : (
            <Glyph icon={GitBranchIcon} size={14} className="shrink-0" />
          )}
          <span className="kettu-branch__name">{t('status.initGit')}</span>
        </TooltipTrigger>
        <TooltipContent>{t('status.initGitHint')}</TooltipContent>
      </Tooltip>
    )
  }

  const onOpenChange = (next: boolean, details: PopoverPrimitive.Root.ChangeEventDetails): void => {
    // Option-click switches branches instead.
    if (next && details.event instanceof MouseEvent && details.event.altKey) {
      details.cancel()
      setOpen('switch')
      return
    }
    setOpen(next ? 'branch' : null)
    if (next) {
      handedOff.current = false
      // Opening shows the repository as it is now, not as the last watch event left it.
      refreshGitProject(projectPath)
    }
  }

  const openPane = (request: Omit<OpenGitPane, 'panel'>): void => {
    handedOff.current = true
    setOpen(null)
    openGitPane(projectPath, { ...request, panel: sessionId })
  }

  const handOff = (text: string): void => {
    handedOff.current = true
    setOpen(null)
    emitAppEvent({ kind: 'insert-into-composer', sessionId, text })
  }

  const onChipKeys = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.altKey && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault()
      setOpen('switch')
    }
  }

  const linked = isLinkedWorktree(status)

  return (
    <>
      <Popover open={open === 'branch'} onOpenChange={onOpenChange}>
        <Tooltip>
          <TooltipTrigger
            render={
              <PopoverTrigger
                ref={trigger}
                className="ui-as-tray-link kettu-branch"
                data-git-branch-chip={status.projectPath}
                aria-label={branchLabel(status, t)}
                aria-keyshortcuts="Alt+Enter"
                data-switching={open === 'switch' || open === 'create' || undefined}
                onKeyDown={onChipKeys}
              />
            }
          >
            <BranchSummary status={status} pr={pr} />
          </TooltipTrigger>
          <TooltipContent>
            {linked && status.repo && (
              <>
                <span className="font-mono text-code-sm">{hostPath(status.repo.root)}</span>
                <br />
              </>
            )}
            {t('status.chipHint', { alt: formatShortcut('Alt') })}
          </TooltipContent>
        </Tooltip>
        <PopoverContent
          ref={popup}
          finalFocus={() => !handedOff.current}
          side="top"
          align="start"
          sideOffset={8}
          // From the keyboard the first row takes focus, as in a menu; from the pointer, none.
          initialFocus={(type) =>
            type === 'mouse' || type === 'touch' || type === 'pen'
              ? popup.current
              : (popup.current?.querySelector<HTMLElement>('[data-git-row]') ?? true)
          }
          onKeyDown={(event) => popoverKeys(event, branchName(status))}
          className="kettu-pop kettu-branch-pop max-h-[min(47rem*var(--ui-scale),var(--available-height))] overflow-hidden"
        >
          <LinkSessionContext value={sessionId}>
            <PartBoundary>
              <BranchPopover
                status={status}
                pr={pr}
                onClose={() => setOpen(null)}
                onSwitch={() => {
                  handedOff.current = true
                  setOpen('switch')
                }}
                onCreateBranch={() => {
                  handedOff.current = true
                  setOpen('create')
                }}
                onHandOff={handOff}
                onOpenPane={openPane}
              />
            </PartBoundary>
          </LinkSessionContext>
        </PopoverContent>
      </Popover>
      {switcherMounted && (
        <PartBoundary>
          <BranchSwitcherPopover
            status={status}
            open={switcherOpen}
            initialMode={open === 'create' ? { kind: 'create' } : undefined}
            anchor={trigger}
            side="top"
            sideOffset={8}
            onOpenChange={(next) => setOpen(next ? 'switch' : null)}
          />
        </PartBoundary>
      )}
    </>
  )
}

function branchLabel(status: GitStatus, t: TFunction<'git'>): string {
  if (status.head.detached && !status.operation?.branch) return branchName(status)
  if (!status.head.oid && !status.head.branch) return t('popover.unborn')
  return t('status.branch', { name: branchName(status) })
}

const RUNNING_KEY = {
  fetch: 'status.running.fetch',
  pull: 'status.running.pull',
  push: 'status.running.push',
  publishBranch: 'status.running.publish',
  publishRepo: 'status.running.publish',
  switch: 'status.running.switch',
  commit: 'status.running.commit',
  amend: 'status.running.amend',
  init: 'status.running.init',
  discard: 'status.running.discard',
  stashPush: 'status.running.stashPush',
  stashApply: 'status.running.stashApply',
  stashPop: 'status.running.stashPop',
  stashDrop: 'status.running.stashDrop',
  createTag: 'status.running.createTag',
  cherryPick: 'status.running.cherryPick',
  revert: 'status.running.revert',
  continueOperation: 'status.running.continueOperation',
  abortOperation: 'status.running.abortOperation',
} as const satisfies Record<GitOperationKind, string>

function BranchSummary({ status, pr }: { status: GitStatus; pr: PullRequest | null }) {
  const { t } = useTranslation('git')
  const running = useGitStore((s) => s.running[status.projectPath]?.kind ?? null)
  const checkingPush = useGitStore((s) => !!s.checkingPush[status.projectPath])
  const { head, upstream, changes, operation } = status
  const detached = head.detached && !operation?.branch
  const linked = isLinkedWorktree(status)
  const conflicted = changes.conflicted > 0
  const name = branchName(status)

  const icon = conflicted
    ? Alert02Icon
    : detached
      ? GitCommitIcon
      : linked
        ? FolderLinksIcon
        : GitBranchIcon

  const { unpushedCount } = resolveCommitListSummary(status)
  const ahead = upstream ? upstream.ahead : unpushedCount
  const behind = upstream?.behind ?? 0
  const busyKind: GitOperationKind | null =
    running && running !== 'fetch' ? running : checkingPush ? 'push' : null
  const pushing = busyKind !== null && (PUSHING.has(busyKind) || busyKind === 'pull')
  const busy = busyKind !== null
  const arrowParts = [ahead > 0 && `↑${ahead}`, behind > 0 && `↓${behind}`].filter(
    Boolean,
  ) as string[]
  const arrowText = arrowParts.join(' ')
  const arrowLabel = [
    ahead > 0 && t('status.ahead', { count: ahead }),
    behind > 0 && t('status.behind', { count: behind }),
  ]
    .filter(Boolean)
    .join(', ')

  const openPr = pr && (pr.state === 'open' || pr.state === 'draft') ? pr : null

  return (
    <>
      <Glyph icon={icon} size={14} className={cn('shrink-0', conflicted && 'text-danger')} />
      <span className={cn('kettu-branch__name', detached && 'font-mono text-code-sm')} title={name}>
        {name}
      </span>
      {conflicted ? (
        <span className="kettu-branch__danger">
          {t('status.conflicts', { count: changes.conflicted })}
        </span>
      ) : (
        <>
          <LineCounts
            insertions={changes.insertions}
            deletions={changes.deletions}
            className="kettu-branch__lines"
          />
          {(arrowText !== '' || busy) && (
            <span
              className="kettu-branch__arrows"
              role={busy ? 'status' : undefined}
              aria-label={busy ? t(RUNNING_KEY[busyKind]) : arrowLabel || undefined}
            >
              {arrowText !== '' && (
                <span className={cn('col-start-1 row-start-1', busy && 'invisible')}>
                  {arrowText}
                </span>
              )}
              {busy && (
                <span className="col-start-1 row-start-1 grid place-items-center">
                  <Spinner aria-hidden className={cn('size-3', !pushing && 'text-tertiary')} />
                </span>
              )}
            </span>
          )}
          {openPr && <ChipPr pr={openPr} />}
        </>
      )}
    </>
  )
}

function ChipPr({ pr }: { pr: PullRequest }) {
  const { t } = useTranslation('git')
  const prefix = pullRequestNumberPrefix(pr)
  const checks = pr.checks.state
  return (
    <span className="kettu-branch__pr">
      <span>
        {prefix}
        {pr.number}
      </span>
      {checks === 'passing' && (
        <Glyph
          icon={CheckmarkCircle02Icon}
          size={13}
          aria-label={t('pr.checks.passing')}
          className="shrink-0 text-success"
        />
      )}
      {checks === 'failing' && (
        <Glyph
          icon={CancelCircleIcon}
          size={13}
          aria-label={t('pr.checks.failing')}
          className="shrink-0 text-danger"
        />
      )}
      {checks === 'pending' && (
        <Spinner
          role="img"
          aria-label={t('pr.checks.pending')}
          className="size-3.25 shrink-0 text-warning"
        />
      )}
    </span>
  )
}
