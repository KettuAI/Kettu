// Fullscreen preview floating chat overlay: a translucent bottom-center capsule that smoothly
// expands into a compact live conversation panel, with context chips from code/diff selections,
// native 3x3 TurnDots activity status, two-layer Escape protection, and Mod+. quick-hide.

import './preview-floating-chat.css'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  BubbleChatIcon,
  Cancel01Icon,
  FileScriptIcon,
  MinusSignIcon,
  SentIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { UserContent } from '@shared/thread'
import { modelWaitKind } from '@shared/turn-phase'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { eventOriginTarget } from '@renderer/lib/affect-popover'
import { isOutOfReach } from '@renderer/lib/covered'
import { queryProtectedOverlayLayers } from '@renderer/lib/protected-surface'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { GitHostContext } from '@renderer/features/git/gh-reference-data'
import { armStopGuard } from '@renderer/features/session/composer/stop-guard'
import { Markdown } from '@renderer/features/session/markdown'
import { sendSessionMessage } from '@renderer/features/session/send-with-switch'
import { BackgroundDots, TurnDots } from '@renderer/features/session/turn-dots'
import type { RunningPhase } from '@renderer/features/session/turn-dot-patterns'
import { replicaTurnPhase } from '@renderer/features/session/turn-phase'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { errorMessage, host } from '@renderer/lib/host'
import { sendErrorMessage } from '@renderer/lib/send-once'
import { formatShortcut, isMod } from '@renderer/lib/platform'
import { agentName } from '@renderer/stores/agents'
import {
  clearPreviewChatContexts,
  DEFAULT_PREVIEW_CHAT_HEIGHT,
  removePreviewChatContext,
  setPreviewChatDraft,
  setPreviewChatHeight,
  setPreviewChatMode,
  togglePreviewChatHidden,
  usePreviewChatStore,
  type PreviewChatContext,
} from '@renderer/stores/preview-chat'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import {
  focusSession,
  showSending,
  useLiveSessionViewer,
  useThreadsStore,
} from '@renderer/stores/threads'
import { useViewStore } from '@renderer/stores/view'
import { useNoteSendAvailability, type NoteDisabledReason } from './file-note-send'
import {
  buildPreviewChatMessage,
  extractRecentChatItems,
  formatContextChipLabel,
  latestAgentSummary,
  previewChatKeyAction,
  resolveFloatingChatEscape,
  type PreviewChatFeedItem,
} from './preview-chat-model'
import { usePreviewChatResize } from './use-preview-chat-resize'

const EMPTY_CONTEXTS: readonly PreviewChatContext[] = []
const FOLLOW_BOTTOM_PX = 80
const MAX_TEXTAREA_HEIGHT = 108

const DISABLED_REASON_KEY = {
  'no-session': 'note.disabled.noSession',
  subagent: 'note.disabled.subagent',
  starting: 'note.disabled.starting',
  'held-outside': 'note.disabled.heldOutside',
  unavailable: 'note.disabled.unavailable',
} as const satisfies Record<NoteDisabledReason, string>

const INNER_OVERLAY_SELECTOR = [
  '[role="menu"]',
  '[role="alertdialog"]',
  '[role="listbox"]',
  '[role="dialog"]:not([data-preview-floating-chat])',
  '[data-file-comment-pop]',
  '[data-preview-selection-toolbar]',
  '.cm-panel.cm-search',
].join(', ')

function isElementVisible(el: HTMLElement): boolean {
  return typeof el.checkVisibility === 'function'
    ? el.checkVisibility({ visibilityProperty: true })
    : true
}

function hasBlockingInnerOverlay(target: EventTarget | null): boolean {
  if (target instanceof HTMLElement) {
    // Let other inputs/textareas outside the floating chat (e.g. file rail search) keep Escape.
    if (
      !target.closest('[data-preview-floating-chat]') &&
      target.closest('input, textarea, [contenteditable="true"]:not(.cm-content)')
    ) {
      return true
    }
  }
  const candidates = [
    ...document.querySelectorAll<HTMLElement>(INNER_OVERLAY_SELECTOR),
    ...(queryProtectedOverlayLayers(INNER_OVERLAY_SELECTOR) as HTMLElement[]),
  ]
  return candidates.some((el) => !isOutOfReach(el) && isElementVisible(el))
}

/** The reply's latest line, on its own so a streamed frame re-renders this text and not the chat. */
function LiveLine({ sessionId, fallback }: { sessionId: string; fallback: string }) {
  const line = useThreadsStore((s) => latestAgentSummary(s.replicas[sessionId]?.state))
  return line ?? fallback
}

export interface PreviewFloatingChatProps {
  panel: string
  sessionId: string
  paneRef: RefObject<HTMLElement | null>
}

/**
 * Fullscreen preview floating chat overlay mounted inside a maximized Files/Diff side panel.
 * Supports collapsed bottom-center capsule, expanded compact live chat panel, and hidden corner
 * restore button, keeping reading and directing the agent in one uninterrupted view.
 */
export function PreviewFloatingChat({ panel, sessionId, paneRef }: PreviewFloatingChatProps) {
  const { t } = useTranslation(['files', 'session', 'common', 'composer'])
  const mode = usePreviewChatStore((s) => s.modeByPanel[panel] ?? 'collapsed')
  const panelHeight = usePreviewChatStore(
    (s) => s.heightByPanel[panel] ?? DEFAULT_PREVIEW_CHAT_HEIGHT,
  )
  const draft = usePreviewChatStore((s) => s.draftBySession[sessionId] ?? '')
  const contexts = usePreviewChatStore((s) => s.contextsBySession[sessionId] ?? EMPTY_CONTEXTS)
  const focusTick = usePreviewChatStore((s) => s.focusTickBySession[sessionId] ?? 0)

  const summary = useSessionsStore((s) => s.byId[sessionId])
  const loaded = useThreadsStore((s) => Boolean(s.replicas[sessionId]?.state))
  const sessionView = useThreadsStore((s) => s.replicas[sessionId]?.state?.session ?? null)
  // The thread changes on every streamed frame, so only the open panel follows all of it.
  const threadState = useThreadsStore((s) =>
    mode === 'expanded' ? (s.replicas[sessionId]?.state ?? null) : null,
  )
  const phaseInfo = useThreadsStore(useShallow((s) => replicaTurnPhase(s.replicas[sessionId])))
  const sendKey = useSettingsStore((s) => s.settings.general.sendKey)
  const availability = useNoteSendAvailability(sessionId)

  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { draggingResize, startResize } = usePreviewChatResize({
    active: mode === 'expanded',
    panel,
    panelHeight,
    paneRef,
    onResize: setPreviewChatHeight,
  })

  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const messagesRef = useRef<HTMLDivElement>(null)
  const prevItemCountRef = useRef(0)

  const hostId = summary ? hostOfSession(summary) : null
  const status = sessionView?.status ?? summary?.status ?? 'ready'
  const waitingBackground =
    status === 'running' &&
    (sessionView ? sessionView.waitingBackground === true : summary?.phase === 'waiting_background')
  const running = (status === 'running' && !waitingBackground) || status === 'awaiting_permission'
  const awaitingPermission = status === 'awaiting_permission'
  const queueCount = sessionView?.queue.length ?? 0

  const sessionTitle =
    sessionView?.title?.trim() ||
    summary?.title?.trim() ||
    (summary ? agentName(summary.agentId, hostId) : t('files:floatingChat.titleFallback'))

  const feedItems = useMemo(() => extractRecentChatItems(threadState), [threadState])
  const lastFeedItem = feedItems[feedItems.length - 1]
  const lastAgentLength = lastFeedItem?.kind === 'agent' ? lastFeedItem.markdown.length : 0

  const phaseLabel =
    phaseInfo.phase === 'waiting_model' && modelWaitKind(sessionView?.modelWait) === 'preparing'
      ? t('session:thread.modelWait.preparing')
      : t(`session:thread.phase.${phaseInfo.phase}`, { count: phaseInfo.count })
  const dotPhase: RunningPhase =
    phaseInfo.phase === 'approval' ||
    phaseInfo.phase === 'question' ||
    phaseInfo.phase === 'waiting_background'
      ? 'working'
      : phaseInfo.phase

  // Ensure the session thread replica is loaded and stays frame-eligible while visible.
  useLiveSessionViewer(mode !== 'hidden' ? sessionId : null)
  useEffect(() => {
    if (!loaded) void focusSession(sessionId)
  }, [sessionId, loaded])

  // Auto-focus the floating chat textarea when requested (e.g. Ask Agent or Quote to chat).
  useEffect(() => {
    if (focusTick <= 0 || mode === 'hidden') return
    const frame = requestAnimationFrame(() => {
      textareaRef.current?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [focusTick, mode])

  // Auto-size textarea height cleanly up to its maximum without layout jitter.
  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, MAX_TEXTAREA_HEIGHT)}px`
  }, [draft, mode])

  // Keep the expanded feed scrolled to the newest message while following near the bottom.
  useLayoutEffect(() => {
    if (mode !== 'expanded') {
      prevItemCountRef.current = 0
      return
    }
    const box = messagesRef.current
    if (!box) return
    const added = feedItems.length > prevItemCountRef.current
    prevItemCountRef.current = feedItems.length
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < FOLLOW_BOTTOM_PX
    if (added || nearBottom) {
      box.scrollTop = box.scrollHeight
    }
  }, [mode, feedItems.length, lastAgentLength, running])

  const hasContent = draft.trim().length > 0 || contexts.length > 0
  const canSubmit = availability.canSend && hasContent && !sending

  const submit = useCallback(() => {
    if (!canSubmit) return
    const text = buildPreviewChatMessage(contexts, draft)
    if (!text) return
    setSending(true)
    setError(null)
    const content: UserContent[] = [{ type: 'text', text }]
    const optimistic = availability.canSend && availability.mode === 'send'
    let unshow: ReturnType<typeof showSending> | null = null
    void sendSessionMessage({
      sessionId,
      content,
      method: 'queue',
      place: 'preview-chat',
      sent: text,
      beforeSend: ({ again, switching }) => {
        // One sent again may be in the thread already.
        if (optimistic && !again && !switching) unshow = showSending(sessionId, content)
      },
      onArrived: () => {
        setError(null)
        const now = usePreviewChatStore.getState()
        const left = now.draftBySession[sessionId] ?? ''
        const chips = now.contextsBySession[sessionId] ?? EMPTY_CONTEXTS
        if (left !== draft || chips !== contexts) return
        setPreviewChatDraft(sessionId, '')
        clearPreviewChatContexts(sessionId)
      },
    })
      .then(({ itemId }) => {
        if (itemId) {
          unshow?.()
          toast(t('files:floatingChat.queuedToast'))
        }
        setPreviewChatDraft(sessionId, '')
        clearPreviewChatContexts(sessionId)
        setPreviewChatMode(panel, 'expanded')
      })
      .catch((reason: unknown) => {
        unshow?.({ restoreSuggestion: true })
        setError(sendErrorMessage(reason))
      })
      .finally(() => {
        setSending(false)
      })
  }, [availability, canSubmit, contexts, draft, panel, sessionId, t])

  const stop = useCallback(() => {
    setError(null)
    void host('sessions.cancel', { sessionId }).catch((reason: unknown) => {
      setError(errorMessage(reason))
    })
  }, [sessionId])

  // Global keyboard shortcuts while fullscreen preview is active:
  // - Mod+. toggles hiding/restoring the floating chat to the bottom-right corner.
  // - Two-layer Escape: first collapses expanded floating chat, second exits fullscreen preview.
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return

      if (isMod(event) && !event.altKey && !event.shiftKey && event.key === '.') {
        event.preventDefault()
        event.stopPropagation()
        togglePreviewChatHidden(panel)
        return
      }

      if (event.key !== 'Escape') return
      const action = resolveFloatingChatEscape({
        mode,
        isExplicitlyMaximized: useViewStore.getState().sidePaneMaximized,
        isComposing: event.isComposing || event.keyCode === 229,
        defaultPrevented: event.defaultPrevented,
        hasInnerOverlay: hasBlockingInnerOverlay(eventOriginTarget(event)),
      })
      if (action === 'ignore') return
      event.preventDefault()
      event.stopPropagation()
      if (action === 'collapse') {
        setPreviewChatMode(panel, 'collapsed')
        if (document.activeElement === textareaRef.current) {
          textareaRef.current?.blur()
        }
      } else if (action === 'exit-fullscreen') {
        armStopGuard()
        useViewStore.setState({ sidePaneMaximized: false })
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [mode, panel])

  const onTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const action = previewChatKeyAction(
      {
        key: event.key,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        isComposing: event.nativeEvent.isComposing,
        keyCode: event.keyCode,
      },
      sendKey,
      mode,
    )
    if (action === 'collapse') {
      event.preventDefault()
      event.stopPropagation()
      setPreviewChatMode(panel, 'collapsed')
      event.currentTarget.blur()
      return
    }
    if (action === 'send') {
      event.preventDefault()
      submit()
    }
  }

  const hideShortcut = formatShortcut('Mod+.')
  const showStop = running && !hasContent && !sending

  if (mode === 'hidden') {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              className="kfc-corner"
              data-preview-floating-chat="hidden"
              aria-label={t('files:floatingChat.show')}
              onClick={() => togglePreviewChatHidden(panel)}
            />
          }
        >
          {running ? (
            <TurnDots phase={dotPhase} />
          ) : waitingBackground ? (
            <BackgroundDots />
          ) : (
            <PaneIcon icon={BubbleChatIcon} size={15} />
          )}
          <span>{t('files:floatingChat.showShort')}</span>
          {contexts.length > 0 && <span className="kfc-corner__count">{contexts.length}</span>}
        </TooltipTrigger>
        <TooltipContent>
          {t('files:floatingChat.showTooltip', { shortcut: hideShortcut })}
        </TooltipContent>
      </Tooltip>
    )
  }

  const chipsSection = contexts.length > 0 && (
    <div className="kfc-chips" data-preview-chat-chips="">
      {contexts.map((ctx) => {
        const label = formatContextChipLabel(ctx)
        return (
          <span key={ctx.id} className="kfc-chip" title={ctx.path} data-preview-chat-chip="">
            <PaneIcon icon={FileScriptIcon} size={12} />
            <span className="kfc-chip__label">{label}</span>
            <button
              type="button"
              className="kfc-chip__remove"
              aria-label={t('files:floatingChat.removeChip', { label })}
              onClick={() => removePreviewChatContext(sessionId, ctx.id)}
              data-preview-chip-remove=""
            >
              <PaneIcon icon={Cancel01Icon} size={11} />
            </button>
          </span>
        )
      })}
    </div>
  )

  const actionButton = showStop ? (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className="kfc-stop"
            aria-label={t('composer:prompt.stop')}
            data-preview-chat-stop=""
            onClick={stop}
          />
        }
      >
        <span className="kfc-stop__mark" aria-hidden />
      </TooltipTrigger>
      <TooltipContent>{t('composer:prompt.stop')}</TooltipContent>
    </Tooltip>
  ) : (
    <button
      type="button"
      className="kfc-send"
      aria-label={t('files:floatingChat.send')}
      aria-busy={sending || undefined}
      disabled={!canSubmit}
      data-preview-chat-send=""
      onClick={submit}
    >
      {sending ? <TurnDots phase="working" /> : <PaneIcon icon={SentIcon} size={14} />}
    </button>
  )

  const feedbackLine = error ? (
    <p role="alert" className="kfc-feedback" data-tone="error" data-preview-chat-error="">
      {error}
    </p>
  ) : !availability.canSend ? (
    <p className="kfc-feedback" data-preview-chat-disabled="">
      {t(`files:${DISABLED_REASON_KEY[availability.reason]}`)}
    </p>
  ) : null

  if (mode === 'collapsed') {
    return (
      <section
        className="kfc-capsule"
        aria-label={t('files:floatingChat.label')}
        data-preview-floating-chat="collapsed"
      >
        {(running || waitingBackground) && (
          <div className="kfc-capsule__status" data-preview-chat-status="">
            {running ? <TurnDots phase={dotPhase} /> : <BackgroundDots />}
            <span className="kfc-capsule__summary">
              {running ? (
                <LiveLine sessionId={sessionId} fallback={phaseLabel} />
              ) : (
                t('session:thread.phase.waiting_background')
              )}
            </span>
            <button
              type="button"
              className="kfc-capsule__expand-link"
              data-preview-chat-expand=""
              onClick={() => setPreviewChatMode(panel, 'expanded')}
            >
              {t('files:floatingChat.expand')}
            </button>
          </div>
        )}
        <div className="kfc-capsule__body">
          {chipsSection}
          <div className="kfc-capsule__row">
            <textarea
              ref={textareaRef}
              rows={1}
              value={draft}
              disabled={!availability.canSend || sending}
              placeholder={
                availability.canSend && availability.mode === 'queue'
                  ? t('files:floatingChat.placeholderQueue')
                  : t('files:floatingChat.placeholder')
              }
              aria-label={t('files:floatingChat.inputLabel')}
              onChange={(event) => {
                setPreviewChatDraft(sessionId, event.target.value)
                if (error) setError(null)
              }}
              onKeyDown={onTextareaKeyDown}
              className="kfc-textarea"
              data-preview-chat-input=""
            />
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    className="kfc-icon-btn"
                    aria-label={t('files:floatingChat.expand')}
                    data-preview-chat-expand-btn=""
                    onClick={() => setPreviewChatMode(panel, 'expanded')}
                  />
                }
              >
                <PaneIcon icon={ArrowUp01Icon} size={14} />
              </TooltipTrigger>
              <TooltipContent>{t('files:floatingChat.expand')}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    className="kfc-icon-btn"
                    aria-label={t('files:floatingChat.hide')}
                    data-preview-chat-hide=""
                    onClick={() => setPreviewChatMode(panel, 'hidden')}
                  />
                }
              >
                <PaneIcon icon={MinusSignIcon} size={14} />
              </TooltipTrigger>
              <TooltipContent>
                {t('files:floatingChat.hideTooltip', { shortcut: hideShortcut })}
              </TooltipContent>
            </Tooltip>
            {actionButton}
          </div>
          {feedbackLine}
        </div>
      </section>
    )
  }

  return (
    <section
      role="dialog"
      aria-label={t('files:floatingChat.label')}
      data-preview-floating-chat="expanded"
      className="kfc-panel"
      style={{ height: panelHeight }}
    >
      <div
        className="kfc-resize"
        data-dragging={draggingResize || undefined}
        onPointerDown={startResize}
        aria-hidden
      />
      <header className="kfc-head">
        <div className="kfc-head__title" title={sessionTitle}>
          {running ? (
            <TurnDots phase={dotPhase} />
          ) : waitingBackground ? (
            <BackgroundDots />
          ) : summary ? (
            <AgentMark agent={summary.agentId} size={14} hostId={hostId} />
          ) : null}
          <span className="kfc-head__title-text">{sessionTitle}</span>
          {queueCount > 0 && (
            <span className="kfc-head__badge">
              {t('files:floatingChat.queuedBadge', { count: queueCount })}
            </span>
          )}
        </div>
        <div className="kfc-head__actions">
          <button
            type="button"
            className="kfc-head__minimize"
            data-preview-chat-minimize=""
            onClick={() => setPreviewChatMode(panel, 'collapsed')}
          >
            <span>{t('files:floatingChat.minimize')}</span>
            <PaneIcon icon={ArrowDown01Icon} size={13} />
          </button>
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className="kfc-icon-btn"
                  aria-label={t('files:floatingChat.hide')}
                  data-preview-chat-hide=""
                  onClick={() => setPreviewChatMode(panel, 'hidden')}
                />
              }
            >
              <PaneIcon icon={MinusSignIcon} size={14} />
            </TooltipTrigger>
            <TooltipContent>
              {t('files:floatingChat.hideTooltip', { shortcut: hideShortcut })}
            </TooltipContent>
          </Tooltip>
        </div>
      </header>

      <div ref={messagesRef} className="kfc-msgs" aria-live="polite" data-preview-chat-messages="">
        {feedItems.length === 0 && !running ? (
          <p className="kfc-empty">{t('files:floatingChat.empty')}</p>
        ) : (
          feedItems.map((item) => <FeedItemRow key={item.id} item={item} hostId={hostId} />)
        )}
        {running && !(lastFeedItem?.kind === 'agent' && lastFeedItem.streaming) && (
          <div className="kfc-running-row" role="status">
            <TurnDots phase={dotPhase} />
            <span>{phaseLabel}</span>
          </div>
        )}
      </div>

      {awaitingPermission && (
        <div className="kfc-attn-bar" role="status">
          <span>{t('files:floatingChat.awaitingApproval')}</span>
          <button
            type="button"
            className="kfc-attn-bar__btn"
            onClick={() => {
              armStopGuard()
              useViewStore.setState({ sidePaneMaximized: false })
            }}
          >
            {t('files:floatingChat.viewSession')}
          </button>
        </div>
      )}

      <div className="kfc-input-box">
        {chipsSection}
        <div className="kfc-input-row">
          <textarea
            ref={textareaRef}
            rows={1}
            value={draft}
            disabled={!availability.canSend || sending}
            placeholder={
              availability.canSend && availability.mode === 'queue'
                ? t('files:floatingChat.placeholderQueue')
                : t('files:floatingChat.placeholder')
            }
            aria-label={t('files:floatingChat.inputLabel')}
            onChange={(event) => {
              setPreviewChatDraft(sessionId, event.target.value)
              if (error) setError(null)
            }}
            onKeyDown={onTextareaKeyDown}
            className="kfc-textarea"
            data-preview-chat-input=""
          />
          {actionButton}
        </div>
        {feedbackLine}
      </div>
    </section>
  )
}

function FeedItemRow({ item, hostId }: { item: PreviewChatFeedItem; hostId: string | null }) {
  if (item.kind === 'user') {
    return <div className="kfc-msg--user">{item.text}</div>
  }
  if (item.kind === 'agent') {
    return (
      <div className="kfc-msg--agent">
        <GitHostContext value={hostId}>
          <Markdown
            markdown={item.markdown}
            streaming={item.streaming}
            textLineage={item.textLineage}
          />
        </GitHostContext>
      </div>
    )
  }
  if (item.kind === 'tool') {
    const active = item.status === 'pending' || item.status === 'in_progress'
    return (
      <div className="kfc-msg--tool">
        {active && <TurnDots phase="working" />}
        <span className="kfc-msg--tool-title">{item.title}</span>
      </div>
    )
  }
  return (
    <div className="kfc-msg--notice" data-severity={item.severity} role="status">
      <strong>{item.title}</strong>
      {item.description ? ` — ${item.description}` : null}
    </div>
  )
}
