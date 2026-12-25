import { Fragment, useEffect, useState, type MouseEvent } from 'react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  Comment01Icon,
  GitCompareIcon,
  GitPullRequestDraftIcon,
  LinkSquare02Icon,
  RefreshIcon,
  UserIcon,
  UserRemove01Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  gitlabLoginCommand,
  isMergeRequest,
  pullRequestNumberPrefix,
  remoteHostOf,
  type ChangedFile,
  type CheckRun,
  type GitStatus,
  type GitTools,
  type PullRequest,
} from '@shared/git'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { openSessionLink, useLinkSessionId } from '@renderer/features/session/open-link'
import { Glyph } from '@renderer/features/shell/glyph'
import { copyOrTell } from '@renderer/lib/clipboard'
import { shortDuration } from '@renderer/lib/format'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isMod } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import {
  ghInvalidTokenOf,
  loadGitTools,
  openGitDialog,
  refreshGitProject,
  useGitStore,
} from '@renderer/stores/git'
import { createTerminal } from '@renderer/stores/terminals'
import { toggleTerminal } from '@renderer/stores/view'
import { handOffText } from '../hand-off'
import { asksMergeOptions } from '../next-step'
import { PrIcon } from '../pr-icon'
import { GitButton, GitIconButton } from '../parts/button'
import { GitRowMain } from '../parts/list'
import { gitRowsGlide, moveInGitList } from '../parts/list-rows'
import { useMergeState } from '../use-merge-state'
import { CreatePullRequest, PrCreateHeaderTools } from './create-pr-form'
import { prBlockerOf, useCheckFailures, type PrBlockerKind } from './pr-data'
import { usePullRequestDiscussions } from './pr-discussions-data'
import { PrDiscussionsView } from './pr-discussions-view'
import { PrFilesView } from './pr-files-view'
import { PrMergeDock } from './pr-merge-dock'
import { ReviewerRow } from './pr-reviewer-row'

const GH_CLI_URL = 'https://cli.github.com'
const GLAB_CLI_URL = 'https://gitlab.com/gitlab-org/cli'

/**
 * Right-of-tabs tools for the PR page: opens the PR/MR on GitHub or GitLab when one exists, or
 * offers the base branch selector and re-draft button when creating a GitHub PR.
 */
export function PrHeaderTools({
  status,
  pr,
  gh,
}: {
  status: GitStatus
  pr: PullRequest | null
  gh: GitTools['gh']['state'] | null
}) {
  const { t } = useTranslation('git')
  const sessionId = useLinkSessionId()
  if (pr) {
    const mr = isMergeRequest(pr)
    return (
      <GitIconButton
        icon={LinkSquare02Icon}
        label={t(mr ? 'pr.openOnGitLab' : 'pr.openOnGitHub')}
        onClick={(event) => openSessionLink(pr.url, sessionId, { other: isMod(event) })}
        onAuxClick={(event) => {
          if (event.button === 1) {
            event.preventDefault()
            openSessionLink(pr.url, sessionId)
          }
        }}
      />
    )
  }
  const remoteHost = remoteHostOf(status.remote)
  if (
    remoteHost?.provider === 'github' &&
    gh === 'ready' &&
    !(status.head.detached && !status.head.branch)
  ) {
    return <PrCreateHeaderTools status={status} />
  }
  return null
}

/**
 * The branch's pull or merge request: one title, one list, and one bottom button when there is
 * something to do; with none, the form to open one or a centered empty state with one action.
 */
export function PullRequestPage({
  status,
  pr,
  gh,
  glab = null,
  files,
  changesError,
  panel,
  panelProjectPath,
  onHandOff,
}: {
  status: GitStatus
  pr: PullRequest | null
  gh: GitTools['gh']['state'] | null
  glab?: GitTools['gh']['state'] | null
  /** Every changed file, null while they load. */
  files: readonly ChangedFile[] | null
  /** Non-null when the latest load of the changes failed. */
  changesError: string | null
  panel: string
  panelProjectPath: string
  onHandOff: (text: string) => void
}) {
  const { t } = useTranslation('git')
  const sessionId = useLinkSessionId()
  const hostId = hostOfPath(status.projectPath)
  const invalidToken = useGitStore((s) => ghInvalidTokenOf(s, hostId))
  const remoteHost = remoteHostOf(status.remote)

  const openExternal = (url: string, event?: MouseEvent<HTMLElement>): void => {
    openSessionLink(url, sessionId, { other: event ? isMod(event) : false })
  }

  const runLogin = async (command: string): Promise<void> => {
    try {
      toggleTerminal(panel, true)
      const created = await createTerminal(status.projectPath, panel, undefined, {
        text: command,
        run: true,
      })
      if (created) return
    } catch {
      // Fall back to copying the command below.
    }
    void copyOrTell(command, () => {
      toast(t('pane.pr.empty.copiedLoginCommand', { command }))
    })
  }

  const recheck = (): void => {
    void loadGitTools(hostId)
    refreshGitProject(status.projectPath)
  }

  if (!remoteHost) {
    if (!status.remote) {
      if (gh === 'not-installed') {
        return (
          <PrEmpty
            title={t('pane.pr.empty.installGh')}
            action={t('pane.pr.empty.installGhAction')}
            onAction={(event) => openExternal(GH_CLI_URL, event)}
            recheck={recheck}
          />
        )
      }
      if (gh === 'signed-out') {
        return (
          <PrEmpty
            title={t('pane.pr.empty.signInGithub')}
            action={t('pane.pr.empty.signInGithubAction')}
            onAction={() => void runLogin('gh auth login')}
            recheck={recheck}
          />
        )
      }
      return (
        <PrEmpty
          title={t('pane.pr.empty.noRemote')}
          action={t('sync.publishRepo')}
          onAction={() => openGitDialog(status.projectPath, { kind: 'publishRepo' })}
        />
      )
    }
    return <PrEmpty title={t('pane.pr.empty.unsupportedRemote')} />
  }

  if (pr) {
    return (
      <PullRequestView
        key={pr.url}
        status={status}
        panelProjectPath={panelProjectPath}
        pr={pr}
        onHandOff={onHandOff}
      />
    )
  }

  if (remoteHost.provider === 'gitlab') {
    if (glab === null) return <Loading />
    if (glab === 'not-installed') {
      return (
        <PrEmpty
          title={t('pane.pr.empty.installGlab')}
          action={t('pane.pr.empty.installGlabAction')}
          onAction={(event) => openExternal(GLAB_CLI_URL, event)}
          recheck={recheck}
        />
      )
    }
    if (glab === 'signed-out') {
      const loginCmd = gitlabLoginCommand(remoteHost)
      return (
        <PrEmpty
          title={t('pane.pr.empty.signInGitlab')}
          action={t('pane.pr.empty.signInGitlabAction')}
          onAction={() => void runLogin(loginCmd)}
          recheck={recheck}
        />
      )
    }
    return (
      <PrEmpty
        title={t('pane.pr.empty.noMr')}
        action={t('pane.openRepositoryGitLab')}
        onAction={(event) => openExternal(remoteHost.webUrl, event)}
      />
    )
  }

  if (gh === null) return <Loading />
  if (gh === 'not-installed') {
    return (
      <PrEmpty
        title={t('pane.pr.empty.installGh')}
        action={t('pane.pr.empty.installGhAction')}
        onAction={(event) => openExternal(GH_CLI_URL, event)}
        recheck={recheck}
      />
    )
  }
  if (gh === 'signed-out') {
    if (invalidToken) {
      return (
        <PrEmpty
          title={t('pane.pr.empty.invalidToken', { variable: invalidToken })}
          action={t('pane.pr.empty.recheckAction')}
          onAction={recheck}
          recheck={recheck}
        />
      )
    }
    return (
      <PrEmpty
        title={t('pane.pr.empty.signInGithub')}
        action={t('pane.pr.empty.signInGithubAction')}
        onAction={() => void runLogin('gh auth login')}
        recheck={recheck}
      />
    )
  }
  if (status.head.detached && !status.head.branch) {
    return <PrEmpty title={t('pane.pr.empty.noBranch')} />
  }
  return (
    <CreatePullRequest status={status} files={files} changesError={changesError} panel={panel} />
  )
}

function PrEmpty({
  title,
  action,
  onAction,
  recheck,
}: {
  title: string
  action?: string
  onAction?: (event: MouseEvent<HTMLButtonElement>) => void
  /** Called when the window regains focus after the user signs in or installs the CLI. */
  recheck?: () => void
}) {
  useEffect(() => {
    if (!recheck) return
    const onFocus = (): void => recheck()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [recheck])

  return (
    <div className="kg-pr-empty">
      <b className="kg-pr-empty__title">{title}</b>
      {action && onAction && <GitButton primary label={action} onClick={onAction} />}
    </div>
  )
}

function Loading() {
  return (
    <div className="flex flex-col gap-2.5 px-3.5 py-3" aria-busy="true">
      <Skeleton className="h-5 w-2/3" />
      <Skeleton className="h-4 w-1/2" />
      <Skeleton className="mt-1 h-4 w-3/5" />
    </div>
  )
}

interface FailedCheckItem {
  key: string
  name: string
  url: string | null
  output: string | null
}

const BLOCKER_ICON: Record<PrBlockerKind, IconSvgElement> = {
  draft: GitPullRequestDraftIcon,
  draftMr: GitPullRequestDraftIcon,
  conflicts: CancelCircleIcon,
  behind: Alert02Icon,
  discussions: Alert02Icon,
  permission: Alert02Icon,
  queue: Alert02Icon,
  queued: Alert02Icon,
  methods: Alert02Icon,
  blocked: Alert02Icon,
  checksUnknown: Alert02Icon,
  reviewRequired: UserIcon,
  changesRequested: UserRemove01Icon,
}

const BLOCKER_TONE = {
  danger: 'text-danger',
  warn: 'text-warning',
  muted: 'text-tertiary',
} as const

function PullRequestView({
  status,
  panelProjectPath,
  pr,
  onHandOff,
}: {
  status: GitStatus
  panelProjectPath: string
  pr: PullRequest
  onHandOff: (text: string) => void
}) {
  const { t } = useTranslation('git')
  const sessionId = useLinkSessionId()
  const hostId = hostOfPath(status.projectPath)
  const [passedOpen, setPassedOpen] = useState(false)
  const [subView, setSubView] = useState<'none' | 'files' | 'discussions'>('none')
  const merge = useMergeState(status.projectPath, pr, asksMergeOptions(pr))
  const failures = useCheckFailures(status.projectPath, pr)
  const discussions = usePullRequestDiscussions(status.projectPath, pr, true)

  const mr = isMergeRequest(pr)
  const prefix = pullRequestNumberPrefix(pr)
  const done = pr.state === 'merged' || pr.state === 'closed'
  const unresolvedCount =
    discussions.data?.threads.reduce((sum, thread) => sum + (thread.resolved ? 0 : 1), 0) ?? 0

  const openExternal = (url: string, event?: MouseEvent<HTMLElement>): void => {
    openSessionLink(url, sessionId, { other: event ? isMod(event) : false })
  }

  if (subView === 'files') {
    return (
      <PrFilesView
        status={status}
        panelProjectPath={panelProjectPath}
        pr={pr}
        onBack={() => setSubView('none')}
      />
    )
  }

  if (subView === 'discussions') {
    return (
      <PrDiscussionsView
        status={status}
        panelProjectPath={panelProjectPath}
        pr={pr}
        onBack={() => setSubView('none')}
        onHandOff={onHandOff}
      />
    )
  }

  const failedRuns = done ? [] : pr.checks.runs.filter((run) => run.outcome === 'failed')
  const pendingRuns = done ? [] : pr.checks.runs.filter((run) => run.outcome === 'pending')
  const passedRuns = done ? [] : pr.checks.runs.filter((run) => run.outcome === 'passed')
  const passedCount = done ? 0 : Math.max(pr.checks.passed, passedRuns.length)

  const failedItems: FailedCheckItem[] =
    !done && mr && failures.items.length > 0
      ? failures.items.map((item, i) => ({
          key: `job:${i}:${item.name}:${item.url ?? ''}`,
          name: item.name,
          url: item.url ?? pr.url,
          output: item.output,
        }))
      : failedRuns.map((run, i) => {
          const matched =
            (run.url && failures.items.find((f) => f.url === run.url)) ||
            failures.items.find((f) => f.name === run.name)
          return {
            key: `fail:${i}:${run.name}:${run.url ?? ''}`,
            name: run.name,
            url: run.url,
            output: matched?.output ?? run.summary ?? null,
          }
        })

  const reviewers = done ? [] : (pr.reviewers ?? [])
  const rawBlocker = prBlockerOf(pr, merge)
  // Avoid repeating "unresolved discussions" twice when the discussions row itself is shown.
  const blocker = rawBlocker?.kind === 'discussions' && unresolvedCount > 0 ? null : rawBlocker

  const fix = (): void => {
    const text = handOffText('handOffFix', status, pr, null, t)
    if (text) onHandOff(text)
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="kg-pr-head">
        <PrIcon state={pr.state} kind={mr ? 'mr' : 'pr'} size={16} className="mt-0.5" />
        <h3 className="kg-pr-title">
          {pr.title}{' '}
          <span className="kg-pr-title__num">
            {prefix}
            {pr.number}
          </span>
        </h3>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="kg-pr-list">
          <div ref={gitRowsGlide} className="kg-list" onKeyDown={moveInGitList}>
            {failedItems.map((item) => (
              <Fragment key={item.key}>
                <div className="kg-row">
                  <GitRowMain
                    onClick={(event) => openExternal(item.url ?? pr.url, event)}
                    title={item.name}
                  >
                    <Glyph icon={CancelCircleIcon} size={16} className="shrink-0 text-danger" />
                    <span className="min-w-0 flex-1 truncate text-ui text-primary">
                      {item.name}
                    </span>
                  </GitRowMain>
                  {item.url && (
                    <button
                      type="button"
                      onClick={(event) => openExternal(item.url!, event)}
                      className="h-6 shrink-0 rounded-md px-2 text-small font-medium text-secondary transition-colors hover:bg-hover hover:text-primary focus-visible:focus-ring"
                    >
                      {t('pane.pr.log')}
                    </button>
                  )}
                </div>
                {item.output && <pre className="kg-pr-err">{item.output}</pre>}
              </Fragment>
            ))}

            {pendingRuns.map((run, i) => (
              <div key={`pending:${i}:${run.name}`} className="kg-row">
                <GitRowMain
                  onClick={(event) => openExternal(run.url ?? pr.url, event)}
                  title={run.name}
                >
                  <span className="inline-flex size-4 shrink-0 items-center justify-center">
                    <Glyph
                      icon={RefreshIcon}
                      size={15}
                      className="shrink-0 animate-spin text-warning motion-reduce:animate-none"
                    />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-ui text-primary">{run.name}</span>
                </GitRowMain>
              </div>
            ))}

            {passedCount > 0 && (
              <>
                <div className="kg-row">
                  <GitRowMain
                    aria-expanded={passedRuns.length > 0 ? passedOpen : undefined}
                    onClick={() => {
                      if (passedRuns.length > 0) setPassedOpen((open) => !open)
                      else openExternal(pr.url)
                    }}
                  >
                    <Glyph
                      icon={CheckmarkCircle02Icon}
                      size={16}
                      className="shrink-0 text-success"
                    />
                    <span className="min-w-0 flex-1 truncate text-ui text-primary">
                      {t('pane.pr.checksPassed', { count: passedCount })}
                    </span>
                    {passedRuns.length > 0 && (
                      <Glyph
                        icon={passedOpen ? ArrowDown01Icon : ArrowRight01Icon}
                        size={12}
                        className="shrink-0 text-placeholder"
                      />
                    )}
                  </GitRowMain>
                </div>
                {passedOpen &&
                  passedRuns.map((run, i) => (
                    <PassedRunRow
                      key={`passed:${i}:${run.name}`}
                      run={run}
                      fallbackUrl={pr.url}
                      onOpen={openExternal}
                    />
                  ))}
              </>
            )}

            {reviewers.map((reviewer) => (
              <ReviewerRow
                key={`${reviewer.team ? 'team:' : ''}${reviewer.login}`}
                reviewer={reviewer}
                hostId={hostId}
                url={pr.url}
                onOpen={openExternal}
              />
            ))}

            {blocker && (
              <div className="kg-row">
                <GitRowMain onClick={(event) => openExternal(pr.url, event)}>
                  <Glyph
                    icon={BLOCKER_ICON[blocker.kind]}
                    size={16}
                    className={cn('shrink-0', BLOCKER_TONE[blocker.tone])}
                  />
                  <span className="min-w-0 flex-1 truncate text-ui text-primary">
                    {t(`pane.pr.blocker.${blocker.kind}`, { base: pr.base })}
                  </span>
                </GitRowMain>
              </div>
            )}

            {merge.problem && <pre className="kg-pr-err text-danger">{merge.problem}</pre>}

            {unresolvedCount > 0 && (
              <div className="kg-row">
                <GitRowMain onClick={() => setSubView('discussions')}>
                  <Glyph icon={Comment01Icon} size={16} className="shrink-0 text-tertiary" />
                  <span className="min-w-0 flex-1 truncate text-ui text-primary">
                    {t('pane.pr.unresolvedDiscussions')}
                  </span>
                  <span className="shrink-0 text-small text-tertiary tabular">
                    {unresolvedCount}
                  </span>
                  <Glyph icon={ArrowRight01Icon} size={12} className="shrink-0 text-placeholder" />
                </GitRowMain>
              </div>
            )}

            <div className="kg-row">
              <GitRowMain onClick={() => setSubView('files')}>
                <Glyph icon={GitCompareIcon} size={16} className="shrink-0 text-tertiary" />
                <span className="min-w-0 flex-1 truncate text-ui text-primary">
                  {t('pane.pr.changedFiles')}
                </span>
                {pr.changedFiles > 0 && (
                  <span className="shrink-0 text-small text-tertiary tabular">
                    {pr.changedFiles}
                  </span>
                )}
                <Glyph icon={ArrowRight01Icon} size={12} className="shrink-0 text-placeholder" />
              </GitRowMain>
            </div>
          </div>
        </div>
      </div>
      <PrMergeDock status={status} pr={pr} merge={merge} onFix={fix} />
    </div>
  )
}

function PassedRunRow({
  run,
  fallbackUrl,
  onOpen,
}: {
  run: CheckRun
  fallbackUrl: string
  onOpen: (url: string, event?: MouseEvent<HTMLElement>) => void
}) {
  const lasted =
    run.startedAt !== null && run.completedAt !== null
      ? shortDuration(run.completedAt - run.startedAt)
      : null
  return (
    <div className="kg-row ps-7">
      <GitRowMain onClick={(event) => onOpen(run.url ?? fallbackUrl, event)} title={run.name}>
        <Glyph icon={CheckmarkCircle02Icon} size={14} className="shrink-0 text-success" />
        <span className="min-w-0 flex-1 truncate text-small text-secondary">{run.name}</span>
        {lasted && <span className="shrink-0 text-caption text-tertiary tabular">{lasted}</span>}
      </GitRowMain>
    </div>
  )
}
