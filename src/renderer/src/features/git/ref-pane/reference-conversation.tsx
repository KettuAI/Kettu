import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  CheckmarkCircle02Icon,
  LinkSquare02Icon,
  SortingDownIcon,
  SortingUpIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PullRequestDiscussionThread } from '@shared/git-discussions'
import type { ReferenceThread, ReferenceThreadItem } from '@shared/git-thread'
import { Button } from '@renderer/components/ui/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { FileTypeIcon } from '@renderer/features/files/file-type-icon'
import { SafeMarkdown } from '@renderer/features/session/markdown/safe-markdown'
import { openSessionLink } from '@renderer/features/session/open-link'
import { Glyph } from '@renderer/features/shell/glyph'
import { longAgo, mediumAgo } from '@renderer/lib/format'
import { readJson, writeJson } from '@renderer/lib/storage'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import {
  loadOlderComments,
  loadPullPart,
  threadKeyOf,
  useReferenceThreadsStore,
  type PullParts,
} from '@renderer/stores/reference-threads'
import { PrCommentMarkdown } from '../pane/pr-comment-markdown'
import { discussionLineLabel } from '../pane/pr-discussions-data'
import { PrPersonAvatar, ReviewerRow } from '../pane/pr-reviewer-row'
import { GitButton, GitIconButton } from '../parts/button'
import { GitSection } from '../parts/bar'
import { GitRowMain } from '../parts/list'
import { gitRowsGlide, moveInGitList } from '../parts/list-rows'
import { ChecksMark } from './reference-checks'
import { checksHeadline, usePullPart, type PullView } from './reference-pull-data'
import { PullPartFailed } from './reference-pull-failed'
import { threadExpanded } from './use-reference-reading'

type Order = 'oldest' | 'newest'
const ORDER_KEY = 'reference-activity-order'

type Entry =
  | { kind: 'item'; at: number; item: ReferenceThreadItem }
  | { kind: 'thread'; at: number; thread: PullRequestDiscussionThread }

/** An issue's or pull request's description, what it changes, and its comments and reviews. */
export function ThreadView({
  url,
  thread,
  hostId,
  onView,
  onJump,
  folds,
  onFold,
}: {
  /** The tab's address, which keys the conversation even when GitHub moved it. */
  url: string
  thread: ReferenceThread
  hostId: string | null
  onView: (view: PullView) => void
  onJump: (path: string, threadId: string | null) => void
  /** Review threads folded or unfolded by hand, kept by the tab. */
  folds: ReadonlyMap<string, boolean>
  onFold: (id: string, open: boolean) => void
}) {
  const { t } = useTranslation('git')
  const now = useNow()
  const key = threadKeyOf(hostId, url)
  const loadingOlder = useReferenceThreadsStore((s) => !!s.threads[key]?.loadingOlder)
  const olderError = useReferenceThreadsStore((s) => s.threads[key]?.olderError ?? null)
  const [order, setOrder] = useState<Order>(() =>
    readJson<unknown>(ORDER_KEY, 'oldest') === 'newest' ? 'newest' : 'oldest',
  )
  const pull = thread.kind === 'pull'
  const threadsPart = usePullThreads(hostId, pull ? thread.url : null)
  const reviewThreads = threadsPart?.data?.threads

  const entries = useMemo(() => {
    const list: Entry[] = thread.items.map((item) => ({ kind: 'item', at: item.createdAt, item }))
    for (const each of reviewThreads ?? []) {
      list.push({ kind: 'thread', at: each.comments[0]?.createdAt ?? 0, thread: each })
    }
    list.sort((a, b) => a.at - b.at)
    return order === 'newest' ? list.reverse() : list
  }, [thread.items, reviewThreads, order])

  const pickOrder = (next: Order) => {
    setOrder(next)
    writeJson(ORDER_KEY, next)
  }

  const older = thread.olderCursor && (
    <div className="flex flex-col items-start gap-1">
      <GitButton
        inRow
        busy={loadingOlder}
        label={t('thread.loadOlder')}
        onClick={() => void loadOlderComments(hostId, url)}
      />
      {olderError && (
        <p role="alert" className="text-small break-words text-danger">
          {t('thread.olderFailed', { error: olderError })}
        </p>
      )}
    </div>
  )

  return (
    <article className="flex flex-col gap-3">
      {pull && thread.pull && <PullMeta thread={thread} hostId={hostId} onView={onView} />}
      {thread.labels.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {thread.labels.map((label) => (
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
        </div>
      )}
      <section className="flex min-w-0 flex-col gap-1.5">
        <div className="flex min-h-5 min-w-0 items-center gap-1.5 text-xs text-tertiary">
          {thread.author && (
            <>
              <PrPersonAvatar
                login={thread.author.login}
                name={thread.author.name}
                avatarUrl={thread.author.avatarUrl}
                hostId={hostId}
              />
              <span className="min-w-0 truncate text-small font-medium text-primary">
                {thread.author.name?.trim() || thread.author.login}
              </span>
            </>
          )}
          {thread.createdAt > 0 && (
            <span
              className="shrink-0 tabular-nums"
              title={new Date(thread.createdAt).toLocaleString()}
            >
              {t('thread.opened', { time: longAgo(thread.createdAt, now) })}
            </span>
          )}
        </div>
        {thread.body.trim() ? (
          <div className="pl-6">
            <ClampedMarkdown markdown={thread.body} />
          </div>
        ) : (
          <p className="pl-6 text-small text-tertiary italic">{t('thread.noDescription')}</p>
        )}
      </section>
      <div className="mt-2 flex h-7 items-center gap-2 border-t border-(--git-line) pt-3 pb-0.5">
        <span className="text-xs font-medium text-secondary">{t('thread.activity')}</span>
        <span className="flex-1" />
        {entries.length > 1 && (
          <Button
            variant="quiet"
            size="xs"
            aria-label={t('thread.activityOrder.label')}
            className="text-tertiary"
            onClick={() => pickOrder(order === 'oldest' ? 'newest' : 'oldest')}
          >
            <Glyph icon={order === 'oldest' ? SortingUpIcon : SortingDownIcon} size={13} />
            {order === 'oldest'
              ? t('thread.activityOrder.oldest')
              : t('thread.activityOrder.newest')}
          </Button>
        )}
      </div>
      {pull && <ReviewThreadsNote part={threadsPart} hostId={hostId} url={thread.url} />}
      {order === 'oldest' && older}
      {entries.length === 0 ? (
        <p className="text-small text-tertiary">{t('thread.empty')}</p>
      ) : (
        <ol className="flex flex-col">
          {entries.map((entry) =>
            entry.kind === 'item' ? (
              <TimelineItem key={entry.item.id} item={entry.item} hostId={hostId} now={now} />
            ) : (
              <ReviewThreadItem
                key={entry.thread.id}
                thread={entry.thread}
                hostId={hostId}
                now={now}
                open={threadExpanded(folds, entry.thread)}
                onFold={onFold}
                onJump={onJump}
              />
            ),
          )}
        </ol>
      )}
      {order === 'newest' && older}
    </article>
  )
}

/** A pull request's review threads, read for its conversation; null for an issue. */
function usePullThreads(hostId: string | null, url: string | null): PullParts['threads'] | null {
  const key = url ? threadKeyOf(hostId, url) : null
  const part = useReferenceThreadsStore((s) => (key ? (s.pulls[key]?.threads ?? null) : null))
  // A part forgotten, as when gh's account changes, is read again.
  const missing = part === null
  useEffect(() => {
    if (url) void loadPullPart(hostId, url, 'threads')
  }, [hostId, url, missing])
  return part
}

/** Where the review threads in the activity stand while they are read, fail or run long. */
function ReviewThreadsNote({
  part,
  hostId,
  url,
}: {
  part: PullParts['threads'] | null
  hostId: string | null
  url: string
}) {
  const { t } = useTranslation('git')
  if (part?.data) {
    // A refresh that failed keeps the threads read before, and says why.
    if (!part.error && !part.data.truncated) return null
    return (
      <div className="flex flex-col gap-1">
        {part.error && (
          <p role="alert" className="text-small break-words text-warning">
            {t('thread.refreshFailed', { error: part.error.message })}
          </p>
        )}
        {part.data.truncated && (
          <p className="text-small text-tertiary">{t('thread.files.threadsMore')}</p>
        )}
      </div>
    )
  }
  if (part?.error && !part.loading) {
    return (
      <PullPartFailed
        title={t('thread.threadsFailed')}
        error={part.error}
        busy={part.loading}
        onRetry={() => void loadPullPart(hostId, url, 'threads', true)}
        onOpen={() => openSessionLink(`${url}/files`, null, { destination: 'browser' })}
      />
    )
  }
  return (
    <div aria-busy className="flex items-center gap-2 text-small text-tertiary">
      <Skeleton className="h-3 w-24" />
      {t('thread.threadsLoading')}
    </div>
  )
}

/** A pull request's checks in a line, and who reviews it and how. */
function PullMeta({
  thread,
  hostId,
  onView,
}: {
  thread: ReferenceThread
  hostId: string | null
  onView: (view: PullView) => void
}) {
  const { t } = useTranslation('git')
  const pull = thread.pull!
  const checks = usePullPart(hostId, thread.url, 'checks')
  const done = thread.pullState === 'merged' || thread.pullState === 'closed'
  const open = (link: string) => openSessionLink(link, null, { destination: 'browser' })
  const reviewers = done ? [] : pull.reviewers
  return (
    <div ref={gitRowsGlide} className="kg-list -mx-1.5" onKeyDown={moveInGitList}>
      <div className="kg-row">
        <GitRowMain onClick={() => onView('checks')}>
          {checks?.data ? (
            <ChecksMark checks={checks.data} />
          ) : (
            <Glyph icon={CheckmarkCircle02Icon} size={16} className="shrink-0 text-placeholder" />
          )}
          <span className="min-w-0 flex-1 truncate text-ui text-primary">
            {checks?.data
              ? checksHeadline(checks.data, t)
              : checks?.error
                ? t('thread.checks.failed')
                : t('thread.checks.title')}
          </span>
          <Glyph icon={ArrowRight01Icon} size={12} className="shrink-0 text-placeholder" />
        </GitRowMain>
      </div>
      {reviewers.length > 0 && <GitSection className="mt-1">{t('thread.reviewers')}</GitSection>}
      {reviewers.map((reviewer) => (
        <ReviewerRow
          key={`${reviewer.team ? 'team:' : ''}${reviewer.login}`}
          reviewer={reviewer}
          hostId={hostId}
          url={thread.url}
          onOpen={open}
        />
      ))}
    </div>
  )
}

/** A description's or comment's text, folded when long. */
function ClampedMarkdown({ markdown }: { markdown: string }) {
  return (
    <Clamp>
      <SafeMarkdown
        markdown={markdown}
        sessionId={null}
        className="kg-pr-md"
        linkClassName="kg-pr-md__link"
        selectable
      />
    </Clamp>
  )
}

/** Long text folded to a few screens' worth, with a button to see the rest. */
function Clamp({ children }: { children: ReactNode }) {
  const { t } = useTranslation('git')
  const box = useRef<HTMLDivElement>(null)
  const [over, setOver] = useState(false)
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => {
    const node = box.current
    if (!node || open) return
    if (typeof ResizeObserver === 'undefined') return
    // The first call comes as soon as it observes, so it measures before the first paint ends.
    const measure = () => setOver(node.scrollHeight > node.clientHeight + 1)
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    for (const child of node.children) observer.observe(child)
    return () => observer.disconnect()
  }, [open])
  return (
    <div className="flex min-w-0 flex-col items-start">
      <div
        ref={box}
        className={cn(
          'w-full min-w-0',
          !open && 'kg-ref-clamp',
          !open && over && 'kg-ref-clamp--over',
        )}
      >
        {children}
      </div>
      {(over || open) && (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="mt-1 rounded-sm text-small text-link underline-offset-2 focus-ring hover:underline"
        >
          {open ? t('thread.clamp.less') : t('thread.clamp.more')}
        </button>
      )}
    </div>
  )
}

const TimelineItem = memo(function TimelineItem({
  item,
  hostId,
  now,
}: {
  item: ReferenceThreadItem
  hostId: string | null
  now: number
}) {
  const { t } = useTranslation('git')
  const [showHidden, setShowHidden] = useState(false)
  const name = item.author
    ? item.author.name?.trim() || item.author.login
    : t('thread.unknownAuthor')
  const hidden = !!item.minimized && !showHidden
  const review = item.kind === 'review' && item.reviewState ? item.reviewState : null
  const edited = !!item.updatedAt && item.updatedAt - item.createdAt > 60_000
  return (
    <li className="group/item flex min-w-0 flex-col gap-1 border-t border-(--git-line) py-2.5 first:border-t-0 first:pt-0">
      <div className="flex min-h-5 min-w-0 items-center gap-1.5">
        <PrPersonAvatar
          login={item.author?.login ?? ''}
          name={item.author ? item.author.name : name}
          avatarUrl={item.author?.avatarUrl}
          hostId={hostId}
        />
        <span className="min-w-0 truncate text-small font-medium text-primary">{name}</span>
        {review && (
          <span
            className={cn('shrink-0 text-xs', {
              'text-success': review === 'approved',
              'text-warning': review === 'changes_requested',
              'text-tertiary': review === 'commented' || review === 'dismissed',
            })}
          >
            {t(`thread.review.${review}`)}
            {!!item.lineComments &&
              ` · ${t('thread.review.lineComments', { count: item.lineComments })}`}
          </span>
        )}
        <When at={item.createdAt} now={now} edited={edited} />
        <span className="flex-1" />
        {item.url && <Permalink url={item.url} />}
      </div>
      {hidden ? (
        <p className="flex items-center gap-2 pl-6 text-small text-tertiary">
          {t('thread.hidden')}
          <button
            type="button"
            className="rounded-sm text-link underline-offset-2 focus-ring hover:underline"
            onClick={() => setShowHidden(true)}
          >
            {t('thread.showHidden')}
          </button>
        </p>
      ) : (
        item.body.trim() && (
          <div className="pl-6">
            <ClampedMarkdown markdown={item.body} />
          </div>
        )
      )}
    </li>
  )
})

/**
 * A review thread on lines of the change: where it is, with a jump to it in the diff, and its
 * comments. A resolved thread starts folded to its place.
 */
const ReviewThreadItem = memo(function ReviewThreadItem({
  thread,
  hostId,
  now,
  open,
  onFold,
  onJump,
}: {
  thread: PullRequestDiscussionThread
  hostId: string | null
  now: number
  open: boolean
  onFold: (id: string, open: boolean) => void
  onJump: (path: string, threadId: string | null) => void
}) {
  const { t } = useTranslation('git')
  const [first, ...replies] = thread.comments
  if (!first) return null
  const name = first.author?.name?.trim() || first.author?.login || t('thread.unknownAuthor')
  const line = discussionLineLabel(thread)
  const path = thread.path
  return (
    <li className="group/item flex min-w-0 flex-col gap-1 border-t border-(--git-line) py-2.5 first:border-t-0 first:pt-0">
      <div className="flex min-h-5 min-w-0 items-center gap-1.5">
        <PrPersonAvatar
          login={first.author?.login ?? ''}
          name={first.author?.name ?? null}
          avatarUrl={first.author?.avatarUrl}
          hostId={hostId}
        />
        <span className="min-w-0 truncate text-small font-medium text-primary">{name}</span>
        <span className="shrink-0 text-xs text-tertiary">{t('thread.lineComment')}</span>
        <When at={first.createdAt} now={now} />
        <span className="flex-1" />
        {first.url && <Permalink url={first.url} />}
        <GitIconButton
          icon={open ? ArrowDown01Icon : ArrowRight01Icon}
          label={open ? t('thread.foldThread') : t('thread.unfoldThread')}
          aria-expanded={open}
          className="-my-1 aria-expanded:bg-transparent aria-expanded:text-tertiary"
          onClick={() => onFold(thread.id, !open)}
        />
      </div>
      <div className="flex min-w-0 flex-col gap-1.5 pl-6">
        <div className="flex min-w-0 items-center gap-1.5">
          {path ? (
            <button
              type="button"
              onClick={() => onJump(path, thread.id)}
              title={t('thread.showInDiff')}
              className="kg-ref-loc"
            >
              <FileTypeIcon path={path} className="size-3.5 shrink-0" />
              <span className="min-w-0 truncate">{path}</span>
              {line && <span className="shrink-0 text-tertiary tabular">:{line}</span>}
            </button>
          ) : null}
          {thread.outdated && (
            <span className="kg-disc__tag shrink-0">{t('pane.pr.discussions.outdated')}</span>
          )}
          {thread.resolved && (
            <span className="kg-disc__tag shrink-0">{t('pane.pr.discussions.resolvedTag')}</span>
          )}
          {!open && replies.length > 0 && (
            <span className="shrink-0 text-xs text-tertiary tabular-nums">
              {t('thread.replies', { count: replies.length })}
            </span>
          )}
        </div>
        {open && (
          <Clamp>
            <PrCommentMarkdown markdown={first.body} />
            {replies.map((reply) => (
              <div
                key={reply.id}
                className="mt-2 flex flex-col gap-1 border-l border-(--git-line) pl-2.5"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <PrPersonAvatar
                    login={reply.author?.login ?? ''}
                    name={reply.author?.name ?? null}
                    avatarUrl={reply.author?.avatarUrl}
                    hostId={hostId}
                  />
                  <span className="min-w-0 truncate text-small font-medium text-primary">
                    {reply.author?.name?.trim() || reply.author?.login || t('thread.unknownAuthor')}
                  </span>
                  <When at={reply.createdAt} now={now} />
                </div>
                <PrCommentMarkdown markdown={reply.body} />
              </div>
            ))}
            {thread.moreComments && (
              <p className="mt-2 text-small text-tertiary">
                {t('pane.pr.discussions.moreReplies')}
                {first.url && (
                  <>
                    {' '}
                    <button
                      type="button"
                      onClick={() => openSessionLink(first.url!, null, { destination: 'browser' })}
                      className="rounded-sm text-link underline-offset-2 focus-ring hover:underline"
                    >
                      {t('pane.pr.discussions.openOnGitHub')}
                    </button>
                  </>
                )}
              </p>
            )}
          </Clamp>
        )}
      </div>
    </li>
  )
})

function When({ at, now, edited = false }: { at: number; now: number; edited?: boolean }) {
  const { t } = useTranslation('git')
  if (at <= 0) return null
  return (
    <span
      className="shrink-0 text-xs text-tertiary tabular-nums"
      title={new Date(at).toLocaleString()}
    >
      {mediumAgo(at, now)}
      {edited && ` · ${t('thread.edited')}`}
    </span>
  )
}

function Permalink({ url }: { url: string }) {
  const { t } = useTranslation('git')
  return (
    <GitIconButton
      icon={LinkSquare02Icon}
      label={t('thread.permalink')}
      inRow
      className="opacity-0 group-focus-within/item:opacity-100 group-hover/item:opacity-100"
      onClick={() => openSessionLink(url, null, { destination: 'browser' })}
    />
  )
}
