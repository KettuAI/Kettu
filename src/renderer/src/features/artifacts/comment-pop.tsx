import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowUp01Icon,
  ArrowUp02Icon,
  Cancel01Icon,
  Comment01Icon,
  Copy01Icon,
  Delete02Icon,
  Location01Icon,
  MoreHorizontalIcon,
  PlusSignIcon,
  RotateLeft01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { motion, useReducedMotionConfig } from 'motion/react'
import { useTranslation } from 'react-i18next'
import {
  COMMENT_CHARS,
  commentStatus,
  isCommentUnsent,
  type CommentAnchor,
  type CommentThread,
} from '@shared/artifact-comments'
import {
  beginCommentDraftSubmit,
  createCommentDraftState,
  editCommentDraft,
  failCommentDraftSubmit,
  succeedCommentDraftSubmit,
  type CommentDraftState,
} from '@shared/artifact-comment-draft'
import { snippet } from '@shared/artifact-runtime/page-messages'
import type { VersionSummary } from '@shared/artifacts'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { useBackLayer } from '@renderer/stores/back-layers'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { toast } from '@renderer/components/ui/toast'
import { longAgo } from '@renderer/lib/format'
import { errorMessage, host } from '@renderer/lib/host'
import { formatShortcut } from '@renderer/lib/platform'
import { sendErrorMessage } from '@renderer/lib/send-once'
import { useNow } from '@renderer/lib/use-now'
import { anchorLabel } from './anchors'
import { clearStashedDraft, getStashedDraft, stashDraft } from './comment-stash'
import { StateTag, Writer } from './comments-card'
import { threadState } from './comment-threads'
import { sendKey, usePopPlace, type LiveAnchor, type OffscreenEdge } from './pop-place'

const POP_W = 312

type Box = { left: number; top: number; right: number; bottom: number }

const OFFSCREEN_ICON: Record<OffscreenEdge, typeof ArrowUp01Icon> = {
  top: ArrowUp01Icon,
  bottom: ArrowDown01Icon,
  left: ArrowLeft01Icon,
  right: ArrowRight01Icon,
}

/** A popover in the content area, beside `at`, rising in as the cards do. */
export function ToolPop({
  at,
  clip = null,
  liveAnchor = null,
  onReturnToAnchor = null,
  offscreenNote,
  backLabel,
  inline = false,
  width = POP_W,
  label,
  onClose,
  className,
  children,
}: {
  /** What it is beside; null for the middle of the content area. */
  at: Box | null
  /** Optional visible viewport clip in window coordinates. */
  clip?: Box | null
  /** Live anchor tracker for dynamic repositioning during iframe/host scrolling. */
  liveAnchor?: LiveAnchor | null
  /** Scrolls the anchored element back into view when the popover docks at a viewport edge. */
  onReturnToAnchor?: (() => void) | null
  /** Custom status line shown when the tracked anchor scrolls out of view. */
  offscreenNote?: string
  /** Custom action label for scrolling back to the tracked anchor. */
  backLabel?: string
  /** Laid out by what holds it, as under a document's block, instead of placed beside `at`. */
  inline?: boolean
  width?: number
  label: string
  onClose: () => void
  className?: string
  children: () => React.ReactNode
}) {
  const { t } = useTranslation('artifacts')
  const ref = useRef<HTMLDivElement>(null)
  const offscreen = usePopPlace(ref, at, width, !inline, { clip, live: liveAnchor })
  const reduce = useReducedMotionConfig()
  useBackLayer(!inline, onClose)
  return (
    <motion.div
      ref={ref}
      role="dialog"
      aria-label={label}
      className={`k-vt-pop ${className ?? ''}`}
      data-inline={inline || undefined}
      data-offscreen={offscreen ?? undefined}
      style={inline ? undefined : { width }}
      initial={reduce ? false : { y: 6, filter: 'blur(6px)' }}
      animate={{ y: 0, filter: 'blur(0px)', transition: { duration: reduce ? 0 : 0.24 } }}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }}
    >
      {!inline && offscreen && onReturnToAnchor && (
        <div className="k-vt-pop__dock" data-edge={offscreen}>
          <span className="k-vt-pop__dock-note">
            <Icon icon={OFFSCREEN_ICON[offscreen]} size={13} />
            <span>{offscreenNote ?? t('comments.anchorOffscreen')}</span>
          </span>
          <button type="button" className="k-vt-pop__dock-back" onClick={onReturnToAnchor}>
            <Icon icon={Location01Icon} size={13} />
            <span>{backLabel ?? t('comments.backToAnchor')}</span>
          </button>
        </div>
      )}
      {children()}
    </motion.div>
  )
}

/**
 * A comment being written beside the pin it drops: Enter keeps it so the next spot can be clicked
 * at once, clicking outside keeps non-empty text too, and Esc drops it while stashing what was
 * typed for the next comment box on this artifact.
 */
export function CommentDraft({
  artifactId,
  anchor,
  at,
  liveAnchor = null,
  onReturnToAnchor = null,
  inline = false,
  sends = false,
  waiting = null,
  onCancel,
  onSave,
  onSaved,
}: {
  artifactId?: string
  anchor: CommentAnchor
  /** What it is beside; null for the middle of the content area. */
  at: Box | null
  liveAnchor?: LiveAnchor | null
  onReturnToAnchor?: (() => void) | null
  inline?: boolean
  /**
   * Saving hands it to the agent at once, as a file's passage does: only the button and Mod+Enter
   * save it, never Enter or a press outside.
   */
  sends?: boolean
  /** Said while the computer is away: the comment is saved once it is back. */
  waiting?: string | null
  onCancel: () => void
  onSave: (body: string) => Promise<void>
  /** Called after `onSave` succeeds only if the draft was not edited further while saving. */
  onSaved?: () => void
}) {
  const { t } = useTranslation('artifacts')
  const [draft, setDraft] = useState<CommentDraftState>(() => {
    const stashed = artifactId ? getStashedDraft(artifactId) : ''
    const base = createCommentDraftState()
    return stashed ? editCommentDraft(base, stashed) : base
  })
  const draftRef = useRef(draft)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const submitSeq = useRef(0)
  const aliveRef = useRef(true)
  const escapedRef = useRef(false)
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.focus()
    if (el.value) el.select()
  }, [])
  const updateDraft = (next: CommentDraftState) => {
    draftRef.current = next
    setDraft(next)
  }
  const busy = draft.inFlight !== null

  const save = () => {
    const { state: started, submission } = beginCommentDraftSubmit(
      draftRef.current,
      ++submitSeq.current,
    )
    if (!submission) return
    if (artifactId) clearStashedDraft(artifactId)
    updateDraft(started)
    onSave(submission.body).then(
      () => {
        if (!aliveRef.current) return
        const { state: settled, unchanged } = succeedCommentDraftSubmit(
          draftRef.current,
          submission,
        )
        updateDraft(settled)
        if (unchanged) onSaved?.()
      },
      (reason: unknown) => {
        if (!aliveRef.current) return
        updateDraft(failCommentDraftSubmit(draftRef.current, submission, sendErrorMessage(reason)))
      },
    )
  }

  const saveRef = useRef(save)
  const onCancelRef = useRef(onCancel)
  useLayoutEffect(() => {
    saveRef.current = save
    onCancelRef.current = onCancel
  })

  // Pressing outside with text saves it automatically (continuous writing without losing words).
  useEffect(() => {
    if (sends) return
    const onPointerDownOutside = (event: PointerEvent) => {
      if (escapedRef.current) return
      const target = event.target as HTMLElement | null
      if (!target) return
      if (target.closest('.k-vt-draft, .ui-as-popover, [role="menu"]')) return
      if (draftRef.current.inFlight !== null) return
      if (draftRef.current.text.trim()) {
        saveRef.current()
      } else {
        onCancelRef.current()
      }
    }
    window.addEventListener('pointerdown', onPointerDownOutside, true)
    return () => window.removeEventListener('pointerdown', onPointerDownOutside, true)
  }, [sends])

  const cancelAndStash = () => {
    escapedRef.current = true
    if (artifactId) stashDraft(artifactId, draftRef.current.text)
    onCancel()
  }

  return (
    <ToolPop
      at={at}
      liveAnchor={liveAnchor}
      onReturnToAnchor={onReturnToAnchor}
      inline={inline}
      label={t('comments.new')}
      onClose={cancelAndStash}
      className="k-vt-draft"
    >
      {() => (
        <>
          <span className="k-vt-draft__on">
            <Icon icon={Comment01Icon} size={14} />
            <span>{anchorLabel(anchor)}</span>
          </span>
          <textarea
            ref={textareaRef}
            autoFocus
            value={draft.text}
            rows={2}
            maxLength={COMMENT_CHARS}
            placeholder={t('comments.placeholder')}
            aria-label={t('comments.new')}
            onChange={(event) =>
              updateDraft(editCommentDraft(draftRef.current, event.target.value))
            }
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                cancelAndStash()
                return
              }
              const plainEnter =
                !sends &&
                event.key === 'Enter' &&
                !event.shiftKey &&
                !event.metaKey &&
                !event.ctrlKey &&
                !event.altKey &&
                !event.nativeEvent.isComposing &&
                event.keyCode !== 229
              if (plainEnter || sendKey(event)) {
                event.preventDefault()
                event.stopPropagation()
                if (draftRef.current.text.trim()) save()
              }
            }}
            className="k-av-text k-vt-field"
          />
          {draft.error && (
            <p role="alert" className="k-av-error">
              {t('comments.saveFailed', { error: draft.error })}
            </p>
          )}
          {draft.savedBody && !draft.error && (
            <p role="status" className="k-vt-waiting">
              {t('comments.savedEarlier', { text: snippet(draft.savedBody) })}
            </p>
          )}
          {waiting && !draft.error && <p className="k-vt-waiting">{waiting}</p>}
          <span className="k-vt-pop__foot">
            <Button variant="ghost" size="sm" onClick={cancelAndStash}>
              {t('comments.cancel')}
            </Button>
            <Button size="sm" disabled={!draft.text.trim()} loading={busy} onClick={save}>
              {draft.error ? t('viewer.retry') : t(sends ? 'comments.comment' : 'comments.keep')}
              <kbd className="k-vt-kbd">{sends ? formatShortcut('Mod+Enter') : '↵'}</kbd>
            </Button>
          </span>
        </>
      )}
    </ToolPop>
  )
}

/**
 * A pin's thread popover: Comment N + status tag, prev/next stepping, inline rewording for unsent
 * drafts, in-place After/Before preview for agent-changed threads, Looks good / Not yet review
 * actions, and reply composer.
 */
export function ThreadPop({
  artifactId,
  thread,
  n,
  versions,
  activeThreadIds = null,
  at,
  liveAnchor = null,
  onReturnToAnchor = null,
  inline = false,
  canResolve = true,
  canEditMessage = false,
  canStep = false,
  onStep = null,
  previewingBefore = false,
  onPreviewBefore = null,
  onAfterReview = null,
  onClose,
  onRepin,
  onReopened,
  onDelete = null,
  onDeleteMessage = null,
  onNewThread = null,
}: {
  artifactId: string
  thread: CommentThread
  n: number
  versions: readonly VersionSummary[] | null
  activeThreadIds?: ReadonlySet<string> | null
  /** What it is beside; null for the middle of the content area. */
  at: Box | null
  liveAnchor?: LiveAnchor | null
  onReturnToAnchor?: (() => void) | null
  inline?: boolean
  /** Whether the artifact allows changing comment state; false in Recently deleted. */
  canResolve?: boolean
  /** Whether the host supports inline editing of unsent user comments (`commentBatches`). */
  canEditMessage?: boolean
  /** Whether `< >` prev/next controls should appear in the header. */
  canStep?: boolean
  onStep?: ((direction: 1 | -1) => void) | null
  /** Whether the viewer is currently showing the thread's `beforeVersion` in place. */
  previewingBefore?: boolean
  /** Switches the viewer in place to `beforeVersion` (or null to restore latest) without saving. */
  onPreviewBefore?: ((version: number | null) => void) | null
  /** Called after Looks good or Not yet reply settles this thread so a review walk can advance. */
  onAfterReview?: ((outcome: 'resolved' | 'replied') => void) | null
  onClose: () => void
  /** Starts pinning it again with the next click; null where the host cannot. */
  onRepin: (() => void) | null
  /** Called after a resolved thread is reopened from inside the popover. */
  onReopened?: () => void
  /** Requests deleting this whole thread; null when unavailable. */
  onDelete?: (() => void) | null
  /** Deletes one unsent user comment in this thread; null when unavailable. */
  onDeleteMessage?: ((commentN: number) => Promise<void> | void) | null
  /** Starts a separate new comment thread on the same element; null when unavailable. */
  onNewThread?: (() => void) | null
}) {
  const { t } = useTranslation('artifacts')
  const [replyDraft, setReplyDraft] = useState(createCommentDraftState)
  const replyDraftRef = useRef(replyDraft)
  const replySeq = useRef(0)
  const replyInputRef = useRef<HTMLTextAreaElement>(null)
  const aliveRef = useRef(true)
  const [notYetMode, setNotYetMode] = useState(false)
  const [deletingN, setDeletingN] = useState<number | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  // Reset in-place before preview when unmounting or switching threads.
  const onPreviewBeforeRef = useRef(onPreviewBefore)
  useLayoutEffect(() => {
    onPreviewBeforeRef.current = onPreviewBefore
  })
  useEffect(() => {
    return () => {
      onPreviewBeforeRef.current?.(null)
    }
  }, [thread.id])

  const updateReplyDraft = (next: CommentDraftState) => {
    replyDraftRef.current = next
    setReplyDraft(next)
  }

  const state = threadState(thread, versions, activeThreadIds)
  const status = commentStatus(thread, activeThreadIds)
  const resolved = thread.resolvedAt !== null
  const isChanged = status === 'changed'
  const canCompare =
    isChanged &&
    onPreviewBefore !== null &&
    thread.beforeVersion != null &&
    thread.afterVersion != null &&
    thread.beforeVersion < thread.afterVersion
  const busy = replyDraft.inFlight !== null
  const error = actionError ?? replyDraft.error

  const sendReply = () => {
    const { state: started, submission } = beginCommentDraftSubmit(
      replyDraftRef.current,
      ++replySeq.current,
    )
    if (!submission) return
    setActionError(null)
    onPreviewBefore?.(null)
    updateReplyDraft(started)
    host('artifacts.reply', { id: artifactId, threadId: thread.id, body: submission.body }).then(
      () => {
        if (!aliveRef.current) return
        const { state: settled } = succeedCommentDraftSubmit(replyDraftRef.current, submission)
        updateReplyDraft(settled)
        setNotYetMode(false)
        if (onAfterReview) onAfterReview('replied')
      },
      (reason: unknown) => {
        if (!aliveRef.current) return
        updateReplyDraft(
          failCommentDraftSubmit(replyDraftRef.current, submission, errorMessage(reason)),
        )
      },
    )
  }

  const resolve = (nextResolved: boolean) => {
    onPreviewBefore?.(null)
    void host('artifacts.resolve', { id: artifactId, threadId: thread.id, resolved: nextResolved })
      .then(() => {
        if (nextResolved) {
          if (onAfterReview) onAfterReview('resolved')
          else onClose()
        } else {
          onReopened?.()
        }
      })
      .catch((reason: unknown) => setActionError(errorMessage(reason)))
  }

  const copyThread = () => {
    const where = anchorLabel(thread.anchor)
    const text = `${n}. [${where}] ${thread.comments.map((c) => c.body).join(' / ')}`
    void navigator.clipboard
      .writeText(text)
      .then(() => toast(t('share.copied'), undefined, { tone: 'success' }))
      .catch(() => toast(t('share.copyFailed'), undefined, { tone: 'warning' }))
  }

  const moreItems: MenuItem[] = [
    {
      label: t('comments.copyThread'),
      icon: Copy01Icon,
      onSelect: copyThread,
    },
    ...(onNewThread
      ? [
          {
            label: t('comments.newThread'),
            icon: PlusSignIcon,
            onSelect: onNewThread,
          },
        ]
      : []),
    ...(onRepin
      ? [
          {
            label: t('comments.repin'),
            icon: Location01Icon,
            onSelect: onRepin,
          },
        ]
      : []),
    ...(onDelete
      ? [
          {
            label: t('comments.delete'),
            icon: Delete02Icon,
            danger: true,
            divider: true,
            onSelect: onDelete,
          },
        ]
      : []),
  ]

  const replyPlaceholder =
    isChanged || notYetMode
      ? t('comments.notYetPlaceholder')
      : status === 'asks'
        ? t('comments.answerPlaceholder')
        : status === 'draft'
          ? t('comments.addMorePlaceholder')
          : t('comments.replyPlaceholder')

  const showReplyBox = !resolved && canResolve && (!isChanged || notYetMode)

  return (
    <ToolPop
      at={at}
      liveAnchor={liveAnchor}
      onReturnToAnchor={onReturnToAnchor}
      inline={inline}
      label={t('comments.threadLabel', { n })}
      onClose={() => {
        onPreviewBefore?.(null)
        onClose()
      }}
      className="k-vt-thread"
    >
      {() => (
        <>
          <span className="k-vt-thread__head">
            <b className="k-vt-thread__title">{t('comments.threadLabel', { n })}</b>
            <StateTag state={state} />
            <span className="k-vt-thread__spacer" />
            {canStep && onStep && (
              <>
                <button
                  type="button"
                  aria-label={t('comments.prevThread')}
                  title={`${t('comments.prevThread')} (⇧N)`}
                  onClick={() => onStep(-1)}
                  className="k-vt-icon"
                >
                  <Icon icon={ArrowLeft01Icon} size={14} />
                </button>
                <button
                  type="button"
                  aria-label={t('comments.nextThread')}
                  title={`${t('comments.nextThread')} (N)`}
                  onClick={() => onStep(1)}
                  className="k-vt-icon"
                >
                  <Icon icon={ArrowRight01Icon} size={14} />
                </button>
              </>
            )}
            {canResolve && !isChanged && (
              <button
                type="button"
                aria-label={resolved ? t('comments.reopen') : t('comments.resolve')}
                title={resolved ? t('comments.reopen') : t('comments.resolve')}
                onClick={() => resolve(!resolved)}
                className="k-vt-icon"
              >
                <Icon icon={resolved ? RotateLeft01Icon : Tick02Icon} size={14} />
              </button>
            )}
            {moreItems.length > 0 && (
              <Dropdown
                align="end"
                items={moreItems}
                trigger={({ open, toggle }) => (
                  <button
                    type="button"
                    aria-label={t('viewer.more')}
                    title={t('viewer.more')}
                    aria-expanded={open}
                    onClick={toggle}
                    className="k-vt-icon"
                  >
                    <Icon icon={MoreHorizontalIcon} size={14} />
                  </button>
                )}
              />
            )}
            <button
              type="button"
              aria-label={t('comments.close')}
              title={t('comments.close')}
              onClick={() => {
                onPreviewBefore?.(null)
                onClose()
              }}
              className="k-vt-icon"
            >
              <Icon icon={Cancel01Icon} size={14} />
            </button>
          </span>

          <div className="k-vt-thread__list">
            <div className="k-vt-thread__where" title={anchorLabel(thread.anchor)}>
              {thread.anchor.missing
                ? status === 'changed' ||
                  status === 'changing' ||
                  status === 'asks' ||
                  status === 'waiting'
                  ? t('comments.spotChanged')
                  : t('comments.state.gone')
                : anchorLabel(thread.anchor)}
            </div>
            {thread.comments.map((comment, i) => {
              const unsent = isCommentUnsent(thread, comment, i)
              const canDeleteMessage =
                unsent && canResolve && onDeleteMessage !== null && comment.n !== undefined
              const canEdit = unsent && canResolve && canEditMessage && comment.n !== undefined
              return (
                <Message
                  key={comment.n ?? i}
                  comment={comment}
                  canEdit={canEdit}
                  deleting={deletingN === comment.n}
                  onEdit={
                    canEdit
                      ? async (nextBody) => {
                          setActionError(null)
                          try {
                            await host('artifacts.editCommentMessage', {
                              id: artifactId,
                              threadId: thread.id,
                              commentN: comment.n,
                              body: nextBody,
                            })
                          } catch (reason) {
                            setActionError(errorMessage(reason))
                          }
                        }
                      : null
                  }
                  onDelete={
                    canDeleteMessage
                      ? () => {
                          if (deletingN !== null) return
                          setDeletingN(comment.n)
                          setActionError(null)
                          Promise.resolve(onDeleteMessage(comment.n))
                            .catch((reason: unknown) =>
                              setActionError(
                                t('comments.deleteMessageFailed', { error: errorMessage(reason) }),
                              ),
                            )
                            .finally(() =>
                              setDeletingN((current) => (current === comment.n ? null : current)),
                            )
                        }
                      : null
                  }
                />
              )
            })}
          </div>

          {state.kind === 'gone' && (
            <div className="k-vt-lost">
              <p>{t('comments.goneText')}</p>
              {onRepin && (
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Icon icon={Location01Icon} size={14} />}
                  onClick={onRepin}
                >
                  {t('comments.repin')}
                </Button>
              )}
            </div>
          )}

          {canCompare && !notYetMode && (
            <div className="k-vt-ba">
              <SegmentedControl<'after' | 'before'>
                aria-label={t('comments.compareLabel')}
                variant="tray"
                size="sm"
                fullWidth
                value={previewingBefore ? 'before' : 'after'}
                onChange={(next) =>
                  onPreviewBefore?.(next === 'before' ? (thread.beforeVersion ?? null) : null)
                }
                options={[
                  { value: 'after', label: t('comments.after') },
                  { value: 'before', label: t('comments.before') },
                ]}
              />
            </div>
          )}

          {error && (
            <p role="alert" className="k-av-error k-vt-thread__error">
              {error}
            </p>
          )}
          {replyDraft.savedBody && !error && (
            <p role="status" className="k-vt-waiting k-vt-thread__error">
              {t('comments.savedEarlier', { text: snippet(replyDraft.savedBody) })}
            </p>
          )}

          {showReplyBox && (
            <span className="k-vt-reply">
              <textarea
                ref={replyInputRef}
                value={replyDraft.text}
                rows={1}
                maxLength={COMMENT_CHARS}
                aria-label={t('comments.reply')}
                placeholder={replyPlaceholder}
                onChange={(event) =>
                  updateReplyDraft(editCommentDraft(replyDraftRef.current, event.target.value))
                }
                onKeyDown={(event) => {
                  if (
                    !(event.key === 'Enter' && !event.shiftKey) ||
                    event.nativeEvent.isComposing ||
                    event.keyCode === 229
                  ) {
                    return
                  }
                  event.preventDefault()
                  sendReply()
                }}
                className="k-vt-reply__field"
              />
              <button
                type="button"
                aria-label={t('comments.keep')}
                title={t('comments.keep')}
                disabled={!replyDraft.text.trim() || busy}
                onClick={sendReply}
                className="k-vt-reply__send"
              >
                <Icon icon={ArrowUp02Icon} size={14} />
              </button>
            </span>
          )}

          {isChanged && canResolve && !notYetMode && (
            <div className="k-vt-yn">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  onPreviewBefore?.(null)
                  setNotYetMode(true)
                  requestAnimationFrame(() => replyInputRef.current?.focus())
                }}
              >
                {t('comments.notYet')}
              </Button>
              <button type="button" className="k-vt-yn__ok" onClick={() => resolve(true)}>
                {t('comments.looksGood')}
              </button>
            </div>
          )}
        </>
      )}
    </ToolPop>
  )
}

/** Explicit confirmation dialog before permanently deleting one or more comment threads. */
export function DeleteCommentDialog({
  thread = null,
  threads = null,
  onCancel,
  onConfirm,
}: {
  thread?: CommentThread | null
  /** Non-empty batch of selected threads to confirm deleting together. */
  threads?: readonly CommentThread[] | null
  onCancel: () => void
  onConfirm: () => void
}) {
  const { t } = useTranslation('artifacts')
  const isBatch = threads !== null && threads.length > 0
  const open = isBatch || thread !== null
  const batchCount = threads?.length ?? 0
  const messageCount = thread?.comments.length ?? 0
  const title = isBatch
    ? t('comments.deleteBatchTitle', { count: batchCount })
    : messageCount > 1
      ? t('comments.deleteTitleReplies')
      : t('comments.deleteTitle')
  const description = isBatch
    ? t('comments.deleteBatchDescription', { count: batchCount })
    : messageCount > 1
      ? t('comments.deleteDescriptionReplies', { count: messageCount })
      : t('comments.deleteDescription')
  const confirmLabel = isBatch
    ? t('comments.deleteBatchConfirm', { count: batchCount })
    : messageCount > 1
      ? t('comments.deleteThreadConfirm', { count: messageCount })
      : t('comments.deleteConfirm')
  return (
    <AlertDialog
      protected
      surface="confirm"
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onCancel()
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('comments.cancel')}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={onConfirm}>
            {confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function Message({
  comment,
  canEdit,
  deleting,
  onEdit,
  onDelete,
}: {
  comment: CommentThread['comments'][number]
  canEdit: boolean
  deleting: boolean
  onEdit: ((body: string) => Promise<void>) | null
  onDelete: (() => void) | null
}) {
  const { t } = useTranslation('artifacts')
  const now = useNow()
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState(comment.body)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const savingRef = useRef(false)

  useEffect(() => {
    if (!editing) return
    const el = inputRef.current
    if (!el) return
    el.focus()
    el.select()
  }, [editing])

  const commit = (ok: boolean) => {
    if (savingRef.current) return
    const trimmed = value.trim()
    setEditing(false)
    if (!ok || !trimmed || trimmed === comment.body || !onEdit) {
      setValue(comment.body)
      return
    }
    savingRef.current = true
    void onEdit(trimmed).finally(() => {
      savingRef.current = false
    })
  }

  return (
    <div className="k-vt-msg">
      <span className="k-vt-msg__meta">
        <Writer comment={comment} />
        <time>{longAgo(comment.createdAt, now)}</time>
        {onDelete && (
          <button
            type="button"
            aria-label={t('comments.deleteMessage')}
            title={t('comments.deleteMessage')}
            disabled={deleting}
            onClick={(event) => {
              event.stopPropagation()
              onDelete()
            }}
            className="k-vt-icon k-vt-icon--danger k-vt-msg__del"
          >
            <Icon icon={Delete02Icon} size={13} />
          </button>
        )}
      </span>
      {editing ? (
        <textarea
          ref={inputRef}
          rows={1}
          maxLength={COMMENT_CHARS}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onBlur={() => commit(true)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              commit(false)
              return
            }
            if (
              event.key === 'Enter' &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing &&
              event.keyCode !== 229
            ) {
              event.preventDefault()
              event.stopPropagation()
              commit(true)
            }
          }}
          className="k-vt-msg__edit"
        />
      ) : (
        <p
          className="k-vt-msg__text"
          data-mine={canEdit || undefined}
          title={canEdit ? t('comments.clickToReword') : undefined}
          onClick={() => {
            if (canEdit) {
              setValue(comment.body)
              setEditing(true)
            }
          }}
        >
          {comment.body}
        </p>
      )}
    </div>
  )
}
