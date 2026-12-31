// Docked bottom-edge input for asking the agent to change or explain a diff hunk or selection.
// Shared identically between the side pane and maximized diff views, replacing the floating chat
// overlay in Git diffs so nothing floats over or obscures the code.

import '@renderer/styles/git.css'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react'
import { useTranslation } from 'react-i18next'
import {
  DIFF_ASK_DISABLED_KEY,
  diffAskKeyAction,
  formatDiffAskMessage,
  formatDiffLineRef,
  shortCommitRef,
  type DiffAskTarget,
} from '@shared/diff-ask'
import type { UserContent } from '@shared/thread'
import { toast } from '@renderer/components/ui/toast'
import { GitBar } from '@renderer/features/git/parts/bar'
import { GitButton } from '@renderer/features/git/parts/button'
import { sendSessionMessage } from '@renderer/features/session/send-with-switch'
import { sendErrorMessage } from '@renderer/lib/send-once'
import { setDiffAskDraft, usePreviewChatStore } from '@renderer/stores/preview-chat'
import { focusSession, showSending, useThreadsStore } from '@renderer/stores/threads'
import { useNoteSendAvailability } from './file-note-send'
import { nameOf } from './paths'

const MAX_INPUT_HEIGHT = 96

export interface DiffAskBarProps {
  sessionId: string | null
  draftKey: string
  target: DiffAskTarget
  focusTick: number
  maximized: boolean
  onClose: () => void
  onSent: () => void
  onHeightChange?: () => void
}

export function DiffAskBar({
  sessionId,
  draftKey,
  target,
  focusTick,
  maximized,
  onClose,
  onSent,
  onHeightChange,
}: DiffAskBarProps) {
  const { t } = useTranslation('files')
  const draft = usePreviewChatStore((s) => s.diffAskDraftByKey[draftKey] ?? '')
  const loaded = useThreadsStore((s) => (sessionId ? Boolean(s.replicas[sessionId]?.state) : false))
  const availability = useNoteSendAvailability(sessionId)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const prevHeightRef = useRef(0)

  useEffect(() => {
    if (sessionId && !loaded) void focusSession(sessionId)
  }, [sessionId, loaded])

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus({ preventScroll: true })
      const end = el.value.length
      el.setSelectionRange(end, end)
    })
    return () => cancelAnimationFrame(frame)
  }, [focusTick])

  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = '0px'
    const next = Math.min(el.scrollHeight, MAX_INPUT_HEIGHT)
    el.style.height = `${next}px`
    el.style.overflowY = el.scrollHeight > MAX_INPUT_HEIGHT ? 'auto' : 'hidden'
    if (prevHeightRef.current > 0 && next !== prevHeightRef.current) {
      onHeightChange?.()
    }
    prevHeightRef.current = next
  }, [draft, onHeightChange])

  const trimmed = draft.trim()
  const canSend = availability.canSend && sessionId !== null && trimmed.length > 0 && !sending
  const disabledReason = !availability.canSend
    ? t(DIFF_ASK_DISABLED_KEY[availability.reason])
    : null

  const submit = useCallback(() => {
    if (!canSend || !sessionId) return
    const text = formatDiffAskMessage(target, draft)
    if (!text) return
    const draftSnapshot = draft
    setSending(true)
    setError(null)
    const content: UserContent[] = [{ type: 'text', text }]
    const optimistic = availability.canSend && availability.mode === 'send'
    let unshow: ReturnType<typeof showSending> | null = null
    void sendSessionMessage({
      sessionId,
      content,
      method: 'queue',
      place: 'diff-ask',
      sent: text,
      beforeSend: ({ again, switching }) => {
        if (optimistic && !again && !switching) unshow = showSending(sessionId, content)
      },
      onArrived: () => {
        setError(null)
        const now = usePreviewChatStore.getState().diffAskDraftByKey[draftKey] ?? ''
        if (now === draftSnapshot) setDiffAskDraft(draftKey, '')
      },
    })
      .then(({ itemId }) => {
        if (itemId) {
          unshow?.()
          toast(t('floatingChat.queuedToast'))
        } else if (maximized) {
          toast(t('diff.askSent'))
        }
        setDiffAskDraft(draftKey, '')
        onSent()
      })
      .catch((reason: unknown) => {
        unshow?.({ restoreSuggestion: true })
        setError(sendErrorMessage(reason))
      })
      .finally(() => {
        setSending(false)
      })
  }, [availability, canSend, draft, draftKey, maximized, onSent, sessionId, t, target])

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const action = diffAskKeyAction({
      key: event.key,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      isComposing: event.nativeEvent.isComposing,
      keyCode: event.keyCode,
    })
    if (action === 'close') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
      return
    }
    if (action === 'send') {
      event.preventDefault()
      submit()
    }
  }

  const locLabel = target.lines
    ? target.lines[0] === target.lines[1]
      ? t('diff.askLine', { line: target.lines[0] })
      : t('diff.askLines', { start: target.lines[0], end: target.lines[1] })
    : nameOf(target.path)

  const shortRef = shortCommitRef(target.commitRef)
  const locTitle = target.lines
    ? shortRef
      ? `${target.path}@${shortRef}#L${target.lines[0]}${target.lines[1] > target.lines[0] ? `-${target.lines[1]}` : ''}`
      : formatDiffLineRef(target.path, target.lines)
    : shortRef
      ? `${target.path}@${shortRef}`
      : target.path

  const feedback = error ?? disabledReason

  return (
    <GitBar dock="bottom" data-diff-ask-bar="" className="kg-diff-ask">
      <div className="kg-diff-ask__row">
        <span className="kg-diff-ask__loc" title={locTitle} data-diff-ask-loc="">
          {locLabel}
        </span>
        <div className="kg-field kg-diff-ask__field">
          <textarea
            ref={textareaRef}
            rows={1}
            value={draft}
            disabled={!availability.canSend || sending}
            placeholder={t('diff.askPlaceholder')}
            aria-label={t('diff.askInputLabel')}
            onChange={(event) => {
              setDiffAskDraft(draftKey, event.target.value)
              if (error) setError(null)
            }}
            onKeyDown={onKeyDown}
            className="kg-diff-ask__input"
            data-diff-ask-input=""
          />
        </div>
        <GitButton
          primary
          label={t('diff.askSend')}
          busy={sending}
          disabled={!canSend}
          reason={disabledReason}
          tip={
            availability.canSend && availability.mode === 'queue'
              ? t('diff.askQueuedHint')
              : undefined
          }
          data-diff-ask-send=""
          onClick={submit}
        />
      </div>
      {feedback && (
        <p
          role={error ? 'alert' : 'status'}
          data-tone={error ? 'error' : undefined}
          className="kg-diff-ask__feedback"
        >
          {feedback}
        </p>
      )}
    </GitBar>
  )
}
