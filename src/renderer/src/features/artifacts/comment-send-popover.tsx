// Bottom dock send button and upward batch-review popover: pick which unsent comments to hand
// over, add an optional note, choose the target session (showing each session's AgentMark), and
// send in one message.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Comment01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { BATCH_NOTE_CHARS, isPending, type CommentThread } from '@shared/artifact-comments'
import { Icon } from '@renderer/components/affect/app-shell'
import { toast } from '@renderer/components/ui/toast'
import { formatShortcut } from '@renderer/lib/platform'
import { pageGlide } from '@renderer/lib/row-glide'
import { sendErrorMessage } from '@renderer/lib/send-once'
import { agentName } from '@renderer/stores/agents'
import { hostOfSession } from '@renderer/stores/sessions'
import { useBackLayer } from '@renderer/stores/back-layers'
import { useArtifactRecord } from './artifact-host'
import { anchorLabel } from './anchors'
import {
  CommentSendError,
  retrySendOperation,
  sendThreads,
  type CommentsArtifact,
  type CommentSendOperation,
} from './comment-send'
import { threadNumbers } from './comment-threads'
import { NEW_SESSION, useTargetName, type SendTargets } from './send-targets'
import { ToMenu } from './send-to'
import { sendKey } from './pop-place'
import { useShell } from './viewer-shell-context'
import './comment-send-popover.css'

const glideSendRows = pageGlide('.k-csend-row', '[data-active]')

function lastUserText(thread: CommentThread): string {
  for (let i = thread.comments.length - 1; i >= 0; i--) {
    const c = thread.comments[i]!
    if (c.author.session === null) return c.body
  }
  return thread.comments[0]?.body ?? ''
}

export function CommentSendControl({
  artifact,
  threads,
  mode,
  targets,
  target,
  onTarget,
  heldIds,
  onToggleHold,
  onSetHoldAll,
  open,
  onOpenChange,
  onHoverThread,
  onOpenSession,
}: {
  artifact: CommentsArtifact | null
  threads: readonly CommentThread[] | null
  mode: 'view' | 'comment' | 'edit'
  targets: SendTargets
  target: string
  onTarget: (target: string) => void
  heldIds: ReadonlySet<string>
  onToggleHold: (threadId: string) => void
  onSetHoldAll: (hold: boolean, ids: readonly string[]) => void
  open: boolean
  onOpenChange: (open: boolean) => void
  onHoverThread?: (threadId: string | null) => void
  onOpenSession?: (sessionId: string) => void
}) {
  const { t } = useTranslation('artifacts')
  const { tier, insets, cards, body } = useShell()
  const supportsBatches = useArtifactRecord(artifact?.id ?? '', 'commentBatches')
  const btnRef = useRef<HTMLButtonElement>(null)
  const popRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const noteRef = useRef<HTMLTextAreaElement>(null)
  const [pos, setPos] = useState<{ left: number; bottom: number; width: number } | null>(null)
  const [note, setNote] = useState('')
  const [sending, setSending] = useState(false)
  const [failed, setFailed] = useState<{ op: CommentSendOperation; error: string } | null>(null)

  const all = useMemo(() => threads ?? [], [threads])
  const numbers = useMemo(() => threadNumbers(all), [all])
  const drafts = useMemo(() => all.filter(isPending), [all])
  const chosen = useMemo(() => drafts.filter((th) => !heldIds.has(th.id)), [drafts, heldIds])
  const targetName = useTargetName()

  const targetSession = targets.sessions.find((s) => s.id === target) ?? null
  const agentLabel = targetSession
    ? agentName(targetSession.agentId, hostOfSession(targetSession))
    : t('ask.agent')

  useEffect(() => {
    if (open && drafts.length === 0) onOpenChange(false)
  }, [open, drafts.length, onOpenChange])

  useEffect(() => {
    if (!open) return
    return glideSendRows(listRef.current)
  }, [open, drafts.length])

  useBackLayer(open, () => onOpenChange(false))

  const place = useCallback(() => {
    const btn = btnRef.current
    if (!btn) return
    const r = btn.getBoundingClientRect()
    const container = body
    const cRect = container?.getBoundingClientRect() ?? {
      left: 0,
      top: 0,
      right: window.innerWidth,
      bottom: window.innerHeight,
      width: window.innerWidth,
      height: window.innerHeight,
    }
    const rightCardRect =
      cards.right && cards.right.dataset.side === 'right'
        ? cards.right.getBoundingClientRect()
        : null
    const rightLimit =
      rightCardRect && rightCardRect.width > 0
        ? Math.min(cRect.right - 8, rightCardRect.left - 8)
        : cRect.right - insets.right - 8
    const leftLimit = cRect.left + 8
    const maxW = Math.max(200, Math.floor(rightLimit - leftLimit))
    const w = Math.min(380, maxW)
    // Round width to even pixels and position to whole pixels so no edge sits on half a pixel.
    const evenW = w - (w % 2)
    const desiredLeft = r.left + r.width / 2 - evenW / 2
    const clampedLeft = Math.max(leftLimit, Math.min(desiredLeft, rightLimit - evenW))
    const left = Math.round(clampedLeft - (container ? cRect.left : 0))
    const bottom = Math.round(
      Math.max(12, (container ? cRect.bottom : window.innerHeight) - r.top + 8),
    )
    setPos({ left, bottom, width: evenW })
  }, [body, cards.right, insets.right])

  useLayoutEffect(() => {
    if (!open) return
    place()
    window.addEventListener('resize', place, { passive: true })
    return () => window.removeEventListener('resize', place)
  }, [open, place, drafts.length, note])

  // Put focus directly into the note field once the popover portal mounts so typing or Mod+Enter works immediately.
  const popMounted = open && pos !== null
  useEffect(() => {
    if (!popMounted) return
    noteRef.current?.focus({ preventScroll: true })
    const frame = requestAnimationFrame(() => {
      if (noteRef.current && document.activeElement !== noteRef.current) {
        noteRef.current.focus({ preventScroll: true })
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [popMounted])

  const submit = useCallback(() => {
    if (!artifact || chosen.length === 0 || sending) return
    setSending(true)
    setFailed(null)
    const run = failed
      ? retrySendOperation(failed.op, {
          nextTarget: target,
          artifact,
          threads: chosen,
          note: note.trim() || undefined,
          allThreads: all,
        })
      : sendThreads(artifact, chosen, target, note.trim() || undefined, all)
    run
      .then(
        (outcome) => {
          setNote('')
          setFailed(null)
          onSetHoldAll(false, [])
          onOpenChange(false)
          // Suppress the toast when the viewer's own top progress notice is already visible so the
          // toast never covers Stop/Follow; still announce when opening/targeting a brand-new session.
          if (outcome === 'sent' && (target === NEW_SESSION || !supportsBatches)) {
            const label = targetName(targets, target)
            toast(
              t('comments.sent', { count: chosen.length, session: label }),
              target !== NEW_SESSION && onOpenSession
                ? {
                    label: t('viewer.writing.openSession'),
                    onClick: () => onOpenSession(target),
                  }
                : undefined,
              { tone: 'success' },
            )
          }
        },
        (reason: unknown) => {
          const op = reason instanceof CommentSendError ? reason.operation : failed?.op
          const cause = reason instanceof CommentSendError ? reason.cause : reason
          const msg = sendErrorMessage(cause)
          if (op) setFailed({ op, error: msg })
          else toast(t('comments.sendFailed', { error: msg }), undefined, { tone: 'warning' })
        },
      )
      .finally(() => setSending(false))
  }, [
    artifact,
    chosen,
    sending,
    failed,
    target,
    note,
    all,
    onSetHoldAll,
    onOpenChange,
    supportsBatches,
    targetName,
    targets,
    t,
    onOpenSession,
  ])

  const submitRef = useRef(submit)
  useLayoutEffect(() => {
    submitRef.current = submit
  })

  useEffect(() => {
    if (!open) return
    const onDown = (event: PointerEvent) => {
      const targetEl = event.target as HTMLElement | null
      if (!targetEl) return
      if (popRef.current?.contains(targetEl) || btnRef.current?.contains(targetEl)) return
      if (targetEl.closest('.ui-as-popover, .ui-as-menu, [role="menu"]')) return
      onOpenChange(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (event.key === 'Escape') {
        if (document.querySelector('.ui-as-menu, [role="menu"]')) return
        event.preventDefault()
        event.stopPropagation()
        onOpenChange(false)
        return
      }
      if (
        event.key === 'Enter' &&
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.isComposing &&
        event.keyCode !== 229
      ) {
        if (document.querySelector('.ui-as-menu, [role="menu"]')) return
        event.preventDefault()
        event.stopPropagation()
        submitRef.current()
      }
    }
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open, onOpenChange])

  if (!artifact || drafts.length === 0) return null

  const solid = mode === 'comment' && chosen.length > 0
  const allChosen = chosen.length === drafts.length

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className="k-csend-btn"
        data-solid={solid || undefined}
        data-subtle={!solid || undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={t('comments.handOverHint', { agent: agentLabel })}
        onClick={() => onOpenChange(!open)}
      >
        {solid ? (
          <>
            <span>
              {tier === 'narrow'
                ? t('comments.send')
                : t('comments.handOverTo', { agent: agentLabel })}
            </span>
            <span className="k-csend-btn__count">{chosen.length}</span>
          </>
        ) : (
          <>
            <Icon icon={Comment01Icon} size={15} stroke={1.9} />
            <span>
              {tier === 'wide'
                ? t('comments.unsentButton', { count: drafts.length })
                : String(drafts.length)}
            </span>
          </>
        )}
      </button>

      {open &&
        pos &&
        createPortal(
          <div
            ref={popRef}
            role="dialog"
            aria-label={t('comments.handOverTitle', { agent: agentLabel })}
            className="k-csend-pop"
            data-in-shell={body ? '' : undefined}
            style={{ left: pos.left, bottom: pos.bottom, width: pos.width }}
            onPointerDown={(event) => event.stopPropagation()}
          >
            <div className="k-csend-pop__head">
              <b>{t('comments.handOverTo', { agent: agentLabel })}</b>
              <span className="k-csend-pop__cnt">
                {chosen.length < drafts.length
                  ? t('comments.chosenOf', { chosen: chosen.length, total: drafts.length })
                  : t('comments.batchCount', { count: drafts.length })}
              </span>
              <button
                type="button"
                className="k-csend-pop__toggle"
                onClick={() =>
                  onSetHoldAll(
                    allChosen,
                    drafts.map((d) => d.id),
                  )
                }
              >
                {allChosen ? t('comments.deselectAll') : t('comments.selectAll')}
              </button>
            </div>

            <div ref={listRef} className="k-csend-pop__list">
              {drafts.map((thread) => {
                const checked = !heldIds.has(thread.id)
                const n = numbers.get(thread.id) ?? 0
                return (
                  <button
                    key={thread.id}
                    type="button"
                    role="checkbox"
                    aria-checked={checked}
                    className="k-csend-row"
                    onPointerEnter={() => onHoverThread?.(thread.id)}
                    onPointerLeave={() => onHoverThread?.(null)}
                    onClick={() => onToggleHold(thread.id)}
                  >
                    <span aria-hidden className="k-csend-row__ck">
                      {checked && <Icon icon={Tick02Icon} size={11} stroke={2.6} />}
                    </span>
                    <span className="k-csend-row__no">{n}</span>
                    <span className="k-csend-row__text">{lastUserText(thread)}</span>
                    <span className="k-csend-row__where">{anchorLabel(thread.anchor)}</span>
                  </button>
                )
              })}
            </div>

            <div className="k-csend-pop__note">
              <textarea
                ref={noteRef}
                rows={1}
                maxLength={BATCH_NOTE_CHARS}
                value={note}
                placeholder={t('comments.batchNotePlaceholder')}
                aria-label={t('comments.batchNoteLabel')}
                onChange={(event) => setNote(event.target.value)}
                onKeyDown={(event) => {
                  if (sendKey(event)) {
                    event.preventDefault()
                    event.stopPropagation()
                    submit()
                  }
                }}
              />
            </div>

            {failed && (
              <p role="alert" className="k-csend-pop__err">
                {t('comments.sendFailed', { error: failed.error })}
              </p>
            )}

            <div className="k-csend-pop__foot">
              <ToMenu targets={targets} target={target} onPick={onTarget} compact />
              <kbd className="k-vt-kbd">{formatShortcut('Mod+Enter')}</kbd>
              <button
                type="button"
                className="k-csend-pop__go"
                disabled={chosen.length === 0 || sending}
                onClick={submit}
              >
                {failed ? t('viewer.retry') : t('comments.sendCount', { count: chosen.length })}
              </button>
            </div>
          </div>,
          body ?? document.body,
        )}
    </>
  )
}
