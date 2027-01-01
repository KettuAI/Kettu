import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  CheckmarkCircle01Icon,
  Comment01Icon,
  File01Icon,
  FlashIcon,
  GitPullRequestIcon,
  Layers01Icon,
  RadioButtonIcon,
  RotateClockwiseIcon,
  UnavailableIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import {
  githubReferenceOf,
  type GitHubReference,
  type Issue,
  type IssueState,
  type PullRequest,
  type PullRequestAuthor,
  type PullRequestStack,
  type PullRequestStackState,
  type PullRequestState,
  type ReferenceErrorKind,
  type StackUnavailableReason,
} from '@shared/git'
import { Avatar, AvatarFallback, AvatarImage } from '@renderer/components/ui/avatar'
import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@renderer/components/ui/hover-card'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Spinner } from '@renderer/components/ui/spinner'
import {
  LinkSessionContext,
  sessionLinkProps,
  useLinkSessionId,
} from '@renderer/features/session/open-link'
import { longAgo } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import {
  avatarOf,
  ghStateOf,
  hostGitOf,
  HOVER_STALE_MS,
  isReferenceSettled,
  loadAvatar,
  loadGitTools,
  loadReference,
  retryReference,
  useGitStore,
  watchReference,
} from '@renderer/stores/git'
import {
  autoFixHostKey,
  autoFixPendingKey,
  retryAutoFix,
  toggleAutoFix,
  useAutoFixStore,
} from '@renderer/stores/autofix'
import { CopyButton } from './copy-button'
import { handleReferenceClick } from './open-reference'
import {
  referenceTitleOf,
  shortReference,
  useGitHostId,
  useProjectRepository,
  useReferenceData,
  type ReferenceData,
} from './gh-reference-data'
import { authorLabel } from './pr-author'
import { ChecksIcon, PrIcon, ReviewIcon, type IconSize } from './pr-icon'
import { checkCountText, prStateText, REVIEW_KEY } from './pr-text'

const ICON_SIZE = { 12: 'size-3', 13: 'size-3.25', 14: 'size-3.5', 16: 'size-4' } as const
const STROKE = 1.9
// The title after a bare address, cut so a reference never takes over its line.
const TITLE_CHARS = 48

const ISSUE = {
  open: { Icon: RadioButtonIcon, color: 'text-success' },
  completed: { Icon: CheckmarkCircle01Icon, color: 'text-merged' },
  not_planned: { Icon: UnavailableIcon, color: 'text-icon' },
} as const

const ISSUE_STATE_KEY = {
  open: 'ref.issueState.open',
  completed: 'ref.issueState.completed',
  not_planned: 'ref.issueState.notPlanned',
} as const

const STACK_STATE_KEY = {
  open: 'ref.stackState.open',
  closed: 'ref.stackState.closed',
} as const

const STACK_COLOR = {
  open: 'text-success',
  closed: 'text-icon',
} as const

/** The state's icon in its color for a compact repository issue or pull request summary. */
export function RepositoryReferenceIcon({
  item,
  size = 14,
  className,
}: {
  item: { kind: 'issue'; state: IssueState } | { kind: 'pull'; state: PullRequestState }
  size?: IconSize
  className?: string
}) {
  const { t } = useTranslation('git')
  if (item.kind === 'pull') {
    return <PrIcon state={item.state} size={size} className={className} />
  }
  const { Icon, color } = ISSUE[item.state]
  return (
    <HugeiconsIcon
      icon={Icon}
      size={size}
      strokeWidth={STROKE}
      role="img"
      aria-label={t('ref.issueIcon', { state: t(ISSUE_STATE_KEY[item.state]) })}
      className={cn('shrink-0', ICON_SIZE[size], color, className)}
    />
  )
}

/** The state's icon in its color; gray, of the reference's kind, until gh has answered. */
export function ReferenceIcon({
  kind,
  data,
  size = 14,
  className,
}: {
  kind: GitHubReference['kind']
  data: ReferenceData | null
  size?: IconSize
  className?: string
}) {
  const { t } = useTranslation('git')
  if (data?.kind === 'pull')
    return <PrIcon state={data.pr.state} size={size} className={className} />
  if (kind === 'stack' || data?.kind === 'stack') {
    const state: PullRequestStackState | null = data?.kind === 'stack' ? data.stack.state : null
    const label = state ? t('ref.stackIcon', { state: t(STACK_STATE_KEY[state]) }) : t('ref.stack')
    return (
      <HugeiconsIcon
        icon={Layers01Icon}
        size={size}
        strokeWidth={STROKE}
        role="img"
        aria-label={label}
        className={cn(
          'shrink-0',
          ICON_SIZE[size],
          state ? STACK_COLOR[state] : 'text-icon',
          className,
        )}
      />
    )
  }
  const state: IssueState | null = data?.kind === 'issue' ? data.issue.state : null
  const icon = state ? ISSUE[state].Icon : kind === 'pull' ? GitPullRequestIcon : RadioButtonIcon
  const label = state
    ? t('ref.issueIcon', { state: t(ISSUE_STATE_KEY[state]) })
    : t(kind === 'pull' ? 'pr.icon.none' : 'ref.issue')
  return (
    <HugeiconsIcon
      icon={icon}
      size={size}
      strokeWidth={STROKE}
      role="img"
      aria-label={label}
      className={cn(
        'shrink-0',
        ICON_SIZE[size],
        state ? ISSUE[state].color : 'text-icon',
        className,
      )}
    />
  )
}

function clip(title: string): string {
  const chars = [...title]
  return chars.length > TITLE_CHARS ? chars.slice(0, TITLE_CHARS - 1).join('') + '…' : title
}

// 所有 GitHub 引用共享同一个带 200px 缓冲区的 IntersectionObserver，减少每个链接的 observer 分配与边界抖动。
const sharedRefCallbacks = new Map<Element, (intersecting: boolean) => void>()
let sharedRefObserver: IntersectionObserver | null = null

function observeSharedReference(
  el: Element,
  callback: (intersecting: boolean) => void,
): () => void {
  if (typeof IntersectionObserver === 'undefined') return () => {}
  sharedRefCallbacks.set(el, callback)
  sharedRefObserver ??= new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        sharedRefCallbacks.get(entry.target)?.(entry.isIntersecting)
      }
    },
    { rootMargin: '200px 0px' },
  )
  sharedRefObserver.observe(el)
  return () => {
    sharedRefCallbacks.delete(el)
    sharedRefObserver?.unobserve(el)
    if (sharedRefCallbacks.size === 0 && sharedRefObserver) {
      sharedRefObserver.disconnect()
      sharedRefObserver = null
    }
  }
}

/**
 * Loads a reference's details the first time it scrolls into view, and has the host keep an open
 * one current for as long as it stays in view.
 */
function useReferenceOnScreen(ref: GitHubReference, hostId: string | null) {
  const target = useRef<HTMLSpanElement>(null)
  const [seen, setSeen] = useState(false)
  const [inView, setInView] = useState(false)
  const settled = useGitStore((s) => isReferenceSettled(s, ref, hostId))
  useEffect(() => {
    const el = target.current
    if (!el) return
    return observeSharedReference(el, (intersecting) => {
      setInView(intersecting)
      if (intersecting) setSeen(true)
    })
  }, [])
  useEffect(() => {
    if (seen) loadReference(ref, false, hostId)
  }, [seen, ref, hostId])
  const { url } = ref
  useEffect(
    () => (inView && !settled ? watchReference(url, hostId) : undefined),
    [inView, settled, url, hostId],
  )
  return target
}

/**
 * A reference's text inside its link: the state icon, then the agent's own words, or for a bare
 * address the short form and the title.
 */
export function ReferenceText({
  reference,
  bare,
  hostId: explicitHostId,
  children,
}: {
  reference: GitHubReference
  bare: boolean
  hostId?: string | null
  children: ReactNode
}) {
  const { t } = useTranslation('git')
  const hostId = useGitHostId(explicitHostId)
  const target = useReferenceOnScreen(reference, hostId)
  const { data } = useReferenceData(reference, hostId)
  const repo = useProjectRepository()
  const title = bare ? referenceTitleOf(data, t) : null
  return (
    <>
      <span ref={target} className="whitespace-nowrap">
        <ReferenceIcon
          kind={reference.kind}
          data={data}
          size={14}
          className="relative -top-[1.5px] mr-1 inline-block align-middle"
        />
        {bare ? <span className="font-medium">{shortReference(reference, repo)}</span> : null}
      </span>
      {bare ? title && <span className="text-tertiary"> · {clip(title)}</span> : children}
    </>
  )
}

function Author({ author, hostId }: { author: PullRequestAuthor; hostId: string | null }) {
  const { t } = useTranslation('git')
  const picture = useGitStore((s) => avatarOf(s, hostId, author.login))
  const { name, login, initial } = authorLabel(author)
  useEffect(() => loadAvatar(author.login, hostId), [author.login, hostId])
  return (
    <div className="flex min-w-0 items-center gap-2">
      <Avatar aria-hidden className="size-5 after:border-subtle">
        {picture && <AvatarImage src={picture} alt="" />}
        <AvatarFallback className="bg-subtle text-meta leading-none font-medium text-secondary">
          {initial}
        </AvatarFallback>
      </Avatar>
      {/* One run, so a long pair cuts the login before the name. */}
      <span className="min-w-0 truncate text-small">
        <span className="font-medium">{name}</span>
        {login && <span className="ml-2 text-xs text-tertiary">{login}</span>}
      </span>
      {author.bot && (
        <Badge variant="outline" className="h-4 rounded-sm px-1.25 py-0 text-tertiary">
          {t('prCard.bot')}
        </Badge>
      )}
    </div>
  )
}

const PILL = {
  open: 'bg-[color-mix(in_srgb,var(--success)_13%,transparent)] text-success',
  merged: 'bg-[color-mix(in_srgb,var(--merged)_13%,transparent)] text-merged',
  closed: 'bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] text-danger',
  info: 'bg-[color-mix(in_srgb,var(--info)_13%,transparent)] text-info',
  warning: 'bg-[color-mix(in_srgb,var(--warning)_13%,transparent)] text-warning',
  gray: 'bg-hover text-secondary',
} as const

export function Pill({ tone, children }: { tone: keyof typeof PILL; children: ReactNode }) {
  return (
    <span
      className={cn(
        'inline-flex h-5.5 shrink-0 items-center gap-1.25 rounded-md pr-2 pl-1.75 text-xs font-medium',
        PILL[tone],
      )}
    >
      {children}
    </span>
  )
}

/** Where GitHub says the pull request lives, when it answered for the one the link names. */
function canonicalPull(
  reference: GitHubReference,
  data: ReferenceData | null,
): { owner: string; repo: string; number: number } | null {
  if (data?.kind !== 'pull' || data.pr.number !== reference.number) return null
  const answered = githubReferenceOf(data.pr.url)
  if (!answered) return null
  const same =
    answered.owner.toLowerCase() === reference.owner.toLowerCase() &&
    answered.repo.toLowerCase() === reference.repo.toLowerCase()
  return same ? { owner: answered.owner, repo: answered.repo, number: reference.number } : null
}

function Head({
  reference,
  data,
  pill,
  when,
}: {
  reference: GitHubReference
  data: ReferenceData | null
  pill: ReactNode
  when: string | null
}) {
  // A transferred issue is named by where it lives now, not by the link that led to it, and a
  // pull request by GitHub's own spelling of its repository rather than the link's.
  const place = data?.kind === 'issue' ? data.issue : (canonicalPull(reference, data) ?? reference)
  return (
    <div className="flex min-w-0 items-center gap-2">
      {pill ?? (
        <Pill tone="gray">
          <ReferenceIcon kind={reference.kind} data={data} size={13} className="text-current" />
        </Pill>
      )}
      <span className="min-w-0 truncate text-xs text-tertiary">
        {reference.kind === 'stack'
          ? `${reference.owner}/${reference.repo} · Stack #${reference.number}`
          : `${place.owner}/${place.repo} #${place.number}`}
      </span>
      {when && (
        <span className="ml-auto shrink-0 text-xs whitespace-nowrap text-tertiary tabular">
          {when}
        </span>
      )}
    </div>
  )
}

export function Title({
  url,
  title,
  sessionId,
}: {
  url: string
  title: string
  sessionId?: string | null
}) {
  const resolvedSessionId = useLinkSessionId(sessionId)
  return (
    <a
      {...sessionLinkProps(url, resolvedSessionId)}
      onClick={(event) => void handleReferenceClick(event, url, resolvedSessionId)}
      title={title}
      className="line-clamp-3 rounded-sm font-heading text-subheading leading-snug font-medium text-primary no-underline underline-offset-2 focus-ring hover:underline"
    >
      {title}
    </a>
  )
}

export function Stat({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-xs text-tertiary tabular">
      {children}
    </span>
  )
}

function PullRequestDetails({
  reference,
  pr,
  hostId,
}: {
  reference: GitHubReference
  pr: PullRequest
  hostId: string | null
}) {
  const { t } = useTranslation('git')
  const now = useNow()
  const autoFix = useAutoFixStore((s) => s.byHost[autoFixHostKey(hostId)]?.[pr.url] ?? null)
  const isAutoFixPending = useAutoFixStore((s) =>
    Boolean(s.pending[autoFixPendingKey(hostId, pr.url)]),
  )
  const live = pr.state === 'open' || pr.state === 'draft'
  // The pill says which time this is: merged, closed, or opened.
  const at =
    pr.state === 'merged' ? pr.mergedAt : pr.state === 'closed' ? pr.closedAt : pr.createdAt
  const when = at ? longAgo(at, now) : null
  const tone = { open: 'open', draft: 'gray', merged: 'merged', closed: 'closed' } as const
  return (
    <>
      <Head
        reference={reference}
        data={{ kind: 'pull', pr }}
        when={when}
        pill={
          <Pill tone={tone[pr.state]}>
            <PrIcon state={pr.state} size={13} className="text-current" />
            {prStateText(pr.state)}
          </Pill>
        }
      />
      <Title url={pr.url} title={pr.title} />
      <div className="-mt-1.5 text-xs text-tertiary">
        {/* The branches move to a line of their own together, and break only when longer. */}
        <span className="inline-block max-w-full wrap-anywhere">
          <span className="font-mono text-meta">{pr.head}</span> →{' '}
          <span className="font-mono text-meta">{pr.base}</span>
        </span>
      </div>
      {live && (pr.checks.state !== 'none' || pr.review || pr.mergeable === 'conflicting') && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-secondary tabular">
          {pr.checks.state !== 'none' && (
            <span className="inline-flex items-center gap-1">
              <ChecksIcon state={pr.checks.state} size={12} />
              {checkCountText(pr.checks)}
            </span>
          )}
          {pr.review && (
            <span className="inline-flex items-center gap-1">
              <ReviewIcon review={pr.review} size={12} />
              {t(REVIEW_KEY[pr.review])}
            </span>
          )}
          {pr.mergeable === 'conflicting' && (
            <span className="inline-flex items-center gap-1">
              <HugeiconsIcon
                icon={Alert02Icon}
                strokeWidth={STROKE}
                aria-hidden
                className="size-3 text-warning"
              />
              {t('prPart.blocked.conflicts', { base: pr.base })}
            </span>
          )}
        </div>
      )}
      <div className="flex min-w-0 items-center gap-3">
        <div className="min-w-0 flex-1">
          {pr.author && <Author author={pr.author} hostId={hostId} />}
        </div>
        {pr.additions + pr.deletions > 0 && (
          <Stat>
            <span className="text-(--thread-add)">+{pr.additions.toLocaleString()}</span>
            <span className="text-(--thread-del)">−{pr.deletions.toLocaleString()}</span>
          </Stat>
        )}
        {pr.changedFiles > 0 && (
          <Stat>
            <HugeiconsIcon icon={File01Icon} strokeWidth={STROKE} aria-hidden className="size-3" />
            {t('ref.files', { count: pr.changedFiles })}
          </Stat>
        )}
      </div>
      {pr.state === 'open' && autoFix && autoFix.phase !== 'idle' && (
        <div className="gh-hc__af flex flex-col gap-1 rounded-lg border border-border/60 bg-subtle/70 px-2.5 py-2 text-small">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-medium text-primary">
              <HugeiconsIcon
                icon={FlashIcon}
                strokeWidth={STROKE}
                aria-hidden
                className={cn(
                  'size-3.5',
                  autoFix.phase === 'halted'
                    ? 'text-danger'
                    : autoFix.phase === 'pushed'
                      ? 'text-success'
                      : 'text-send',
                )}
              />
              {t(`ref.autofix.phase.${autoFix.phase}`)}
              {autoFix.worktreeIsolated && (
                <span className="rounded bg-hover px-1 py-px text-micro text-tertiary">
                  {t('ref.autofix.isolated')}
                </span>
              )}
            </span>
            <div className="flex items-center gap-1.5">
              {autoFix.phase === 'halted' && (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={isAutoFixPending}
                  onClick={(event) => {
                    event.stopPropagation()
                    void retryAutoFix(hostId, pr.url)
                  }}
                >
                  {t('ref.autofix.retry')}
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={isAutoFixPending}
                onClick={(event) => {
                  event.stopPropagation()
                  void toggleAutoFix(hostId, autoFix.projectPath, pr, false)
                }}
              >
                {t('ref.autofix.disable')}
              </Button>
            </div>
          </div>
          {(autoFix.summary || autoFix.haltReason) && (
            <p className="line-clamp-2 text-micro text-secondary">
              {autoFix.haltReason ?? autoFix.summary}
            </p>
          )}
        </div>
      )}
    </>
  )
}

function IssueDetails({
  reference,
  issue,
  hostId,
}: {
  reference: GitHubReference
  issue: Issue
  hostId: string | null
}) {
  const { t } = useTranslation('git')
  const sessionId = useLinkSessionId()
  const now = useNow()
  const repo = useProjectRepository()
  const at = issue.state === 'open' ? issue.createdAt : issue.closedAt
  const when = at ? longAgo(at, now) : null
  const tone = { open: 'open', completed: 'merged', not_planned: 'gray' } as const
  const closedBy = issue.closedBy ? githubReferenceOf(issue.closedBy.url) : null
  const more = issue.labelCount - issue.labels.length
  return (
    <>
      <Head
        reference={reference}
        data={{ kind: 'issue', issue }}
        when={when}
        pill={
          <Pill tone={tone[issue.state]}>
            <ReferenceIcon
              kind="issue"
              data={{ kind: 'issue', issue }}
              size={13}
              className="text-current"
            />
            {t(ISSUE_STATE_KEY[issue.state])}
          </Pill>
        }
      />
      <Title url={issue.url} title={issue.title} />
      {closedBy && issue.closedBy && (
        <div className="flex items-center gap-1 text-xs text-secondary">
          {t('ref.closedBy')}
          <a
            {...sessionLinkProps(closedBy.url, sessionId)}
            onClick={(event) => void handleReferenceClick(event, closedBy.url, sessionId)}
            className="inline-flex items-center gap-1 rounded-sm font-medium text-primary no-underline focus-ring hover:underline"
          >
            <PrIcon state={issue.closedBy.state} size={12} />
            {shortReference(closedBy, repo)}
          </a>
        </div>
      )}
      {issue.labels.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {issue.labels.map((label) => (
            <span
              key={label.name}
              className="inline-flex h-5 max-w-40 items-center gap-1.25 rounded-full px-1.75 text-xs text-secondary shadow-[inset_0_0_0_var(--hairline)_var(--border-default)]"
            >
              {label.color && (
                <span
                  aria-hidden
                  className="size-1.75 shrink-0 rounded-full"
                  style={{ backgroundColor: `#${label.color}` }}
                />
              )}
              <span className="truncate">{label.name}</span>
            </span>
          ))}
          {more > 0 && <span className="text-xs text-tertiary tabular">+{more}</span>}
        </div>
      )}
      <div className="flex min-w-0 items-center gap-3">
        <div className="min-w-0 flex-1">
          {issue.author && <Author author={issue.author} hostId={hostId} />}
        </div>
        <Stat>
          <HugeiconsIcon icon={Comment01Icon} strokeWidth={STROKE} aria-hidden className="size-3" />
          {t('ref.comments', { count: issue.comments })}
        </Stat>
      </div>
    </>
  )
}

function StackDetails({
  reference,
  stack,
}: {
  reference: GitHubReference
  stack: PullRequestStack
}) {
  const { t } = useTranslation('git')
  const sessionId = useLinkSessionId()
  const now = useNow()
  const at = stack.createdAt ?? stack.updatedAt
  const when = at ? longAgo(at, now) : null
  const tone = stack.state === 'open' ? 'open' : 'gray'
  const heading = stack.title ?? t('ref.stackTitle', { number: stack.number })
  return (
    <>
      <Head
        reference={reference}
        data={{ kind: 'stack', stack }}
        when={when}
        pill={
          <Pill tone={tone}>
            <ReferenceIcon
              kind="stack"
              data={{ kind: 'stack', stack }}
              size={13}
              className="text-current"
            />
            {t(STACK_STATE_KEY[stack.state])}
          </Pill>
        }
      />
      <Title url={stack.url} title={heading} />
      {(stack.base || stack.pullRequests.length > 0) && (
        <div className="-mt-1.5 flex items-center gap-2 text-xs text-tertiary">
          {stack.base && (
            <span className="min-w-0 truncate">
              → <span className="font-mono text-meta">{stack.base}</span>
            </span>
          )}
          {stack.pullRequests.length > 0 && (
            <span className="ml-auto shrink-0 tabular">
              {t('ref.stackPrCount', { count: stack.pullRequests.length })}
            </span>
          )}
        </div>
      )}
      {stack.pullRequests.length > 0 ? (
        <div className="-mx-1.5 flex max-h-52 flex-col gap-0.5 overflow-y-auto border-t border-subtle pt-2">
          {stack.pullRequests.map((item) => {
            const label = item.title ?? item.head ?? prStateText(item.state)
            return (
              <a
                key={item.number}
                {...sessionLinkProps(item.url, sessionId)}
                title={item.title && item.head ? `${item.title} (${item.head})` : label}
                className="flex min-w-0 items-center gap-1.75 rounded-md px-1.5 py-1 text-xs text-secondary no-underline outline-none focus-ring hover:bg-hover hover:text-primary"
              >
                <PrIcon state={item.state} size={13} />
                <span className="shrink-0 font-medium text-primary tabular">#{item.number}</span>
                <span
                  className={cn(
                    'min-w-0 truncate',
                    !item.title && item.head ? 'font-mono text-meta' : undefined,
                  )}
                >
                  {label}
                </span>
              </a>
            )
          })}
        </div>
      ) : (
        <p className="text-xs text-tertiary">{t('ref.stackEmpty')}</p>
      )}
    </>
  )
}

function StackUnavailable({
  reference,
  reason,
  hostId,
}: {
  reference: GitHubReference
  reason: StackUnavailableReason
  hostId: string | null
}) {
  const { t } = useTranslation('git')
  const [retrying, setRetrying] = useState(false)
  const heading = t('ref.stackTitle', { number: reference.number })
  return (
    <>
      <Head reference={reference} data={null} pill={null} when={null} />
      <Title url={reference.url} title={heading} />
      {reason === 'gh-missing' ? (
        <p className="text-small text-secondary">
          <Trans
            t={t}
            i18nKey="ref.stackInstallGh"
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
        </p>
      ) : reason === 'gh-signed-out' ? (
        <div className="flex flex-col items-start gap-2 text-small text-secondary">
          <p>{t('ref.stackSignInGh')}</p>
          <span className="inline-flex items-center gap-1">
            <code className="rounded-sm bg-code-inline px-1.5 py-0.5 font-mono text-meta text-code-inline">
              gh auth login
            </code>
            <CopyButton text="gh auth login" label={t('prPart.copyCommand')} />
          </span>
        </div>
      ) : reason === 'not-found' || reason === 'forbidden' ? (
        <p className="text-small text-secondary">{t('ref.stackUnavailable')}</p>
      ) : (
        <div className="flex flex-col items-start gap-2">
          <p className="text-small text-secondary">{t('ref.stackLoadFailed')}</p>
          <Button
            variant="outline"
            size="xs"
            disabled={retrying}
            onClick={() => {
              setRetrying(true)
              void retryReference(reference, hostId).finally(() => setRetrying(false))
            }}
          >
            {retrying ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <HugeiconsIcon
                icon={RotateClockwiseIcon}
                strokeWidth={STROKE}
                data-icon="inline-start"
              />
            )}
            {t('prCard.retry')}
          </Button>
        </div>
      )}
    </>
  )
}

function Loading() {
  return (
    <>
      <div className="flex items-center gap-2">
        <Skeleton className="h-5.5 w-16 rounded-md" />
        <Skeleton className="h-2.5 w-28" />
        <Skeleton className="ml-auto h-2.5 w-12" />
      </div>
      <div className="flex flex-col gap-1.75 pt-0.5">
        <Skeleton className="h-3.25 w-11/12" />
        <Skeleton className="h-3.25 w-7/12" />
      </div>
      <Skeleton className="h-2.5 w-1/2" />
      <div className="flex items-center gap-2">
        <Skeleton className="size-5 rounded-full" />
        <Skeleton className="h-2.5 w-20" />
        <Skeleton className="ml-auto h-2.5 w-20" />
      </div>
    </>
  )
}

function Missing({
  reference,
  error,
  errorKind,
  hostId,
}: {
  reference: GitHubReference
  error: string | null
  errorKind: ReferenceErrorKind | null
  hostId: string | null
}) {
  const { t } = useTranslation('git')
  const gh = useGitStore((s) => ghStateOf(s, hostId))
  const [retrying, setRetrying] = useState(false)
  const ghMissing = gh === 'not-installed' || errorKind === 'gh-missing'
  const ghSignedOut = !ghMissing && (gh === 'signed-out' || errorKind === 'gh-signed-out')
  return (
    <>
      <Head reference={reference} data={null} pill={null} when={null} />
      {ghMissing ? (
        <p className="text-small text-secondary">
          <Trans
            t={t}
            i18nKey="ref.installGh"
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
        </p>
      ) : ghSignedOut ? (
        <div className="flex flex-col items-start gap-2 text-small text-secondary">
          <p>{t('ref.signInGh')}</p>
          <span className="inline-flex items-center gap-1">
            <code className="rounded-sm bg-code-inline px-1.5 py-0.5 font-mono text-meta text-code-inline">
              gh auth login
            </code>
            <CopyButton text="gh auth login" label={t('prPart.copyCommand')} />
          </span>
        </div>
      ) : errorKind === 'not-found' ? (
        <p className="text-small text-secondary">
          {t('ref.notFound', { number: reference.number })}
        </p>
      ) : (
        <div className="flex flex-col items-start gap-2">
          <p className="text-small text-secondary">
            {errorKind === 'network' ? t('ref.networkFailed') : t('ref.unreadable')}
          </p>
          {error && <p className="font-mono text-meta text-tertiary wrap-anywhere">{error}</p>}
          <Button
            variant="outline"
            size="xs"
            disabled={retrying}
            onClick={() => {
              setRetrying(true)
              void retryReference(reference, hostId).finally(() => setRetrying(false))
            }}
          >
            {retrying ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <HugeiconsIcon
                icon={RotateClockwiseIcon}
                strokeWidth={STROKE}
                data-icon="inline-start"
              />
            )}
            {t('prCard.retry')}
          </Button>
        </div>
      )}
    </>
  )
}

/** A reference's card: what it is, its state and its author, or why that is not known. */
export function ReferenceCard({
  reference,
  hostId: explicitHostId,
  sessionId,
}: {
  reference: GitHubReference
  hostId?: string | null
  sessionId?: string | null
}) {
  const hostId = useGitHostId(explicitHostId)
  const { data, error, errorKind, stackUnavailable } = useReferenceData(reference, hostId)
  const gh = useGitStore((s) => ghStateOf(s, hostId))
  // Shown again a while later, a live one is read again behind what it shows.
  useEffect(() => {
    loadReference(reference, true, hostId, HOVER_STALE_MS)
    const state = hostGitOf(useGitStore.getState(), hostId)
    if (!state.tools && !state.toolsError) void loadGitTools(hostId)
  }, [reference, hostId])
  const stackReason: StackUnavailableReason | null =
    reference.kind !== 'stack'
      ? null
      : (stackUnavailable ??
        (gh === 'not-installed'
          ? 'gh-missing'
          : gh === 'signed-out'
            ? 'gh-signed-out'
            : error !== null
              ? 'unavailable'
              : null))
  const content =
    data?.kind === 'pull' ? (
      <PullRequestDetails reference={reference} pr={data.pr} hostId={hostId} />
    ) : data?.kind === 'issue' ? (
      <IssueDetails reference={reference} issue={data.issue} hostId={hostId} />
    ) : data?.kind === 'stack' ? (
      <StackDetails reference={reference} stack={data.stack} />
    ) : stackReason !== null ? (
      <StackUnavailable reference={reference} reason={stackReason} hostId={hostId} />
    ) : error !== null || gh === 'not-installed' || gh === 'signed-out' ? (
      <Missing reference={reference} error={error} errorKind={errorKind} hostId={hostId} />
    ) : (
      <Loading />
    )
  return sessionId !== undefined ? (
    <LinkSessionContext value={sessionId}>{content}</LinkSessionContext>
  ) : (
    content
  )
}

export const REFERENCE_CARD_CLASS =
  'flex w-[calc(340px*var(--ui-scale))] flex-col gap-2.5 px-3.5 pt-3.5 pb-3.25'

/** A trigger of the app's own, such as a sidebar badge, that shows a reference's card on hover. */
export function ReferenceHoverCard({
  reference,
  hostId,
  sessionId,
  trigger,
  side = 'bottom',
  align = 'start',
  sideOffset,
  anchor,
  open,
  onOpenChange,
}: {
  reference: GitHubReference
  hostId?: string | null
  sessionId?: string | null
  trigger: React.ReactElement
  side?: 'bottom' | 'right' | 'top' | 'left'
  align?: 'start' | 'center'
  sideOffset?: number
  /** What the card lines up with, when not the trigger, such as the whole sidebar row. */
  anchor?: () => Element | null
  open?: boolean
  onOpenChange?: (open: boolean) => void
}) {
  const [mounted, setMounted] = useState(Boolean(open))
  if (open && !mounted) setMounted(true)
  return (
    <HoverCard
      open={open}
      onOpenChange={(next) => {
        if (next) setMounted(true)
        onOpenChange?.(next)
      }}
      onOpenChangeComplete={(next) => {
        if (!next) setMounted(false)
      }}
    >
      <HoverCardTrigger render={trigger} delay={400} />
      {mounted && (
        <HoverCardContent
          side={side}
          align={align}
          sideOffset={sideOffset}
          anchor={anchor}
          className={REFERENCE_CARD_CLASS}
        >
          <ReferenceCard reference={reference} hostId={hostId} sessionId={sessionId} />
        </HoverCardContent>
      )}
    </HoverCard>
  )
}
