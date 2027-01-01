import { useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  CheckmarkCircle02Icon,
  LinkSquare02Icon,
  SparklesIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type {
  PullRequestDiscussionComment,
  PullRequestDiscussionThread,
} from '@shared/git-discussions'
import { FileTypeIcon } from '@renderer/features/files/file-type-icon'
import { openSessionLink, useLinkSessionId } from '@renderer/features/session/open-link'
import { Glyph } from '@renderer/features/shell/glyph'
import { mediumAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isMod } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { GitButton, GitIconButton } from '../parts/button'
import { hasUnsentDraft, previewLine } from '@shared/discussion-preview'
import { PrCommentMarkdown } from './pr-comment-markdown'
import {
  discussionDraftKey,
  discussionLineLabel,
  replyToPullRequestDiscussion,
  resolvePullRequestDiscussion,
  usePrDiscussionsStore,
} from './pr-discussions-data'
import { PrPersonAvatar } from './pr-reviewer-row'

function splitFilePath(filePath: string): { name: string; dir: string } {
  const slash = filePath.lastIndexOf('/')
  if (slash === -1) return { name: filePath, dir: '' }
  return { name: filePath.slice(slash + 1), dir: filePath.slice(0, slash) }
}

function authorDisplay(comment: PullRequestDiscussionComment, fallback: string): string {
  return comment.author?.name?.trim() || comment.author?.login || fallback
}

export interface PrDiscussionThreadProps {
  projectPath: string
  /** The host whose account reads avatars, when it is not the project's. */
  hostId?: string | null
  prUrl: string
  thread: PullRequestDiscussionThread
  /** Shows the file path and line header (used in the discussions list view, omitted inline in diffs). */
  showLocation?: boolean
  /** Starts resolved threads folded to a single compact row (used inline in diff views). */
  foldWhenResolved?: boolean
  /**
   * Whether a resolved thread is unfolded, when its owner keeps that itself, as a view that
   * outlives this thread's own rows does; left out, the thread keeps it.
   */
  expanded?: boolean
  onExpandedChange?: (expanded: boolean) => void
  /**
   * Where the reply is drafted and how it is sent, when not through the project's own pull
   * request, as from an issue or pull request tab. The draft stays when sending throws.
   */
  reply?: { draftKey: string; send: (body: string) => Promise<void> }
  /** Opens the thread's file in a diff tab when clicking the location header. */
  onOpenLocation?: (thread: PullRequestDiscussionThread) => void
  /** Inserts this thread into the session composer without sending it. */
  onHandOff?: (thread: PullRequestDiscussionThread) => void
  className?: string
}

/**
 * One PR/MR review discussion thread: file & line header (optional), Markdown comments, reply box
 * that keeps its text on failure, resolve/reopen, and hand-off to the agent.
 */
export function PrDiscussionThread({
  projectPath,
  hostId: givenHostId,
  prUrl,
  thread,
  showLocation = false,
  foldWhenResolved = false,
  expanded: givenExpanded,
  onExpandedChange,
  reply,
  onOpenLocation,
  onHandOff,
  className,
}: PrDiscussionThreadProps) {
  const { t } = useTranslation(['git', 'common'])
  const now = useNow()
  const sessionId = useLinkSessionId()
  const hostId = givenHostId !== undefined ? givenHostId : hostOfPath(projectPath)
  const draftKey = reply?.draftKey ?? discussionDraftKey(projectPath, prUrl, thread.id)
  const draft = usePrDiscussionsStore((state) => state.drafts[draftKey] ?? '')
  const setDraft = usePrDiscussionsStore((state) => state.setDraft)
  const clearDraft = usePrDiscussionsStore((state) => state.clearDraft)

  const [ownExpanded, setOwnExpanded] = useState(!foldWhenResolved || !thread.resolved)
  const expanded = givenExpanded ?? ownExpanded
  const setExpanded = (next: boolean): void => {
    if (givenExpanded === undefined) setOwnExpanded(next)
    onExpandedChange?.(next)
  }
  const [replyOpen, setReplyOpen] = useState(draft.length > 0)
  const [replyBusy, setReplyBusy] = useState(false)
  const [replyError, setReplyError] = useState<string | null>(null)
  const [resolveBusy, setResolveBusy] = useState(false)
  const [resolveError, setResolveError] = useState<string | null>(null)

  const isReplyVisible = replyOpen || draft.length > 0
  // A reply opened by hand shows whole, its buttons too, in whatever scrolls around it.
  const replyBox = useRef<HTMLDivElement>(null)
  const revealReplyRef = useRef(false)
  useLayoutEffect(() => {
    if (!isReplyVisible || !revealReplyRef.current) return
    revealReplyRef.current = false
    const box = replyBox.current
    if (!box) return
    box.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    box.querySelector('textarea')?.focus({ preventScroll: true })
  }, [isReplyVisible])
  const canToggleResolve = thread.resolved ? thread.canUnresolve : thread.canResolve
  const lineLabel = discussionLineLabel(thread)
  const firstComment = thread.comments[0]

  const openExternal = (url: string, event?: MouseEvent<HTMLElement>): void => {
    openSessionLink(url, sessionId, { other: event ? isMod(event) : false })
  }

  const handleSubmitReply = async (): Promise<void> => {
    const trimmed = draft.trim()
    if (!trimmed || replyBusy) return
    setReplyBusy(true)
    setReplyError(null)
    try {
      if (reply) {
        const sent = draft
        await reply.send(sent)
        // Words typed while it was on its way stay.
        if (usePrDiscussionsStore.getState().drafts[draftKey] === sent) clearDraft(draftKey)
      } else {
        await replyToPullRequestDiscussion(projectPath, prUrl, thread.id, draft)
      }
      setReplyOpen(false)
    } catch (err) {
      // Keep the user's text in `draft` so they can retry or copy it without losing work.
      setReplyError(errorMessage(err))
    } finally {
      setReplyBusy(false)
    }
  }

  const handleToggleResolve = async (): Promise<void> => {
    if (!canToggleResolve || resolveBusy) return
    const nextResolved = !thread.resolved
    setResolveBusy(true)
    setResolveError(null)
    try {
      await resolvePullRequestDiscussion(projectPath, prUrl, thread.id, nextResolved)
      if (foldWhenResolved && nextResolved) setExpanded(false)
    } catch (err) {
      setResolveError(errorMessage(err))
    } finally {
      setResolveBusy(false)
    }
  }

  const handleReplyKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter' && isMod(event)) {
      event.preventDefault()
      void handleSubmitReply()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      if (!replyBusy && draft.trim() === '') {
        clearDraft(draftKey)
        setReplyOpen(false)
        setReplyError(null)
      }
    }
  }

  if (foldWhenResolved && thread.resolved && !expanded) {
    const who = firstComment
      ? authorDisplay(firstComment, t('pane.pr.discussions.unknownAuthor'))
      : t('pane.pr.discussions.unknownAuthor')
    const summary = firstComment ? previewLine(firstComment.body) : ''
    const extraReplies = Math.max(0, thread.comments.length - 1)
    return (
      <div className={cn('kg-disc-folded', className)}>
        <button
          type="button"
          className="kg-disc-folded__btn"
          aria-expanded={false}
          onClick={() => setExpanded(true)}
        >
          <Glyph icon={ArrowRight01Icon} size={12} className="shrink-0 text-placeholder" />
          <Glyph icon={CheckmarkCircle02Icon} size={14} className="shrink-0 text-success" />
          <span className="shrink-0 text-small font-medium text-secondary">{who}</span>
          {summary && (
            <span className="min-w-0 flex-1 truncate text-small text-tertiary">{summary}</span>
          )}
          {extraReplies > 0 && (
            <span className="shrink-0 text-caption text-tertiary tabular">
              {t('pane.pr.discussions.replyCount', { count: extraReplies })}
            </span>
          )}
          {hasUnsentDraft(draft) && (
            <span className="kg-disc__tag kg-disc__tag--draft">
              {t('pane.pr.discussions.draftTag')}
            </span>
          )}
          <span className="shrink-0 text-caption text-tertiary">
            {t('pane.pr.discussions.resolvedTag')}
          </span>
        </button>
      </div>
    )
  }

  const fileParts = thread.path ? splitFilePath(thread.path) : null

  return (
    <article
      className={cn('kg-disc', thread.resolved && 'kg-disc--resolved', className)}
      data-thread-id={thread.id}
    >
      {showLocation && (
        <div className="kg-disc__loc">
          {fileParts && thread.path ? (
            <button
              type="button"
              className="kg-disc__file"
              onClick={() => onOpenLocation?.(thread)}
              title={lineLabel ? `${thread.path}:${lineLabel}` : thread.path}
            >
              <FileTypeIcon path={thread.path} className="size-4 shrink-0" />
              <span className="truncate font-medium text-primary">{fileParts.name}</span>
              {fileParts.dir && (
                <span className="min-w-0 flex-1 truncate text-small text-tertiary">
                  {fileParts.dir}
                </span>
              )}
              {lineLabel && (
                <span className="shrink-0 font-mono text-caption text-tertiary tabular">
                  :{lineLabel}
                </span>
              )}
            </button>
          ) : (
            <span className="min-w-0 flex-1 truncate text-small font-medium text-secondary">
              {t('pane.pr.discussions.general')}
            </span>
          )}
          {thread.outdated && (
            <span className="kg-disc__tag">{t('pane.pr.discussions.outdated')}</span>
          )}
        </div>
      )}

      {!showLocation && (thread.outdated || (foldWhenResolved && thread.resolved)) && (
        <div className="kg-disc__inline-head">
          {foldWhenResolved && thread.resolved && (
            <button
              type="button"
              className="kg-disc__collapse"
              aria-expanded={true}
              onClick={() => setExpanded(false)}
            >
              <Glyph icon={ArrowDown01Icon} size={12} className="shrink-0 text-placeholder" />
              <Glyph icon={CheckmarkCircle02Icon} size={14} className="shrink-0 text-success" />
              <span className="text-caption text-tertiary">
                {t('pane.pr.discussions.resolvedTag')}
              </span>
            </button>
          )}
          {thread.outdated && (
            <span className="kg-disc__tag">{t('pane.pr.discussions.outdated')}</span>
          )}
        </div>
      )}

      <div className="kg-disc__comments">
        {thread.comments.map((comment) => {
          const name = authorDisplay(comment, t('pane.pr.discussions.unknownAuthor'))
          const when = comment.createdAt > 0 ? mediumAgo(comment.createdAt, now) : ''
          const exactTime =
            comment.createdAt > 0 ? new Date(comment.createdAt).toLocaleString() : undefined
          return (
            <div key={comment.id} className="kg-disc__comment">
              <div className="kg-disc__meta">
                <PrPersonAvatar
                  login={comment.author?.login ?? name}
                  name={comment.author?.name ?? null}
                  avatarUrl={comment.author?.avatarUrl}
                  hostId={hostId}
                />
                <span className="min-w-0 truncate text-small font-medium text-primary">{name}</span>
                {when && (
                  <span className="shrink-0 text-caption text-tertiary tabular" title={exactTime}>
                    {when}
                  </span>
                )}
                <span className="flex-1" />
                {comment.url && (
                  <GitIconButton
                    icon={LinkSquare02Icon}
                    label={t('pane.pr.discussions.openComment')}
                    inRow
                    className="kg-disc__ext"
                    onClick={(event) => openExternal(comment.url!, event)}
                  />
                )}
              </div>
              <PrCommentMarkdown markdown={comment.body} className="kg-disc__body" />
            </div>
          )
        })}
        {thread.moreComments && (
          <p className="text-small text-tertiary">
            {t('pane.pr.discussions.moreReplies')}
            {firstComment?.url && (
              <>
                {' '}
                <button
                  type="button"
                  className="kg-pr-md__link"
                  onClick={(event) => openExternal(firstComment.url!, event)}
                >
                  {t('pane.pr.discussions.openOnGitHub')}
                </button>
              </>
            )}
          </p>
        )}
      </div>

      {resolveError && (
        <p className="kg-disc__err" role="alert">
          {resolveError}
        </p>
      )}

      <div className="kg-disc__actions">
        {thread.canReply && !isReplyVisible && (
          <GitButton
            inRow
            label={t('pane.pr.discussions.reply')}
            onClick={() => {
              setReplyOpen(true)
              setReplyError(null)
              revealReplyRef.current = true
            }}
          />
        )}
        {canToggleResolve && (
          <GitButton
            inRow
            busy={resolveBusy}
            label={t(
              thread.resolved ? 'pane.pr.discussions.reopen' : 'pane.pr.discussions.resolve',
            )}
            onClick={() => void handleToggleResolve()}
          />
        )}
        {onHandOff && (
          <GitButton
            inRow
            icon={SparklesIcon}
            label={t('pane.pr.discussions.letAgentHandle')}
            onClick={() => onHandOff(thread)}
          />
        )}
      </div>

      {isReplyVisible && (
        <div ref={replyBox} className="kg-disc__reply">
          <textarea
            value={draft}
            rows={2}
            disabled={replyBusy}
            placeholder={t('pane.pr.discussions.replyPlaceholder')}
            aria-label={t('pane.pr.discussions.replyPlaceholder')}
            onChange={(event) => {
              setDraft(draftKey, event.target.value)
              if (replyError) setReplyError(null)
            }}
            onKeyDown={handleReplyKeyDown}
            className="kg-pr-input kg-disc__textarea"
          />
          {replyError && (
            <p className="kg-disc__err" role="alert">
              {replyError}
            </p>
          )}
          <div className="kg-disc__reply-foot">
            <span className="flex-1" />
            <GitButton
              inRow
              disabled={replyBusy}
              label={t('common:actions.cancel')}
              onClick={() => {
                clearDraft(draftKey)
                setReplyOpen(false)
                setReplyError(null)
              }}
            />
            <GitButton
              primary
              inRow
              busy={replyBusy}
              disabled={draft.trim() === ''}
              label={t('pane.pr.discussions.reply')}
              onClick={() => void handleSubmitReply()}
            />
          </div>
        </div>
      )}
    </article>
  )
}
