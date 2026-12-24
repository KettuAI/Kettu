import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  Copy01Icon,
  GitMergeIcon,
  GitPullRequestIcon,
  LinkSquare02Icon,
  MagicWand01Icon,
  Tick02Icon,
  UserCheck01Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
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
import { Button, buttonVariants } from '@renderer/components/ui/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Spinner } from '@renderer/components/ui/spinner'
import { copyOrTell } from '@renderer/lib/clipboard'
import { sessionLinkProps, useLinkSessionId } from '@renderer/features/session/open-link'
import { Glyph } from '@renderer/features/shell/glyph'
import { longAgo, shortDuration } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { hostOfPath } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import { ghInvalidTokenOf, useGitStore } from '@renderer/stores/git'
import { CopyButton } from '../copy-button'
import { handOffText } from '../hand-off'
import { MergeActions, MergeNote } from '../merge-actions'
import { asksMergeOptions, nextStepOf, readyToMerge, waitingVariant } from '../next-step'
import { PILL, Segment } from '../pr-part'
import { PrIcon } from '../pr-icon'
import { BADGE, prStateText, REVIEW_BADGE, REVIEW_KEY, waitingWords } from '../pr-text'
import { GitButton } from '../parts/button'
import { LineCounts } from '../parts/counts'
import { useMergeState } from '../use-merge-state'
import { CreatePullRequest } from './create-pr-form'
import { Note, PAGE_PAD } from './pane-ui'

/**
 * The branch's pull or merge request with its checks, review and merge state; with none, the form
 * that opens one (GitHub), a read-only empty state (GitLab), or what the CLI still needs.
 */
export function PullRequestPage({
  status,
  pr,
  gh,
  glab = null,
  files,
  changesError,
  panel,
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
  onHandOff: (text: string) => void
}) {
  const { t } = useTranslation('git')
  const sessionId = useLinkSessionId()
  const invalidToken = useGitStore((s) => ghInvalidTokenOf(s, hostOfPath(status.projectPath)))
  const remoteHost = remoteHostOf(status.remote)
  if (!remoteHost) {
    return (
      <div className={PAGE_PAD}>
        <Note icon={Alert02Icon}>{t('pane.pr.notGitHub')}</Note>
      </div>
    )
  }
  if (pr) return <PullRequestView status={status} pr={pr} onHandOff={onHandOff} />
  if (remoteHost.provider === 'gitlab') {
    if (glab === null) return <Loading />
    if (glab === 'not-installed') {
      return (
        <div className={PAGE_PAD}>
          <Note icon={Alert02Icon} tone="warn">
            <Trans
              t={t}
              i18nKey="mrPart.installGlab"
              components={{
                cli: (
                  <a
                    href="https://gitlab.com/gitlab-org/cli"
                    target="_blank"
                    rel="noreferrer"
                    className="underline decoration-border-strong underline-offset-2 hover:text-primary hover:decoration-current"
                  />
                ),
              }}
            />
          </Note>
        </div>
      )
    }
    if (glab === 'signed-out') {
      const loginCmd = gitlabLoginCommand(remoteHost)
      return (
        <div className={PAGE_PAD}>
          <Note
            icon={Alert02Icon}
            tone="warn"
            actions={<CopyButton text={loginCmd} label={t('prPart.copyCommand')} />}
          >
            {t('mrPart.signInGlab')} <code className="font-mono text-code-sm">{loginCmd}</code>
          </Note>
        </div>
      )
    }
    return (
      <div className={cn(PAGE_PAD, 'flex flex-col gap-2.5')}>
        <Note icon={GitPullRequestIcon}>{t('pane.mr.none')}</Note>
        <div className="flex gap-1.5">
          <a
            {...sessionLinkProps(remoteHost.webUrl, sessionId)}
            className={buttonVariants({ variant: 'outline', size: 'sm' })}
          >
            <Glyph icon={LinkSquare02Icon} size={14} />
            {t('pane.openRepositoryGitLab')}
          </a>
        </div>
      </div>
    )
  }
  if (gh === null) return <Loading />
  if (gh === 'not-installed') {
    return (
      <div className={PAGE_PAD}>
        <Note icon={Alert02Icon} tone="warn">
          <Trans
            t={t}
            i18nKey="prPart.installGh"
            components={{
              cli: (
                <a
                  href="https://cli.github.com"
                  target="_blank"
                  rel="noreferrer"
                  className="underline decoration-border-strong underline-offset-2 hover:text-primary hover:decoration-current"
                />
              ),
            }}
          />
        </Note>
      </div>
    )
  }
  if (gh === 'signed-out') {
    if (invalidToken) {
      return (
        <div className={PAGE_PAD}>
          <Note icon={Alert02Icon} tone="warn">
            {t('prPart.invalidToken', { variable: invalidToken })}
          </Note>
        </div>
      )
    }
    return (
      <div className={PAGE_PAD}>
        <Note
          icon={Alert02Icon}
          tone="warn"
          actions={<CopyButton text="gh auth login" label={t('prPart.copyCommand')} />}
        >
          {t('prPart.signInGh')} <code className="font-mono text-code-sm">gh auth login</code>
        </Note>
      </div>
    )
  }
  return (
    <CreatePullRequest status={status} files={files} changesError={changesError} panel={panel} />
  )
}

function Loading() {
  return (
    <div className="flex flex-col gap-2 px-1" aria-busy="true">
      <Skeleton className="h-5 w-2/3" />
      <Skeleton className="h-4 w-1/2" />
      <Skeleton className="mt-2 h-24 w-full" />
    </div>
  )
}

const ICON_TONE = {
  neutral: 'bg-subtle text-secondary',
  ok: 'bg-success/12 text-success',
  bad: 'bg-danger/11 text-danger',
  warn: 'bg-warning/13 text-warning',
  merged: 'bg-merged/12 text-merged',
} as const

/** One card of the page: a glyph on a tile of its tone, a name, and a pill saying where it stands. */
function Card({
  icon,
  tone,
  title,
  pill,
  children,
}: {
  icon: IconSvgElement
  tone: keyof typeof ICON_TONE
  title: string
  pill?: ReactNode
  children?: ReactNode
}) {
  return (
    <section className="rounded-xl bg-card shadow-outline">
      <div className="flex items-center gap-2.25 px-3 py-2.5 text-control">
        <span className={cn('grid size-5.5 place-items-center rounded-md', ICON_TONE[tone])}>
          <Glyph icon={icon} size={13} />
        </span>
        <b className="font-medium">{title}</b>
        <span className="flex-1" />
        {pill}
      </div>
      {children && <div className="px-3 pb-3">{children}</div>}
    </section>
  )
}

function PullRequestView({
  status,
  pr,
  onHandOff,
}: {
  status: GitStatus
  pr: PullRequest
  onHandOff: (text: string) => void
}) {
  const { t } = useTranslation('git')
  const sessionId = useLinkSessionId()
  const now = useNow()
  const mr = isMergeRequest(pr)
  const prefix = pullRequestNumberPrefix(pr)
  const done = pr.state === 'merged' || pr.state === 'closed'
  const timestamp = done
    ? (pr.mergedAt ?? pr.closedAt ?? pr.updatedAt)
    : pr.createdAt || pr.updatedAt
  const when =
    timestamp > 0
      ? done
        ? t(pr.state === 'merged' ? 'prPart.mergedAgo' : 'prPart.closedAgo', {
            when: longAgo(timestamp, now),
          })
        : t('prCard.opened', { when: longAgo(timestamp, now) })
      : null
  const showLineCounts = !mr || pr.additions > 0 || pr.deletions > 0
  const showChangedFiles = !mr || pr.changedFiles > 0
  const showMergeCard = !(
    mr &&
    pr.state === 'open' &&
    (pr.mergeable === 'unknown' || (pr.mergeable === 'clean' && pr.checks.unknown === true)) &&
    pr.checks.state === 'none' &&
    pr.review === null
  )
  const fix = (): void => {
    const text = handOffText('handOffFix', status, pr, null, t)
    if (text) onHandOff(text)
  }
  return (
    <div className={cn(PAGE_PAD, 'flex flex-col gap-2.5')}>
      <header className="px-0.5 pb-1">
        <div className="flex items-start gap-2.25">
          <PrIcon state={pr.state} kind={mr ? 'mr' : 'pr'} size={16} className="mt-0.75" />
          <h3 className="min-w-0 text-row leading-snug font-semibold [overflow-wrap:anywhere]">
            {pr.title}{' '}
            <span className="font-normal text-tertiary">
              {prefix}
              {pr.number}
            </span>
          </h3>
        </div>
        <div className="mt-2 ml-6.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-small text-tertiary">
          <span className={cn(PILL, BADGE[pr.state])}>{prStateText(pr.state)}</span>
          {pr.author && <span>{pr.author.login}</span>}
          {when && (
            <>
              <span aria-hidden>·</span>
              <span>{when}</span>
            </>
          )}
          {(showLineCounts || showChangedFiles) && (
            <>
              <span aria-hidden>·</span>
              {showLineCounts && <LineCounts insertions={pr.additions} deletions={pr.deletions} />}
              {showChangedFiles && <span>{t('timeline.files', { count: pr.changedFiles })}</span>}
            </>
          )}
        </div>
        {(pr.head || pr.base) && (
          <div className="mt-2 ml-6.5 flex min-w-0 items-center gap-1.5 text-tertiary">
            <code className="min-w-0 truncate rounded-md bg-subtle px-1.5 py-px font-mono text-code-sm text-secondary">
              {pr.head}
            </code>
            <span aria-hidden>→</span>
            <code className="min-w-0 truncate rounded-md bg-subtle px-1.5 py-px font-mono text-code-sm text-secondary">
              {pr.base}
            </code>
          </div>
        )}
      </header>
      {!done && <ChecksCard pr={pr} onFix={fix} />}
      {!done && <ReviewCard pr={pr} />}
      {showMergeCard && <MergeCard status={status} pr={pr} />}
      <div className="flex gap-1.5">
        <a
          {...sessionLinkProps(pr.url, sessionId)}
          className={buttonVariants({ variant: 'outline', size: 'sm' })}
        >
          <Glyph icon={LinkSquare02Icon} size={14} />
          {t(mr ? 'pr.openOnGitLab' : 'pr.openOnGitHub')}
        </a>
        <CopyLink key={pr.url} url={pr.url} />
      </div>
    </div>
  )
}

function CopyLink({ url }: { url: string }) {
  const { t } = useTranslation(['git', 'common'])
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (timer.current !== null) clearTimeout(timer.current)
    }
  }, [])

  const copy = (): void => {
    void copyOrTell(url, () => {
      setCopied(true)
      if (timer.current !== null) clearTimeout(timer.current)
      timer.current = setTimeout(() => {
        setCopied(false)
        timer.current = null
      }, 1500)
    })
  }

  return (
    <Button variant="outline" size="sm" onClick={copy}>
      <Glyph
        icon={copied ? Tick02Icon : Copy01Icon}
        size={14}
        className={
          copied
            ? 'animate-in text-success animation-duration-(--duration-fast) fade-in zoom-in-75 motion-reduce:animate-none'
            : undefined
        }
      />
      {copied ? t('common:actions.copied') : t('pane.pr.copyLink')}
    </Button>
  )
}

function ChecksCard({ pr, onFix }: { pr: PullRequest; onFix: () => void }) {
  const { t } = useTranslation('git')
  const sessionId = useLinkSessionId()
  const { checks } = pr
  const total = checks.passed + checks.failed + checks.pending
  if (total === 0) return null
  const failing = checks.runs.find((run) => run.outcome === 'failed')
  const tone = checks.state === 'failing' ? 'bad' : checks.state === 'pending' ? 'warn' : 'ok'
  const tally = [
    t('prPart.tally', { passed: checks.passed, total }),
    checks.failed > 0 && t('pr.checkCount.failed', { count: checks.failed }),
    checks.pending > 0 && t('pr.checkCount.pending', { count: checks.pending }),
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <Card
      icon={
        tone === 'bad' ? CancelCircleIcon : tone === 'warn' ? Clock01Icon : CheckmarkCircle02Icon
      }
      tone={tone}
      title={t('pane.pr.checks')}
      pill={
        <span className={cn(PILL, ICON_TONE[tone])}>
          {t(`pane.pr.checkState.${checks.state === 'none' ? 'passing' : checks.state}`)}
        </span>
      }
    >
      <div className="flex h-1.25 gap-0.5" aria-hidden>
        {checks.runs.map((run, i) => (
          <Segment key={`${i}:${run.name}`} run={run} />
        ))}
      </div>
      <p className="mt-2 text-small text-tertiary tabular">{tally}</p>
      <ul className="mt-1.5 flex flex-col">
        {checks.runs.map((run, i) => (
          <RunRow key={`${i}:${run.name}`} run={run} />
        ))}
      </ul>
      {failing && pr.state === 'open' && (
        <div className="mt-2.5 flex flex-wrap items-center gap-2 rounded-xl bg-danger-tint px-2.5 py-2 shadow-[inset_0_0_0_var(--hairline)_var(--danger-border)]">
          <span className="min-w-0 flex-1 text-control [overflow-wrap:anywhere]">
            <span className="font-medium">{failing.name}</span> {t('prPart.failedWord')}
          </span>
          {failing.url && (
            <a
              {...sessionLinkProps(failing.url, sessionId)}
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
            >
              <Glyph icon={LinkSquare02Icon} size={14} />
              {t('pane.pr.openLog')}
            </a>
          )}
          <GitButton
            primary
            icon={MagicWand01Icon}
            label={t('next.action.handOffFix')}
            onClick={onFix}
          />
        </div>
      )}
    </Card>
  )
}

function RunRow({ run }: { run: CheckRun }) {
  const sessionId = useLinkSessionId()
  const lasted =
    run.startedAt !== null && run.completedAt !== null
      ? shortDuration(run.completedAt - run.startedAt)
      : null
  const name = <span className="min-w-0 flex-1 truncate">{run.name}</span>
  return (
    <li
      className={cn(
        'flex h-7 items-center gap-2 text-control',
        run.outcome === 'failed' && 'text-danger',
      )}
    >
      {run.outcome === 'pending' ? (
        <Spinner className="size-3.5 shrink-0 text-info" />
      ) : (
        <Glyph
          icon={run.outcome === 'failed' ? CancelCircleIcon : CheckmarkCircle02Icon}
          size={14}
          className={cn('shrink-0', run.outcome === 'failed' ? 'text-danger' : 'text-success')}
        />
      )}
      {run.url ? (
        <a
          {...sessionLinkProps(run.url, sessionId)}
          className="flex min-w-0 flex-1 items-center rounded-sm outline-none hover:underline focus-visible:focus-ring"
        >
          {name}
        </a>
      ) : (
        name
      )}
      {lasted && <span className="shrink-0 text-caption text-tertiary tabular">{lasted}</span>}
      {run.url && <Glyph icon={LinkSquare02Icon} size={12} className="shrink-0 text-placeholder" />}
    </li>
  )
}

function ReviewCard({ pr }: { pr: PullRequest }) {
  const { t } = useTranslation('git')
  if (!pr.review) return null
  return (
    <Card
      icon={UserCheck01Icon}
      tone={pr.review === 'approved' ? 'ok' : pr.review === 'changes_requested' ? 'bad' : 'warn'}
      title={t('pane.pr.review.title')}
      pill={<span className={cn(PILL, REVIEW_BADGE[pr.review])}>{t(REVIEW_KEY[pr.review])}</span>}
    >
      <p className="text-small text-tertiary">{t(`pane.pr.review.${pr.review}`)}</p>
    </Card>
  )
}

function MergeCard({ status, pr }: { status: GitStatus; pr: PullRequest }) {
  const { t } = useTranslation('git')
  const now = useNow()
  const merge = useMergeState(status.projectPath, pr, asksMergeOptions(pr))
  // Work not pushed yet comes before the merge, as in the branch popover.
  const offered = nextStepOf(status, pr, null, merge.blocker).kind === 'merge'
  const mr = isMergeRequest(pr)
  if (pr.state === 'merged') {
    return (
      <Card
        icon={GitMergeIcon}
        tone="merged"
        title={t('next.merged.title', { base: pr.base })}
        pill={<span className={cn(PILL, BADGE.merged)}>{prStateText('merged')}</span>}
      >
        <p className="text-small text-tertiary">
          {t('prPart.mergedAgo', { when: longAgo(pr.mergedAt ?? pr.updatedAt, now) })}
        </p>
      </Card>
    )
  }
  if (pr.state === 'closed') {
    return (
      <Card
        icon={GitMergeIcon}
        tone="neutral"
        title={t(mr ? 'next.closed.titleMr' : 'next.closed.title')}
        pill={<span className={cn(PILL, BADGE.closed)}>{prStateText('closed')}</span>}
      >
        <p className="text-small text-tertiary">{t('next.closed.note')}</p>
      </Card>
    )
  }
  if (readyToMerge(pr, merge.blocker)) {
    return (
      <Card
        icon={GitMergeIcon}
        tone="ok"
        title={t('next.merge.title')}
        pill={<span className={cn(PILL, BADGE.open)}>{t('pane.pr.mergeReady')}</span>}
      >
        <p className="text-small text-tertiary">{t('next.merge.clean', { base: pr.base })}</p>
        <MergeNote state={merge} className="mt-1" />
        {offered && <MergeActions projectPath={status.projectPath} pr={pr} state={merge} />}
      </Card>
    )
  }
  const variant = waitingVariant(pr, merge.blocker)
  const { title, note } = waitingWords(pr, variant)
  return (
    <Card
      icon={GitMergeIcon}
      tone="warn"
      title={title}
      pill={
        <span className={cn(PILL, REVIEW_BADGE.review_required)}>
          {variant === 'queue' || variant === 'queued'
            ? t(`journey.note.${variant}`)
            : t('pane.pr.blocked')}
        </span>
      }
    >
      {merge.blocker || merge.problem ? (
        <MergeNote state={merge} />
      ) : (
        <p className="text-small text-tertiary">{note}</p>
      )}
    </Card>
  )
}
